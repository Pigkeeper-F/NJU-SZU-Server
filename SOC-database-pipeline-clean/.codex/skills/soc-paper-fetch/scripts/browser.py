"""Launch / inspect / stop the persistent Chromium the skill drives.

Usage:
    python browser.py launch     # idempotent, opens the window if not already up
    python browser.py status     # JSON status: running, url, title
    python browser.py stop       # terminate the persistent browser (rarely needed)

The browser is launched as a detached Windows process so it outlives
this script. Login cookies live in state/user-data/, so later invocations
do not need to re-authenticate.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time

from common import (
    CDP_PORT,
    CDP_URL,
    PID_FILE,
    USER_DATA_DIR,
    cdp_alive,
    connect_browser,
    ensure_dirs,
    print_json,
)


def _chromium_executable() -> str:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        path = p.chromium.executable_path
    if not path or not os.path.exists(path):
        raise RuntimeError(
            "Playwright Chromium not found. Run `python -m playwright install chromium`."
        )
    return path


def headless_requested() -> bool:
    """是否用无窗口模式。

    【2026-11-29 主人要求改回】默认**本机可见窗口**：本机检索就是要"打开 Chrome
    然后自行检索"，用户能看见、能过滑块、能登录。原来默认 headless，导致本机点
    「打开待处理页面」什么窗口都不出现（主人实测）。

    服务器上用 LITERATURE_HEADLESS=1 显式开启——那台机器没有桌面，
    headless 才是它该有的形态。
    """
    raw = (os.environ.get("LITERATURE_HEADLESS") or "").strip().lower()
    if raw in ("1", "true", "yes", "on", "headless"):
        return True
    return False


def proxy_requested() -> str:
    """Egress proxy for sites this host cannot reach directly.

    Google Scholar (and Google generally) is unreachable from a mainland China
    server: connections die in ~50ms. Set LITERATURE_PROXY to an
    ``http://host:port`` / ``socks5://host:port`` URL so Chromium can go out
    through it. Empty means direct connection, which is the historical
    behaviour and still correct on a machine that can reach everything.

    【2026-11-30】本机用户开了 Clash 之类代理时，Chromium **不会自动继承系统
    代理**（我们是用命令行直接起的浏览器，不走 shell 的代理设置）。结果是：
    curl 能上 Google，抓取却连不上。所以没有显式 LITERATURE_PROXY 时，
    自动读系统代理（Windows 注册表 → 常见本地端口）。
    """
    explicit = (os.environ.get("LITERATURE_PROXY") or "").strip()
    if explicit:
        return explicit

    if os.name == "nt":
        try:
            import winreg
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                 r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            try:
                enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
                if enabled:
                    server, _ = winreg.QueryValueEx(key, "ProxyServer")
                    for piece in str(server or "").split(";"):
                        candidate = piece.split("=", 1)[-1].strip()
                        if candidate:
                            return candidate if "://" in candidate else "http://" + candidate
            finally:
                winreg.CloseKey(key)
        except Exception:
            pass

    import socket
    for port in (7890, 7891, 7897, 10809, 10808, 1080, 20171):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.4):
                return f"http://127.0.0.1:{port}"
        except OSError:
            continue
    return ""


def launch() -> dict:
    ensure_dirs()
    if cdp_alive():
        return {
            "status": "already_running",
            "cdp_url": CDP_URL,
            "message": "CDP port already listening; reusing existing browser.",
        }

    exe = _chromium_executable()
    headless = headless_requested()
    args = [
        exe,
        f"--remote-debugging-port={CDP_PORT}",
        f"--user-data-dir={USER_DATA_DIR}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        # Harmless flags to make the profile feel normal
        "--disable-background-networking",
        "--disable-features=ChromeWhatsNewUI,Translate",
    ]
    proxies = proxy_requested()
    if proxies:
        # Apply to every scheme: the adapters hop between https (Scholar/CNKI)
        # and plain http (some publishers), and a partial mapping silently
        # leaves the blocked ones direct.
        args.append(f"--proxy-server={proxies}")
    if headless:
        # New headless keeps the full renderer + download pipeline, so the
        # adapters behave the same while no window is shown at all.
        # Sites key on the "HeadlessChrome" token in the default UA, so present
        # the same UA/locale a normal desktop Chrome would send.
        args += [
            "--headless=new",
            "--window-size=1600,1000",
            "--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36",
            "--lang=zh-CN",
            "--accept-lang=zh-CN,zh;q=0.9,en;q=0.8",
        ]
    else:
        args.append("--start-maximized")

    creationflags = 0
    if sys.platform == "win32":
        creationflags = (
            subprocess.DETACHED_PROCESS  # type: ignore[attr-defined]
            | subprocess.CREATE_NEW_PROCESS_GROUP
        )

    proc = subprocess.Popen(
        args,
        creationflags=creationflags,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
    )
    PID_FILE.write_text(str(proc.pid), encoding="utf-8")

    # Wait up to ~15s for the CDP port to accept connections.
    deadline = time.time() + 15
    while time.time() < deadline:
        if cdp_alive():
            return {
                "status": "launched",
                "pid": proc.pid,
                "cdp_url": CDP_URL,
                "user_data_dir": str(USER_DATA_DIR),
                "headless": headless,
                "message": (
                    "Chromium 已以后台模式（无窗口）启动；登录态沿用 profile 中已有的会话。"
                    "需要人工登录或过滑块时，设 LITERATURE_HEADLESS=0 重启可见窗口再操作。"
                    if headless else
                    "Chromium 已启动。请在这个浏览器窗口里手动登录"
                    "（Google Scholar / Google / 校园 VPN / 出版商站点等），"
                    "登录完成后回来继续。"
                ),
            }
        time.sleep(0.5)

    return {
        "status": "launch_timeout",
        "pid": proc.pid,
        "message": "Chromium was spawned but the CDP port never came up within 15s.",
    }


def status() -> dict:
    if not cdp_alive():
        return {"status": "down", "cdp_url": CDP_URL}
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            _, context = connect_browser(p)
            pages_info = []
            for page in context.pages[:10]:
                try:
                    pages_info.append({"url": page.url, "title": page.title()})
                except Exception as exc:
                    pages_info.append({"url": page.url, "title": f"<err:{exc}>"})
            return {
                "status": "up",
                "cdp_url": CDP_URL,
                "pages": pages_info,
            }
    except Exception as exc:
        return {"status": "error", "error": str(exc)}


def stop() -> dict:
    if not PID_FILE.exists():
        return {"status": "not_tracked", "message": "No browser.pid file — nothing to stop."}
    try:
        pid = int(PID_FILE.read_text(encoding="utf-8").strip())
    except ValueError:
        pid = -1
    killed = False
    if pid > 0:
        if sys.platform == "win32":
            rc = subprocess.call(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            killed = rc == 0
        else:
            try:
                os.kill(pid, 15)
                killed = True
            except ProcessLookupError:
                killed = False
    PID_FILE.unlink(missing_ok=True)
    return {"status": "stopped" if killed else "not_running", "pid": pid}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["launch", "status", "stop"])
    args = parser.parse_args()
    if args.command == "launch":
        print_json(launch())
    elif args.command == "status":
        print_json(status())
    elif args.command == "stop":
        print_json(stop())


if __name__ == "__main__":
    main()
