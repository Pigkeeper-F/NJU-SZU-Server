"""远程浏览器操作桥（JSON lines over stdio）。

用途：服务器上的检索浏览器是 headless 的，用户在网页里看不到、也没法过滑块/
机构登录。这个进程提供一个最小协议，让 Node 侧把浏览器画面取出来给前端显示，
并把用户的鼠标/键盘动作转发回去 —— 不需要装 VNC 客户端。

请求（每行一个 JSON）：
    {"op": "targets"}                       列出可操作的标签页
    {"op": "attach", "index": 0}            选定标签页
    {"op": "shot", "quality": 70}           截图，返回 base64（jpeg）
    {"op": "click", "x": 100, "y": 200}     左键单击
    {"op": "move", "x": 100, "y": 200}      移动
    {"op": "down", "x": .., "y": ..}        按下
    {"op": "up",   "x": .., "y": ..}        抬起
    {"op": "drag", "x1":.., "y1":.., "x2":.., "y2":.., "steps": 30}
                                            拟人拖动（滑块用）
    {"op": "type", "text": "..."}           键盘输入
    {"op": "key", "key": "Enter"}           按键
    {"op": "url", "url": "https://..."}     限定白名单内导航
    {"op": "close"}                         退出

响应：
    {"ok": true, ...} / {"ok": false, "error": "..."}

设计底线：
· 只连本机已存在的浏览器（CDP），不新建上下文、不读凭据。
· 导航只允许注册表里的官方站点（SOURCES 的域名），拒绝任意 URL。
· 截图不落盘（直接 base64 回传），避免把机构页面内容留在磁盘上。
"""
from __future__ import annotations

import base64
import io
import json
import os
import random
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

TOOLS = Path(__file__).resolve().parent
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

import literature_sources as _sources

CDP_URL = os.environ.get("LITERATURE_CDP_URL") or "http://127.0.0.1:9222"

# 允许导航的域名：只认注册表里各来源 probeUrl 的主机，外加它们的常见子域。
def _allowed_hosts():
    hosts = set()
    for key in _sources.all_keys():
        url = (_sources.get_source(key) or {}).get("probeUrl")
        if not isinstance(url, str) or not url:
            continue
        host = urlsplit(url).hostname or ""
        if not host:
            continue
        hosts.add(host)
        parts = host.split(".")
        # 只放宽到"注册域"，且拒绝公共后缀本身。
        # 例：kns.cnki.net → cnki.net ✓；g.wanfangdata.com.cn → wanfangdata.com.cn ✓
        # 绝不能退化成 com.cn / com / net —— 那等于放行整个 TLD。
        if len(parts) >= 3:
            hosts.add(".".join(parts[-2:]))
            # 形如 xxx.com.cn 的三段式：取最后三段才是注册域
            if parts[-1] == "cn" and parts[-2] in {"com", "net", "org", "gov", "edu", "ac"}:
                hosts.add(".".join(parts[-3:]))
                hosts.discard(".".join(parts[-2:]))
    return hosts


ALLOWED_HOSTS = _allowed_hosts()


def _url_allowed(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in ("https", "http"):
        return False
    host = (parsed.hostname or "").lower()
    if not host or parsed.username or parsed.password:
        return False
    for allowed in ALLOWED_HOSTS:
        if host == allowed or host.endswith("." + allowed):
            return True
    return False


class Bridge:
    def __init__(self):
        self.playwright = None
        self.browser = None
        self.page = None
        self.contexts = None
        self._connected = False

    def connect(self):
        # 【2026-11-29】守卫必须用"已连上"标志，不能看 self.page。
        # 原来写的是 `if self.page is not None: return`，但 connect() 本身不设 page，
        # 于是每个操作都重新 sync_playwright().__enter__() 一次 —— 第二次进入时
        # 上一个 context manager 的 loop 还在，于是报
        # "using Playwright Sync API inside the asyncio loop"。
        # 这个报错会让人以为是环境问题，其实是重复连接。
        if self._connected:
            return
        from playwright.sync_api import sync_playwright
        self._ctx = sync_playwright()
        self.playwright = self._ctx.__enter__()
        self.browser = self.playwright.chromium.connect_over_cdp(CDP_URL, timeout=15000)
        contexts = self.browser.contexts
        if not contexts:
            raise RuntimeError("浏览器没有可用的上下文")
        self.contexts = contexts
        self._connected = True

    def shutdown(self):
        """退出前断开 CDP。不关浏览器本身（它由别的进程持有）。"""
        try:
            if self.browser is not None:
                self.browser.close()
        except Exception:
            pass
        try:
            if getattr(self, "_ctx", None) is not None:
                self._ctx.__exit__(None, None, None)
        except Exception:
            pass

    def pages(self):
        self.connect()
        out = []
        for ctx in self.contexts:
            for pg in ctx.pages:
                try:
                    out.append(pg)
                except Exception:
                    continue
        return out

    def ensure_page(self, index=None):
        if self.page is not None and not self.page.is_closed():
            return self.page
        pages = self.pages()
        if not pages:
            raise RuntimeError("没有可操作的标签页")
        # 优先挑正在等人工处理的验证页
        picked = None
        if isinstance(index, int) and 0 <= index < len(pages):
            picked = pages[index]
        else:
            for pg in pages:
                if "verify" in (pg.url or "") or "安全验证" in (pg.title() or ""):
                    picked = pg
                    break
            if picked is None:
                picked = pages[0]
        self.page = picked
        return picked

    # ---- 动作 -------------------------------------------------------

    def op_targets(self, req):
        self.connect()
        out = []
        for i, pg in enumerate(self.pages()):
            try:
                out.append({"index": i, "url": (pg.url or "")[:200], "title": (pg.title() or "")[:100]})
            except Exception:
                out.append({"index": i, "url": "", "title": ""})
        return {"targets": out}

    def op_attach(self, req):
        self.page = None
        pg = self.ensure_page(req.get("index"))
        return {"attached": True, "url": (pg.url or "")[:200], "title": (pg.title() or "")[:100]}

    def op_shot(self, req):
        pg = self.ensure_page()
        quality = int(req.get("quality") or 70)
        quality = max(30, min(quality, 90))
        raw = pg.screenshot(type="jpeg", quality=quality, timeout=20000)
        return {"image": base64.b64encode(raw).decode("ascii"),
                "bytes": len(raw), "url": (pg.url or "")[:300]}

    def op_move(self, req):
        pg = self.ensure_page()
        pg.mouse.move(float(req["x"]), float(req["y"]))
        return {"moved": True}

    def op_click(self, req):
        pg = self.ensure_page()
        pg.mouse.click(float(req["x"]), float(req["y"]))
        return {"clicked": True}

    def op_down(self, req):
        pg = self.ensure_page()
        pg.mouse.move(float(req["x"]), float(req["y"]))
        pg.mouse.down()
        return {"down": True}

    def op_up(self, req):
        pg = self.ensure_page()
        pg.mouse.up()
        return {"up": True}

    def op_drag(self, req):
        """拟人拖动：先快后慢 + 轻微纵向抖动。

        真实人手不是匀速直线，匀速会被风控识别。这里按距离分段变速率，
        并给 y 加 ±1px 的抖动（滑块轨道通常容忍这个范围）。
        """
        pg = self.ensure_page()
        x1, y1 = float(req["x1"]), float(req["y1"])
        x2, y2 = float(req["x2"]), float(req["y2"])
        steps = max(8, min(int(req.get("steps") or 30), 120))
        pg.mouse.move(x1, y1)
        pg.mouse.down()
        distance = x2 - x1
        for i in range(1, steps + 1):
            # 缓入缓出：前半程加速，后半程减速
            t = i / steps
            eased = t * t * (3 - 2 * t)
            x = x1 + distance * eased
            y = y1 + (y2 - y1) * eased + random.uniform(-1.0, 1.0)
            pg.mouse.move(x, y)
        pg.mouse.move(x2, y2)
        pg.mouse.up()
        return {"dragged": True, "distance": round(distance, 1), "steps": steps}

    def op_type(self, req):
        pg = self.ensure_page()
        text = str(req.get("text") or "")
        if len(text) > 2000:
            raise ValueError("输入过长")
        pg.keyboard.type(text, delay=random.randint(25, 60))
        return {"typed": len(text)}

    def op_key(self, req):
        pg = self.ensure_page()
        pg.keyboard.press(str(req.get("key") or "Enter"))
        return {"pressed": True}

    def op_url(self, req):
        url = str(req.get("url") or "")
        if not _url_allowed(url):
            raise ValueError("只允许打开注册表内的官方站点")
        pg = self.ensure_page()
        pg.goto(url, wait_until="domcontentloaded", timeout=45000)
        return {"navigated": True, "url": (pg.url or "")[:300]}

    # ---- 主循环 -----------------------------------------------------

    def dispatch(self, req):
        op = req.get("op")
        handler = getattr(self, "op_" + str(op), None)
        if handler is None:
            raise ValueError(f"未知操作：{op}")
        return handler(req)


def main():
    bridge = Bridge()
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            out.write(json.dumps({"ok": False, "error": "请求不是合法 JSON"}) + "\n")
            out.flush()
            continue
        if req.get("op") == "close":
            out.write(json.dumps({"ok": True, "closed": True}) + "\n")
            out.flush()
            return 0
        try:
            result = bridge.dispatch(req)
            payload = {"ok": True, **(result or {})}
        except Exception as error:  # 不暴露页面内容与凭据，只回错误类型与摘要
            payload = {"ok": False, "error": f"{type(error).__name__}: {str(error)[:300]}"}
        out.write(json.dumps(payload, ensure_ascii=False) + "\n")
        out.flush()
    bridge.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
