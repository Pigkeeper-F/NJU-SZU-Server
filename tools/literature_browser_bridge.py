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
        self._cdp = None          # 复用的 CDP 会话（每帧新建要几百毫秒）
        self._cdp_key = None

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
        # 超时压到 8 秒：浏览器被上一个操作卡住时，宁可快速失败让前端重试，
        # 也不要让整条请求挂 30 秒（实测挂住后所有后续请求都排队）。
        self.browser = self.playwright.chromium.connect_over_cdp(CDP_URL, timeout=8000)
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

        def usable(pg):
            """chrome:// 之类内部页面拍不了截图（CDP 会卡住不返回），必须排除。
            实测：attach 到 chrome://new-tab-page/ 后 shot 永远超时。"""
            url = (pg.url or "").lower()
            return url.startswith("http://") or url.startswith("https://")

        candidates = [pg for pg in pages if usable(pg)] or pages
        picked = None
        # 【稳定性 · 2026-11-29】优先按 URL 特征挑，不要依赖 index。
        # 标签页顺序会随用户或站点行为变化（实测从 [newtab, cnki] 变成 [cnki, newtab]），
        # 前端记住的 index 会 attach 到错误页面，表现为"截图大小忽大忽小、时好时坏"。
        if isinstance(index, int) and 0 <= index < len(pages):
            picked = pages[index]
            if not usable(picked):
                picked = None          # 明确拒绝内部页，走下面的特征匹配
        if picked is None:
            # 先找等待人工处理的验证页，其次是任何检索站点页面
            for pg in candidates:
                url = (pg.url or "")
                if "verify" in url or "captcha" in url:
                    picked = pg
                    break
            if picked is None:
                for pg in candidates:
                    url = (pg.url or "").lower()
                    if any(host in url for host in ("kns.cnki.net", "wanfangdata", "webofscience",
                                                    "scopus.com", "scholar.google")):
                        picked = pg
                        break
            if picked is None:
                picked = candidates[0]
        self.page = picked
        return picked

    # ---- 动作 -------------------------------------------------------

    def op_targets(self, req):
        self.connect()
        out = []
        for i, pg in enumerate(self.pages()):
            try:
                url = pg.url or ""
                # 只列能截图、能操作的页面；chrome:// 之类对用户没意义
                if not (url.startswith("http://") or url.startswith("https://")):
                    continue
                out.append({"index": i, "url": url[:200], "title": (pg.title() or "")[:100]})
            except Exception:
                continue
        if not out:
            raise RuntimeError("没有可操作的网页标签。请先打开要处理的检索页面。")
        return {"targets": out}

    def op_attach(self, req):
        self.page = None
        self._cdp = None          # 换页了，旧会话绑的是旧页面
        self._cdp_key = None
        pg = self.ensure_page(req.get("index"))
        return {"attached": True, "url": (pg.url or "")[:200], "title": (pg.title() or "")[:100]}

    def op_shot(self, req):
        pg = self.ensure_page()
        quality = int(req.get("quality") or 60)
        quality = max(30, min(quality, 90))
        max_width = int(req.get("maxWidth") or 1280)
        max_width = max(480, min(max_width, 1920))

        # 【帧率优化 · 2026-11-29】不要用 pg.screenshot()：它内部会等字体加载、
        # 等渲染稳定，实测在知网这种重页面上直接 30 秒超时。原生 CDP 只做一次
        # 编码，实测 0.10s/帧（同页面同质量）。这是这个面板从 ~1fps 变流畅的关键。
        data = ""
        try:
            cdp = self._cdp_of(pg)
            # 注意：Page.captureScreenshot 的 maxWidth/maxHeight 只对一部分
            # 渲染路径生效（实测 1600 宽的页面仍返回 1600 宽）。所以尺寸在下面
            # 自己缩，不指望这个参数。
            result = cdp.send("Page.captureScreenshot", {"format": "jpeg", "quality": quality})
            data = result.get("data") or ""
        except Exception:
            self._cdp = None
            raw = pg.screenshot(type="jpeg", quality=quality, timeout=15000)
            data = base64.b64encode(raw).decode("ascii")

        # 缩小 + 重编码：单帧体积直接决定前端的解码开销。
        # 1600×857 的 59KB 帧在网页里每帧都要解一次 JPEG，实测只能跑到 0.2fps；
        # 1280 宽后降到 ~30KB，解码快一倍以上。验证码和按钮仍然清楚。
        if data and max_width < 1500:
            try:
                from PIL import Image
                raw = base64.b64decode(data)
                image = Image.open(io.BytesIO(raw))
                if image.width > max_width:
                    ratio = max_width / float(image.width)
                    image = image.resize((max_width, int(image.height * ratio)), Image.BILINEAR)
                buffer = io.BytesIO()
                image.convert("RGB").save(buffer, format="JPEG", quality=quality, optimize=False)
                data = base64.b64encode(buffer.getvalue()).decode("ascii")
            except Exception:
                pass    # 缩失败就用原图，别让整帧丢掉
        return {"image": data, "bytes": len(data) * 3 // 4, "url": (pg.url or "")[:300]}

    def _cdp_of(self, pg):
        """复用 CDP 会话：每帧新建会话本身也要几百毫秒。"""
        key = id(pg)
        if self._cdp_key != key or self._cdp is None:
            self._cdp = self.contexts[0].new_cdp_session(pg)
            self._cdp_key = key
        return self._cdp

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


def _emit(stream, payload):
    """把一行 JSON 写出去，绕过所有文本层缓冲问题。

    【帧率优化 · 2026-11-29】原来用 out.write()+flush()，高频写 76KB 的帧时
    Python 会抛 "BlockingIOError: write could not complete without blocking"
    —— 因为 sys.stdout 在管道上是非阻塞的。直接写 buffer 并循环直到写完，
    这个错误就不会再出现。
    """
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    buf = getattr(stream, "buffer", None)
    if buf is None:
        stream.write(data.decode("utf-8"))
        stream.flush()
        return
    view = memoryview(data)
    while view:
        try:
            written = buf.write(view)
            if written is None:
                written = len(view)
            view = view[written:]
        except BlockingIOError:
            time.sleep(0.01)
    buf.flush()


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
            _emit(out, {"ok": False, "error": "请求不是合法 JSON"})
            continue
        if req.get("op") == "close":
            _emit(out, {"ok": True, "closed": True})
            bridge.shutdown()
            return 0
        try:
            result = bridge.dispatch(req)
            payload = {"ok": True, **(result or {})}
        except Exception as error:  # 不暴露页面内容与凭据，只回错误类型与摘要
            payload = {"ok": False, "error": f"{type(error).__name__}: {str(error)[:300]}"}
        _emit(out, payload)
    bridge.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
