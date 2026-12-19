# -*- coding: utf-8 -*-
r"""Tela Studio launcher & lightweight update supervisor.

Compatible with embedded Python `._pth` isolated mode (ComfyUI portable packages ship
`python_embeded\python.exe` alongside `python3xx._pth`, where CWD and `PYTHONPATH` are
ignored). This launcher explicitly prepends the Tela Studio root directory to `sys.path`,
switches CWD to root, and supervises `studio.app` so exit code 42 cleanly applies a
verified staged update (or rollback) and restarts on the exact same local port.
"""

from __future__ import annotations

import os
from pathlib import Path
import socket
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
UPDATE_RESTART_EXIT_CODE = 42


def _ensure_utf8_stdio() -> None:
    os.environ["PYTHONUTF8"] = "1"
    os.environ["PYTHONIOENCODING"] = "utf-8"
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _ensure_root_path() -> None:
    _ensure_utf8_stdio()
    if ROOT not in sys.path:
        sys.path.insert(0, ROOT)
    try:
        os.chdir(ROOT)
    except OSError:
        pass
    parts = [p for p in os.environ.get("PYTHONPATH", "").split(os.pathsep) if p]
    if ROOT not in parts:
        os.environ["PYTHONPATH"] = os.pathsep.join([ROOT] + parts)


def _pick_free_port(preferred: int = 17860) -> int:
    for port in range(preferred, preferred + 30):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", port))
                return port
        except OSError:
            continue
    return preferred


# Local: opening the launcher again while Tela WebUI is already running (say, the browser window was closed by
# mistake) reconnects to that instance and its queue instead of starting an empty second one on the next port.
# Pass --new-instance, or set TELA_PORT, to really run another one. Idea from upstream Studio v0.5.6 (#87); our code.
def _same_folder(a: str, b: str) -> bool:
    try:
        return os.path.normcase(os.path.realpath(a.rstrip("\\/"))) == os.path.normcase(os.path.realpath(b.rstrip("\\/")))
    except (OSError, ValueError):
        return False


def _find_running_instance(first: int = 17860, count: int = 30) -> int | None:
    import json
    import urllib.request

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    root = os.environ.get("TELA_ROOT_DIR") or ROOT
    for port in range(first, first + count):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.3)
            if s.connect_ex(("127.0.0.1", port)) != 0:
                continue
        try:
            with opener.open(f"http://127.0.0.1:{port}/api/instance", timeout=2) as resp:
                info = json.loads(resp.read(65536).decode("utf-8", "replace"))
        except Exception:
            continue
        if isinstance(info, dict) and info.get("app") == "tela-webui" and _same_folder(str(info.get("root") or ""), root):
            return port
    return None


def _open_window(url: str) -> None:
    if os.name == "nt":
        for b in (
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / r"Microsoft\Edge\Application\msedge.exe",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / r"Microsoft\Edge\Application\msedge.exe",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / r"Google\Chrome\Application\chrome.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / r"Google\Chrome\Application\chrome.exe",
        ):
            if b.is_file():
                try:
                    subprocess.Popen([str(b), f"--app={url}", "--window-size=1400,920"])
                    return
                except OSError:
                    pass
    import webbrowser

    webbrowser.open(url)


def _run_worker() -> None:
    _ensure_root_path()
    from studio.app import main as _studio_main

    _studio_main()


def _apply_staged_update() -> int:
    updater_py = Path(ROOT) / "studio" / "updater.py"
    if not updater_py.is_file():
        return 1
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    cmd = [sys.executable, str(updater_py), "--apply", "--root", ROOT]
    proc = subprocess.run(cmd, cwd=ROOT, env=env)
    return int(proc.returncode)


def _run_supervisor(extra_args: list[str]) -> int:
    _ensure_root_path()
    env = os.environ.copy()
    env["TELA_SUPERVISED"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    new_instance = "--new-instance" in extra_args
    extra_args = [a for a in extra_args if a != "--new-instance"]
    if not env.get("TELA_PORT"):
        live = None if new_instance else _find_running_instance()
        if live is not None:
            url = f"http://127.0.0.1:{live}"
            print(f"[Tela WebUI] Already running at {url}, reconnecting (use --new-instance to start another one).")
            print(f"[Tela WebUI] 已经在运行：{url}，直接打开它（要再开一个请加 --new-instance）。")
            if env.get("TELA_NO_BROWSER") != "1":
                _open_window(url)
            return 0
        env["TELA_PORT"] = str(_pick_free_port(17860))

    restart_timestamps: list[float] = []
    first_launch = True

    while True:
        child_env = env.copy()
        if not first_launch:
            child_env["TELA_NO_BROWSER"] = "1"
        cmd = [sys.executable, os.path.abspath(__file__), "--worker", *extra_args]
        try:
            proc = subprocess.run(cmd, cwd=ROOT, env=child_env)
            rc = int(proc.returncode)
        except KeyboardInterrupt:
            return 0

        if rc == UPDATE_RESTART_EXIT_CODE:
            now = time.monotonic()
            restart_timestamps = [t for t in restart_timestamps if now - t < 60.0]
            restart_timestamps.append(now)
            if len(restart_timestamps) > 3:
                print("[Tela WebUI] Too many update restarts within 60s; aborting supervisor loop.", file=sys.stderr)
                return 1
            print("\n[Tela WebUI] Applying verified update and restarting service...")
            _apply_staged_update()
            first_launch = False
            time.sleep(0.4)
            continue

        return rc


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--worker" in args:
        _run_worker()
        return 0
    return _run_supervisor(args)


if __name__ == "__main__":
    sys.exit(main())
