#!/usr/bin/env python3
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time

WINDOWS_EPOCH_OFFSET_SEC = 11644473600
COOKIE_SCHEMA_VERSION = 24


def _decrypt_v10_linux(encrypted_value, host_key):
    if not sys.platform.startswith("linux"):
        return ""
    if not encrypted_value or not isinstance(encrypted_value, (bytes, bytearray)):
        return ""
    data = bytes(encrypted_value)
    if not data.startswith(b"v10"):
        return ""
    ciphertext = data[3:]
    if not ciphertext:
        return ""

    key = hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, 16)
    iv = b" " * 16
    plaintext = None
    has_cryptography = False

    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        from cryptography.hazmat.primitives import padding
        has_cryptography = True

        decryptor = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
        padded = decryptor.update(ciphertext) + decryptor.finalize()
        unpadder = padding.PKCS7(128).unpadder()
        plaintext = unpadder.update(padded) + unpadder.finalize()
    except ImportError:
        has_cryptography = False
    except Exception:
        plaintext = None

    if plaintext is None and not has_cryptography:
        try:
            res = subprocess.run(
                [
                    "openssl",
                    "enc",
                    "-d",
                    "-aes-128-cbc",
                    "-K",
                    key.hex(),
                    "-iv",
                    iv.hex(),
                ],
                input=ciphertext,
                capture_output=True,
                timeout=3,
            )
            if res.returncode == 0:
                plaintext = res.stdout
        except Exception:
            plaintext = None

    if not plaintext:
        return ""

    # Chromium >= 130 prepends SHA-256(host_key) (32 bytes) inside encrypted_value
    if len(plaintext) >= 32 and host_key:
        expected_hash = hashlib.sha256(host_key.encode("utf-8")).digest()
        if plaintext[:32] == expected_hash:
            plaintext = plaintext[32:]

    return plaintext.decode("utf-8", errors="replace")


def _ensure_chromium_v24_schema(cur):
    cur.execute(
        "CREATE TABLE IF NOT EXISTS meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)"
    )
    cur.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('mmap_status', '-1')"
    )
    cur.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('version', ?)",
        (str(COOKIE_SCHEMA_VERSION),),
    )
    cur.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('last_compatible_version', ?)",
        (str(COOKIE_SCHEMA_VERSION),),
    )

    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS cookies(
            creation_utc INTEGER NOT NULL,
            host_key TEXT NOT NULL,
            top_frame_site_key TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL,
            value TEXT NOT NULL,
            encrypted_value BLOB NOT NULL DEFAULT X'',
            path TEXT NOT NULL,
            expires_utc INTEGER NOT NULL,
            is_secure INTEGER NOT NULL,
            is_httponly INTEGER NOT NULL,
            last_access_utc INTEGER NOT NULL,
            has_expires INTEGER NOT NULL,
            is_persistent INTEGER NOT NULL,
            priority INTEGER NOT NULL DEFAULT 1,
            samesite INTEGER NOT NULL DEFAULT -1,
            source_scheme INTEGER NOT NULL DEFAULT 0,
            source_port INTEGER NOT NULL DEFAULT -1,
            last_update_utc INTEGER NOT NULL DEFAULT 0,
            source_type INTEGER NOT NULL DEFAULT 0,
            has_cross_site_ancestor INTEGER NOT NULL DEFAULT 0
        )
        """
    )

    # Migrate older existing tables if columns are missing
    cur.execute("PRAGMA table_info(cookies)")
    existing_cols = {row[1] for row in cur.fetchall()}
    migrations = {
        "top_frame_site_key": "TEXT NOT NULL DEFAULT ''",
        "encrypted_value": "BLOB NOT NULL DEFAULT X''",
        "priority": "INTEGER NOT NULL DEFAULT 1",
        "samesite": "INTEGER NOT NULL DEFAULT -1",
        "source_scheme": "INTEGER NOT NULL DEFAULT 0",
        "source_port": "INTEGER NOT NULL DEFAULT -1",
        "last_update_utc": "INTEGER NOT NULL DEFAULT 0",
        "source_type": "INTEGER NOT NULL DEFAULT 0",
        "has_cross_site_ancestor": "INTEGER NOT NULL DEFAULT 0",
    }
    for col, col_def in migrations.items():
        if col not in existing_cols:
            cur.execute(f"ALTER TABLE cookies ADD COLUMN {col} {col_def}")

    cur.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS cookies_unique_index ON cookies(
            host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port
        )
        """
    )


def _parse_samesite(val):
    if isinstance(val, int):
        return val
    s = str(val or "").strip().lower()
    if s in ("no_restriction", "none"):
        return 0
    if s == "lax":
        return 1
    if s == "strict":
        return 2
    return -1


def import_cookies(db_path, cookies_data):
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path)
    try:
        cur = conn.cursor()

        _ensure_chromium_v24_schema(cur)

        count = 0
        now_windows_epoch = int((time.time() + WINDOWS_EPOCH_OFFSET_SEC) * 1000000)

        for item in cookies_data:
            name = item.get("name") or item.get("Name") or ""
            value = item.get("value") if item.get("value") is not None else (item.get("Value") or "")
            domain = item.get("domain") or item.get("Domain") or item.get("host") or ""
            path = item.get("path") or item.get("Path") or "/"
            secure = 1 if (item.get("secure") or item.get("Secure")) else 0
            httponly = 1 if (item.get("httpOnly") or item.get("HttpOnly")) else 0
            exp = item.get("expirationDate") or item.get("expiry") or item.get("expires") or 0
            samesite = _parse_samesite(item.get("sameSite") or item.get("samesite"))

            if not name or not domain:
                continue

            if exp:
                expires_utc = int((float(exp) + WINDOWS_EPOCH_OFFSET_SEC) * 1000000)
                has_expires = 1
                is_persistent = 1
            else:
                expires_utc = 0
                has_expires = 0
                is_persistent = 0

            source_scheme = 2 if secure else 1
            cur.execute(
                "DELETE FROM cookies WHERE host_key = ? AND name = ? AND path = ?",
                (domain, name, path),
            )
            cur.execute(
                """
                INSERT INTO cookies (
                    creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
                    path, expires_utc, is_secure, is_httponly, last_access_utc,
                    has_expires, is_persistent, priority, samesite,
                    source_scheme, source_port, last_update_utc, source_type, has_cross_site_ancestor
                ) VALUES (?, ?, '', ?, ?, X'', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, -1, ?, 0, 0)
                """,
                (
                    now_windows_epoch,
                    domain,
                    name,
                    str(value),
                    path,
                    expires_utc,
                    secure,
                    httponly,
                    now_windows_epoch,
                    has_expires,
                    is_persistent,
                    samesite,
                    source_scheme,
                    now_windows_epoch,
                ),
            )
            count += 1

        conn.commit()
        return count
    finally:
        conn.close()


def export_cookies(db_path):
    if not os.path.exists(db_path):
        return []
    conn = sqlite3.connect(db_path)
    try:
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(cookies)")
        cols = {row[1] for row in cur.fetchall()}
        has_enc = "encrypted_value" in cols
        has_ss = "samesite" in cols

        select_cols = ["host_key", "name", "value", "path", "expires_utc", "is_secure", "is_httponly"]
        if has_enc:
            select_cols.append("encrypted_value")
        if has_ss:
            select_cols.append("samesite")

        cur.execute(f"SELECT {', '.join(select_cols)} FROM cookies")
        rows = cur.fetchall()
        cookies = []
        for r in rows:
            domain, name, value, path, exp_utc, secure, httponly = r[:7]
            idx = 7
            enc_val = r[idx] if has_enc else b""
            if has_enc:
                idx += 1
            samesite_num = r[idx] if has_ss else -1

            if (not value) and enc_val:
                decrypted = _decrypt_v10_linux(enc_val, domain)
                if decrypted:
                    value = decrypted

            exp_unix = (exp_utc / 1000000) - WINDOWS_EPOCH_OFFSET_SEC if exp_utc > 0 else None
            ss_map = {0: "no_restriction", 1: "lax", 2: "strict"}
            entry = {
                "domain": domain,
                "name": name,
                "value": value,
                "path": path,
                "expirationDate": exp_unix,
                "secure": bool(secure),
                "httpOnly": bool(httponly),
            }
            if samesite_num in ss_map:
                entry["sameSite"] = ss_map[samesite_num]
            cookies.append(entry)
        return cookies
    except Exception:
        return []
    finally:
        conn.close()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(json.dumps({"success": False, "error": "Usage: cookie_manager.py <import|export> <db_path> [json_data]"}))
        sys.exit(1)

    cmd = sys.argv[1]
    db_path = sys.argv[2]

    try:
        if cmd == "import":
            raw_json = sys.stdin.read()
            data = json.loads(raw_json)
            if isinstance(data, list):
                imported = import_cookies(db_path, data)
                print(json.dumps({"success": True, "count": imported}))
            else:
                print(json.dumps({"success": False, "error": "JSON must be array of cookies"}))
        elif cmd == "export":
            cookies = export_cookies(db_path)
            print(json.dumps({"success": True, "cookies": cookies}))
        else:
            print(json.dumps({"success": False, "error": f"Unknown command {cmd}"}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)
