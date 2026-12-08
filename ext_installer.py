#!/usr/bin/env python3
import sys
import os
import json
import urllib.request
import urllib.error
import zipfile
import io
import socket
import http.client
import errno
import time


def _ordered_addrinfo(host, port):
    infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    if not infos:
        raise OSError(f"getaddrinfo returned empty list for {host}:{port}")
    ipv4 = [i for i in infos if i[0] == socket.AF_INET]
    ipv6 = [i for i in infos if i[0] == socket.AF_INET6]
    other = [i for i in infos if i[0] not in (socket.AF_INET, socket.AF_INET6)]
    return ipv4 + ipv6 + other


def _should_keep_existing_err(last_err, new_err, af):
    if last_err is None:
        return False
    if af == socket.AF_INET6 and getattr(new_err, 'errno', None) in (
        errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EADDRNOTAVAIL
    ):
        return True
    return False


def fast_create_connection(address, timeout=25, source_address=None, connect_timeout=3.5):
    host, port = address
    ordered = _ordered_addrinfo(host, port)

    per_attempt_timeout = connect_timeout
    if timeout is not None and timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
        per_attempt_timeout = min(connect_timeout, timeout)

    last_err = None
    for af, socktype, proto, _, sa in ordered:
        sock = None
        try:
            sock = socket.socket(af, socktype, proto)
            sock.settimeout(per_attempt_timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sa)
            sock.settimeout(timeout)
            return sock
        except OSError as e:
            if not _should_keep_existing_err(last_err, e, af):
                last_err = e
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    if last_err is not None:
        raise last_err
    raise OSError(f"Unable to connect to {host}:{port}")


class _FastHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = fast_create_connection


class _FastHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = fast_create_connection

    def connect(self):
        if self._tunnel_host:
            return super().connect()

        ordered = _ordered_addrinfo(self.host, self.port)
        per_attempt_timeout = 3.5
        if self.timeout is not None and self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
            per_attempt_timeout = min(3.5, self.timeout)

        last_err = None
        for af, socktype, proto, _, sa in ordered:
            sock = None
            tls_sock = None
            try:
                sock = socket.socket(af, socktype, proto)
                sock.settimeout(per_attempt_timeout)
                if self.source_address:
                    sock.bind(self.source_address)
                sock.connect(sa)
                try:
                    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError as opt_err:
                    if opt_err.errno != errno.ENOPROTOOPT:
                        raise
                tls_sock = self._context.wrap_socket(sock, server_hostname=self.host)
                tls_sock.settimeout(self.timeout)
                self.sock = tls_sock
                return
            except OSError as e:
                if not _should_keep_existing_err(last_err, e, af):
                    last_err = e
                for s in (tls_sock, sock):
                    if s is not None:
                        try:
                            s.close()
                        except OSError:
                            pass
        if last_err is not None:
            raise last_err
        raise OSError(f"Unable to connect to {self.host}:{self.port}")


class _FastHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_FastHTTPConnection, req)


class _FastHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_FastHTTPSConnection, req, context=self._context)


def download_and_extract(ext_id, target_dir):
    url = f"https://clients2.google.com/service/update2/crx?response=redirect&prodversion=155.0&acceptformat=crx2,crx3&x=id%3D{ext_id}%26uc"
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36"
    }
    req = urllib.request.Request(url, headers=headers)
    opener = urllib.request.build_opener(_FastHTTPHandler, _FastHTTPSHandler)
    data = None
    last_net_err = None
    for attempt in range(4):
        try:
            resp = opener.open(req, timeout=25)
            data = resp.read()
            last_net_err = None
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                print(json.dumps({
                    "success": False,
                    "error_code": "not_found",
                    "error": "Extension not found in Chrome Web Store (removed or invalid ID)"
                }))
                return
            print(json.dumps({
                "success": False,
                "error_code": "http_error",
                "status": e.code,
                "reason": str(e.reason),
                "error": f"HTTP error {e.code}: {e.reason}"
            }))
            return
        except Exception as e:
            last_net_err = e
            if attempt < 3:
                time.sleep(0.5)
                continue
    if last_net_err is not None:
        print(json.dumps({
            "success": False,
            "error_code": "network_error",
            "detail": str(last_net_err),
            "error": f"Network error while downloading: {str(last_net_err)}"
        }))
        return

    if not data or len(data) == 0:
        print(json.dumps({
            "success": False,
            "error_code": "mv2_deprecated",
            "error": "Google has discontinued distribution of this extension (legacy Manifest V2)"
        }))
        return

    pos = data.find(b"PK\x03\x04")
    if pos == -1:
        print(json.dumps({
            "success": False,
            "error_code": "invalid_crx",
            "error": "Failed to unpack extension (invalid CRX format or corrupted archive)"
        }))
        return

    os.makedirs(target_dir, exist_ok=True)
    try:
        zf = zipfile.ZipFile(io.BytesIO(data[pos:]))
        zf.extractall(target_dir)
    except Exception as e:
        print(json.dumps({
            "success": False,
            "error_code": "extract_error",
            "detail": str(e),
            "error": f"Archive extraction error: {str(e)}"
        }))
        return

    manifest_path = os.path.join(target_dir, "manifest.json")
    manifest = {}
    if os.path.exists(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
        except Exception:
            pass

    name = manifest.get("name", ext_id)
    if isinstance(name, str) and name.startswith("__MSG_") and name.endswith("__"):
        key = name[6:-2]
        for loc in ["ru", "en", "en_US", "en_GB"]:
            loc_path = os.path.join(target_dir, "_locales", loc, "messages.json")
            if os.path.exists(loc_path):
                try:
                    with open(loc_path, "r", encoding="utf-8") as f:
                        loc_data = json.load(f)
                        if key in loc_data and "message" in loc_data[key]:
                            name = loc_data[key]["message"]
                            break
                except Exception:
                    pass

    print(json.dumps({
        "success": True,
        "name": name,
        "version": manifest.get("version", "1.0"),
        "path": target_dir
    }))

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(json.dumps({"success": False, "error": "Usage: ext_installer.py <ext_id> <target_dir>"}))
        sys.exit(0)
    try:
        download_and_extract(sys.argv[1], sys.argv[2])
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
