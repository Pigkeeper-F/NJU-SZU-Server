'use strict';

// 远程浏览器操作桥的 Node 侧（2026-11-29）。
//
// 为什么需要：服务器上的检索浏览器是 headless 的，用户点了「打开待处理页面」
// 之后什么都看不到 —— 页面确实在等人工过滑块/登录，但没有窗口可以显示。
// 装 VNC 客户端对普通用户门槛太高，所以改成"把浏览器画面传进网页、把鼠标动作
// 转发回去"，用同一个会话完成验证，零客户端。
//
// 协议：一行 JSON 一次请求/响应，见 tools/literature_browser_bridge.py。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_SHOT_BYTES = 4 * 1024 * 1024;   // 单帧上限，防止把内存吃满
const IDLE_KILL_MS = 10 * 60 * 1000;      // 闲置 10 分钟自动退出，不留常驻进程

/**
 * 把底层异常翻成人能照着做的提示。
 * 原始错误（ECONNREFUSED + CDP 调用日志）直接给前端只会让人更困惑。
 */
function friendly(error) {
  const text = String((error && error.message) || error || '');
  if (/ECONNREFUSED|connect_over_cdp|Target closed|Browser closed/i.test(text)) {
    return Object.assign(new Error(
      '检索浏览器没有在运行。请先在服务器上启动它（点「打开待处理页面」会尝试拉起），再重试。'
    ), { code: 'BROWSER_DOWN' });
  }
  if (/Timeout|超时/i.test(text)) {
    return Object.assign(new Error('浏览器响应超时，可点「刷新画面」重试。'), { code: 'BROWSER_TIMEOUT' });
  }
  return error;
}

class BrowserBridge {
  constructor(root, options = {}) {
    this.root = root;
    this.child = null;
    this.pending = [];
    this.buffer = '';
    this.seq = 0;
    this.lastUsed = 0;
    this.idleTimer = null;
    this.pythonOf = options.pythonOf || (() => process.env.PYTHON
      || (process.platform === 'win32' ? 'python' : 'python3'));
  }

  resolvePython() {
    const candidates = [
      process.env.WORKBENCH_PYTHON,
      path.join(this.root, '.venv', 'Scripts', 'python.exe'),
      path.join(this.root, '.venv', 'bin', 'python'),
      this.pythonOf()
    ].filter(Boolean);
    for (const candidate of candidates) {
      try {
        if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
        return candidate;
      } catch (_) { /* 继续下一个 */ }
    }
    return 'python3';
  }

  ensure() {
    if (this.child && !this.child.killed) {
      this.touch();
      return this.child;
    }
    const script = path.join(this.root, 'tools', 'literature_browser_bridge.py');
    const child = spawn(this.resolvePython(), ['-u', script], {
      cwd: this.root,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    // 注意：不要动 child.stdout._readableState.highWaterMark。实测那会让 Node
    // 的流进入半阻塞状态，整个进程安静挂死（curl 也拿不到响应）。
    // 管道容量问题交给 Python 侧 _emit() 的重试逻辑解决即可。
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    // stderr 只记摘要：页面内容、URL 带 token 的情况很多，不落盘
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) console.warn('[browser-bridge]', text.slice(0, 200));
    });
    child.on('exit', (code, signal) => {
      this.child = null;
      const waiting = this.pending.splice(0);
      for (const item of waiting) {
        item.reject(new Error(signal
          ? `浏览器桥被信号 ${signal} 终止（多半是上一帧超时被杀）`
          : `浏览器桥已退出（code=${code}）`));
      }
    });
    child.on('error', (error) => {
      this.child = null;
      const waiting = this.pending.splice(0);
      for (const item of waiting) item.reject(error);
    });
    this.child = child;
    this.touch();
    return child;
  }

  touch() {
    this.lastUsed = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pending.length) this.close();
    }, IDLE_KILL_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const item = this.pending.shift();
      if (!item) {
        // 没有等待者却收到响应：说明有响应被重复消费或次序错乱。
        // 记下来但不抛错（否则会打断后续帧）。
        console.warn('[browser-bridge] 收到无主的响应，已丢弃，长度=' + line.length);
        continue;
      }
      let parsed;
      try { parsed = JSON.parse(line); } catch (error) {
        item.reject(new Error('浏览器桥返回了无法解析的内容：' + error.message));
        continue;
      }
      if (parsed && parsed.ok === true) item.resolve(parsed);
      else item.reject(new Error((parsed && parsed.error) || '浏览器桥返回失败'));
    }
  }

  send(payload, timeoutMs = 12000) {
    const child = this.ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.pending.findIndex((x) => x.id === id);
        if (at >= 0) this.pending.splice(at, 1);
        // 【稳定性 · 2026-11-29】超时只丢弃这一个请求，不杀进程。
        // 杀进程要重新连 CDP（400ms+），而高频取帧时偶发慢一帧是正常的。
        // 只有连续多次超时（说明真的卡死）才由 onStuck 决定重建。
        this.consecutiveTimeouts = (this.consecutiveTimeouts || 0) + 1;
        if (this.consecutiveTimeouts >= 4) {
          // 连续四次都超时才认定卡死：重建进程比继续排队划算。
          this.consecutiveTimeouts = 0;
          this.killChild();
        }
        reject(new Error('浏览器操作超时'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.push({
        id,
        resolve: (value) => { clearTimeout(timer); this.consecutiveTimeouts = 0; resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      // 【稳定性 · 2026-11-29】用回调形式写，不要把 write 的返回值当"成功"。
      // 管道满时 write 返回 false 并缓存后续数据，这本身没问题；但如果在 'drain'
      // 之前同步抛错就会让整个 Node 进程安静挂死（实测 curl 拿不到任何响应）。
      try {
        child.stdin.write(JSON.stringify({ id, ...payload }) + '\n', (error) => {
          if (!error) return;
          const at = this.pending.findIndex((x) => x.id === id);
          if (at >= 0) this.pending.splice(at, 1);
          clearTimeout(timer);
          reject(error);
        });
      } catch (error) {
        const at = this.pending.findIndex((x) => x.id === id);
        if (at >= 0) this.pending.splice(at, 1);
        clearTimeout(timer);
        this.killChild();
        reject(error);
      }
    });
  }

  killChild() {
    const child = this.child;
    this.child = null;
    this._cdpDirty = true;
    if (!child) return;
    try { child.kill('SIGKILL'); } catch (_) { /* 忽略 */ }
  }

  async targets() { return this.send({ op: 'targets' }, 12000).catch((e) => { throw friendly(e); }); }
  async attach(index) { return this.send({ op: 'attach', index }, 12000).catch((e) => { throw friendly(e); }); }
  async shot(quality = 60, maxWidth = 1280) {
    // 5 秒够拍三四十帧了；再久说明浏览器真的卡住，快速失败让前端重试，
    // 不要占着队列把后面所有帧都堵死（实测 25 秒超时会让面板彻底卡住）。
    const result = await this.send({ op: 'shot', quality, maxWidth }, 5000).catch((e) => { throw friendly(e); });
    if (typeof result.image !== 'string' || result.image.length * 0.75 > MAX_SHOT_BYTES) {
      throw new Error('截图过大，已拒绝');
    }
    return result;
  }
  async act(payload, timeoutMs = 8000) {
    return this.send(payload, timeoutMs).catch((e) => { throw friendly(e); });
  }
  async close() {
    if (!this.child) return;
    try { this.child.stdin.write(JSON.stringify({ op: 'close' }) + '\n'); } catch (_) { /* 忽略 */ }
    const child = this.child;
    this.child = null;
    setTimeout(() => { try { child.kill(); } catch (_) { /* 忽略 */ } }, 500).unref?.();
  }
}

module.exports = { BrowserBridge };
