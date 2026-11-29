/* =========================================================
 * 研序工作台 — 远程操作检索浏览器（js/browser-live.js）
 * ---------------------------------------------------------
 * 为什么需要它：
 *   服务器上的检索浏览器是 headless（无窗口）的。点「打开待处理页面」后，
 *   页面确实打开了（就停在知网滑块/机构登录页），但用户看不到、也够不着。
 *   装 VNC 客户端对同学门槛太高，所以这里把浏览器画面传进网页、
 *   把鼠标键盘动作转发回服务器 —— 零客户端就能过验证和登录。
 *
 * 用法：
 *   BrowserLive.open({ title, hint })
 * 面板内的操作全部经 /api/literature/browser-live 转发，不碰凭据、不落盘。
 * ========================================================= */
(function (root) {
  'use strict';

  var ENDPOINT = '/api/literature/browser-live';

  function post(body) {
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok || data.ok === false) {
          throw new Error((data && (data.error || data.message)) || ('HTTP ' + response.status));
        }
        return data;
      });
    });
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (typeof text === 'string') node.textContent = text;
    return node;
  }

  /**
   * 打开远程浏览器面板。
   * @param {object} options { title, hint }
   */
  function open(options) {
    options = options || {};
    var dlg = el('dialog', 'blive-dialog');

    var head = el('div', 'blive-head');
    head.appendChild(el('h3', 'blive-title', options.title || '远程操作检索浏览器'));
    var targetInfo = el('span', 'blive-target', '正在连接…');
    head.appendChild(targetInfo);
    var closeBtn = el('button', 'quiet-button blive-close', '关闭');
    closeBtn.type = 'button';
    head.appendChild(closeBtn);
    dlg.appendChild(head);

    if (options.hint) dlg.appendChild(el('p', 'blive-hint', options.hint));

    var stage = el('div', 'blive-stage');
    var canvas = el('img', 'blive-canvas');
    canvas.alt = '远程浏览器画面';
    canvas.draggable = false;
    stage.appendChild(canvas);
    var overlay = el('div', 'blive-overlay', '正在连接检索浏览器…');
    stage.appendChild(overlay);
    dlg.appendChild(stage);

    var bar = el('div', 'blive-bar');
    var refreshBtn = el('button', 'quiet-button', '刷新画面');
    refreshBtn.type = 'button';
    var fitNote = el('span', 'blive-fitnote', '');
    bar.appendChild(refreshBtn);
    bar.appendChild(fitNote);
    dlg.appendChild(bar);

    var status = el('div', 'blive-status');
    status.setAttribute('role', 'status');
    dlg.appendChild(status);

    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');

    var closed = false;
    var timer = null;
    var busy = false;
    var failures = 0;
    // 拖动/点击期间暂停取帧：截图和输入抢同一条 CDP 通道，实测会让滑块跟手变差。
    // 声明必须在 grab() 之前——var 提升了但值是 undefined，拦不住。
    var paused = false;
    var lastUrl = '';
    // 【帧率优化 · 2026-11-29】目标 8fps；服务端 0.1s/帧，剩下的时间留给网络。
    // 质量/尺寸对帧率影响很大：77KB 的 data URI 每帧都要走一次 JPEG 解码，
    // 实测 1600 宽只能到 0.2fps。1280 宽 + q55 约 25-55KB，解压快得多；
    // 滑块、按钮、验证码在这个分辨率下都清楚。
    var FRAME_INTERVAL_MS = 110;
    var shotQuality = 55;
    var shotWidth = 1280;
    // 服务器上浏览器的实际尺寸（像素）→ 画布上显示尺寸的换算
    var scale = 1;
    var natural = { width: 1600, height: 900 };

    function setStatus(text, tone) {
      status.textContent = text || '';
      if (tone) status.setAttribute('data-tone', tone); else status.removeAttribute('data-tone');
    }

    function close() {
      if (closed) return;
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { dlg.close(); } catch (e) { /* 忽略 */ }
      if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    }
    closeBtn.addEventListener('click', close);
    dlg.addEventListener('cancel', function (event) { event.preventDefault(); close(); });

    /** 取一帧画面。画面是 img 的 data URI，坐标换算靠 naturalWidth。 */
    function grab() {
      if (closed) return Promise.resolve();
      if (busy) return Promise.resolve();
      // 拖动/点击进行中不取帧：截图和输入抢同一条 CDP 通道，会让滑块跟手变差。
      // 入口也要拦，不只在排程处拦。
      if (paused) return Promise.resolve();
      busy = true;
      // 【帧率优化 · 2026-11-29】原来每帧后硬等 900ms，理论最高 1.1fps。
      // 服务端实测截图只要 0.1s，瓶颈全在这个等待上。现在一帧取完立刻排下一帧，
      // 由网络往返自然限速；连续失败才退避，避免把服务器打满。
      var startedAt = Date.now();
      return post({ op: 'shot', quality: shotQuality, maxWidth: shotWidth })
        .then(function (result) {
          if (closed) return;
          // 先让浏览器把新帧解码好再换上去。直接改 canvas.src 会让旧画面先消失，
          // 观感上就是"一闪一闪"；预解码后切换是原子的。
          var next = new Image();
          var dataUrl = 'data:image/jpeg;base64,' + result.image;
          next.onload = function () {
            if (closed) return;
            canvas.src = dataUrl;
            natural = { width: next.naturalWidth || natural.width, height: next.naturalHeight || natural.height };
          };
          next.src = dataUrl;
          overlay.hidden = true;
          if (result.url && result.url !== lastUrl) {
            lastUrl = result.url;
            targetInfo.textContent = shorten(result.url);
          }
          failures = 0;
          setStatus('');
        })
        .catch(function (error) {
          failures += 1;
          overlay.hidden = false;
          overlay.textContent = '连不上检索浏览器：' + error.message;
          setStatus(failures > 2 ? '自动刷新已暂停，可点「刷新画面」重试' : '画面刷新出错，正在重试…', 'error');
        })
        .then(function () {
          busy = false;
          if (closed) return;
          if (failures > 2) return;          // 连续失败就停，别刷屏
          if (paused) return;                // 正在拖动/点击，让出通道
          // 扣掉这一帧已用时间再排下一帧；失败时退避到 1s。
          var elapsed = Date.now() - startedAt;
          var wait = failures ? 1000 : Math.max(0, FRAME_INTERVAL_MS - elapsed);
          timer = setTimeout(grab, wait);
        });
    }

    function shorten(url) {
      var text = String(url || '');
      return text.length > 70 ? text.slice(0, 67) + '…' : text;
    }

    /** 画布坐标 → 服务器浏览器坐标。 */
    function toServer(event) {
      var rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      var sx = (natural.width / rect.width);
      var sy = (natural.height / rect.height);
      return {
        x: Math.round((event.clientX - rect.left) * sx),
        y: Math.round((event.clientY - rect.top) * sy)
      };
    }

    function act(payload) {
      return post(Object.assign({ op: 'act' }, payload)).catch(function (error) {
        setStatus('操作失败：' + error.message, 'error');
      });
    }

    // ---- 鼠标：点击 / 拖动（滑块要拖动，不能只有 click）
    var dragging = false;
    canvas.addEventListener('mousedown', function (event) {
      var point = toServer(event);
      if (!point) return;
      event.preventDefault();
      dragging = true;
      paused = true;
      if (timer) { clearTimeout(timer); timer = null; }
      // 不用 setPointerCapture：它要求事件确实来自 pointer 设备，
      // 某些自动化/触控板场景会抛 "No active pointer with the given id"（实测）。
      // 拖动期间靠 document 上的 mouseup 收尾，够稳。
      act({ action: 'down', x: point.x, y: point.y });
    });
    canvas.addEventListener('mousemove', function (event) {
      if (!dragging) return;
      var point = toServer(event);
      if (!point) return;
      // 拖动时只发 move，不取帧：截图会和用户输入抢同一条 CDP 通道，
      // 实测拖动中频繁截图会让滑块跟手变差。
      act({ action: 'move', x: point.x, y: point.y });
    });
    // 在 document 上收 up：用户拖出画布范围再松手时也能正确结束
    function endDrag(event) {
      if (!dragging) return;
      dragging = false;
      var point = toServer(event);
      act({ action: 'up', x: point ? point.x : 0, y: point ? point.y : 0 });
      paused = false;
      if (timer) clearTimeout(timer);
      // 松手后稍等一下再取帧：验证结果通常几百毫秒内出来
      timer = setTimeout(grab, 280);
    }
    document.addEventListener('mouseup', endDrag);
    dlg.addEventListener('close', function () {
      document.removeEventListener('mouseup', endDrag);
    });
    canvas.addEventListener('click', function (event) {
      // 拖动已经自己发了 down/up，这里只管纯点击
      if (dragging) return;
      var point = toServer(event);
      if (!point) return;
      paused = true;
      act({ action: 'click', x: point.x, y: point.y }).then(function () {
        paused = false;
        if (timer) clearTimeout(timer);
        timer = setTimeout(grab, 250);
      });
    });

    // ---- 键盘：验证码框、登录表单要能输入
    canvas.tabIndex = 0;
    canvas.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape') {
        act({ action: 'key', key: event.key }); event.preventDefault();
      } else if (event.key.length === 1) {
        act({ action: 'type', text: event.key }); event.preventDefault();
      }
    });

    refreshBtn.addEventListener('click', function () {
      if (timer) { clearTimeout(timer); timer = null; }
      grab();
    });

    // ---- 启动：先看有哪些标签页，认准验证页/检索页
    // 【稳定性 · 2026-11-29】不要按 index attach：标签页顺序会变（实测从
    // [newtab, cnki] 变成 [cnki, newtab]），记死的 index 会挂到错误页面。
    // 这里挑"最像目标页"的那个，把 index 显式传过去；服务端也有同样的兜底逻辑。
    post({ op: 'targets' })
      .then(function (result) {
        var list = (result && result.targets) || [];
        if (!list.length) throw new Error('服务器上还没有打开的标签页');
        var isTarget = function (item) {
          var text = ((item.url || '') + ' ' + (item.title || '')).toLowerCase();
          return /verify|captcha|安全验证|kns\.cnki|wanfangdata|webofscience|scopus|scholar\.google/.test(text);
        };
        var chosen = list.find(isTarget) || list[0];
        return post({ op: 'attach', index: chosen.index });
      })
      .then(function (result) {
        targetInfo.textContent = shorten(result && result.url);
        natural = naturalOf(canvas);
        return grab();
      })
      .catch(function (error) {
        overlay.hidden = false;
        overlay.textContent = '无法连接检索浏览器：' + error.message;
        setStatus('请确认服务器上的检索浏览器正在运行', 'error');
      });

    canvas.addEventListener('load', function () {
      natural = { width: canvas.naturalWidth || 1600, height: canvas.naturalHeight || 900 };
      fitNote.textContent = natural.width + '×' + natural.height;
    });

    function naturalOf() { return natural; }

    return { close: close, refresh: grab };
  }

  root.BrowserLive = { open: open };
})(typeof window !== 'undefined' ? window : this);
