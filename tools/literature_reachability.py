"""来源可达性探测：某些库（如 Google Scholar）从境内主机根本连不上，
让 worker 空跑 60 秒只会让用户干等，还把浏览器拖到 CDP 握手超时。

判据是 TCP 能否在 2.5 秒内建连 + TLS 能否握完，不做整页请求——
只要连不上，后面一定是超时，没有别的可能。

结果按进程缓存（same host, same reachability），并允许用环境变量
LITERATURE_PROXY 声明已配代理：那时不再探测，直接把问题交给浏览器。
"""
from __future__ import annotations

import os
import socket
import ssl
from urllib.parse import urlsplit

# 探测目标以注册表为准（tools/literature-sources.json 的 probeUrl），JS/Python 共用
# 同一份真相。下面这份只是注册表读不出来时的兜底，不要在这里单独维护。
FALLBACK_PROBE_HOSTS = {
    "google-scholar": "https://scholar.google.com/",
    "cnki": "https://kns.cnki.net/",
    "wanfang": "https://g.wanfangdata.com.cn/",
    "web-of-science": "https://www.webofscience.com/",
    "scopus": "https://www.scopus.com/",
    "pubmed": "https://pubmed.ncbi.nlm.nih.gov/",
}


def _probe_hosts():
    try:
        import literature_sources as registry
        return registry.probe_urls()
    except Exception:
        return dict(FALLBACK_PROBE_HOSTS)

#: 建连超时。境内访问 Google 是立刻被拒或直接黑洞，2.5 秒足够区分。
PROBE_TIMEOUT_SECONDS = 2.5

#: 探测结果文案（前端直接显示，别再让人猜"失败"是网络还是登录）。
UNREACHABLE_MESSAGE = (
    "此来源在本机所在网络不可达（{reason}）。"
    "请在能访问该站的机器上检索此来源，或取消勾选后继续。"
)

_cache = {}


def _proxy_configured():
    return bool((os.environ.get("LITERATURE_PROXY") or "").strip())


def system_proxy():
    """本机系统代理（Clash / v2ray 之类），没有就返回空串。

    【代理感知 · 2026-11-30】主人本机开了代理能上 Google，但探测是裸 socket
    直连、不读系统代理，于是照样判"不可达"——用户看到"本机连不到 scholar"，
    可浏览器明明能开。所以探测也要走代理。
    顺序：LITERATURE_PROXY 环境变量 → Windows 注册表 → 常见本地代理端口。
    """
    explicit = (os.environ.get("LITERATURE_PROXY") or "").strip()
    if explicit:
        return explicit

    # Windows：读当前用户的 Internet Settings
    if os.name == "nt":
        try:
            import winreg
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                 r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
            try:
                enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
                if enabled:
                    server, _ = winreg.QueryValueEx(key, "ProxyServer")
                    server = str(server or "").strip()
                    if server:
                        # 形如 "127.0.0.1:7890" 或 "http=127.0.0.1:7890;https=..."
                        for piece in server.split(";"):
                            candidate = piece.split("=", 1)[-1].strip()
                            if candidate:
                                return candidate if "://" in candidate else "http://" + candidate
            finally:
                winreg.CloseKey(key)
        except Exception:
            pass

    # 兜底：常见本地代理端口，能连上就认为它在提供代理
    for port in (7890, 7891, 7897, 10809, 10808, 1080, 20171):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.4):
                return f"http://127.0.0.1:{port}"
        except OSError:
            continue
    return ""


def _probe_via_proxy(url, proxy):
    """通过 HTTP 代理做 CONNECT 隧道，判断目标站点能否建连。

    只用标准库：CONNECT 成功 + TLS 握手完成 = 可达。
    """
    parsed_url = urlsplit(proxy if "://" in proxy else "http://" + proxy)
    proxy_host = parsed_url.hostname
    proxy_port = parsed_url.port or 8080
    if not proxy_host:
        return None

    target = urlsplit(url)
    host = target.hostname
    port = target.port or (443 if target.scheme == "https" else 80)
    try:
        sock = socket.create_connection((proxy_host, proxy_port), timeout=PROBE_TIMEOUT_SECONDS)
    except OSError:
        return None   # 代理本身不在，交给直连逻辑

    try:
        connect_req = f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n"
        sock.sendall(connect_req.encode("ascii"))
        sock.settimeout(PROBE_TIMEOUT_SECONDS)
        response = b""
        while b"\r\n\r\n" not in response and len(response) < 4096:
            chunk = sock.recv(1024)
            if not chunk:
                break
            response += chunk
        first_line = response.split(b"\r\n", 1)[0].decode("latin-1", "replace")
        if " 200 " not in first_line:
            return (False, "代理拒绝连接 " + first_line.strip()[:60])
        if target.scheme == "https":
            context = ssl.create_default_context()
            with context.wrap_socket(sock, server_hostname=host):
                pass
        return (True, "")
    except socket.timeout:
        return (False, "经代理连接超时")
    except ssl.SSLError:
        return (True, "")          # TLS 层失败但隧道通了，仍让浏览器试
    except OSError as error:
        return (False, getattr(error, "strerror", None) or "经代理不可达")
    finally:
        try:
            sock.close()
        except Exception:
            pass


def reachable(source):
    """该来源的官方主机能否建连。

    返回 (ok, reason)。有代理时先走代理探测（本机能上 Google 但直连不通是常态），
    代理不通才退回直连判断。
    """
    if source in _cache:
        return _cache[source]

    url = _probe_hosts().get(source)
    if not url:
        _cache[source] = (True, "")   # 未知来源不拦，交给适配器自己报错
        return _cache[source]

    # ① 有代理就先经代理探：这才是用户实际的出口
    proxy = system_proxy()
    if proxy:
        result = _probe_via_proxy(url, proxy)
        if result is not None:
            _cache[source] = result
            return _cache[source]

    # ② 没有代理（或代理本身连不上）→ 直连判断
    parsed = urlsplit(url)
    host = parsed.hostname
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        with socket.create_connection((host, port), timeout=PROBE_TIMEOUT_SECONDS) as sock:
            if parsed.scheme == "https":
                context = ssl.create_default_context()
                with context.wrap_socket(sock, server_hostname=host):
                    pass
        _cache[source] = (True, "")
    except socket.timeout:
        _cache[source] = (False, "连接超时")
    except ssl.SSLError as error:
        # TLS 失败说明端口是通的（可能被中间设备阻断），仍让浏览器去试
        _cache[source] = (True, "")
    except OSError as error:
        _cache[source] = (False, getattr(error, "strerror", None) or "网络不可达")
    return _cache[source]


def unreachable_result(source):
    """不可达时立刻返回的结果：状态与超时一致（attention），但不让人等 60 秒。"""
    ok, reason = reachable(source)
    if ok:
        return None
    return {
        "status": "attention",
        "reason": "source_unreachable",
        "source_key": source,
        "results": [],
        "timed_out": False,
        "message": UNREACHABLE_MESSAGE.format(reason=reason),
    }


def reset_cache():
    """测试与"刚换了网络"时清掉探测结果。"""
    _cache.clear()
