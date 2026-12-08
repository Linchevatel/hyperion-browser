#!/usr/bin/env python3
"""
Cookie Warm-Up Robot for Hyperion Browser
Navigates given Chromium profile through specified URLs in headless/silent mode
to naturally collect first-party cookies, cache, and history.
"""
import sys
import os
import time
import signal
import subprocess
import threading
import json
from urllib.parse import urlsplit

DEFAULT_WARMUP_URLS = [
    "https://www.wikipedia.org",
    "https://www.bbc.com",
    "https://news.ycombinator.com",
    "https://www.cnn.com",
    "https://www.reuters.com",
    "https://www.amazon.com",
    "https://www.reddit.com"
]

def is_valid_http_url(raw_url):
    if not isinstance(raw_url, str):
        return False
    u = raw_url.strip()
    if not u or u.startswith("-"):
        return False
    try:
        parsed = urlsplit(u)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False

def build_warmup_args(chrome_bin, profile_dir, proxy=None, extra_args=None):
    args = [
        chrome_bin,
        f"--user-data-dir={profile_dir}",
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--password-store=basic"
    ]

    seen_flags = {
        "--user-data-dir",
        "--headless",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--password-store",
    }

    if extra_args:
        for arg in extra_args:
            if not isinstance(arg, str) or not arg:
                continue
            flag_name = arg.split("=", 1)[0]
            if flag_name in seen_flags:
                continue
            if flag_name == "--proxy-server" and proxy:
                # Prefer explicit proxy arg if provided
                continue
            args.append(arg)
            seen_flags.add(flag_name)

    if proxy and "--proxy-server" not in seen_flags:
        args.append(f"--proxy-server={proxy}")

    return args

def _signal_chrome_gracefully(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name != "nt" and hasattr(signal, "SIGINT"):
            proc.send_signal(signal.SIGINT)
        else:
            proc.terminate()
    except Exception:
        pass

def warmup_profile(chrome_bin, profile_dir, urls, proxy=None, extra_args=None, stop_event=None, install_signal_handlers=True):
    if not urls:
        urls = DEFAULT_WARMUP_URLS

    valid_urls = [u.strip() for u in urls if is_valid_http_url(u)]
    if not valid_urls:
        return 0

    os.makedirs(profile_dir, exist_ok=True)
    args = build_warmup_args(chrome_bin, profile_dir, proxy, extra_args)

    if stop_event is None:
        stop_event = threading.Event()
    active_proc_ref = [None]

    prev_sigterm = None
    prev_sigint = None
    if install_signal_handlers and threading.current_thread() is threading.main_thread():
        def _handle_shutdown(signum, frame):
            stop_event.set()
            _signal_chrome_gracefully(active_proc_ref[0])

        try:
            prev_sigterm = signal.getsignal(signal.SIGTERM)
            signal.signal(signal.SIGTERM, _handle_shutdown)
        except Exception:
            prev_sigterm = None
        try:
            prev_sigint = signal.getsignal(signal.SIGINT)
            signal.signal(signal.SIGINT, _handle_shutdown)
        except Exception:
            prev_sigint = None

    visited = 0
    total = len(valid_urls)

    try:
        for i, url in enumerate(valid_urls, 1):
            if stop_event.is_set():
                break
            proc = None
            try:
                print(json.dumps({"type": "progress", "index": i, "total": total, "url": url}), flush=True)
                cmd = args + ["--", url]
                popen_kwargs = {
                    "stdout": subprocess.DEVNULL,
                    "stderr": subprocess.DEVNULL,
                }
                if os.name != "nt":
                    popen_kwargs["start_new_session"] = True
                proc = subprocess.Popen(cmd, **popen_kwargs)
                active_proc_ref[0] = proc

                # Give page time to load and set cookies, or wake immediately on shutdown signal
                if stop_event.is_set():
                    _signal_chrome_gracefully(proc)
                else:
                    interrupted = stop_event.wait(3)
                    if not interrupted:
                        _signal_chrome_gracefully(proc)
                try:
                    proc.wait(timeout=4)
                except Exception:
                    proc.kill()
                    try:
                        proc.wait(timeout=2)
                    except Exception:
                        pass

                if stop_event.is_set():
                    break
                visited += 1
            except Exception as e:
                print(json.dumps({"type": "warning", "url": url, "error": str(e)}), file=sys.stderr, flush=True)
                if proc is not None and proc.poll() is None:
                    try:
                        proc.kill()
                    except Exception:
                        pass
            finally:
                active_proc_ref[0] = None
    finally:
        if install_signal_handlers and threading.current_thread() is threading.main_thread():
            if prev_sigterm is not None:
                try:
                    signal.signal(signal.SIGTERM, prev_sigterm)
                except Exception:
                    pass
            if prev_sigint is not None:
                try:
                    signal.signal(signal.SIGINT, prev_sigint)
                except Exception:
                    pass

    return visited

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print('{"success": false, "error": "Usage: warmup_robot.py <chrome_bin> <profile_dir> [proxy]"}')
        sys.exit(1)

    chrome_bin = sys.argv[1]
    profile_dir = sys.argv[2]
    proxy = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "none" else None

    extra_args = None
    raw_extra = os.environ.get("HYPERION_WARMUP_ARGS_JSON", "").strip()
    if raw_extra:
        try:
            parsed = json.loads(raw_extra)
            if isinstance(parsed, list):
                extra_args = parsed
        except Exception:
            extra_args = None

    # URLs from stdin or default
    urls = []
    if not sys.stdin.isatty():
        raw = sys.stdin.read().strip()
        if raw:
            raw = raw.replace('\r', '').replace('\\r', '').replace('\\n', '\n')
            urls = [line.strip() for line in raw.split("\n") if line.strip()]

    if not urls:
        urls = DEFAULT_WARMUP_URLS

    count = warmup_profile(chrome_bin, profile_dir, urls, proxy, extra_args)
    print(json.dumps({"success": True, "visited": count, "total": len(urls)}), flush=True)
