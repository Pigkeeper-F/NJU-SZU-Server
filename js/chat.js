/*!
 * 流程智能体 —— 模块独立空间 + 底部输入区（T4 交付）
 * 全局对象：window.ModuleSpace = { render }
 *
 * 职责
 *  1) render()：读 Store.getState()，渲染 #module-space 内部
 *     （.module-header / .msg-list / .empty-state），并只更新 #composer-input / #btn-send 的
 *     disabled / placeholder —— 绝不重建 #composer / #composer-input / #btn-send 静态节点，
 *     以免丢焦点与半截输入。渲染末尾把 #module-space 滚到底部。
 *  2) 交互：脚本加载期只绑定一次 #btn-send click、#composer-input keydown / input。
 *     Enter（非 Shift、且非输入法合成中）发送；Shift+Enter 换行；输入框高度自适应（上限 180px）。
 *
 * 约束：零依赖；无 module / crypto.subtle / 外部 CDN；脚本在 </body> 之前，
 *      不使用 DOMContentLoaded；不调用其它模块的 render；render() 幂等、可高频调用；
 *      消息文本一律用 textContent 写入（不做 HTML 拼接）。
 *      不写 Store（无选中模块时仅在渲染层兜底取链尾模块，不改状态）。
 */
;(function (root) {
  'use strict';

  // ---------------------------------------------------------------- 文案常量
  var PLACEHOLDER_DEFAULT = '输入内容…（Enter 发送，Shift+Enter 换行）';
  var PLACEHOLDER_NO_MODULE = '请先点击上方 ＋ 添加模块';
  var PLACEHOLDER_NO_ACTIVE = '请选择一个模块';
  var EMPTY_NO_MODULE_TITLE = '还没有模块';
  var EMPTY_NO_MODULE_HINT = '点击上方 ＋ 添加第一个模块';
  var HINT_TEXT = 'AI 回复由本地服务代理；API Key 不会发送到浏览器';
  var MAX_INPUT_HEIGHT = 180; // 与 css/style.css 中 .composer-input { max-height } 保持一致

  var ROLE_CLASS = {
    user: 'msg msg-user',
    assistant: 'msg msg-assistant',
    system: 'msg msg-system'
  };

  // ---------------------------------------------------- 静态节点引用（DOM 已就绪）
  var spaceEl = document.getElementById('module-space');
  var inputEl = document.getElementById('composer-input');
  var sendEl = document.getElementById('btn-send');
  var hintEl = document.querySelector('#composer .composer-hint');
  var pendingModules = {};
  // 【安全修复 · 2026-10-13】增量渲染追踪：消息是 append-only 的（Store 没有 edit/remove
  // 单条消息的 API），同模块且状态未变时只需向 .msg-list 追加新消息，避免每次状态变更
  // 全量重建整个消息列表（数百条消息时 O(n²) 卡顿）。任何不满足条件的场景落回全量。
  var msgListState = { moduleId: null, count: -1, firstId: null, status: null, pending: false, docSig: null };
  // 【2026-11-26】记录上一次渲染结束时用户看到的滚动位置。
  // 内容条数没变的重绘（勾选检索来源、点登录按钮等）要恢复它，不能把人拽回顶部。
  var scrollMemo = { moduleId: null, count: -1, top: 0 };
  var MAX_INPUT_CHARS = (root.Store && root.Store.LIMITS && root.Store.LIMITS.MAX_MESSAGE_CHARS) || 20000; // 加载期与 Store 同步
  var MAX_DOC_CHARS = (root.Store && root.Store.LIMITS && root.Store.LIMITS.MAX_DOC_CHARS) || 20000;      // 环节文档上限，与 Store 同步

  // -------------------------------------------------------------------- 工具

  function getStore() {
    return (root && root.Store) ? root.Store : null;
  }

  /** 创建元素：className 可选，text 走 textContent（禁止 HTML 拼接） */
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
  }

  /** 空状态块：标题 + 提示 */
  function emptyState(title, hint) {
    var box = el('div', 'empty-state');
    box.appendChild(el('div', 'empty-state-title', title));
    box.appendChild(el('div', 'empty-state-hint', hint));
    return box;
  }

  function findModule(list, id) {
    if (!list || !id) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }

  /** 依赖来源文案：首模块「起点」，其余「← 上游模块名」 */
  function depLabel(list, module) {
    if (['download-data', 'clean-data', 'literature-mining'].indexOf(module.type) >= 0) return '并列准备 → 模型调整与计算';
    if (module.type === 'calculation') return '下载数据 / 数据清洗 / 文献挖掘按需汇入';
    if (!module.dependsOn) return '起点';
    var up = findModule(list, module.dependsOn);
    return up ? '← ' + up.name : '起点';
  }

  /** ISO 时间 -> HH:mm:ss（本地时区）；非法/缺失返回空串 */
  function formatTime(iso) {
    var d = new Date(iso);
    if (!d || isNaN(d.getTime())) return '';
    try {
      return d.toLocaleTimeString('zh-CN', { hour12: false });
    } catch (e) {
      return d.toTimeString().slice(0, 8);
    }
  }

  /** 输入框高度自适应：先归零再按 scrollHeight 撑开，上限 MAX_INPUT_HEIGHT */
  function autoGrow(node) {
    if (!node || !node.style) return;
    node.style.height = 'auto';
    node.style.height = Math.min(node.scrollHeight, MAX_INPUT_HEIGHT) + 'px';
  }

  /**
   * 只改静态节点属性：输入框/发送按钮的禁用态与占位文案。
   * 不动 value、不动焦点、不重建节点。
   */
  function setComposerEnabled(enabled, placeholder) {
    if (inputEl) {
      inputEl.disabled = !enabled;
      if (typeof placeholder === 'string') inputEl.placeholder = placeholder;
    }
    if (sendEl) sendEl.disabled = !enabled;
  }

  /* ------------------------------------------------------------------
   * 迷你 Markdown 渲染（体验升级 · 2026-10-13）
   *   只支持安全子集：``` 代码块、`行内代码`、**加粗**、*斜体*、- / 1. 列表、#~### 标题。
   *   全部经 document.createElement / textContent 构造，**不使用任何 innerHTML**，
   *   与「消息文本零 HTML 拼接」的注入防护约束完全兼容；不渲染链接（避免钓鱼面）。
   * ------------------------------------------------------------------ */

  /** 行内解析：**加粗** / *斜体* / `行内代码` → DocumentFragment */
  function renderInline(text) {
    var frag = document.createDocumentFragment();
    var pattern = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
    var last = 0;
    var m;
    while ((m = pattern.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      var token = m[0];
      if (token.indexOf('**') === 0) {
        var strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        frag.appendChild(strong);
      } else if (token.charAt(0) === '`') {
        var codeEl = document.createElement('code');
        codeEl.className = 'md-code';
        codeEl.textContent = token.slice(1, -1);
        frag.appendChild(codeEl);
      } else {
        var emEl = document.createElement('em');
        emEl.textContent = token.slice(1, -1);
        frag.appendChild(emEl);
      }
      last = m.index + token.length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  /** 结构化选项行：AI 用 [[选项：A|B|C]] 标出可点选择项（借鉴 DeepTutor 的 ask_user）。
   *  渲染成按钮，点击把该项写入输入框——用户不必手打选项文字。 */
  var CHOICE_LINE = /^\s*\[\[选项[:：]\s*(.+?)\s*\]\]\s*$/;

  function buildChoiceRow(labels) {
    var row = el('div', 'md-choices');
    labels.forEach(function (label) {
      var button = el('button', 'md-choice', label);
      button.type = 'button';
      button.onclick = function () {
        var input = document.getElementById('composer-input');
        if (!input) return;
        input.value = label;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      row.appendChild(button);
    });
    return row;
  }

  /** 待确认的写操作：AI 想打开登录页一类的动作，渲染成「确认执行」按钮，
   *  用户点了才真的调端点。标记格式：[[待确认：工具名|参数JSON]] */
  var PENDING_LINE = /^\s*\[\[待确认[:：]\s*([^|\]]+)\|(.+?)\s*\]\]\s*$/;

  var PENDING_LABELS = {
    open_login_page: '打开登录页'
  };

  function buildPendingRow(toolName, rawArgs) {
    var args = {};
    try { args = JSON.parse(rawArgs); } catch (_) { args = {}; }
    var box = el('div', 'md-pending');
    box.appendChild(el('span', 'md-pending-text',
      'AI 想执行：' + (PENDING_LABELS[toolName] || toolName)));
    var run = el('button', 'md-pending-run', '确认执行');
    run.type = 'button';
    var result = el('span', 'md-pending-result', '');
    run.onclick = function () {
      run.disabled = true;
      run.textContent = '执行中…';
      var endpoint = toolName === 'open_login_page' ? '/api/literature/access-page' : '';
      var body = toolName === 'open_login_page' ? { target: args.target } : null;
      if (!endpoint || !body) {
        result.textContent = '（暂不支持该操作）';
        run.disabled = false; run.textContent = '确认执行';
        return;
      }
      fetch(endpoint, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' },
        body: JSON.stringify(body) })
        .then(function (response) { return response.json().then(function (data) {
          if (!response.ok) throw new Error(data && data.error ? data.error : '执行失败');
          return data; }); })
        .then(function (data) {
          result.textContent = '已打开' + (data.label || '') + '；完成登录后点「检查登录状态」。';
          run.remove();
        })
        .catch(function (error) {
          result.textContent = '执行失败：' + error.message;
          run.disabled = false; run.textContent = '重试';
        });
    };
    var skip = el('button', 'md-pending-skip', '不用了');
    skip.type = 'button';
    skip.onclick = function () { result.textContent = '已跳过'; box.remove(); };
    box.appendChild(run); box.appendChild(skip); box.appendChild(result);
    return box;
  }

  /** 块级解析：段落 / 代码块 / 标题 / 列表 / 选项行 → DocumentFragment（全部 DOM API 构造） */
  function renderRichText(text) {
    var container = document.createDocumentFragment();
    var lines = String(text).split('\n');
    var paragraph = [];
    var i = 0;

    function flushParagraph() {
      if (!paragraph.length) return;
      var p = document.createElement('div');
      p.className = 'md-p';
      for (var k = 0; k < paragraph.length; k++) {
        if (k > 0) p.appendChild(document.createElement('br'));
        p.appendChild(renderInline(paragraph[k]));
      }
      container.appendChild(p);
      paragraph = [];
    }

    while (i < lines.length) {
      var line = lines[i];

      var pendingAction = line.match(PENDING_LINE);   // [[待确认：工具|参数]] → 确认按钮
      if (pendingAction) {
        flushParagraph();
        container.appendChild(buildPendingRow(pendingAction[1].trim(), pendingAction[2]));
        i += 1;
        continue;
      }

      var choice = line.match(CHOICE_LINE);                 // [[选项：A|B|C]]
      if (choice) {
        flushParagraph();
        var labels = choice[1].split('|').map(function (s) { return s.trim(); }).filter(Boolean);
        if (labels.length) container.appendChild(buildChoiceRow(labels));
        i += 1;
        continue;
      }

      if (line.indexOf('```') === 0) {                      // 代码块
        flushParagraph();
        var buf = [];
        i += 1;
        while (i < lines.length && lines[i].indexOf('```') !== 0) { buf.push(lines[i]); i += 1; }
        i += 1;                                             // 跳过结束围栏（缺失时容错）
        var pre = document.createElement('pre');
        pre.className = 'md-pre';
        var code = document.createElement('code');
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      var heading = line.match(/^(#{1,3})\s+(.+)$/);        // 标题（h1~h3 映射为 md-h1~3 字号）
      if (heading) {
        flushParagraph();
        var hEl = document.createElement('div');
        hEl.className = 'md-h md-h' + heading[1].length;
        hEl.appendChild(renderInline(heading[2]));
        container.appendChild(hEl);
        i += 1;
        continue;
      }

      var ul = line.match(/^\s*[-*]\s+(.+)$/);              // 无序列表
      if (ul) {
        flushParagraph();
        var ulEl = document.createElement('ul');
        ulEl.className = 'md-ul';
        while (i < lines.length) {
          var um = lines[i].match(/^\s*[-*]\s+(.+)$/);
          if (!um) break;
          var li = document.createElement('li');
          li.appendChild(renderInline(um[1]));
          ulEl.appendChild(li);
          i += 1;
        }
        container.appendChild(ulEl);
        continue;
      }

      var ol = line.match(/^\s*\d+[.)]\s+(.+)$/);           // 有序列表
      if (ol) {
        flushParagraph();
        var olEl = document.createElement('ol');
        olEl.className = 'md-ol';
        while (i < lines.length) {
          var om = lines[i].match(/^\s*\d+[.)]\s+(.+)$/);
          if (!om) break;
          var li2 = document.createElement('li');
          li2.appendChild(renderInline(om[1]));
          olEl.appendChild(li2);
          i += 1;
        }
        container.appendChild(olEl);
        continue;
      }

      if (!line.trim()) {                                   // 空行 = 段落分隔
        flushParagraph();
        i += 1;
        continue;
      }

      paragraph.push(line);
      i += 1;
    }
    flushParagraph();
    return container;
  }

  /** 单条消息：.msg.msg-user|.msg-assistant|.msg-system > .msg-text + .msg-meta
   *  【体验升级 · 2026-10-13】用户/AI 消息经迷你 Markdown 渲染（纯 DOM 构造，零 innerHTML）；
   *  系统消息保持纯文本。 */
  function buildMessage(msg) {
    var role = (msg && msg.role) || 'user';
    var wrap = el('div', ROLE_CLASS[role] || ROLE_CLASS.user);
    if (msg && msg.id) wrap.setAttribute('data-id', msg.id);
    wrap.setAttribute('data-role', role);
    var textEl = el('div', 'msg-text');
    var raw = (msg && typeof msg.text === 'string') ? msg.text : '';
    if (role === 'system') {
      textEl.textContent = raw;
    } else {
      textEl.appendChild(renderRichText(raw));
    }
    wrap.appendChild(textEl);
    var time = msg ? formatTime(msg.at) : '';
    if (time) wrap.appendChild(el('div', 'msg-meta', time));
    return wrap;
  }

  // ---- 登录相关问题 → 内嵌快捷操作面板（2026-11-07）----
  // 用户问登录/权限/验证码时，AI 回复下方直接给出登录按钮与状态检查，
  // 不用再去文献任务顶部找「账号与权限」面板。只看用户消息，AI 提及登录不触发。
  var ACCESS_QUESTION_RE = /登录|登入|机构|权限|验证码|多因子|账号|会员|付费|fsso|accproxy|ezproxy|sign\s*in|log\s*in|institution/i;
  var CHAT_ACCESS_TARGETS = [
    ['打开机构登录', 'institution'],
    ['知网机构登录', 'cnki'],
    ['Web of Science 登录', 'wos'],
    ['Scopus 登录', 'scopus'],
    ['EZproxy 统一登录', 'ezproxy'],
    ['打开万方会员', 'purchase']
  ];

  function isAccessQuestion(text) {
    return typeof text === 'string' && ACCESS_QUESTION_RE.test(text);
  }

  function chatAccessFetch(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) {
          // 【2026-11-26】服务端在"这台机器打不开登录页"时会带一个 hint，
          // 告诉用户该去哪里做这件事。原来只显示 error，用户看完仍然不知道下一步。
          var error = new Error((data && data.error) || '请求失败');
          if (data && data.hint) error.hint = data.hint;
          if (data && data.code) error.code = data.code;
          throw error;
        }
        return data;
      });
    });
  }

  function buildChatAccessPanel() {
    var box = el('div', 'chat-access-panel');
    var status = el('p', 'chat-access-status',
      '点下方按钮会在你自己的浏览器里打开官方登录页；登录完成后回到这里继续就可以了。');
    var row = el('div', 'chat-access-actions');
    CHAT_ACCESS_TARGETS.forEach(function (pair) {
      var button = el('button', 'quiet-button', pair[0]);
      button.type = 'button';
      button.onclick = function () {
        status.textContent = '正在打开' + pair[0] + '…';
        openAccessPageHere(pair[0], pair[1])
          .then(function (found) {
            status.textContent = '已在新标签页打开「' + (found.label || pair[0]) +
              '」。在那个页面完成登录后回到这里，用同一个浏览器直接检索即可。';
          })
          .catch(function (error) {
            status.textContent = '打开失败：' + error.message + (error.hint ? ' ' + error.hint : '');
          });
      };
      row.appendChild(button);
    });
    var checkButton = el('button', 'quiet-button', '检查登录状态');
    checkButton.type = 'button';
    checkButton.onclick = function () {
      status.textContent = '正在读取登录状态（万方/知网/WoS/Scopus/EZproxy，可能需要一两分钟）…';
      chatAccessFetch('/api/literature/access-status', { source: 'all' })
        .then(function (result) {
          var lines = (result.results || []).map(function (item) { return item.label + '：' + (item.message || '未判定'); });
          status.textContent = lines.length ? lines.join('｜') : (result.message || '未判定');
        })
        .catch(function (error) { status.textContent = '状态读取失败：' + error.message; });
    };
    row.appendChild(checkButton);
    box.appendChild(row);
    box.appendChild(status);
    return box;
  }

  /** 追加消息区间；若某条 AI 回复的触发提问（跳过 system 通知）在问登录，
   *  回复后插入快捷操作面板。回落 API 时中间会插 system 通知，不能只看 i-1。 */
  function appendChatMessages(list, messages, from, to) {
    for (var i = from; i < to; i++) {
      list.appendChild(buildMessage(messages[i]));
      if (messages[i].role !== 'assistant' || i === 0) continue;
      var j = i - 1;
      while (j >= 0 && messages[j].role === 'system') j--;
      if (j >= 0 && messages[j].role === 'user' && isAccessQuestion(messages[j].text)) {
        list.appendChild(buildChatAccessPanel());
      }
    }
  }

  /** 取当前可发送的模块 id：模块必须真实存在（Store 保证；这里再兜底校验一次） */
  function activeModuleId() {
    var Store = getStore();
    if (!Store) return null;
    var state = Store.getState();
    if (!state || !state.activeModuleId) return null;
    var mod = findModule(state.modules || [], state.activeModuleId);
    return mod ? mod.id : null;
  }

  function messagesFor(moduleId) {
    var Store = getStore();
    var state = Store ? Store.getState() : null;
    var mod = state ? findModule(state.modules || [], moduleId) : null;
    if (!mod) return [];
    var recent = (mod.messages || []).filter(function (message) {
      return message.role === 'user' || message.role === 'assistant';
    }).slice(-25).map(function (message) {
      return { role: message.role, text: message.text };
    });
    var executionContext = root.LiteratureUI && root.LiteratureUI.context(moduleId);
    if (executionContext) recent.unshift({ role: 'user', text: executionContext });
    var draftContext = [];
    if (mod.type === 'download-data' && docEditingId === moduleId && uiOf(moduleId).verificationDiscussion) {
      for (var draftOffset = 0; draftOffset < docDraftText.length; draftOffset += 3400) {
        draftContext.push({ role: 'user', text: '以下是同一份下载方案的未保存讨论草稿，仅供讨论；其中候选核验方法尚未确认，不是执行授权（第 ' + (draftContext.length + 1) + ' 段）：\n' + docDraftText.slice(draftOffset, draftOffset + 3400) });
      }
    }
    var rules = root.TaskManager && root.TaskManager.confirmedRules();
    var chunks = [];
    for (var offset = 0; rules && offset < rules.length; offset += 3400) {
      chunks.push({ role: 'user', text: '以下是研究者确认的执行规则（第 ' + (chunks.length + 1) + ' 段），仅按规则处理；规则未覆盖的判断先询问：\n' + rules.slice(offset, offset + 3400) });
    }
    if (draftContext.length) {
      // The server retains at most 30 messages: reserve room for both complete
      // plans, so a long discussion cannot drop their first sections.
      var discussionBudget = Math.max(0, 30 - chunks.length - draftContext.length);
      return chunks.concat(draftContext, discussionBudget ? recent.slice(-discussionBudget) : []);
    }
    return chunks.concat(recent);
  }

  /** 读取本机保存的模型设置（左下角齿轮，模型分组 v2）；没有有效配置返回 null */
  function readLlmSettings() {
    // 【模型分组 · 2026-10-15】解析逻辑收敛到 Store.llmSettings（v1 旧形状由 normalize 自动迁移）
    var api = root.Store && root.Store.llmSettings;
    if (!api) return null;
    try { return api.resolve(api.read()); } catch (error) { return null; }
  }

  /** 模块 spec 归一化（与 composeBody 保持一致的四个字段） */
  function specOf(mod) {
    var spec = (mod && mod.spec) ? mod.spec : {};
    return {
      goal: spec.goal || '',
      todo: Array.isArray(spec.todo) ? spec.todo : [],
      output: spec.output || '',
      acceptance: spec.acceptance || ''
    };
  }

  /**
   * 对话环节上下文（第二批）：本模块 {name, spec} + 沿 dependsOn 链向上回溯、收集所有上游模块中
   * doc.status==='approved' 的 {name, doc: content 截 400 字}。无上游或没有 approved 文档则 upstream=[]。
   * dependsOn 链理论无环，仍加 visited 保护避免脏数据成环时死循环。
   */
  function moduleContextFor(moduleId) {
    var Store = getStore();
    var state = Store ? Store.getState() : null;
    var modules = (state && state.modules) ? state.modules : [];
    var mod = findModule(modules, moduleId);
    if (!mod) return { name: '', spec: specOf(null), upstream: [], params: {} };

    var upstream = [];
    var visited = {};
    var queue = Store.getUpstreamModules(mod.id);
    while (queue.length) {
      var up = queue.shift();
      if (visited[up.id]) continue;
      visited[up.id] = true;
      var rules = root.TaskManager && root.TaskManager.rulesForModule(up.id);
      var approvedText = rules && rules.text || (up.doc && up.doc.status === 'approved' && up.doc.content);
      if (approvedText) {
        upstream.push({ name: up.name, doc: approvedText.slice(0, 400) });
      }
      queue = queue.concat(Store.getUpstreamModules(up.id));
    }
    return { name: mod.name, spec: specOf(mod), upstream: upstream, params: (mod.params && typeof mod.params === 'object') ? mod.params : {} };
  }

  function requestReply(moduleId) {
    var module = findModule(getStore().getState().modules, moduleId);
    var credential = root.ApiKeys && typeof root.ApiKeys.getActiveCredential === 'function'
      ? root.ApiKeys.getActiveCredential()
      : null;
    pendingModules[moduleId] = true;
    render();
    if (root.CodexUI && root.CodexUI.useCodex(module)) {
      return root.CodexUI.reply(module, messagesFor(moduleId)).catch(function (error) {
        var detail = (error && error.message) || '';
        // Codex 未登录 / 不可用时自动回落到 AI API（.env 凭据），
        // 让没配置过 Codex 的新用户也能直接问 AI，而不是卡在报错上。
        if (/codex login|没有可用模型|请先在终端/i.test(detail)) {
          getStore().appendMessage(moduleId, '本机 Codex 未连接，已自动改用 API 对话。', 'system');
          return apiReply(moduleId);
        }
        getStore().appendMessage(moduleId, 'Codex 请求失败：' + error.message, 'system');
      }).finally(function () { delete pendingModules[moduleId]; render(); });
    }
    return apiReply(moduleId).finally(function () {
      delete pendingModules[moduleId];
      render();
    });
  }

  /** API 对话路径：.env / 浏览器设置里的模型凭据（Codex 未连接时的自动回落目标）。 */
  function apiReply(moduleId) {
    var module = findModule(getStore().getState().modules, moduleId);
    var credential = root.ApiKeys && typeof root.ApiKeys.getActiveCredential === 'function'
      ? root.ApiKeys.getActiveCredential()
      : null;
    return fetch('/api/ai/chat', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, root.Collab?.getState()?.token
        ? { Authorization: 'Bearer ' + root.Collab.getState().token } : {}),
      body: JSON.stringify({
        messages: messagesFor(moduleId),
        credential: credential,
        settings: readLlmSettings(),
        module: Object.assign(moduleContextFor(moduleId), { type: module.type, step: module.step || null, mode: module.mode || null })
      })
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) {
          var failure = new Error(data.error || 'AI 服务请求失败');
          failure.config = (data && data.config) ? data.config : null;
          throw failure;
        }
        if (!data || typeof data.text !== 'string') throw new Error('AI 服务返回了无效响应');
        // 【2026-11-12】工具提议的写操作：追加一行确认标记，渲染时变成确认按钮。
        var events = Array.isArray(data.toolEvents) ? data.toolEvents : [];
        var pending = events.filter(function (item) { return item && item.pending === true && item.args; });
        var suffix = pending.map(function (item) {
          return '\n[[待确认：' + item.name + '|' + JSON.stringify(item.args) + ']]';
        }).join('');
        return data.text + suffix;
      });
    }).then(function (text) {
      getStore().appendMessage(moduleId, text, 'assistant');
    }).catch(function (error) {
      var detail = (error && error.message) ? error.message : '未知错误';
      // 失败时把「当前生效的是哪份配置」一并说清——最常见的原因是浏览器里残留的
      // 「添加 API」旧凭证盖住了设置里的模型分组，光看报错是猜不出来的。
      var activeCfg = (error && error.config) ? error.config : null;
      if (activeCfg) {
        var sourceText = {
          'browser-credential': '浏览器「添加 API」里的凭证',
          'browser-settings': '网页设置里的模型分组',
          'server-env': '服务端 .env'
        }[activeCfg.source] || activeCfg.source;
        detail += '（当前配置：' + (activeCfg.baseUrl || '-') + ' | ' + (activeCfg.model || '-')
          + ' | 来源：' + sourceText + '）';
      }
      getStore().appendMessage(moduleId, 'AI 回复失败：' + detail, 'system');
    });
  }

  // ------------------------------------------- 流程规格与人工审核（说明卡 + 状态门控）

  var STATUS_META = {
    todo: { glyph: '○', text: '待开始' },
    doing: { glyph: '◐', text: '进行中' },
    review: { glyph: '⏳', text: '待审核' },
    approved: { glyph: '✓', text: '已通过' }
  };

  var STATUS_HINT = {
    todo: '先读上方说明，做完后点「完成并提交审核」',
    doing: '进行中：在下方记录进展，做完后提交人工审核',
    review: '待人工审核：确认无误点「确定（通过）」，会自动跳到下一个模块',
    approved: '已通过人工审核'
  };

  function statusOf(mod) {
    var s = mod && mod.status;
    return STATUS_META[s] ? s : 'todo';
  }

  function specRow(label, value) {
    var row = el('div', 'spec-row');
    row.appendChild(el('div', 'spec-label', label));
    row.appendChild(el('div', 'spec-value', value));
    return row;
  }

  /** 任务说明卡：目标 / 要做的事 / 产出 / 验收要点（无 spec 的模块返回 null） */
  function buildSpecCard(mod) {
    var spec = mod && mod.spec;
    if (!spec) return null;
    var card = el('div', 'spec-card');
    card.appendChild(el('div', 'spec-title', '本模块要做什么'));
    if (spec.goal) card.appendChild(specRow('目标', spec.goal));
    if (spec.todo && spec.todo.length) {
      var lines = [];
      for (var i = 0; i < spec.todo.length; i++) lines.push((i + 1) + '. ' + spec.todo[i]);
      card.appendChild(specRow('要做的事', lines.join('\n')));
    }
    if (spec.output) card.appendChild(specRow('产出', spec.output));
    if (spec.acceptance) card.appendChild(specRow('验收要点', spec.acceptance));
    // 【文章撰写 · 2026-10-20】目标期刊：本环节开始时手填，存进 module.params，
    // 随对话上下文与执行参数（params.json）传到 AI 与执行脚本。
    if (mod.type === 'writing') {
      var params = (mod.params && typeof mod.params === 'object') ? mod.params : {};
      var field = el('label', 'spec-row spec-field');
      field.appendChild(el('div', 'spec-label', '目标期刊'));
      var input = el('input', 'spec-input');
      input.type = 'text';
      input.placeholder = 'AAAI（默认）；也可填 NeurIPS、ICML 或其它刊名（留空则按通用结构起草并标注未按期刊约束）';
      input.value = params.journal || '';
      input.addEventListener('change', function () {
        var Store = getStore();
        if (Store && Store.setModuleParam) Store.setModuleParam(mod.id, 'journal', input.value);
      });
      field.appendChild(input);
      card.appendChild(field);
    }
    return card;
  }

  /**
   * 【文献调研 · 2026-10-20】环节①的调研面板：一个紧凑区块——主题、检索式、一个按钮。
   * 流程：检索（/api/literature/search）→ 轮询作业 → 要点抽取与空白归纳（/api/literature/research）。
   * 产物落在检索作业目录的 research/ 下（notes.csv / synthesis.md / gaps.md），可从作业面板下载。
   */
  /**
   * 调研面板的状态条：阶段文案 + 已等待秒数 + 取消按钮。
   * 计时每秒局部更新（只改这段文字），不整页重绘——重绘会打断主人正在输入的内容。
   */
  var researchTimer = null;

  /** 当前生效的模型（脱敏）：给主人看"到底在用哪个通道、为什么慢" */
  function modelLabel(config) {
    if (!config) return '';
    var source = {
      'browser-credential': '浏览器「添加 API」',
      'browser-settings': '网页设置',
      'server-env': '服务端 .env'
    }[config.source] || config.source;
    return (config.model || '?') + ' · ' + source;
  }

  /**
   * 【调试台 · 2026-10-20】前端错误上报：JS 异常与未处理的 Promise 拒绝
   * 送到服务端的调试缓冲，调试页能直接看到（不必开 DevTools 手工复制）。
   * 上报失败绝不影响主流程。
   */
  function reportClientError(where, message, stack) {
    try {
      fetch('/api/debug/client-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': '1' },
        body: JSON.stringify({ where: where, message: message, stack: stack || '' })
      }).catch(function () { /* 上报失败忽略 */ });
    } catch (error) { /* 忽略 */ }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('error', function (event) {
      reportClientError('window.onerror', event && event.message, event && event.error && event.error.stack);
    });
    window.addEventListener('unhandledrejection', function (event) {
      var reason = event && event.reason;
      reportClientError('unhandledrejection', (reason && reason.message) || String(reason), reason && reason.stack);
    });
  }

  function researchStatusText(state) {
    var phase = state.phase || '处理中';
    var sec = state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0;
    return phase + '… 已等待 ' + sec + ' 秒（模型通道慢时可能需要 1–4 分钟）';
  }

  function buildResearchStatusBar(mod, state) {
    if (!state.busy && !state.planBusy && !state.screeningBusy) return null;
    var bar = el('div', 'research-statusbar');
    bar.appendChild(el('span', 'research-dot'));
    var text = el('span', 'research-statusbar-text', researchStatusText(state));
    text.id = 'research-status-text-' + mod.id;
    bar.appendChild(text);
    var cancel = el('button', 'quiet-button', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { cancelResearch(mod); });
    bar.appendChild(cancel);
    return bar;
  }

  function startResearchTimer(mod) {
    stopResearchTimer();
    researchTimer = setInterval(function () {
      var node = document.getElementById('research-status-text-' + mod.id);
      // 【进度就地显示 · 2026-11-30】候选区按钮旁的内联进度也要跟着走秒，
      // 否则用户盯着"抽取中…"不知道到底还活着没有。
      var inline = document.getElementById('research-screen-progress-' + mod.id);
      var st = uiOf(mod.id).research;
      if (!node && !inline) { stopResearchTimer(); return; }
      if (!st) { stopResearchTimer(); return; }
      var text = researchStatusText(st);
      if (node) node.textContent = text;
      if (inline) inline.textContent = text;
    }, 1000);
  }

  function stopResearchTimer() {
    if (researchTimer) { clearInterval(researchTimer); researchTimer = null; }
  }

  function cancelResearch(mod) {
    var st = uiOf(mod.id).research;
    if (st && st.busy && st.jobId) {
      // 只取消轮询不会停掉服务端作业；正式检索可能翻很多页，必须显式取消。
      researchPost('/api/literature/cancel?id=' + encodeURIComponent(st.jobId), {}).catch(function () { /* 作业已结束或已取消 */ });
    }
    if (st && st.abort) { try { st.abort.abort(); } catch (error) { /* 忽略 */ } }
    stopResearchTimer();
    if (st) {
      st.busy = false; st.planBusy = false; st.screeningBusy = false;
      st.phase = ''; st.startedAt = 0; st.message = '已取消';
    }
    render();
  }

  // 【多源检索 · 2026-10-22】来源清单从服务端注册表取（不在前端写死），缓存一次。
  // 【修复 · 2026-11-26】原来失败时把缓存写成"只有 Google Scholar"的降级数组，
  // 之后永远不再重试——用户看到的就永远是一个来源，而且完全不知道为什么
  // （实测：接口本身返回 5 个来源，但界面只剩一个，找不到原因）。
  // 改成：失败不写缓存（下次进这个界面自动重试），并把失败状态记下来告知界面。
  var literatureSourceCache = null;
  var literatureSourceLoading = false;
  var literatureSourceError = '';
  // 【运行模式 · 2026-11-29】'local'（本机自用，可以跑浏览器检索）或
  // 'server'（服务器部署：headless、够不着 Google Scholar、看不到验证码）。
  // 服务器模式下不提供"点检索就跑"，只给"回本机跑"的出路——这是主人
  // 2026-11-29 的要求：要检索就在本机，像之前那样顺利。
  var runtimeMode = '';
  var runtimeModeRequested = false;
  var runtimeModeWaiters = [];
  /**
   * 取运行模式。优先用"来源清单接口顺带带回的值"（loadLiteratureSources 会写入
   * runtimeMode），只有那条路没给（老版本服务端）才单独请求 /api/runtime。
   * 回调一律异步：同步回调会让 render → buildResearchPanel → 回调 → render 递归。
   */
  function loadRuntimeMode(done) {
    var deliver = function (mode) {
      if (!done) return;
      setTimeout(function () { try { done(mode); } catch (e) { /* 忽略 */ } }, 0);
    };
    if (runtimeMode) { deliver(runtimeMode); return; }
    if (done) runtimeModeWaiters.push(done);
    if (runtimeModeRequested) return;
    runtimeModeRequested = true;
    var finish = function (mode) {
      runtimeMode = mode;
      // 同步到全局：codex.js / research-model.js 用它决定是否隐藏"本机 Codex"相关 UI
      try { root.__yanxuRuntimeMode = mode; } catch (e) { /* 忽略 */ }
      try {
        var depsBtn = document.getElementById('edit-dependencies-button');
        if (depsBtn) depsBtn.hidden = (mode === 'server');
      } catch (e) { /* 忽略 */ }
      var waiters = runtimeModeWaiters.slice();
      runtimeModeWaiters.length = 0;
      for (var i = 0; i < waiters.length; i++) {
        try { waiters[i](mode); } catch (e) { /* 单个回调失败不影响其他 */ }
      }
    };
    fetch('/api/runtime', { headers: { 'X-Workbench': '1' } })
      .then(function (response) { return response.ok ? response.json() : {}; })
      .then(function (data) { if (!runtimeMode) finish(data && data.mode === 'server' ? 'server' : 'local'); })
      .catch(function () {
        // 拿不到就按本机处理：宁可让本机用户正常检索，也不要把人锁死。
        if (!runtimeMode) finish('local');
      });
  }
  // 是否已经为"当前这次尝试"发过请求。防止 render 分支与同步回调互相触发形成递归。
  var literatureSourceRequested = false;
  // 加载中排队的回调：请求结束后统一回放，保证每个调用方都能收到结果
  var sourceWaiters = [];
  function flushSourceWaiters(list) {
    var waiters = sourceWaiters.slice();
    sourceWaiters.length = 0;
    // 【修复 · 2026-11-26】回放前作废增量渲染状态，强制下一次 render 走全量重建。
    // 原因：来源清单就绪属于"面板内部数据变了"，不在 canFast 的判据（消息/文档签名）里，
    // 增量路径会直接 return，把研究面板晾在「正在读取可用来源…」。
    msgListState.moduleId = null;
    waiters.forEach(function (fn) {
      try { fn(list); } catch (e) { if (root.console) root.console.error('[chat] 来源回调抛错', e); }
    });
  }
  // 【修复 · 2026-11-26】去掉"失败后冷却 5 秒"：复杂度大于价值。
  // 冷却期内重试会被静默挡掉，用户点了重试却毫无反应，分不清是没发请求还是又失败了。
  // 现在失败不写缓存，每次进界面/点重试都真的重发一次。

  function loadLiteratureSources(done) {
    var cb = (typeof done === 'function') ? done : function () {};
    // 【修复 · 2026-11-26】force 参数：重试按钮必须能强制重发。
    // 之前靠 literatureSourceRequested / literatureSourceLoading 两个标志防重入，
    // 结果一旦某个标志卡住（比如上一次的 finally 没跑到），重试就永远被短路，
    // 用户点了毫无反应。现在重试走 force 路径，绕过所有短路条件。
    var force = arguments.length > 1 && arguments[1] === true;
    if (!force && literatureSourceCache) { cb(literatureSourceCache); return; }

    // 【关键修复 · 2026-11-26】加载中的调用要**排队**，不能直接 cb(null) 丢掉。
    // 原来这里 cb(null) 一句返回就走了：调用方（面板初始化、重试按钮）拿到的
    // 是 null 而不是最终结果，它们依赖回调里的 render()，于是界面永远停在
    // 「正在读取可用来源…」——而缓存里其实早就已经有 5 个来源了（实测）。
    if (!force && literatureSourceLoading) { sourceWaiters.push(cb); return; }

    literatureSourceLoading = true;
    literatureSourceRequested = true;
    if (force) literatureSourceError = '';
    researchGet('/api/literature/sources').then(function (data) {
      var list = (data && Array.isArray(data.sources)) ? data.sources : [];
      if (!list.length) throw new Error('服务端没有返回可用的检索来源');
      // 【运行模式 · 2026-11-29】和来源清单一起回来，面板一次就能画对。
      // 单独开接口等异步回包会让按钮状态"时灵时不灵"（实测三次里一次失效）。
      if (data && (data.runtimeMode === 'server' || data.runtimeMode === 'local')) {
        runtimeMode = data.runtimeMode;
        runtimeModeRequested = true;
        // 【服务器模式 · 2026-11-30】同步到全局，供 codex.js / research-model.js 读取：
        // 线上版要隐藏"登录本机 Codex"这类远程根本用不了的按钮。
        root.__yanxuRuntimeMode = runtimeMode;
      }
      literatureSourceCache = list;
      literatureSourceError = '';
      literatureSourceLoading = false;
      // 【修复 · 2026-11-26 关键】回调必须单独 try/catch。
      // 回调里是 render()，它内部可能抛错（比如撞上 refreshControls 的深递归）；
      // 如果让它冒泡，会被下面的 .catch 当成"请求失败"接住，
      // 于是刚拿到的来源被 discarding、错误信息又被写回去 ——
      // 表现就是"接口明明成功、界面还显示读取失败"，极难定位（实测卡了很久）。
      try { cb(literatureSourceCache); }
      catch (callbackError) {
        if (root.console) root.console.error('[chat] 来源就绪后的回调抛错（不影响数据已缓存）', callbackError);
      }
      flushSourceWaiters(list);
    }).catch(function (error) {
      // 不写缓存：保留重试机会
      literatureSourceError = (error && error.message) ? error.message : '来源清单读取失败';
      literatureSourceLoading = false;
      literatureSourceRequested = false;   // 允许重试按钮再发一次
      try { cb(null); }
      catch (callbackError) {
        if (root.console) root.console.error('[chat] 来源失败回调抛错', callbackError);
      }
      flushSourceWaiters(null);
    });
  }
  function researchSourceLabel(key) {
    var list = literatureSourceCache || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].key === key) return list[i].label || key;
    }
    return key;
  }
  function seedRelationLabel(key) {
    return { reference: '参考文献', citing: '被引文献', similar: '相似文献' }[String(key || '')] || String(key || '');
  }

  /* ============================================================
   * 【知识库登录 · 2026-11-26】检索来源那一行的「登录」按钮 + 未登录提醒
   * ------------------------------------------------------------
   * 登录态怎么判断，分两轨（主人 2026-11-26 定）：
   *   ① 能探测就探测：本机 Windows + 桌面环境下，服务端能起浏览器读真实登录态，
   *      调 POST /api/literature/access-status 拿 signedIn。
   *   ② 探测不了就用标记：服务器没有桌面环境（实测返回 ACCESS_PAGE_UNAVAILABLE），
   *      这时退回「用户自己点了『我已登录』」的本地标记 —— 存在浏览器 localStorage。
   *      界面上会写明这是自报状态，不假装是服务器核验过的。
   *
   * 登录页地址由 GET /api/literature/access-pages 提供（固定官方 URL 白名单）。
   * ============================================================ */

  var ACCESS_MARK_KEY = 'yanxu_access_marks';        // { cnki: true, wanfang: true, ... }
  var ACCESS_LABEL_KEY = 'yanxu_access_marks_at';    // { cnki: ISO 时间 }
  var accessProbe = { state: 'idle', at: 0, results: null, unsupported: false };

  /** 库里对应的登录目标：勾选框的 key → 登录按钮用的 target */
  var SOURCE_TO_ACCESS = {
    'cnki': 'cnki',
    'wanfang': 'institution',
    'web-of-science': 'wos',
    'scopus': 'scopus',
    'google-scholar': ''      // Google Scholar 不需要机构登录
  };
  /** 合法 target 集合：用于识别"传进来的是 target 而不是来源 key"。 */
  var ACCESS_TARGET_SET = { cnki: true, institution: true, wos: true, scopus: true, ezproxy: true, purchase: true };

  /** 用户自己标记过的已登录库（只在探测不可用时才用）。 */
  function readAccessMarks() {
    try {
      var raw = root.localStorage.getItem(ACCESS_MARK_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (e) { return {}; }
  }
  function writeAccessMark(key, on) {
    try {
      var marks = readAccessMarks();
      var at = {};
      try { at = JSON.parse(root.localStorage.getItem(ACCESS_LABEL_KEY) || '{}') || {}; } catch (e) { at = {}; }
      if (on) { marks[key] = true; at[key] = new Date().toISOString(); }
      else { delete marks[key]; delete at[key]; }
      root.localStorage.setItem(ACCESS_MARK_KEY, JSON.stringify(marks));
      root.localStorage.setItem(ACCESS_LABEL_KEY, JSON.stringify(at));
      return true;
    } catch (e) { return false; }
  }
  function accessMarkTime(key) {
    try {
      var at = JSON.parse(root.localStorage.getItem(ACCESS_LABEL_KEY) || '{}') || {};
      var iso = at[key];
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return (d.getMonth() + 1) + '-' + (d.getDate() < 10 ? '0' : '') + d.getDate();
    } catch (e) { return ''; }
  }

  /** 探测一次真实登录状态；不支持就标记 unsupported，界面据此退回本地标记。 */
  function probeAccessStatus(done) {
    var cb = (typeof done === 'function') ? done : function () {};
    if (runtimeMode === 'server' || root.__yanxuRuntimeMode === 'server') {
      accessProbe.state = 'done';
      accessProbe.at = Date.now();
      accessProbe.results = null;
      accessProbe.unsupported = true;
      accessProbe.reason = '线上模式无需本机数据库登录';
      cb(accessProbe);
      return;
    }
    if (accessProbe.state === 'done') { cb(accessProbe); return; }
    if (accessProbe.state === 'loading') { cb(accessProbe); return; }
    accessProbe.state = 'loading';
    chatAccessFetch('/api/literature/access-status', { source: 'all' })
      .then(function (result) {
        accessProbe.state = 'done';
        accessProbe.at = Date.now();
        accessProbe.unsupported = false;
        accessProbe.results = Array.isArray(result.results) ? result.results : [];
        cb(accessProbe);
      })
      .catch(function (error) {
        accessProbe.state = 'done';
        accessProbe.at = Date.now();
        accessProbe.results = null;
        // 服务端明确说"这台机器做不到"→ 用本地标记；其他错误也走同一条退路，
        // 但不静默：界面会写明"未能核验，按标记判断"。
        accessProbe.unsupported = true;
        accessProbe.reason = (error && error.message) || '无法读取登录状态';
        cb(accessProbe);
      });
  }

  /**
   * 某个来源现在算不算"已登录"。
   * @param {string} key 检索来源的 key（如 'web-of-science'）**或**登录 target（如 'wos'）。
   *   两种都接受：勾选框用来源 key，登录按钮用 target，内部统一归一化。
   * -> { known: bool, signed: bool, source: 'probe'|'mark'|'none' }
   *    known=false 表示既没探测到也没有标记 —— 界面按"未登录"提醒，但说明是自报。
   */
  function accessStateOf(key) {
    // 【修复 · 2026-11-26】原来只认来源 key。登录按钮传的是 target（'wos'），
    // 在映射表里查不到 → target 变 undefined → 落到下面那句 `if (!target)` →
    // 被当成"这个库不需要登录"，于是全新浏览器里 WoS 也带着 ✓ 出现（实测过的 bug）。
    // 现在两种形态都归一化到 target；认不出的 key 一律保守当作未登录。
    var target = null;
    if (Object.prototype.hasOwnProperty.call(SOURCE_TO_ACCESS, key)) {
      target = SOURCE_TO_ACCESS[key];
    } else if (Object.prototype.hasOwnProperty.call(ACCESS_TARGET_SET, key)) {
      target = key;
    }
    if (target === null) return { known: false, signed: false, source: 'none' };
    // 明确标记为"无需登录"的（Google Scholar）
    if (target === '') return { known: true, signed: true, source: 'none' };

    // ① 探测优先
    if (accessProbe.results) {
      var labels = { cnki: '知网', wanfang: '万方', wos: 'Web of Science', scopus: 'Scopus' };
      var wanted = labels[target] || '';
      for (var i = 0; i < accessProbe.results.length; i++) {
        var item = accessProbe.results[i];
        if (item && item.label === wanted) {
          return { known: true, signed: item.signedIn === true, source: 'probe' };
        }
      }
    }

    // ② 退回本地标记
    var marks = readAccessMarks();
    if (marks[target]) return { known: true, signed: true, source: 'mark', at: accessMarkTime(target) };
    return { known: false, signed: false, source: 'mark' };
  }

  /** 当前勾选里有哪几个"未登录/未知"的库（用来渲染红字）。 */
  function unreadySelected(sources) {
    var out = [];
    for (var i = 0; i < sources.length; i++) {
      var st = accessStateOf(sources[i]);
      if (!st.signed) out.push({ key: sources[i], label: researchSourceLabel(sources[i]), state: st });
    }
    return out;
  }

  /** 打开某个库的官方登录页（在用户自己的浏览器里）。 */
  function openAccessPageHere(label, target) {
    // 先同步开空白窗，避免异步 fetch 回来后被浏览器当弹窗拦截
    var win = null;
    try { win = window.open('', '_blank'); } catch (e) { win = null; }
    return chatAccessGet('/api/literature/access-pages')
      .then(function (data) {
        var list = (data && data.targets) || [];
        var found = list.filter(function (item) { return item.key === target; })[0] || null;
        if (!found || !/^https?:\/\//.test(found.url)) {
          if (win) { try { win.close(); } catch (e) { /* 忽略 */ } }
          throw new Error('没有找到「' + label + '」的登录地址');
        }
        if (win) { win.location.href = found.url; }
        else { window.open(found.url, '_blank', 'noopener'); }
        return found;
      })
      .catch(function (error) {
        if (win) { try { win.close(); } catch (e) { /* 忽略 */ } }
        throw error;
      });
  }

  function chatAccessGet(url) {
    return fetch(url, { headers: { 'X-Workbench': '1' } }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) {
          var error = new Error((data && data.error) || '请求失败');
          if (data && data.hint) error.hint = data.hint;
          throw error;
        }
        return data;
      });
    });
  }

  function buildResearchPanel(mod) {
    if (!mod || mod.type !== 'literature-research') return null;
    var state = uiOf(mod.id).research || (uiOf(mod.id).research = {
      topic: '', query: '', busy: false, message: '', result: null,
      plan: null, planBusy: false, planMessage: '',
      candidates: null, keep: null, screeningBusy: false, jobId: '',
      phase: '', startedAt: 0, abort: null, model: '',
      importBusy: false, importMessage: '',
      expandSeed: '', expandRelations: ['reference', 'citing', 'similar'], expandLimit: 50,
      expandBusy: false, expandMessage: '', expandCandidates: null,
      sources: ['google-scholar'], perSource: {}, sourceResults: null,
      searchMode: 'test', stopMode: 'count', perSourceLimit: 10
    });
    if (!Array.isArray(state.sources) || !state.sources.length) state.sources = ['google-scholar'];
    if (!state.perSource || typeof state.perSource !== 'object') state.perSource = {};
    if (state.searchMode !== 'formal') { state.searchMode = 'test'; state.stopMode = 'count'; state.perSourceLimit = 10; }

    // 【持久化 · 2026-11-26】把"人填进去会心疼"的输入存进模块参数，刷新后能接着用。
    // 背景：面板状态原来只在内存（docUi），一刷新想法、检索式、勾选的库全没了，
    // 刚花几十秒生成的检索式白费（主人实测报的就是这个）。
    // 只存输入类字段；生成结果、作业进度这些能重新拉取的不存，避免数据陈旧。
    // 恢复优先：内存里已有的（切模块再回来）优先，其次才是模块参数里的（刷新后）。
    if (mod.params && typeof mod.params.researchDraft === 'object' && mod.params.researchDraft) {
      var saved = mod.params.researchDraft;
      if (!state.topic && typeof saved.topic === 'string') state.topic = saved.topic;
      if (!state.query && typeof saved.query === 'string') state.query = saved.query;
      if (typeof saved.perSource === 'object' && saved.perSource && !Object.keys(state.perSource).length) {
        state.perSource = saved.perSource;
      }
      if (Array.isArray(saved.sources) && saved.sources.length
          && state.sources.length === 1 && state.sources[0] === 'google-scholar') {
        state.sources = saved.sources;
      }
      if (saved.searchMode === 'formal') {
        state.searchMode = 'formal';
        state.stopMode = saved.stopMode === 'end' ? 'end' : 'count';
        state.perSourceLimit = Number(saved.perSourceLimit) || 100;
      }
      // 【保存生成结果 · 2026-11-29】把生成结果也恢复回来。
      // 这些是用户花时间等出来的（检索式方案几十秒、调研结果几分钟），
      // 刷新丢掉最心疼。只在内存为空时恢复，避免覆盖正在进行的操作。
      if (!state.plan && saved.plan && typeof saved.plan === 'object') state.plan = saved.plan;
      if (!state.result && saved.result && typeof saved.result === 'object') state.result = saved.result;
      if (!state.expandCandidates && Array.isArray(saved.expandCandidates) && saved.expandCandidates.length) {
        state.expandCandidates = saved.expandCandidates;
      }
      if (!state.expandSeed && typeof saved.expandSeed === 'string') state.expandSeed = saved.expandSeed;
    }

    // 【待处理来源 · 2026-11-28】刷新后要能接着处理"等人工验证"的那一步。
    // 处理验证码必然要刷新/切标签，所以这个状态不能只活在内存里：
    // 有已保存的作业 id 就回拉一次候选，从中恢复哪些来源还在等人工。
    // 只认 reason=verification / login —— 被跳过（网络不可达）的不算待处理。
    if (!state.pendingLogin && mod.params && typeof mod.params.researchJobId === 'string'
        && mod.params.researchJobId && !state.__pendingRestored) {
      state.__pendingRestored = true;
      researchGet('/api/literature/candidates?id=' + encodeURIComponent(mod.params.researchJobId))
        .then(function (data) {
          var list = (data && Array.isArray(data.sources)) ? data.sources : [];
          var waiting = list.filter(function (meta) {
            var status = String((meta && meta.status) || '');
            return status !== 'ok' && status !== 'no_results' && meta
              && (meta.reason === 'verification' || meta.reason === 'login');
          });
          if (!waiting.length) return;
          state.pendingLogin = {
            jobId: mod.params.researchJobId,
            labels: waiting.map(function (meta) { return meta.label || meta.source_key; }),
            needsVerification: waiting.some(function (meta) { return meta.reason === 'verification'; })
          };
          render();
        })
        .catch(function () { /* 拉不到就算了，不打扰用户 */ });
    }

    /** 把当前输入写回模块参数（防抖 250ms，且静默写入）。 */
    if (!state.__draftBound) {
      state.__draftBound = true;
      // 统一构造要落盘的字段。抽出来是为了让"防抖写"和"卸载前 flush"用同一份逻辑，
      // 避免两处字段不一致（之前就出现过只有一处写了新字段的隐患）。
      state.__draftPayload = function () {
        var payload = {
          topic: String(state.topic || ''),
          query: String(state.query || ''),
          perSource: state.perSource || {},
          sources: Array.isArray(state.sources) ? state.sources.slice() : ['google-scholar'],
          searchMode: state.searchMode,
          stopMode: state.stopMode,
          perSourceLimit: state.perSourceLimit,
          // 【保存生成结果 · 2026-11-29 主人要求】原来只存输入，一刷新
          // "刚生成好的检索式方案/调研结果/以文献找文献的结果"全没了，
          // 用户得重新花几十秒到几分钟跑一遍。这些结果本身不大，一起存下来。
          // 注意：不存 candidates（可能上千条）——那个靠 researchJobId 从服务端重拉。
          plan: state.plan || null,
          result: state.result || null,
          expandCandidates: Array.isArray(state.expandCandidates) ? state.expandCandidates.slice(0, 200) : null,
          expandSeed: String(state.expandSeed || '')
        };
        // 【体积控制 · 2026-11-29】Store 侧单参数上限 8000 字符，超了会**静默丢弃整个草稿**
        // （什么都不存，用户以为存上了）。所以这里主动裁剪：
        // 调研结果优先保留统计与结论字段，列表按条数递减，直到塞得下。
        var encoded = '';
        try { encoded = JSON.stringify(payload); } catch (e) { encoded = ''; }
        if (encoded && encoded.length > 7000) {
          var trimmed = JSON.parse(JSON.stringify(payload));
          // ① 先砍长列表
          var lists = ['notes', 'gaps', 'risks', 'matrix'];
          for (var li = 0; li < lists.length; li++) {
            var key = lists[li];
            if (trimmed.result && Array.isArray(trimmed.result[key])) {
              trimmed.result[key] = trimmed.result[key].slice(0, 3);
              try { encoded = JSON.stringify(trimmed); } catch (e2) { break; }
              if (encoded.length <= 7000) return trimmed;
            }
          }
          // ② 再砍待选列表
          if (Array.isArray(trimmed.expandCandidates)) {
            trimmed.expandCandidates = trimmed.expandCandidates.slice(0, 10);
            try { encoded = JSON.stringify(trimmed); } catch (e3) { /* 忽略 */ }
            if (encoded && encoded.length <= 7000) return trimmed;
          }
          // ③ 最后放弃调研结果本身（方案和输入保住，那几个更常用）
          if (trimmed.result) {
            trimmed.result = { truncated: true, meta: (payload.result && payload.result.meta) || {} };
            try {
              encoded = JSON.stringify(trimmed);
              if (encoded.length <= 7000) return trimmed;
            } catch (e4) { /* 忽略 */ }
          }
          // ④ 还超就只存输入
          delete trimmed.plan; delete trimmed.result; delete trimmed.expandCandidates;
          trimmed.__resultsDropped = true;
          return trimmed;
        }
        return payload;
      };
      state.__saveDraft = function (immediate) {
        // ① 防抖：连打时不要每个字符都写一次 localStorage。
        //    勾选/下拉/生成结果是"点一下就定下来"的，传 true 立即写。
        // ② 静默写入（setModuleParamSilent）：走 setModuleParam 会 emit，
        //    App 订阅到就全量重渲染，输入框被重建 —— 于是"只能输入一个字"、
        //    还伴随页面跳回顶部（实测主人报的就是这两个症状）。
        if (state.__draftTimer) { clearTimeout(state.__draftTimer); state.__draftTimer = null; }
        var run = function () {
          var Store = getStore();
          if (!Store) return;
          var write = Store.setModuleParamSilent || Store.setModuleParam;
          if (typeof write !== 'function') return;
          write.call(Store, mod.id, 'researchDraft', state.__draftPayload());
        };
        if (immediate === true) run();
        else state.__draftTimer = setTimeout(function () { state.__draftTimer = null; run(); }, 250);
      };

      // 【防丢失 · 2026-11-29】600ms 防抖窗口内刷新/关标签，未落盘的输入就没了
      // （实测：打完字立刻刷新 → draft 为 null，检索式全丢）。
      // 页面卸载前强制 flush 一次。用 pagehide 而不只是 beforeunload：
      // 移动端/切后台时 beforeunload 不触发，pagehide 更可靠。
      state.__flushDraft = function () {
        if (state.__draftTimer) { clearTimeout(state.__draftTimer); state.__draftTimer = null; }
        var Store = getStore();
        if (!Store) return;
        var write = Store.setModuleParamSilent || Store.setModuleParam;
        if (typeof write !== 'function') return;
        // 【防覆盖 · 2026-11-29】卸载前 flush 只在"内存里确实有东西"时才写。
        // 实测的坑：刷新时若 state 还没从模块参数恢复完（或用户只是切了个标签），
        // 这次 flush 会拿空状态把已经存好的 draft 整个冲掉——表现就是
        // "刷新后刚生成的检索式和结果全没了，明明之前存过"。
        var hasContent = String(state.topic || '').trim()
          || String(state.query || '').trim()
          || state.plan || state.result
          || (Array.isArray(state.expandCandidates) && state.expandCandidates.length);
        if (!hasContent) return;
        write.call(Store, mod.id, 'researchDraft', state.__draftPayload());
      };
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('pagehide', state.__flushDraft);
        root.addEventListener('beforeunload', state.__flushDraft);
      }
    }

    if (!literatureSourceCache) {
      loadLiteratureSources(function (list) { if (list && list.length) render(); });
    }
    // 只发起探测。渲染末尾会按 runtimeMode 决定是否禁用检索，所以探测完成后
    // 再触发一次重绘，把"首次渲染时还没拿到模式"的情况更正过来。
    // 只在"刚拿到模式"的那一次重绘，用闩防止 render → panel → probe → render 递归。
    loadRuntimeMode(function (mode) {
      if (mode !== 'server' || state.__runtimePainted) return;
      state.__runtimePainted = true;
      try { render(); } catch (e) { /* 忽略 */ }
    });
    // 【知识库登录 · 2026-11-26】进面板时试着探测一次真实登录状态。
    // 成功 → 按服务器核验；失败（服务器无桌面）→ 自动退回本地标记，界面会写明。
    // 只探一次：accessProbe 里记着状态，不会每帧重打接口。
    if (accessProbe.state === 'idle') {
      probeAccessStatus(function () { render(); });
    }
    // 刷新后恢复：作业 id 记在模块参数上，候选清单按它重新拉回（否则初筛界面会丢）
    if (!state.jobId && mod.params && typeof mod.params.researchJobId === 'string') {
      state.jobId = mod.params.researchJobId;
    }
    if (!state.candidates && state.jobId) {
      researchGet('/api/literature/candidates?id=' + encodeURIComponent(state.jobId)).then(function (data) {
        state.candidates = (data && data.candidates) || [];
        state.sourceResults = (data && Array.isArray(data.sources)) ? data.sources : (state.sourceResults || []);
        state.keep = state.keep || state.candidates.map(function (c) { return c.id; });
        render();
      }).catch(function () { /* 拉不到就留空，用户可重新检索 */ });
    }
    var box = el('div', 'research-panel');

    // 状态条放在面板最上面：长等待时必须一眼看得见（免费通道单次调用可能 1–4 分钟）
    var statusBar = buildResearchStatusBar(mod, state);
    if (statusBar) box.appendChild(statusBar);

    var topicRow = el('label', 'research-field');
    topicRow.appendChild(el('span', 'research-label', '想法'));
    var topicInput = el('input', 'research-input');
    topicInput.type = 'text';
    topicInput.placeholder = '研究想法（哪怕只有一句话）';
    topicInput.value = state.topic || '';
    topicInput.addEventListener('input', function () { state.topic = topicInput.value; if (state.__saveDraft) state.__saveDraft(); });
    topicRow.appendChild(topicInput);
    // 冷启动：只有模糊想法时，让 AI 先出候选检索式
    var planBtn = el('button', 'quiet-button', state.planBusy ? '生成中…' : '生成检索式');
    planBtn.type = 'button';
    planBtn.disabled = state.planBusy === true;
    planBtn.addEventListener('click', function () {
      state.topic = topicInput.value.trim();
      runResearchPlan(mod);
      render();
    });
    topicRow.appendChild(planBtn);

    // 【修复 · 2026-11-26】进度与错误就显示在按钮旁边。
    // 原来这些消息渲染在面板最底部（检索按钮那一带），用户在顶部点「生成检索式」，
    // 提示出现在几百像素之外，加上重绘会把滚动位置重置——表现就是"点了啥也没出现"。
    // 现在紧贴按钮给一行状态：进行中带秒数，失败直接说原因。
    var planInline = el('span', 'research-plan-inline');
    if (state.planBusy) {
      var elapsed = state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0;
      planInline.setAttribute('data-tone', 'busy');
      planInline.textContent = '正在生成…' + (elapsed ? ' ' + elapsed + ' 秒' : '');
    } else if (state.planMessage) {
      var failed = /失败|未知|请先|未配置|错误/.test(state.planMessage);
      planInline.setAttribute('data-tone', failed ? 'error' : 'ok');
      planInline.textContent = state.planMessage;
    }
    if (planInline.textContent) topicRow.appendChild(planInline);

    box.appendChild(topicRow);

    // 【多源检索 · 2026-10-22】来源多选：开放 API 源（PubMed/OpenAlex 等）免验证码，
    // 与 Scholar 同批合并，重复条目按 DOI/标题去掉。
    // 【修复 · 2026-11-26】还没拿到来源清单时，不再假装"只有 Google Scholar 可选"——
    // 那会让用户以为平台只支持一个库（实测就是这个误解）。
    // 改为：加载中显示「正在读取来源…」，失败显示「读取失败 + 重试」。
    var sourceRow = el('div', 'research-sources');
    sourceRow.appendChild(el('span', 'research-label', '检索来源'));

    // pendingNote：来源清单还没到手。为真时不渲染检索式/检索按钮，
    // 但仍然渲染「导入清单」（离线兜底路径不依赖来源清单）。
    var pendingNote = false;
    if (!literatureSourceCache) {
      pendingNote = true;
      if (literatureSourceError) {
        sourceRow.appendChild(el('span', 'research-source-error',
          '来源清单读取失败：' + literatureSourceError));
        var retry = el('button', 'quiet-button', '重试');
        retry.type = 'button';
        retry.addEventListener('click', function () {
          // 【修复 · 2026-11-26】清掉错误信息，让下一次 render 走"读取中"分支。
          // 注意这里**不主动调 render()**：App 层订阅 Store 变更会触发全量重渲染，
          // 手动再加一次容易和它叠成递归（实测：连调 render 会撞进
          // refreshControls → getState → deepClone 的 Maximum call stack）。
          // 只负责发起请求，画面更新交给回调里的那一次 render。
          // 重试走 force：绕过所有短路条件，确保真的会重发请求
          literatureSourceError = '';
          literatureSourceRequested = false;
          loadLiteratureSources(function () {
            try { render(); } catch (e) { if (root.console) root.console.error('[chat] 重试后渲染失败', e); }
          }, true);
        });
        sourceRow.appendChild(retry);
      } else {
        sourceRow.appendChild(el('span', 'research-source-loading', '正在读取可用来源…'));
        // 【修复 · 2026-11-26】这里必须只在"确实还没开始请求"时发起一次。
        // 原来无条件调 loadLiteratureSources：它在加载中会同步回调 cb(null)，
        // cb 里又是 render()，render 又走到这一行——形成无限同步递归，
        // 最终在 deepClone 处爆栈（实测栈：render→refreshControls→getState→deepClone）。
        // 【修复 · 2026-11-26】只要缓存里还没有清单，就允许再触发一次加载。
        // 原来用 literatureSourceRequested 一次性守卫，但刷新后首次 render 落在
        // "请求已发出、还没回来"的窗口里，守卫被置 true 后再没人重画，
        // 界面就永远停在「正在读取可用来源…」（实测：缓存里其实已经有 5 个来源了）。
        // 现在改成：加载中不发新请求（防递归），但加载结束后缓存仍空就再试。
        if (!literatureSourceLoading) {
          literatureSourceRequested = true;
          loadLiteratureSources(function () {
            try { render(); } catch (e) { if (root.console) root.console.error('[chat] 来源就绪后渲染失败', e); }
          });
        }
      }
      box.appendChild(sourceRow);
      box.appendChild(el('div', 'research-sources-pending',
        '来源清单就绪后才能填写检索式并检索。先用下面的导入清单也可以继续工作。'));
    }
    var sourceOptions = literatureSourceCache || [];
    for (var si = 0; si < sourceOptions.length; si++) {
      (function (source) {
        var wrap = el('label', 'research-source');
        var cb = el('input', 'research-check');
        cb.type = 'checkbox';
        cb.checked = state.sources.indexOf(source.key) >= 0;
        cb.addEventListener('change', function () {
          var next = state.sources.slice();
          var at = next.indexOf(source.key);
          if (cb.checked && at < 0) next.push(source.key);
          if (!cb.checked && at >= 0) next.splice(at, 1);
          if (!next.length) {
            cb.checked = true;
            state.message = '至少保留一个检索来源';
            render();
            return;
          }
          state.sources = next;
          state.message = '';
          if (state.__saveDraft) state.__saveDraft(true);
          render();
        });
        wrap.appendChild(cb);
        wrap.appendChild(el('span', 'research-source-label', source.label || source.key));
        if (source.access === 'api') wrap.appendChild(el('span', 'research-source-tag', '免验证'));
        // 【来源可达性 · 2026-11-28】服务器到不了的库提前标出来。勾了也能继续
        // （检索时会跳过并说明），但用户应该在点之前就知道这台机器用不了它。
        if (source.reachable === false) {
          wrap.appendChild(el('span', 'research-source-unreachable', '本机不可达'));
          wrap.title = (source.label || source.key) + ' 在这台机器上无法访问，勾选后会被跳过；'
            + '请换一台能访问该库的机器，或配置 LITERATURE_PROXY 代理。';
        }
        sourceRow.appendChild(wrap);
      })(sourceOptions[si]);
    }
    if (!pendingNote) box.appendChild(sourceRow);

    // 【知识库登录 · 2026-11-26】未登录提醒（红字）挂在检索来源这一行右侧，
    // 紧跟在勾选框后面，用户勾上就知道还差哪一步。
    if (!pendingNote) {
      var unready = unreadySelected(state.sources);
      if (unready.length) {
        var warn = el('span', 'research-source-warn',
          '暂无' + unready.map(function (item) { return item.label; }).join('、') + '知识库权限，请在下方登录对应知识库');
        sourceRow.appendChild(warn);
      }
    }

    // 【知识库登录 · 2026-11-26】登录按钮行：放在「检索来源」与「通用检索式」之间。
    // 只列需要机构权限的四个库；Google Scholar 不用登录，所以不放按钮。
    if (!pendingNote) {
      var loginRow = el('div', 'research-login-row');
      loginRow.appendChild(el('span', 'research-login-label', '登录对应知识库：'));
      var ACCESS_BUTTONS = [
        ['cnki', '知网', 'cnki'],
        ['wanfang', '万方', 'institution'],
        ['wos', 'Web of Science', 'wos'],
        ['scopus', 'Scopus', 'scopus']
      ];
      ACCESS_BUTTONS.forEach(function (spec) {
        var sourceKey = spec[0], label = spec[1], target = spec[2];
        var st = accessStateOf(sourceKey);
        var btn = el('button', 'quiet-button research-login-btn');
        btn.type = 'button';
        btn.setAttribute('data-source', sourceKey);
        btn.setAttribute('data-signed', st.signed ? 'true' : 'false');
        // 已登录的库按钮变淡并加勾，一眼看出还差哪个
        btn.textContent = (st.signed ? '✓ ' : '') + label;
        if (st.signed) btn.title = st.source === 'probe' ? '服务器已核验：该库已登录' : '你标记为已登录';
        else btn.title = '在你自己浏览器打开「' + label + '」的官方登录页';
        btn.addEventListener('click', function () {
          // 点击 = 打开登录页；同时记一个本地标记，供"探测不可用"时使用。
          // 标记只是"你说你登了"，不是服务器核验结果——界面上会写明。
          openAccessPageHere(label, target).then(function () {
            writeAccessMark(target, true);
            state.message = '已打开「' + label + '」登录页，请在新标签页完成登录，然后回到这里继续';
            render();
          }).catch(function (error) {
            state.message = '打开登录页失败：' + (error && error.message ? error.message : '网络异常');
            render();
          });
        });
        loginRow.appendChild(btn);
      });

      // 小字说明判断依据：探测到了就说"服务器已核验"，没探测到就说清是自报
      var basis = el('span', 'research-login-basis');
      if (accessProbe.results) basis.textContent = '（状态：服务器已核验）';
      else if (accessProbe.unsupported) basis.textContent = '（服务器无法核验，按你自己标记判断）';
      else basis.textContent = '（点按钮会打开该库官方登录页）';
      loginRow.appendChild(basis);

      box.appendChild(loginRow);
    }

    var multiSource = state.sources.length > 1 || state.sources[0] !== 'google-scholar';
    var queryRow = el('label', 'research-field');
    queryRow.appendChild(el('span', 'research-label', multiSource ? '通用检索式' : '检索式'));
    var queryInput = el('input', 'research-input');
    queryInput.type = 'text';
    queryInput.placeholder = multiSource
      ? '未单列检索式的来源用它，如 "soil organic carbon" fertilization'
      : 'Google Scholar 检索式，如 ("long-term fertilization") "soil organic carbon"';
    queryInput.value = state.query || '';
    queryInput.addEventListener('input', function () { state.query = queryInput.value; if (state.__saveDraft) state.__saveDraft(); });
    queryRow.appendChild(queryInput);
    box.appendChild(queryRow);

    // 多源时逐源显示检索式：不同来源语法不通用（PubMed 用字段标签、OpenAlex 用自然语言）。
    if (multiSource) {
      var perSourceBox = el('div', 'research-per-source');
      for (var psi = 0; psi < state.sources.length; psi++) {
        (function (key) {
          var row = el('label', 'research-field');
          row.appendChild(el('span', 'research-label', researchSourceLabel(key) + ' 检索式'));
          var input = el('input', 'research-input');
          input.type = 'text';
          input.placeholder = key === 'google-scholar' ? '同通用检索式' : '留空则用通用检索式';
          input.value = state.perSource[key] || '';
          input.addEventListener('input', function () { state.perSource[key] = input.value; if (state.__saveDraft) state.__saveDraft(); });
          row.appendChild(input);
          perSourceBox.appendChild(row);
        })(state.sources[psi]);
      }
      box.appendChild(perSourceBox);
    }

    // 检索规模：测试运行只取 10 条/源；正式检索可放大候选数或翻到末页。
    var modeRow = el('label', 'research-field');
    modeRow.appendChild(el('span', 'research-label', '规模'));
    var modeSelect = el('select', 'research-input research-select');
    modeSelect.setAttribute('aria-label', '检索规模');
    [['test', '测试运行（每来源最多 10 条）'],
      ['count:50', '正式检索（每来源最多 50 条）'],
      ['count:100', '正式检索（每来源最多 100 条）'],
      ['end', '正式检索（到可访问末页）']].forEach(function (pair) {
      var option = el('option', null, pair[1]);
      option.value = pair[0];
      modeSelect.appendChild(option);
    });
    modeSelect.value = state.searchMode === 'formal'
      ? (state.stopMode === 'end' ? 'end' : 'count:' + (state.perSourceLimit || 100))
      : 'test';
    modeSelect.disabled = state.busy === true;
    modeSelect.addEventListener('change', function () {
      var value = modeSelect.value;
      if (value === 'end') {
        state.searchMode = 'formal'; state.stopMode = 'end'; state.perSourceLimit = null;
      } else if (value.indexOf('count:') === 0) {
        state.searchMode = 'formal'; state.stopMode = 'count'; state.perSourceLimit = Number(value.slice(6)) || 100;
      } else {
        state.searchMode = 'test'; state.stopMode = 'count'; state.perSourceLimit = 10;
      }
      if (state.__saveDraft) state.__saveDraft();
      render();
    });
    modeRow.appendChild(modeSelect);
    box.appendChild(modeRow);
    if (state.searchMode === 'formal') {
      box.appendChild(el('div', 'research-status',
        state.stopMode === 'end'
          ? '正式检索会逐页翻到来源可访问末页，可能较久；遇到登录/验证/权限会暂停并保留已下载候选。'
          : '正式检索按每来源 ' + state.perSourceLimit + ' 条上限分页获取；遇到登录/验证/权限会暂停并保留已下载候选。'));
    }

    // 候选检索式（冷启动结果）：点一条即填入检索式框
    if (state.plan && state.plan.queries && state.plan.queries.length) {
      var planBox = el('div', 'research-plans');
      for (var pi = 0; pi < state.plan.queries.length; pi++) {
        (function (item) {
          var row = el('div', 'research-plan');
          var use = el('button', 'quiet-button', '用这条');
          use.type = 'button';
          use.addEventListener('click', function () {
            state.query = item.query;
            render();
          });
          row.appendChild(el('span', 'research-plan-query', item.query));
          if (item.rationale) row.appendChild(el('span', 'research-plan-why', item.rationale));
          row.appendChild(use);
          planBox.appendChild(row);
        })(state.plan.queries[pi]);
      }
      box.appendChild(planBox);
    }

    // 【多源检索 · 2026-10-22】按来源分化的检索计划：每个来源一条，按该源语法写。
    var planPerSource = (state.plan && Array.isArray(state.plan.perSource)) ? state.plan.perSource : [];
    var selectedPlans = planPerSource.filter(function (item) {
      return item && state.sources.indexOf(item.source) >= 0;
    });
    if (selectedPlans.length) {
      var psBox = el('div', 'research-plans');
      psBox.appendChild(el('div', 'research-plan-title', '按来源的检索式（点「用这条」填入该源）'));
      for (var ppi = 0; ppi < selectedPlans.length; ppi++) {
        (function (item) {
          var row = el('div', 'research-plan');
          row.appendChild(el('span', 'research-plan-source', researchSourceLabel(item.source)));
          row.appendChild(el('span', 'research-plan-query', item.query));
          if (item.rationale) row.appendChild(el('span', 'research-plan-why', item.rationale));
          var use = el('button', 'quiet-button', '用这条');
          use.type = 'button';
          use.addEventListener('click', function () {
            state.perSource[item.source] = item.query;
            if (item.source === 'google-scholar') state.query = item.query;
            render();
          });
          row.appendChild(use);
          psBox.appendChild(row);
        })(selectedPlans[ppi]);
      }
      box.appendChild(psBox);
    }
    if (state.planMessage) box.appendChild(el('div', 'research-status', state.planMessage));
    // 当前用的哪个模型通道（慢的时候主人一眼能看出是不是走了慢通道）
    if (state.model) box.appendChild(el('div', 'research-model', '当前模型：' + state.model));

    var actions = el('div', 'research-actions');
    var runBtnLabel = state.busy
      ? '调研中…'
      : (runtimeMode === 'server' ? '开放库检索（OpenAlex + PubMed）' : '检索');
    var runBtn = el('button', 'status-btn status-btn-primary', runBtnLabel);
    runBtn.type = 'button';
    runBtn.disabled = state.busy === true || (runtimeMode !== 'server' && pendingNote);
    if (runtimeMode !== 'server' && pendingNote) runBtn.title = '来源清单还没读取到，暂时不能检索';
    if (runtimeMode === 'server') {
      runBtn.title = '在线上通过 OpenAlex + PubMed 开放接口直接检索文献并进入初筛与要点抽取';
    }
    runBtn.addEventListener('click', function () {
      state.topic = topicInput.value.trim();
      state.query = queryInput.value.trim();
      if (runtimeMode === 'server') {
        runServerOpenResearch(mod);
      } else {
        runResearch(mod);
      }
      render();
    });
    actions.appendChild(runBtn);
    if (runtimeMode !== 'server') {
      var syncBtn = el('button', 'quiet-button research-sync-btn', '同步到服务器');
      syncBtn.type = 'button';
      syncBtn.title = '把这个任务的候选与调研结果整体传到服务器（老师就能看到）';
      syncBtn.addEventListener('click', function () {
        syncJobToServer(mod, state, syncBtn);
      });
      actions.appendChild(syncBtn);
    }
    if (runtimeMode === 'server') {
      actions.appendChild(el('span', 'research-runtime-note',
        '线上模式可直接用 OpenAlex + PubMed 检索全球文献并继续初筛、抽要点和凝练问题；'
        + '如需知网/万方/WoS/Scopus 抓取，可在本机跑完后点「同步到服务器」或直接用下方「导入清单」。'));
    }
    // 【待处理来源 · 2026-11-28】有来源要求人工登录/过验证码时，直接给一个按钮打开
    // 那个页面。原来只写一句「可到文献挖掘面板继续」，但用户就在九步面板里，
    // 不知道该去哪点——实测主人 2026-11-28 卡在这里。
    // 【远程操作 · 2026-11-29】服务器上的浏览器是 headless 的，"打开页面"等于什么都没发生
    // （实测主人点了就是这个反应）。改为在网页内嵌画面 + 转发鼠标，直接在这里过验证。
    if (state.pendingLogin && state.pendingLogin.jobId) {
      var openBtn = el('button', 'quiet-button research-open-pending',
        '打开待处理页面（' + state.pendingLogin.labels.join('、') + '）');
      openBtn.type = 'button';
      // 【本机就用真浏览器 · 2026-11-29 主人要求】本机模式下不要远程面板：
      // 直接把本机 Chrome 调到前台，就像以前那样操作，不弹网页里那个嵌画面板。
      // 只有服务器（headless、没有窗口可看）才需要远程操作面板。
      var needRemotePanel = runtimeMode === 'server';
      openBtn.title = needRemotePanel
        ? (state.pendingLogin.needsVerification
          ? '在面板里直接拖动滑块完成验证，然后回来点「检索」继续'
          : '在面板里登录机构账号，然后回来点「检索」继续')
        : '在本机浏览器里完成验证/登录，然后回来点「检索」继续';
      openBtn.addEventListener('click', function () {
        openBtn.disabled = true;
        openBtn.textContent = '正在打开…';
        researchPost('/api/literature/browser', { id: state.pendingLogin.jobId })
          .then(function () {
            if (needRemotePanel) {
              // 服务器：headless 浏览器没有窗口，只能把画面搬进网页
              var live = root.BrowserLive;
              if (live && typeof live.open === 'function') {
                live.open({
                  title: '远程操作检索浏览器 · ' + state.pendingLogin.labels.join('、'),
                  hint: state.pendingLogin.needsVerification
                    ? '在下面的画面里直接拖动滑块完成验证；通过后关掉本窗口，回来点「检索」继续。'
                    : '在下面的画面里登录机构账号；登录完成后关掉本窗口，回来点「检索」继续。'
                });
                state.message = '已在远程面板中打开「' + state.pendingLogin.labels.join('、') + '」，处理完回来点「检索」继续';
              } else {
                state.message = '已打开「' + state.pendingLogin.labels.join('、') + '」，完成验证后回来点「检索」继续';
              }
            } else {
              // 本机：服务端已经把 Chrome 调到前台了，什么都不用再打开
              state.message = '已在本机浏览器打开「' + state.pendingLogin.labels.join('、')
                + '」，完成验证/登录后回来点「检索」继续';
            }
          })
          .catch(function (error) {
            state.message = '打开待处理页面失败：' + ((error && error.message) || '网络异常');
          })
          .then(function () {
            openBtn.disabled = false;
            openBtn.textContent = '打开待处理页面（' + state.pendingLogin.labels.join('、') + '）';
            render();
          });
      });
      actions.appendChild(openBtn);
    }
    if (state.message) actions.appendChild(el('span', 'research-status', state.message));
    box.appendChild(actions);

    // 【多源检索 · 2026-10-22】逐源命中/失败：混合检索时一眼看出是哪个源没拿到。
    if (state.sourceResults && state.sourceResults.length) {
      var srcBox = el('div', 'research-source-results');
      for (var sri = 0; sri < state.sourceResults.length; sri++) {
        (function (meta) {
          var status = String(meta.status || '');
          // 【待处理来源 · 2026-11-29】pending 是"还没轮到它跑"，不是失败。
          // 原来一律标红写"失败 — pending"，看起来像出错，实际只是排队。
          var isPending = status === 'pending' || status === 'running';
          var failed = !isPending && status !== 'ok' && status !== 'no_results';
          // 【来源可达性 · 2026-11-28】「本机网络到不了这个库」和「登录/验证没过」
          // 是两件事：前者换谁也修不好，只能换机器或配代理；后者点登录就行。
          // 后端把原因写进 reason（source_unreachable），这里据此给出可执行的下一步，
          // 不再让用户对着一条"失败"猜。
          var detail = String(meta.error || '');
          if (failed && meta.reason === 'source_unreachable') {
            detail = '本机网络无法访问该站' + (detail ? '（' + detail + '）' : '')
              + '；请换一台能访问的机器检索，或取消勾选此来源';
          } else if (failed) {
            detail = detail || status || '未知原因';
          }
          var text = (meta.label || meta.source_key || '来源') + '：'
            + (isPending ? '排队中'
              : (failed ? ('失败 — ' + detail) : (Number(meta.count || 0) + ' 条')));
          var cls = 'research-source-result'
            + (meta.reason === 'source_unreachable' ? ' research-source-result-unreachable' : '')
            + (failed ? ' research-source-result-fail' : '');
          srcBox.appendChild(el('span', cls, text));
        })(state.sourceResults[sri]);
      }
      box.appendChild(srcBox);
    }

    // 人工初筛：检索完成后列出候选，勾掉不相关的再抽要点
    if (state.candidates && state.candidates.length) {
      var list = el('div', 'research-screening');
      // 【抓取归本机 · 2026-11-29】导出候选清单：本机抓完后带到服务器导入，
      // 这样老师能在服务器上看到检索结果，而抓取发生在能过验证码的那台机器上。
      if (state.jobId) {
        var exportRow = el('div', 'research-export-row');
        var csvA = el('a', 'quiet-button research-export-btn', '导出候选清单（CSV）');
        csvA.href = '/api/literature/download?id=' + encodeURIComponent(state.jobId) + '&name=candidates.csv';
        csvA.setAttribute('download', 'candidates.csv');
        var jsonA = el('a', 'quiet-button research-export-btn', '导出（JSON）');
        jsonA.href = '/api/literature/download?id=' + encodeURIComponent(state.jobId) + '&name=candidates.json';
        jsonA.setAttribute('download', 'candidates.json');
        exportRow.appendChild(csvA);
        exportRow.appendChild(jsonA);
        exportRow.appendChild(el('span', 'research-export-hint',
          '要在服务器上给老师看：下载后用「导入清单」传上去'));
        list.appendChild(exportRow);
      }
      list.appendChild(el('div', 'research-screening-title',
        '初筛：勾掉不要读的（' + state.candidates.length + ' 篇候选）'));
      for (var ci = 0; ci < state.candidates.length; ci++) {
        (function (item) {
          var row = el('label', 'research-screen-row');
          var cb = el('input', 'research-check');
          cb.type = 'checkbox';
          cb.checked = state.keep ? state.keep.indexOf(item.id) >= 0 : true;
          cb.addEventListener('change', function () {
            var keep = state.keep || state.candidates.map(function (c) { return c.id; });
            var at = keep.indexOf(item.id);
            if (cb.checked && at < 0) keep.push(item.id);
            if (!cb.checked && at >= 0) keep.splice(at, 1);
            state.keep = keep;
          });
          row.appendChild(cb);
          row.appendChild(el('span', 'research-screen-title', item.title || '(无标题)'));
          var meta = [item.authors, item.year, item.venue].filter(Boolean).join(' · ');
          if (meta) row.appendChild(el('span', 'research-screen-meta', meta));
          if (item.expanded) {
            var relLabels = (item.seed_relations && item.seed_relations.length ? item.seed_relations : [item.seed_relation])
              .filter(Boolean).map(seedRelationLabel).join(' / ');
            row.appendChild(el('span', 'research-seed-badge', '以文献扩展' + (relLabels ? ' · ' + relLabels : '')));
          }
          list.appendChild(row);
        })(state.candidates[ci]);
      }
      var screenActions = el('div', 'research-actions');
      var screenBtn = el('button', 'status-btn status-btn-primary', state.screeningBusy ? '抽取中…' : '确认初筛并生成要点');
      screenBtn.type = 'button';
      screenBtn.disabled = state.screeningBusy === true;
      screenBtn.addEventListener('click', function () {
        runResearchScreen(mod);
        render();
      });
      screenActions.appendChild(screenBtn);
      // 【进度就地显示 · 2026-11-30】状态条在面板最上面，而按钮在候选列表底部——
      // 点完滚在这里的人完全看不到"抽取中…"，观感就是"点了什么都没发生"。
      // 所以在按钮旁边也放一份实时进度（秒数每秒刷新）。
      if (state.screeningBusy) {
        var inlineId = 'research-screen-progress-' + mod.id;
        var inline = el('span', 'research-inline-progress', researchStatusText(state));
        inline.id = inlineId;
        screenActions.appendChild(inline);
      } else if (state.message) {
        // 完成/失败后把结果也留在按钮旁边，不用往上翻。
        screenActions.appendChild(el('span', 'research-inline-progress', state.message));
      }
      list.appendChild(screenActions);
      box.appendChild(list);
    }

    // 【文献清单导入 · 2026-10-21】知网/万方/WoS/Scopus 检索不到（登录态+验证码+订阅），
    // 唯一诚实的路径是：用自己账号在源站检索 → 导出 RIS/BibTeX/CSV → 在这里导入候选池。
    var importRow = el('div', 'research-import');
    var importLabel = el('span', 'research-import-label', '检索不到的源（知网/万方等）：');
    importRow.appendChild(importLabel);
    var srcSelect = el('select', 'research-import-select');
    [['cnki', '知网'], ['wanfang', '万方'], ['web-of-science', 'Web of Science'], ['scopus', 'Scopus']].forEach(function (pair) {
      var opt = el('option', null, pair[1]);
      opt.value = pair[0];
      srcSelect.appendChild(opt);
    });
    importRow.appendChild(srcSelect);
    var fileInput = el('input', 'research-import-file');
    fileInput.type = 'file';
    fileInput.accept = '.ris,.bib,.bibtex,.csv,.txt';
    fileInput.style.display = 'none';
    var importBtn = el('button', 'quiet-button', state.importBusy ? '导入中…' : '导入清单');
    importBtn.type = 'button';
    importBtn.disabled = state.importBusy === true;
    importBtn.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var file = fileInput.files && fileInput.files[0];
      if (file) importLiteratureList(mod, file, srcSelect.value);
      fileInput.value = '';
    });
    importRow.appendChild(importBtn);
    importRow.appendChild(fileInput);
    if (state.importMessage) importRow.appendChild(el('span', 'research-status', state.importMessage));
    box.appendChild(importRow);

    // 【以文献找文献 · 2026-10-23】从种子文献向外扩：参考文献 / 被引 / 相似。
    // 适合「已有一篇关键论文，想把整个小领域捞全」；扩展结果并入同一候选池。
    var expandRow = el('div', 'research-import research-expand');
    expandRow.appendChild(el('span', 'research-import-label', '以文献找文献：'));
    var expandInput = el('input', 'research-input research-expand-input');
    expandInput.type = 'text';
    expandInput.placeholder = 'DOI / PMID / 论文链接，或论文标题';
    expandInput.value = state.expandSeed || '';
    expandInput.addEventListener('input', function () { state.expandSeed = expandInput.value; });
    expandRow.appendChild(expandInput);
    [['reference', '参考文献'], ['citing', '被引'], ['similar', '相似']].forEach(function (pair) {
      var wrap = el('label', 'research-source');
      var cb = el('input', 'research-check');
      cb.type = 'checkbox';
      cb.checked = (state.expandRelations || []).indexOf(pair[0]) >= 0;
      cb.addEventListener('change', function () {
        var next = (state.expandRelations || []).slice();
        var at = next.indexOf(pair[0]);
        if (cb.checked && at < 0) next.push(pair[0]);
        if (!cb.checked && at >= 0) next.splice(at, 1);
        state.expandRelations = next;
      });
      wrap.appendChild(cb);
      wrap.appendChild(el('span', 'research-source-label', pair[1]));
      expandRow.appendChild(wrap);
    });
    var expandLimit = el('select', 'research-import-select');
    [[20, '每类 20 条'], [50, '每类 50 条'], [100, '每类 100 条']].forEach(function (pair) {
      var opt = el('option', null, pair[1]);
      opt.value = String(pair[0]);
      expandLimit.appendChild(opt);
    });
    expandLimit.value = String(state.expandLimit || 50);
    expandLimit.addEventListener('change', function () { state.expandLimit = Number(expandLimit.value) || 50; });
    expandRow.appendChild(expandLimit);
    var expandBtn = el('button', 'quiet-button', state.expandBusy ? '扩展中…' : '扩展候选池');
    expandBtn.type = 'button';
    expandBtn.disabled = state.expandBusy === true || !state.jobId;
    if (!state.jobId) expandBtn.title = '请先完成一次检索或导入清单后再扩展候选池';
    expandBtn.addEventListener('click', function () {
      state.expandSeed = expandInput.value.trim();
      expandLiterature(mod);
      render();
    });
    expandRow.appendChild(expandBtn);
    if (state.expandMessage) expandRow.appendChild(el('span', 'research-status', state.expandMessage));
    box.appendChild(expandRow);
    if (state.expandCandidates && state.expandCandidates.length) {
      var seedPick = el('div', 'research-plans');
      seedPick.appendChild(el('div', 'research-plan-title', '标题匹配到这些文献，点一条确认种子：'));
      for (var sci = 0; sci < state.expandCandidates.length; sci++) {
        (function (item) {
          var row = el('div', 'research-plan');
          var metaText = [item.authors, item.year, item.venue].filter(Boolean).join(' · ');
          row.appendChild(el('span', 'research-plan-query', item.title || '(无标题)'));
          if (metaText) row.appendChild(el('span', 'research-plan-why', metaText));
          var use = el('button', 'quiet-button', '用这篇');
          use.type = 'button';
          use.addEventListener('click', function () {
            var value = item.doi || item.openalex_id || item.url || '';
            if (!value) return;
            state.expandSeed = value;
            state.expandCandidates = null;
            expandLiterature(mod, value);
            render();
          });
          row.appendChild(use);
          seedPick.appendChild(row);
        })(state.expandCandidates[sci]);
      }
      box.appendChild(seedPick);
    }

    if (state.result) {
      var sum = el('div', 'research-summary');
      var meta2 = state.result.meta || {};
      sum.appendChild(el('div', 'research-summary-line',
        '文献 ' + (meta2.candidate_count || 0) + ' 篇（有全文 ' + (meta2.with_fulltext || 0) + ' 篇）'
        + '｜要点 ' + ((state.result.notes || []).length) + ' 条'
        + '｜空白 ' + ((state.result.gaps || []).length) + ' 条'
        + '｜风险 ' + (((state.result.risks || []).length)) + ' 条'));
      // 产物可直接下载（服务端只放行已登记的 research/* 文件）
      var files = state.result.files || [];
      if (files.length && state.jobId) {
        var links = el('div', 'research-files');
        for (var fi = 0; fi < files.length; fi++) {
          (function (name) {
            var a = el('a', 'research-file-link', name.replace(/^research\//, ''));
            a.href = '/api/literature/download?id=' + encodeURIComponent(state.jobId) + '&name=' + encodeURIComponent(name);
            a.setAttribute('download', '');
            links.appendChild(a);
          })(files[fi]);
        }
        sum.appendChild(links);
      }
      var risks = state.result.risks || [];
      if (risks.length) {
        var riskBox = el('div', 'research-risks');
        riskBox.appendChild(el('div', 'research-screening-title', '合并 / 比较前要核对的风险（' + risks.length + ' 条）'));
        for (var ri = 0; ri < Math.min(risks.length, 6); ri++) {
          var risk = risks[ri] || {};
          riskBox.appendChild(el('div', 'research-risk-line',
            '【' + (risk.kind || '其他') + '】' + (risk.statement || '')
            + (risk.why_it_matters ? ' — ' + risk.why_it_matters : '')));
        }
        sum.appendChild(riskBox);
      }
      box.appendChild(sum);
    }
    return box;
  }

  function collabAuthHeaders(base) {
    var headers = Object.assign({}, base || {});
    try {
      var tok = root.Collab && typeof root.Collab.getState === 'function' ? root.Collab.getState().token : '';
      if (tok) headers.Authorization = 'Bearer ' + tok;
    } catch (e) { /* 忽略 */ }
    return headers;
  }

  function researchPost(url, body, signal) {
    return fetch(url, {
      method: 'POST',
      headers: collabAuthHeaders({ 'Content-Type': 'application/json', 'X-Workbench': '1' }),
      body: JSON.stringify(body),
      signal: signal
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('服务返回 HTTP ' + response.status));
        return data;
      });
    });
  }

  async function researchModelPost(mod, url, body, signal) {
    var fields = root.ResearchModel.fields(mod);
    // Older servers silently ignore a new backend field. Verify dispatch
    // support before giving the selected service any research material.
    var capabilities;
    try { capabilities = await researchGet('/api/research/capabilities'); } catch (_) {}
    if (!capabilities || !capabilities.backends?.includes(fields.backend)) {
      throw new Error('当前后台尚未加载多模型功能，请更新工作台后台后重试。');
    }
    if (fields.backend === 'workbuddy' && !capabilities.workBuddyConfigured) {
      throw new Error('腾讯 WorkBuddy 尚未授权，请在研序服务端配置 WORKBUDDY_ACCESS_TOKEN。');
    }
    return researchPost(url, Object.assign({}, body, fields), signal);
  }

  function researchGet(url) {
    return fetch(url, { headers: collabAuthHeaders({ 'X-Workbench': '1' }) }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('服务返回 HTTP ' + response.status));
        return data;
      });
    });
  }

  /** 环节① · 冷启动：模糊想法 → 候选检索式（人在几条里挑一条）。 */
  function runResearchPlan(mod) {
    var state = uiOf(mod.id).research;
    if (!state || state.planBusy) return;
    if (!state.topic) {
      state.planMessage = '先写一句你的研究想法';
      render();
      return;
    }
    state.planBusy = true;
    state.phase = '正在拆解想法、生成候选检索式';
    state.startedAt = Date.now();
    state.planMessage = '拆解中…';
    state.abort = new AbortController();
    render();
    startResearchTimer(mod);
    researchModelPost(mod, '/api/literature/research-plan', { idea: state.topic, sources: state.sources }, state.abort.signal)
      .then(function (plan) {
        stopResearchTimer();
        state.planBusy = false;
        state.phase = '';
        state.startedAt = 0;
        state.plan = plan;
        // 生成结果立刻落盘（immediate）：这时用户最可能去刷新看别的，
        // 丢了就得再等几十秒重跑。
        if (state.__saveDraft) state.__saveDraft(true);
        // 模型给的按源检索式直接落到各源输入框；通用检索式只在用户还没填时补上。
        if (plan && Array.isArray(plan.perSource)) {
          for (var i = 0; i < plan.perSource.length; i++) {
            var item = plan.perSource[i];
            if (!item || !item.source || !item.query) continue;
            state.perSource[item.source] = item.query;
            if (item.source === 'google-scholar' && !String(state.query || '').trim()) state.query = item.query;
          }
        }
        if (!String(state.query || '').trim() && plan && plan.queries && plan.queries.length) {
          state.query = plan.queries[0].query;
        }
        state.model = modelLabel(plan && plan.config);
        state.planMessage = plan && plan.dimensions && plan.dimensions.length
          ? ('检索维度：' + plan.dimensions.map(function (d) { return d.name; }).join('、'))
          : '';
        render();
      })
      .catch(function (error) {
        stopResearchTimer();
        state.planBusy = false;
        state.phase = '';
        state.startedAt = 0;
        state.planMessage = (error && error.name === 'AbortError')
          ? '已取消'
          : '拆解失败：' + ((error && error.message) || '未知错误');
        render();
      });
  }

  /**
   * 环节①：检索 → 列出候选 → 人工初筛 → 抽要点与空白。
   * 检索完成后不直接抽取：先让人勾掉不相关的（省模型调用，也更准）。
   */
  function runResearch(mod) {
    var state = uiOf(mod.id).research;
    if (!state || state.busy) return;
    var sources = (Array.isArray(state.sources) && state.sources.length) ? state.sources.slice() : ['google-scholar'];
    var query = String(state.query || '').trim() || String(state.perSource[sources[0]] || '').trim();
    if (!state.topic || !query) {
      state.message = '请先填想法与检索式（检索式可以点「生成检索式」自动生成）';
      render();
      return;
    }
    var sourceQueries = {};
    for (var qi = 0; qi < sources.length; qi++) {
      var custom = String(state.perSource[sources[qi]] || '').trim();
      if (custom) sourceQueries[sources[qi]] = custom;
    }

    // 先构造 config —— 它与「逐项核查」里看到的内容必须**完全一致**，
    // 服务端会逐字节比对，不一致会回 REVIEW_CONFIG_MISMATCH。
    var searchConfig = {
      topic: state.topic, query: query, sources: sources,
      sourceQueries: sourceQueries, limit: 10
    };
    if (state.searchMode === 'formal') {
      searchConfig.searchMode = 'formal';
      searchConfig.stopMode = state.stopMode === 'end' ? 'end' : 'count';
      searchConfig.perSourceLimit = state.stopMode === 'end' ? null : Number(state.perSourceLimit || 100);
    }

    // 【继续而非重跑 · 2026-11-29】点检索永远 start() 会新建作业从第一个来源重跑，
    // 于是"我明明登录了、验证也过了"的进度作废，又让人拖滑块（主人实测）。
    // 先看现有作业是不是还在等同一份配置的人工处理；是就带 resumeCurrent 继续它，
    // 只重读那个已登录/已验证的标签页（服务端会传 --scrape-current）。
    var prevJobId = (state.pendingLogin && state.pendingLogin.jobId)
      || (mod.params && typeof mod.params.researchJobId === 'string' ? mod.params.researchJobId : '');
    var readiness = prevJobId
      ? researchGet('/api/literature/candidates?id=' + encodeURIComponent(prevJobId)).catch(function () { return null; })
      : Promise.resolve(null);

    readiness.then(function (data) {
      var waiting = (data && Array.isArray(data.sources)) ? data.sources.filter(function (meta) {
        var status = String((meta && meta.status) || '');
        return meta && status !== 'ok' && status !== 'no_results'
          && (meta.reason === 'verification' || meta.reason === 'login');
      }) : [];
      if (!waiting.length) {
        askReviewThenStart(mod, state, searchConfig, false);
        return;
      }
      // 核对配置是否一致：不一致就不能续跑（那是另一个检索任务了）
      var sameConfig = true;
      try {
        var saved = (data && data.config) || null;
        if (saved && Array.isArray(saved.sources)) {
          sameConfig = String(saved.query || '') === String(searchConfig.query || '')
            && saved.sources.join(',') === searchConfig.sources.join(',');
        }
      } catch (e) { sameConfig = true; }
      if (!sameConfig) { askReviewThenStart(mod, state, searchConfig, false); return; }
      state.message = '继续上一轮（' + waiting.map(function (m) { return m.label || m.source_key; }).join('、')
        + ' 已登录/已验证，只重读那一页，不再重新验证）…';
      render();
      askReviewThenStart(mod, state, searchConfig, true);
    });
  }

  /** 线上模式直接走 OpenAlex + PubMed 开放接口检索，产出标准候选作业并进入初筛与要点抽取。 */
  function runServerOpenResearch(mod) {
    var state = uiOf(mod.id).research;
    if (!state || state.busy) return;
    var queryText = (state.query || state.topic || '').trim();
    if (!queryText) {
      state.message = '请先输入研究想法或检索词，再点击检索';
      render();
      return;
    }
    state.busy = true;
    state.phase = '正在通过 OpenAlex + PubMed 开放接口检索';
    state.startedAt = Date.now();
    state.message = '正在检索 OpenAlex + PubMed…';
    state.result = null;
    state.candidates = null;
    state.keep = null;
    state.sourceResults = null;
    state.pendingLogin = null;
    state.abort = new AbortController();
    render();
    startResearchTimer(mod);

    researchPost('/api/literature/open-research-job', {
      topic: state.topic || queryText,
      query: queryText,
      source: 'all'
    }, state.abort.signal).then(function (data) {
      stopResearchTimer();
      state.busy = false;
      state.phase = '';
      state.startedAt = 0;
      var jobId = data && data.job && data.job.id ? data.job.id : '';
      var list = Array.isArray(data && data.candidates) ? data.candidates : [];
      state.jobId = jobId;
      state.candidates = list;
      state.keep = list.map(function (c) { return c.id; });
      state.sourceResults = Array.isArray(data && data.sources) ? data.sources : [];
      var Store = getStore();
      if (jobId && Store && Store.setModuleParamSilent) Store.setModuleParamSilent(mod.id, 'researchJobId', jobId);
      state.message = list.length
        ? ('已检索到 ' + list.length + ' 篇开放文献（OpenAlex + PubMed），请勾选初筛后点击「确认初筛并生成要点」')
        : '没有找到匹配文献，请换更简短的英文关键词再试';
      msgListState.moduleId = null;
      render();
    }).catch(function (error) {
      stopResearchTimer();
      state.busy = false;
      state.phase = '';
      state.startedAt = 0;
      state.message = (error && error.name === 'AbortError')
        ? '已取消检索'
        : '开放库检索失败：' + ((error && error.message) || '网络异常');
      render();
    });
  }

  /** 弹逐项核查，拿到凭证后开始检索。resumeCurrent=true 时只重读已处理的页面。 */
  function askReviewThenStart(mod, state, searchConfig, resumeCurrent) {
    var reviewGate = root.ResearchRuleReview;
    if (!reviewGate || typeof reviewGate.open !== 'function') {
      state.message = '逐项核查组件未加载，无法开始检索（请刷新页面）';
      render();
      return;
    }
    state.message = resumeCurrent ? '继续上一轮，请确认配置未变…' : '请先逐项核查检索配置…';
    render();
    reviewGate.open(searchConfig, 'discover', '').then(function (ticket) {
      if (!ticket) {                      // 用户取消：恢复原状，不制造假进度
        state.message = '已取消核查，未开始检索';
        render();
        return;
      }
      startResearchSearch(mod, state, searchConfig, ticket, resumeCurrent === true);
    }).catch(function (error) {
      state.message = '核查失败：' + (error && error.message ? error.message : '未知错误');
      render();
    });
  }

  /** 真正发起检索（拿到核查凭证之后）。 */
  function startResearchSearch(mod, state, searchConfig, ticket, resumeCurrent) {
    var sources = searchConfig.sources.slice();
    state.busy = true;
    state.phase = '正在检索 ' + sources.map(researchSourceLabel).join('、');
    state.startedAt = Date.now();
    state.message = '检索中…';
    state.result = null;
    state.candidates = null;
    state.keep = null;
    state.sourceResults = null;
    state.abort = new AbortController();
    render();
    startResearchTimer(mod);

    var jobId = '';
    var finalJob = null;
    var pollLimitMs = state.searchMode === 'formal'
      ? (state.stopMode === 'end' ? 45 * 60 * 1000 : 20 * 60 * 1000)
      : 4 * 60 * 1000;
    var pollLimitText = state.searchMode === 'formal'
      ? (state.stopMode === 'end' ? '45 分钟' : '20 分钟')
      : '4 分钟';
    // 【逐项核查 · 2026-11-26】带上核查凭证：服务端据此确认"这份配置被人逐项看过"。
    // reviewRevision 也要带，服务端会核对版本，防止确认后被改过。
    // 【继续而非重跑 · 2026-11-29】resumeCurrent=true 时服务端会传 --scrape-current，
    // 只重读那个已经登录/已验证的标签页，不再从头跑一遍。
    researchPost('/api/literature/search', {
      config: searchConfig,
      reviewId: ticket.reviewId,
      reviewRevision: ticket.revision,
      sessionId: ticket.sessionId || '',
      // workspaceId 必须显式给字符串：不传是 undefined，服务端 text() 校验会判 400
      workspaceId: '',
      until: ticket.until || 'discover',
      resumeCurrent: resumeCurrent === true
    }, state.abort.signal).then(function (started) {
      jobId = started && started.id ? started.id : '';
      if (!jobId) throw new Error('检索作业没有返回标识');
      state.jobId = jobId;
      state.message = '检索中（作业 ' + jobId.slice(0, 8) + '…）…';
      render();
      // 轮询作业状态：检索阶段完成后才进初筛
      var waited = 0;
      function poll() {
        return researchGet('/api/literature/job?id=' + encodeURIComponent(jobId)).then(function (job) {
          waited += 1500;
          if (job.status === 'running' || job.status === 'queued') {
            if (waited > pollLimitMs) throw new Error('检索超时（超过 ' + pollLimitText + '）');
            state.message = '检索中：' + String(job.message || ('作业 ' + jobId.slice(0, 8) + '…'));
            render();
            return new Promise(function (resolve) { setTimeout(resolve, 1500); }).then(poll);
          }
          if (job.status === 'failed') throw new Error(job.error || '检索失败');
          finalJob = job;
          return job;
        });
      }
      return poll();
    }).then(function () {
      // 作业 id 记到模块参数上：环节②靠它把调研产物传下去（衔接的关键一环）
      var Store = getStore();
      if (Store && Store.setModuleParam) Store.setModuleParam(mod.id, 'researchJobId', jobId);
      state.jobId = jobId;
      return researchGet('/api/literature/candidates?id=' + encodeURIComponent(jobId));
    }).then(function (data) {
      stopResearchTimer();
      state.busy = false;
      state.phase = '';
      state.startedAt = 0;
      state.candidates = (data && data.candidates) || [];
      state.keep = state.candidates.map(function (c) { return c.id; });
      state.sourceResults = (data && Array.isArray(data.sources)) ? data.sources : [];
      var failed = state.sourceResults.filter(function (meta) {
        var status = String((meta && meta.status) || '');
        return status !== 'ok' && status !== 'no_results';
      });
      var perSource = state.sourceResults.length > 1
        ? '（' + state.sourceResults.map(function (meta) {
          var status = String((meta && meta.status) || '');
          // 【来源可达性 · 2026-11-28】跳过的来源要说"跳过"而不是"失败"，
          // 否则用户以为是自己配置错了，其实是这台机器根本连不上。
          if (meta && meta.reason === 'source_unreachable') return (meta.label || meta.source_key) + ' 跳过（网络不可达）';
          return (meta.label || meta.source_key || '来源') + ' '
            + (status === 'ok' ? (Number(meta.count || 0) + ' 条') : '失败');
        }).join('、') + '）'
        : '';
      // 全部来源都被跳过时，别只留一个干巴巴的"0 篇"——说清是网络原因，
      // 否则用户会反复怀疑检索式写错了。
      var allSkipped = state.sourceResults.length > 0 && state.sourceResults.every(function (meta) {
        return meta && meta.reason === 'source_unreachable';
      });
      state.message = state.candidates.length
        ? ('检索到 ' + state.candidates.length + ' 篇' + perSource + '，请初筛后生成要点')
        : (allSkipped
          ? ('所有勾选的来源在这台机器上都无法访问（' + state.sourceResults.map(function (meta) {
            return meta.label || meta.source_key;
          }).join('、') + '）。请换一台能访问这些库的机器检索，或取消勾选后继续')
          : ('检索没有结果——换条检索式或放宽条件'
            + (failed.length ? '（' + failed.map(function (meta) { return (meta.label || meta.source_key) + '：' + (meta.error || meta.status); }).join('；') + '）' : '')));
      if (finalJob && finalJob.status === 'needs_attention') {
        // 【待处理来源 · 2026-11-28】原来只说「部分来源需要人工登录/验证」——
        // 用户既不知道是哪个库，也不知道该点哪里。实测（主人 2026-11-28）
        // 就是卡在这句话上：知网要过滑块，但界面上没有任何按钮能打开那个页面。
        // 现在点名具体来源，并在面板里直接给一个「打开待处理页面」按钮。
        var pendingMeta = state.sourceResults.filter(function (meta) {
          var status = String((meta && meta.status) || '');
          // 跳过的不算"需要你处理"——那是网络原因，处理不了。
          // pending/running 也不算：还没轮到它跑，没发生任何需要人的事。
          if (status === 'pending' || status === 'running') return false;
          return status !== 'ok' && status !== 'no_results' && meta && meta.reason !== 'source_unreachable';
        });
        var pendingLabels = pendingMeta.map(function (meta) { return meta.label || meta.source_key; });
        state.pendingLogin = pendingMeta.length && jobId ? {
          jobId: jobId,
          labels: pendingLabels,
          // verification=要过滑块/验证码，login=要登录机构账号。两者都是"人去看一眼"。
          needsVerification: pendingMeta.some(function (meta) { return meta.reason === 'verification'; })
        } : null;
        state.message = (state.candidates.length ? ('已保存 ' + state.candidates.length + ' 篇候选') : '尚未保存候选')
          + (pendingLabels.length
            ? '；' + pendingLabels.join('、') + ' 需要你人工' 
              + (pendingMeta.some(function (m) { return m.reason === 'verification'; }) ? '完成验证码' : '登录')
              + '，点下面「打开待处理页面」处理完再回来继续'
            : '；部分来源需要人工处理，点「打开待处理页面」查看');
      }
      render();
    }).catch(function (error) {
      stopResearchTimer();
      state.busy = false;
      state.phase = '';
      state.startedAt = 0;
      state.message = (error && error.name === 'AbortError')
        ? '已取消'
        : '失败：' + ((error && error.message) || '未知错误');
      render();
    });
  }

  /** 环节① · 人工初筛：写 screening.json，再抽要点与研究空白。 */
  /**
   * 把当前任务的检索产物同步到服务器（2026-11-30 主人要求）。
   * 学生在本机抓完点一下，老师在 18700 上就能看到，不用导出再导入。
   */
  function syncJobToServer(mod, state, button) {
    var jobId = state.jobId
      || (mod.params && typeof mod.params.researchJobId === 'string' ? mod.params.researchJobId : '');
    if (!jobId) {
      state.message = '还没有检索作业——先在本机跑一次检索';
      render();
      return;
    }
    var Collab = root.Collab;
    if (!Collab || typeof Collab.syncLiteratureJob !== 'function') {
      state.message = '同步模块未加载（请刷新页面）';
      render();
      return;
    }
    var label = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = '正在同步…'; }
    state.message = '正在把检索结果同步到服务器…';
    render();
    Collab.syncLiteratureJob(jobId, {
      topic: state.topic || '',
      query: state.query || '',
      sources: Array.isArray(state.sources) ? state.sources.slice() : []
    }).then(function (result) {
      state.message = '已同步到服务器：' + ((result && result.synced) || 0) + ' 个文件'
        + '（候选 ' + ((result && result.count) || 0) + ' 条）。老师在 18700 的「审核待办 / 我的提交」里能看到。';
      if (button) { button.disabled = false; button.textContent = label; }
      render();
    }).catch(function (error) {
      state.message = '同步失败：' + ((error && error.message) || '网络异常')
        + '（服务器地址可在「师生协作」面板里改，默认 http://114.212.75.219:18700）';
      if (button) { button.disabled = false; button.textContent = label; }
      render();
    });
  }

  function runResearchScreen(mod) {

    var state = uiOf(mod.id).research;
    if (!state || state.screeningBusy || !state.jobId) return;
    var all = (state.candidates || []).map(function (c) { return c.id; });
    var keep = state.keep || all;
    if (!keep.length) {
      // 【防静默空结果 · 2026-11-30】没勾任何一篇时不要往下跑：
      // 服务端会产出空 notes，界面上什么都不显示，用户以为"没实现"。
      state.message = '初筛至少要保留一篇文献，否则没有可抽取的内容';
      render();
      return;
    }
    var excluded = all.filter(function (id) { return keep.indexOf(id) < 0; })
      .map(function (id) { return { id: id, reason: '初筛未勾选' }; });
    state.screeningBusy = true;
    state.phase = '正在抽取要点、共识分歧与研究空白';
    state.startedAt = Date.now();
    state.message = '抽取要点与研究空白中…';
    state.abort = new AbortController();
    render();
    startResearchTimer(mod);
    researchPost('/api/literature/research-screen', { jobId: state.jobId, keep: keep, exclude: excluded }, state.abort.signal)
      .then(function () {
        return researchModelPost(mod, '/api/literature/research', { jobId: state.jobId }, state.abort.signal);
      })
      .then(function (result) {
        stopResearchTimer();
        state.screeningBusy = false;
        state.phase = '';
        state.startedAt = 0;
        state.result = result;
        state.model = modelLabel(result && result.config);
        // 调研结果立刻落盘：这是一次几分钟的模型调用，丢了代价最大。
        if (state.__saveDraft) state.__saveDraft(true);
        // 【部分成功要如实说 · 2026-11-30】服务端的 ok 只看"综合归纳"这一步，
        // 而要点抽取（notes）常常已经成功了。原来一律显示
        // 「部分完成：本机 Codex 尚未登录」——用户看到"失败"，可下面明明有 3 条要点，
        // 观感就是"点了没反应/坏了"。这里按实际产出分三档说清楚。
        var noteCount = (result && result.notes || []).length;
        var gapCount = (result && result.gaps || []).length;
        var riskCount = (result && result.risks || []).length;
        var yieldText = noteCount + ' 篇要点、' + gapCount + ' 条研究空白'
          + (riskCount ? '、' + riskCount + ' 条风险' : '');
        if (noteCount > 0) {
          state.message = '完成：' + yieldText
            + (result && result.ok ? '' : '（综合归纳没跑完：' + ((result && result.error) || '模型返回异常')
              + '；要点本身已经生成，可直接用）');
        } else if (result && result.ok) {
          state.message = '完成：' + yieldText;
        } else {
          state.message = '没抽到要点：' + ((result && result.error) || '模型返回异常');
        }
        var Store = getStore();
        if (Store && Store.appendMessage) {
          Store.appendMessage(mod.id, '文献调研产物：' + state.message + '。产物在检索作业 ' + String(state.jobId).slice(0, 8) + ' 的 research/ 目录下。', 'system');
        }
        render();
      })
      .catch(function (error) {
        stopResearchTimer();
        state.screeningBusy = false;
        state.phase = '';
        state.startedAt = 0;
        state.message = (error && error.name === 'AbortError')
          ? '已取消'
          : '失败：' + ((error && error.message) || '未知错误');
        render();
      });
  }

  /**
   * 文献清单导入：把知网/万方/WoS/Scopus 导出的 RIS/BibTeX/CSV 并入当前作业的候选池。
   * 导入的条目与检索来的条目同构，下游阶段零改动。
   */
  function importLiteratureList(mod, file, sourceKey) {
    var state = uiOf(mod.id).research;
    if (!state || state.importBusy) return;
    var jobId = (mod.params && typeof mod.params.researchJobId === 'string') ? mod.params.researchJobId : '';
    state.importBusy = true;
    state.importMessage = '读取中…';
    render();
    var reader = new FileReader();
    reader.onload = function () {
      var content = String(reader.result || '');
      // 【抓取归本机 · 2026-11-29】没有作业时先建一个"只用于导入"的空作业：
      // /api/literature/import 要求作业已存在（要知道往哪个目录并），
      // 而本机抓完到服务器上是"还没有作业"的状态，不能让他再跑一次抓取。
      var ensureJob = jobId ? Promise.resolve(jobId) : researchPost('/api/literature/import-job', {
        topic: String(state.topic || '').slice(0, 500),
        query: String(state.query || '').slice(0, 4000),
        sources: (Array.isArray(state.sources) && state.sources.length) ? state.sources : [sourceKey]
      }).then(function (created) {
        var id = created && created.job && created.job.id;
        if (!id) throw new Error('无法创建导入作业');
        jobId = id;
        state.jobId = id;
        var Store = getStore();
        if (Store && Store.setModuleParamSilent) Store.setModuleParamSilent(mod.id, 'researchJobId', id);
        return id;
      });
      return ensureJob.then(function (id) {
        return researchPost('/api/literature/import', {
          jobId: id,
          source: sourceKey,
          filename: file.name || '',
          content: content
        });
      })
.then(function (result) {
        state.importBusy = false;
        state.importMessage = '已导入 ' + ((result && result.added) || 0) + ' 条'
          + '（候选池共 ' + ((result && result.total) || 0) + ' 条）';
        // 导入后重置初筛选择：新增条目默认也参与
        state.keep = null;
        state.candidates = null;
        render();
      }).catch(function (error) {
        state.importBusy = false;
        state.importMessage = '导入失败：' + ((error && error.message) || '未知错误');
        render();
      });
    };
    reader.onerror = function () {
      state.importBusy = false;
      state.importMessage = '读取文件失败';
      render();
    };
    reader.readAsText(file, 'utf-8');
  }

  /**
   * 以文献找文献：种子文献 → 参考文献 / 被引 / 相似文献，并入当前候选池。
   * 同一种子重复扩展会整批替换，不会越扩越多；候选池刷新后重新进入初筛。
   */
  function expandLiterature(mod, overrideSeed) {
    var state = uiOf(mod.id).research;
    if (!state || state.expandBusy) return;
    var jobId = state.jobId || ((mod.params && mod.params.researchJobId) || '');
    if (!jobId) {
      state.expandMessage = '还没有检索作业——先跑一次检索，再以文献扩展';
      render();
      return;
    }
    var seed = String(overrideSeed || state.expandSeed || '').trim();
    if (!seed) {
      state.expandMessage = '请先填种子文献（DOI / PMID / 论文链接，或论文标题）';
      render();
      return;
    }
    var relations = (state.expandRelations || []).slice();
    if (!relations.length) {
      state.expandMessage = '至少选择一种扩展关系（参考文献 / 被引 / 相似）';
      render();
      return;
    }
    state.expandBusy = true;
    state.expandCandidates = null;
    state.expandMessage = '正在定位种子并扩展（可能需要几十秒）…';
    render();
    researchPost('/api/literature/expand', {
      jobId: jobId, seed: seed, relations: relations, limit: Number(state.expandLimit || 50)
    }).then(function (result) {
      state.expandBusy = false;
      if (result && result.status === 'needs_selection') {
        state.expandCandidates = result.candidates || [];
        state.expandMessage = result.message || '标题匹配到多篇文献，请确认一篇';
        // 待选列表也要存：网络查了新引用，刷新后不该重查一遍
        if (state.__saveDraft) state.__saveDraft(true);
        render();
        return;
      }
      if (result && result.status === 'no_results') {
        var why = (result.warnings || []).join('；');
        state.expandMessage = '没有可并入的扩展结果' + (why ? '（' + why + '）' : '');
        render();
        return;
      }
      if (!result || !result.ok) {
        state.expandMessage = '扩展失败：' + ((result && result.error) || '未知错误');
        render();
        return;
      }
      var perRelation = (result.relation_counts && typeof result.relation_counts === 'object')
        ? result.relation_counts : {};
      if (!Object.keys(perRelation).length) {
        for (var i = 0; i < (result.preview || []).length; i++) {
          var key = (result.preview[i] && result.preview[i].seed_relation) || '';
          if (key) perRelation[key] = (perRelation[key] || 0) + 1;
        }
      }
      var parts = [];
      for (var relation in perRelation) {
        if (Object.prototype.hasOwnProperty.call(perRelation, relation)) {
          parts.push(seedRelationLabel(relation) + ' ' + perRelation[relation] + ' 条');
        }
      }
      state.expandMessage = '已扩展 ' + (result.added || 0) + ' 条'
        + (parts.length ? '（' + parts.join('、') + '）' : '')
        + '，候选池共 ' + (result.total || 0) + ' 条';
      if (result.warnings && result.warnings.length) {
        state.expandMessage += '；提示：' + result.warnings.join('；');
      }
      // 候选池已变：清空旧清单让面板重新拉取，旧勾选也重置（新条目默认参与初筛）。
      state.candidates = null;
      state.keep = null;
      if (state.result && state.result.meta && result.total) {
        state.result.meta.candidate_count = result.total;
      }
      render();
    }).catch(function (error) {
      state.expandBusy = false;
      state.expandMessage = '扩展失败：' + ((error && error.message) || '未知错误');
      render();
    });
  }

  /**
   * 【上游产物汇聚 · 2026-10-20】沿 dependsOn 链向上收集上游模块的产物目录与文献作业 id。
   * 服务端会把这些目录复制进本次执行目录的 upstream/<模块名>/，脚本即可直接读到
   * 上游的图表 / 数据 / 文稿（文章撰写环节靠它拿到上游产物）。
   */
  function collectUpstreamArtifacts(moduleId) {
    var dirs = [];
    var jobs = [];
    var Store = getStore();
    var state = Store ? Store.getState() : null;
    var modules = (state && state.modules) ? state.modules : [];
    var self = findModule(modules, moduleId);
    var visited = {};
    var cursor = self ? self.dependsOn : null;
    while (cursor && !visited[cursor]) {
      visited[cursor] = true;
      var up = findModule(modules, cursor);
      if (!up) break;
      if (up.run && typeof up.run.dir === 'string' && up.run.dir) {
        dirs.push({ name: up.name || '上游模块', dir: up.run.dir });
      }
      var jobId = '';
      if (root.CodexUI && typeof root.CodexUI.literatureJobId === 'function') {
        try { jobId = root.CodexUI.literatureJobId(up.id) || ''; } catch (error) { jobId = ''; }
      }
      if (jobId) jobs.push(jobId);
      // 环节①的调研作业 id 记在模块参数上（researchJobId）——环节②靠它拿到上游的
      // 空白清单与文献要点，这是「①→②」真正接上的那一环。
      if (up.params && typeof up.params === 'object' && typeof up.params.researchJobId === 'string' && up.params.researchJobId) {
        if (jobs.indexOf(up.params.researchJobId) < 0) jobs.push(up.params.researchJobId);
      }
      cursor = up.dependsOn;
    }
    return { dirs: dirs, jobs: jobs };
  }

  /**
   * 环节② · 科学问题凝练面板：想法 → 候选科学问题 → 人选一条 → 问题说明书。
   * 说明书写进环节文档（走人工审核门），它就是下游③数据获取与④方法选择的输入契约。
   */
  function buildQuestionPanel(mod) {
    if (!mod || mod.type !== 'question-formation') return null;
    var state = uiOf(mod.id).question || (uiOf(mod.id).question = {
      idea: '', busy: false, message: '', candidates: [], chosen: null, spec: null
    });
    var box = el('div', 'research-panel');

    var ideaRow = el('label', 'research-field');
    ideaRow.appendChild(el('span', 'research-label', '想法'));
    var ideaInput = el('input', 'research-input');
    ideaInput.type = 'text';
    ideaInput.placeholder = '你想研究什么（一句话即可）';
    ideaInput.value = state.idea || '';
    ideaInput.addEventListener('input', function () { state.idea = ideaInput.value; });
    ideaRow.appendChild(ideaInput);
    var genBtn = el('button', 'status-btn status-btn-primary', state.busy ? '生成中…' : '生成候选问题');
    genBtn.type = 'button';
    genBtn.disabled = state.busy === true;
    genBtn.addEventListener('click', function () {
      state.idea = ideaInput.value.trim();
      runQuestionCandidates(mod);
      render();
    });
    ideaRow.appendChild(genBtn);
    box.appendChild(ideaRow);

    if (state.message) box.appendChild(el('div', 'research-status', state.message));

    if (state.candidates && state.candidates.length) {
      var list = el('div', 'question-list');
      list.appendChild(el('div', 'research-screening-title', '候选科学问题（' + state.candidates.length + ' 条）'));
      for (var ci = 0; ci < state.candidates.length; ci++) {
        (function (item) {
          var card = el('div', 'question-card');
          card.appendChild(el('div', 'question-statement', item.statement));
          if (item.hypothesis) card.appendChild(el('div', 'question-line', '假设：' + item.hypothesis));
          if (item.variables && item.variables.length) {
            card.appendChild(el('div', 'question-line', '变量：' + item.variables.join('、')));
          }
          if (item.boundary) card.appendChild(el('div', 'question-line', '边界：' + item.boundary));
          if (item.gapRefs && item.gapRefs.length) {
            card.appendChild(el('div', 'question-line', '对应空白：' + item.gapRefs.join('；')));
          }
          if (item.basis && item.basis.length) {
            var basis = item.basis.map(function (b) { return b.id + '：' + b.what; }).join('；');
            card.appendChild(el('div', 'question-line', '文献依据：' + basis));
          }
          if (item.feasibility) card.appendChild(el('div', 'question-line', '可行性：' + item.feasibility));
          var take = el('button', 'quiet-button', '采用这条');
          take.type = 'button';
          take.addEventListener('click', function () {
            runQuestionSpecification(mod, item);
            render();
          });
          card.appendChild(take);
          list.appendChild(card);
        })(state.candidates[ci]);
      }
      box.appendChild(list);
    }

    if (state.spec) {
      var specBox = el('div', 'question-spec');
      specBox.appendChild(el('div', 'question-spec-title', '问题说明书'));
      var pre = el('pre', 'question-spec-text', state.spec);
      specBox.appendChild(pre);
      box.appendChild(specBox);
    }
    return box;
  }

  /** 环节② · 第一步：由上游空白与文献要点生成候选科学问题。 */
  function runQuestionCandidates(mod) {
    var state = uiOf(mod.id).question;
    if (!state || state.busy) return;
    state.busy = true;
    state.message = '凝练中（读取上游调研产物）…';
    render();
    researchModelPost(mod, '/api/research/questions', {
      action: 'candidates',
      idea: state.idea,
      upstreamJobIds: collectUpstreamArtifacts(mod.id).jobs
    }).then(function (result) {
      state.busy = false;
      state.candidates = (result && result.candidates) || [];
      state.message = state.candidates.length
        ? ('给出 ' + state.candidates.length + ' 个候选问题，选一条')
        : '没有可支撑的候选问题——可能是文献材料不足，或这个方向已被充分研究';
      render();
    }).catch(function (error) {
      state.busy = false;
      state.message = '失败：' + ((error && error.message) || '未知错误');
      render();
    });
  }

  /** 环节② · 第二步：把选定的问题展开成说明书，并写进环节文档（人工审核门）。 */
  function runQuestionSpecification(mod, candidate) {
    var state = uiOf(mod.id).question;
    if (!state || state.busy) return;
    state.busy = true;
    state.chosen = candidate;
    state.message = '展开问题说明书…';
    render();
    researchModelPost(mod, '/api/research/questions', {
      action: 'specify',
      idea: state.idea,
      choice: candidate,
      upstreamJobIds: collectUpstreamArtifacts(mod.id).jobs
    }).then(function (result) {
      state.busy = false;
      state.spec = result && result.markdown ? result.markdown : '';
      state.message = '说明书已生成';
      var Store = getStore();
      // 写进环节文档：它要经人工审核才生效，审核通过后就是下游的输入契约
      if (Store && Store.saveDoc && state.spec) {
        try {
          Store.saveDoc(mod.id, state.spec);
        } catch (error) { /* 文档保存失败不阻断，消息里仍会说明 */ }
      }
      if (Store && Store.appendMessage) {
        Store.appendMessage(mod.id,
          '科学问题说明书已生成' + (Store.getState && Store.getState().modules.find(function (m) { return m.id === mod.id; }) && Store.getState().modules.find(function (m) { return m.id === mod.id; }).doc
            ? '并已写入环节文档（待人工审核）' : '（未能写入环节文档）') + '。',
          'system');
      }
      render();
    }).catch(function (error) {
      state.busy = false;
      state.message = '失败：' + ((error && error.message) || '未知错误');
      render();
    });
  }

  function actionButton(text, kind, onClick) {
    var btn = el('button', 'status-btn' + (kind === 'primary' ? ' status-btn-primary' : ''), text);
    btn.type = 'button';
    btn.addEventListener('click', function () {
      onClick();
      render();
    });
    return btn;
  }

  /**
   * 【师生协作 · 2026-11-25】学生提交环节给导师审。
   * 先弹一个小窗让学生写"这次做了什么、想请老师重点看哪里"——
   * 导师打开待办时第一眼需要这个上下文，否则只能自己翻对话猜。
   * 提交的瞬间由服务端冻结快照，之后学生怎么改都不影响导师看到的那一版。
   */
  function askSubmitNote(mod) {
    if (!root.Collab || !root.Collab.isLoggedIn()) {
      root.alert && root.alert('还没有连接服务器，无法提交给导师。请重新登录后再试。');
      return;
    }

    var dlg = el('dialog', 'collab-submit-dialog');
    var form = el('form', 'collab-submit-form');

    var title = el('h3', '', '提交给导师审核');
    form.appendChild(title);
    form.appendChild(el('p', 'collab-submit-hint',
      '这一环节的文档、执行记录和最近对话会冻结成一份快照发给导师。提交后你继续修改不影响导师看到的内容。'));

    var label = el('label', '', '本次提交说明（选填）');
    label.setAttribute('for', 'collab-submit-note');
    form.appendChild(label);

    var note = el('textarea', 'collab-input');
    note.id = 'collab-submit-note';
    note.rows = 3;
    note.placeholder = '例如：已完成初筛表 42 条，请老师重点看纳入标准是否合适';
    form.appendChild(note);

    var status = el('div', 'collab-inline-status');
    status.setAttribute('role', 'status');
    form.appendChild(status);

    var actions = el('div', 'collab-btn-row');
    var cancel = el('button', 'status-btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    });

    var confirm = el('button', 'status-btn status-btn-primary', '确认提交');
    confirm.type = 'button';
    confirm.addEventListener('click', function () {
      confirm.disabled = true;
      cancel.disabled = true;
      status.textContent = '正在提交…';
      root.CollabUI.submitCurrent(mod, (note.value || '').trim()).then(function (record) {
        status.textContent = '已提交（第 ' + record.version + ' 版），等待导师审核';
        // 本地也置为待审状态，界面保持一致
        try { getStore().submitModule(mod.id); } catch (e) { /* 忽略 */ }
        setTimeout(function () {
          if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
          render();
        }, 900);
      }).catch(function (error) {
        confirm.disabled = false;
        cancel.disabled = false;
        status.textContent = '提交失败：' + (error && error.message ? error.message : '网络异常');
      });
    });

    actions.appendChild(cancel);
    actions.appendChild(confirm);
    form.appendChild(actions);

    dlg.appendChild(form);
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    note.focus();
  }

  /** 状态条：状态徽标 + 审核动作（提交审核 / 通过 / 打回 / 进入下一模块） */
  function buildStatusBar(mod, modules) {
    var bar = el('div', 'status-bar');
    var st = statusOf(mod);
    var chip = el('span', 'status-chip', STATUS_META[st].glyph + ' ' + STATUS_META[st].text);
    chip.setAttribute('data-status', st);
    bar.appendChild(chip);
    // 【2026-10-21】文档批准 ≠ 环节通过。两处都叫"审核通过"会让人以为点完文档就该跳模块，
    // 所以这里在文档已批准时把路径写清楚：先提交本环节，再确认通过才会进入下一模块。
    var downloadPending = mod.type === 'download-data' && (!mod.run || mod.run.status !== 'confirmed');
    var hint = STATUS_HINT[st] || '';
    var docApproved = !!(mod.doc && mod.doc.status === 'approved');
    // 【审核归属 · 2026-11-25】学生端在 review 状态下没有"通过"按钮了（由导师裁决），
    // 原来的提示「点确定（通过），会自动跳到下一个模块」会让人找不存在的按钮。
    var isStudentRole = !!(root.Collab && root.Collab.isStudent && root.Collab.isStudent());
    if (isStudentRole && st === 'review') {
      hint = '已提交导师审核，等导师在「审核待办」里处理；通过后你这边会自动解锁下一环节';
    } else if (isStudentRole && (st === 'todo' || st === 'doing')) {
      hint = '做完这一环节后点「提交给导师审核」，导师通过才会解锁下一步';
    }
    if (!downloadPending && docApproved && (st === 'todo' || st === 'doing')) {
      hint = isStudentRole
        ? '文档已批准（验收标准已生效）→ 点「提交给导师审核」把本环节送审'
        : '文档已批准（验收标准已生效）→ 点「完成并提交审核」提交本环节 → 再点「通过本环节」进入下一模块';
    }
    if (mod.type === 'clean-data') hint = '确认清洗方案及核验规则 → 按方案处理 → 核验与问题决定 → 一次确认交给计算';
    bar.appendChild(el('span', 'status-hint', downloadPending ? '审核下载方案 → 平台自动获取 → 核查成果后交接' : hint));
    if (mod.type === 'manual-review') bar.appendChild(el('span', 'status-hint', '这是成果审核：由你查看结果和核查报告，在对话中记录审核对象、通过或退回理由，再提交并选择通过或打回。退回上游修改需手动切换对应模块。'));

    var actions = el('div', 'status-actions');
    if (downloadPending || (mod.type === 'clean-data' && (st === 'todo' || st === 'doing' || st === 'review'))) {
      // Download and cleaning acceptance cards provide the sole final gate.
    } else if (st === 'todo' || st === 'doing') {
      actions.appendChild(actionButton(mod.type === 'clean-data' ? '确认结果并交给计算' : '完成并提交审核', 'primary', function () {
        if (mod.type === 'clean-data') { root.CodexUI && root.CodexUI.confirmCleanAcceptance(mod.id); return; }
        getStore().submitModule(mod.id);
      }));
      // 【师生协作 · 2026-11-25】学生把这一环节送导师审。
      // 与上面「完成并提交审核」的区别：那个只改本地状态，这个把内容冻结成快照发到服务器，
      // 导师在那边的待办里看到同一份内容并写批注。只有学生角色才出现。
      if (root.Collab && root.Collab.isStudent && root.Collab.isStudent()) {
        actions.appendChild(actionButton('提交给导师审核', 'ghost', function () {
          askSubmitNote(mod);
        }));
      }
    } else if (st === 'review') {
      // 【审核归属 · 2026-11-25 修正】review 状态的含义是「已提交，等导师裁决」。
      // 学生自己在这个状态里看到「通过本环节」并点下去，等于自己给自己签字，
      // 整条师生审核链就失效了（实测确认学生能绕过）。
      // 现在按角色分开：
      //   学生 → 只能撤回/改写后重新提交，不能自己通过；
      //   导师或本地单机模式 → 保留原来的自审能力（没有导师时仍要能推进工作）。
      var isStudentRole = !!(root.Collab && root.Collab.isStudent && root.Collab.isStudent());
      if (isStudentRole) {
        actions.appendChild(el('span', 'status-hint',
          '已提交导师审核。等导师在「审核待办」里处理；如要补充内容，可先点「撤回修改」。'));
        actions.appendChild(actionButton('撤回修改', 'ghost', function () {
          getStore().rejectModule(mod.id, '学生撤回，修改后重新提交');
        }));
      } else {
        actions.appendChild(actionButton(mod.type === 'clean-data' ? '确认结果并交给计算' : '通过本环节 → 下一模块', 'primary', function () {
          if (mod.type === 'clean-data') { root.CodexUI && root.CodexUI.confirmCleanAcceptance(mod.id); return; }
          getStore().approveModule(mod.id);      // 内部已把选中切到下一模块
        }));
        actions.appendChild(actionButton('打回重做', 'ghost', function () {
          getStore().rejectModule(mod.id, '需要补充后再提交');
        }));
      }
    } else if (st === 'approved') {
      var next = modules.filter(function (candidate) {
        return getStore().getUpstreamModules(candidate.id).some(function (up) { return up.id === mod.id; });
      })[0] || null;
      if (next) {
        actions.appendChild(actionButton('进入下一模块：' + next.name + ' →', 'primary', function () {
          getStore().selectModule(next.id);
        }));
      } else {
        actions.appendChild(el('span', 'status-hint', '已是最后一个模块'));
      }
    }
    if (actions.childNodes.length) bar.appendChild(actions);
    return bar;
  }

  /** 兼容空任务的一键初始化：建立九步研究流程模块 */
  function flowInitButton() {
    var btn = el('button', 'status-btn status-btn-primary flow-init-btn', '初始化九步研究流程模块');
    btn.type = 'button';
    btn.addEventListener('click', function () {
      var Store = getStore();
      if (Store && Store.initFlowModules) Store.initFlowModules();
      render();
    });
    return btn;
  }

  // ------------------------------------ 环节文档卡（标准与验收的契约）· 生成/编辑/审核/执行
  // v7 新增（契约 §16）：每个模块可挂一份「标准文档」，作为环节间契约，支持人工审核。
  //   卡片全部由 createElement / textContent / appendChild 构造（零 innerHTML）；
  //   瞬态 UI（生成中 / 代码确认 / 执行结果 / 打回反馈）用模块级 map 保存，跨 render() 复用；
  //   编辑态用模块级变量 docEditingId 标记——编辑中该卡片不重建，避免 textarea 内容与焦点丢失。

  var DOC_TITLE = '环节文档 · 标准与验收的契约';
  var DOC_EMPTY_HINT = '尚未创建环节文档。可让 AI 依据本模块的目标 / 验收要点起草，或自己编写。';
  var DOC_STATUS_META = {
    none: { text: '无文档', cls: 'doc-badge-none' },
    draft: { text: '草稿', cls: 'doc-badge-draft' },
    approved: { text: '已审核', cls: 'doc-badge-approved' }
  };

  var docEditingId = null;   // 正在编辑的模块 id（编辑中该卡片不重建；保存/取消后清空）
  var docDraftText = '';     // 编辑态草稿文本（切换模块时保留，避免误丢）
  var docUi = {};            // moduleId -> 瞬态 UI 状态（生成/代码/执行/打回/提示）
  // 【数据清洗闭环 · 2026-10-14】模块级瞬态，跨 render() 保留（编辑/上传/归因展开态不被重建吞掉）：
  var docTemplate = {};      // moduleId -> 'standard'|'align'|'mining'（生成模板选择）
  var docFiles = {};         // moduleId -> [{name,size,content}]（已读入的 UTF-8 文本数据文件）
  // 【X2 · 2026-10-14】迭代反馈 / AI 自动定位 / URL 下载 / 产物预览（模块级瞬态，跨 render 保留）：
  var urlList = {};          // moduleId -> [{url}]（待下载 URL 清单，确认执行时随 body.urls 发送）
  var previewOpen = {};      // moduleId -> { '<artifact下标>': true }（产物预览展开态）

  var TEMPLATE_OPTIONS = [
    { value: 'standard', label: '标准文档' },
    { value: 'align', label: '对齐文档' },
    { value: 'mining', label: '参数挖掘' }
  ];
  var TEMPLATE_DEFAULT = 'standard';
  function docProfile(mod) {
    var type = mod && mod.type;
    var title = '', hint = '', options;
    if (type === 'download-data') { title = '数据下载方案'; hint = '一起确定来源、范围、获取方式和专业核验规则；代理整理进同一份方案，审核后按冻结规则检查实际文件，拿不准的列给你决定。'; }
    if (type === 'clean-data') { title = '数据清洗规则'; hint = '确定字段、单位、缺失和异常处理及验收要求；需要统一国家、品类或统计口径时选择数据对齐规则。'; options = [{ value: 'standard', label: '数据清洗规则' }, { value: 'align', label: '数据对齐规则' }]; }
    if (type === 'calculation') {
      title = mod.mode === 'direct' ? '现有代码运行说明' : mod.mode === 'modify' ? '计算修改方案' : '计算方案';
      hint = mod.mode === 'direct' ? '确定现有代码入口、输入文件、运行参数、输出和检查要求。' : mod.mode === 'modify' ? '确定修改目标、公式或参数变更、影响范围及验证办法。' : '先选择直接计算或修改计算，再确定对应方案。';
    }
    if (type === 'literature-mining') { title = '文献数据提取规则'; hint = '确定文献范围、提取字段、原文位置、缺失处理与人工核查要求。'; options = [{ value: 'mining', label: '文献数据提取规则' }]; }
    if (type === 'result-audit') { title = '结果核查原则'; hint = '确定核查的运行版本、指标、判定依据、通过条件和问题定位办法。'; }
    if (type === 'manual-review') { title = '人工审核要求'; hint = '确定审核对象、证据清单、通过与退回条件。'; }
    if (type === 'plotting') { title = '绘图方案'; hint = '确定要表达的问题、数据来源、图型、单位、样式和交付格式。'; }
    return { title: title || DOC_TITLE, hint: hint || DOC_EMPTY_HINT, options: options || (title ? [{ value: 'standard', label: title }] : TEMPLATE_OPTIONS) };
  }
  var MAX_FILES_TOTAL = 1024 * 1024;   // 数据文件总量上限 1MB（前端先拦，不发送）
  var FILE_ACCEPT = '.csv,.txt,.json,.tsv,.md';
  var RUN_CAUSES = [
    { key: 'data', label: '数据问题' },
    { key: 'code', label: '代码问题' },
    { key: 'doc', label: '标准问题' }
  ];

  // 【X2 · 2026-10-14】AI 自动定位：diagnose 返回 level(data|align|code) → 预选对应归因按钮
  // （服务端 "align"（对齐/标准文档问题）映射为本卡片的「标准问题」）。预选只是初始选中态，
  // 用户点击归因按钮仍会覆盖（确认打回以最终选中为准）。
  var DIAG_LEVEL_META = {
    data: { cause: 'data', label: '数据问题' },
    align: { cause: 'doc', label: '对齐（标准）问题' },
    code: { cause: 'code', label: '代码问题' }
  };

  /** 从 diagnose 输出中解析 {level, reason}：容忍 ```json 围栏与前后杂质（取 {…} 片段），失败返回 null */
  function parseDiagJson(text) {
    var m = String(text).match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      var o = JSON.parse(m[0]);
      if (o && DIAG_LEVEL_META[o.level] && typeof o.reason === 'string') return o;
    } catch (e) { /* 非 JSON：走降级展示 */ }
    return null;
  }

  function uiOf(id) {
    if (!docUi[id]) {
      docUi[id] = {
        gen: false, genErr: '',      // AI 生成标准文档
        code: null, codeLoading: false, codeErr: '',   // 生成代码（待确认执行的代码）
        exec: null, execLoading: false, execErr: '',   // 本机执行结果
        reject: false, rejectNote: '',                 // 文档打回内联反馈
        filesBusy: false, filesErr: '',                // 数据文件（读取中 / 卡片内错误与超限提示）
        runReject: false, runRejectCause: '', runRejectNote: '', runRejectErr: '', // 结果确认门：三级归因
        diagLoading: false, diagText: '', diagErr: '',   // 【X2】AI 自动定位（compose diagnose）
        urlErr: '',                                      // 【X2】URL 添加校验错误
        notice: ''                                     // 成功类提示
      };
    }
    return docUi[id];
  }

  function templateOf(id) {
    var state = getStore().getState();
    var mod = findModule(state.modules, id);
    var options = docProfile(mod).options;
    var selected = docTemplate[id] || options[0].value || TEMPLATE_DEFAULT;
    return options.some(function (option) { return option.value === selected; }) ? selected : options[0].value;
  }

  function filesOf(id) {
    return docFiles[id] || (docFiles[id] = []);
  }
  function templateLabel(mod) {
    var selected = templateOf(mod.id);
    return docProfile(mod).options.filter(function (option) { return option.value === selected; })[0].label;
  }

  /** 【X2】待下载 URL 清单（模块级，跨 render 保留） */
  function urlsOf(id) {
    return urlList[id] || (urlList[id] = []);
  }

  function totalFileSize(id) {
    var list = docFiles[id] || [];
    var sum = 0;
    for (var i = 0; i < list.length; i++) sum += (typeof list[i].size === 'number' ? list[i].size : 0);
    return sum;
  }

  /** 字节数 -> 人类可读（B / KB / MB） */
  function formatSize(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }

  function docStatusOf(mod) {
    var d = mod && mod.doc;
    if (!d) return 'none';
    return d.status === 'approved' ? 'approved' : 'draft';
  }

  function reviewEvidenceOwner(mod, modules) {
    var Store = getStore();
    var ownerId = Store && Store.getReviewEvidenceOwnerId && Store.getReviewEvidenceOwnerId(mod.id);
    return ownerId === mod.id ? mod : (ownerId && findModule(modules, ownerId));
  }

  function hasResearchActions(mod) {
    return (mod.step === 'literature' && mod.type === 'literature-research') ||
      (mod.step === 'question' && mod.type === 'question-formation');
  }

  function gapDiscussionJobId(mod, modules) {
    var literature = mod.step === 'literature' ? mod : findModule(modules, mod.dependsOn);
    return literature && literature.step === 'literature' && literature.params?.researchJobId || '';
  }

  // The normalised note identifies whether full text was available. A hit
  // from title/abstract screening can seed a citation, never a finding.
  function suggestionFromPaper(paper) {
    var doi = String(paper.doi || '').trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '');
    var url = /^10\.\d{4,9}\/\S+$/i.test(doi) ? 'https://doi.org/' + doi : '';
    var source = [paper.title, paper.authors, paper.year].filter(Boolean).join(' · ');
    return {
      source: source,
      claim: paper.evidence === '全文' && paper.conclusion !== '文中未说明' ? String(paper.conclusion || '') : '',
      url: url
    };
  }

  function reviewEvidenceOptions(owner) {
    var jobId = owner && owner.params && owner.params.researchJobId;
    if (!jobId) return {};
    return { loadSuggestions: async function () {
      var key = encodeURIComponent(jobId);
      var job = await researchGet('/api/literature/job?id=' + key);
      var papers;
      if (Array.isArray(job.files) && job.files.indexOf('research/notes.json') >= 0) {
        var result = await researchGet('/api/literature/download?id=' + key + '&name=research%2Fnotes.json');
        papers = result.notes;
      } else {
        var candidates = await researchGet('/api/literature/candidates?id=' + key);
        papers = candidates.candidates;
      }
      if (!Array.isArray(papers)) throw new Error('文献清单格式异常，请重新读取。');
      return papers.filter(function (paper) { return paper && paper.title; }).map(suggestionFromPaper);
    } };
  }

  /** 文档、依据或面板状态有变化时，重新渲染模块。 */
  function docSigOf(mod, modules) {
    if (!mod) return 'none';
    var d = mod.doc;
    var s = d ? (d.status + '|' + (d.updatedAt || '') + '|' + (d.approvedAt || '') + '|' + d.content.length) : 'none';
    s += '#' + (mod.type || '') + '#' + (mod.mode || '');
    if (hasResearchActions(mod)) {
      s += '#research:' + JSON.stringify([root.TaskManager?.currentTaskId?.(), mod.params?.researchBackend, gapDiscussionJobId(mod, modules)]);
    }
    var owner = reviewEvidenceOwner(mod, modules);
    if (owner) {
      var taskId = root.TaskManager && root.TaskManager.currentTaskId && root.TaskManager.currentTaskId();
      s += '#evidence:' + JSON.stringify([taskId, owner.id, owner.params && owner.params.researchJobId, owner.reviewEvidence || []]);
    }
    s += '#' + ((docEditingId === mod.id) ? 'E' : '-');
    // 执行记录（结果确认门）：状态/时间/产物任一变化都要全量重建（否则快速路径吞掉徽标翻转）
    var r = mod.run;
    s += '#' + (r ? (r.status + '|' + (r.at || '') + '|' + ((r.artifacts && r.artifacts.length) || 0)) : 'none');
    // 模板选择 + 数据文件清单（模块级瞬态，纳入签名以保证变更后重建）
    s += '#' + templateOf(mod.id) + '#' + ((docFiles[mod.id] && docFiles[mod.id].length) || 0);
    // 【X2】URL 清单 + 产物预览展开数（模块级瞬态，变更后需全量重建）
    s += '#' + ((urlList[mod.id] && urlList[mod.id].length) || 0);
    // 【调研面板 · 2026-10-21】环节①/② 的面板状态也纳入签名。
    // 原因：render() 有「增量快速路径」——只在消息变化时做增量，不重建模块空间。
    // 面板状态（进度条、按钮禁用、候选清单、检索式回填）不在 docSig 里时，
    // 状态一变就被快速路径吞掉，界面看起来"点了完全没反应"。
    var rs = uiOf(mod.id).research;
    if (rs) {
      var perSourceSig = Object.keys(rs.perSource || {}).sort().map(function (key) {
        return key + '=' + (rs.perSource[key] || '');
      }).join(',');
      var sourceResultSig = (rs.sourceResults || []).map(function (meta) {
        return (meta.source_key || '') + ':' + (meta.status || '') + ':' + (meta.count || 0);
      }).join(',');
      s += '#R' + (rs.busy ? 1 : 0) + (rs.planBusy ? 1 : 0) + (rs.screeningBusy ? 1 : 0)
        + '|' + (rs.phase || '') + '|' + (rs.topic || '') + '|' + (rs.query || '')
        + '|' + (rs.plan ? (rs.plan.queries || []).length : 0)
        + '|' + (rs.result ? 1 : 0) + '|' + ((rs.candidates || []).length) + '|' + ((rs.keep || []).length)
        + '|' + (rs.result ? ((rs.result.notes || []).length + ':' + (rs.result.gaps || []).length + ':' + (rs.result.risks || []).length) : '')
        + '|' + (rs.message || '') + '|' + (rs.planMessage || '') + '|' + (rs.model || '')
        // 【以文献找文献 · 2026-10-23】扩展种子、关系、状态与候选标记也进签名，
        // 否则点「扩展候选池」后会被增量快速路径吞掉（同 2026-10-22 的坑）。
        + '|' + (rs.expandBusy ? 1 : 0) + '|' + (rs.expandSeed || '')
        + '|' + ((rs.expandRelations || []).join(',')) + '|' + String(rs.expandLimit || 50)
        + '|' + (rs.expandMessage || '') + '|' + ((rs.expandCandidates || []).length)
        + '|' + (rs.candidates || []).filter(function (c) {
          return c && c.expanded;
        }).map(function (c) {
          return (c.id || '') + ':' + ((c.seed_relations || [c.seed_relation]).filter(Boolean).join('+'));
        }).join(',')
        // 【多源检索 · 2026-10-22】来源多选 / 逐源检索式 / 逐源命中也必须进签名，
        // 否则勾选来源或检索完成时会被增量快速路径吞掉（本文件已知坑，踩过两次）。
        + '|' + ((rs.sources || []).join(',')) + '|' + perSourceSig + '|' + sourceResultSig
        + '|' + (rs.searchMode || 'test') + ':' + (rs.stopMode || 'count') + ':' + String(rs.perSourceLimit);
    }
    var qs = uiOf(mod.id).question;
    if (qs) {
      s += '#Q' + (qs.busy ? 1 : 0) + '|' + (qs.idea || '') + '|' + ((qs.candidates || []).length)
        + '|' + (qs.spec ? String(qs.spec).length : 0) + '|' + (qs.message || '');
    }
    var pvOpen = previewOpen[mod.id];
    var pvCount = 0;
    for (var pk in pvOpen) { if (Object.prototype.hasOwnProperty.call(pvOpen, pk)) pvCount += 1; }
    s += '#' + pvCount;
    var ui = docUi[mod.id];
    if (ui) {
      s += '|' + (ui.gen ? 1 : 0) + (ui.codeLoading ? 1 : 0) + (ui.execLoading ? 1 : 0) +
        ((ui.code === null || typeof ui.code === 'undefined') ? 0 : 1) + (ui.exec ? 1 : 0) + (ui.reject ? 1 : 0) +
        '|' + (ui.notice || '') + '|' + (ui.genErr || '') + '|' + (ui.codeErr || '') + '|' + (ui.execErr || '') +
        '|' + (ui.rejectNote || '') +
        '|' + (ui.filesBusy ? 1 : 0) + '|' + (ui.filesErr || '') +
        '|' + (ui.runReject ? 1 : 0) + '|' + (ui.runRejectCause || '') + '|' + (ui.runRejectNote || '') +
        '|' + (ui.runRejectErr || '') +
        '|' + (ui.diagLoading ? 1 : 0) + '|' + (ui.diagText || '') + '|' + (ui.diagErr || '') + '|' + (ui.urlErr || '');
    }
    return s;
  }

  /** ISO -> YYYY-MM-DD HH:mm（本地时区）；非法/缺失返回空串 */
  function formatDateTime(iso) {
    var d = new Date(iso);
    if (!d || isNaN(d.getTime())) return '';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function errorText(prefix, err) {
    return prefix + '：' + ((err && err.message) ? err.message : '未知错误');
  }

  /** 文档卡内按钮：沿用 status-btn 样式；disabled 时不可点（生成中 / 执行中） */
  function docButton(text, kind, disabled, onClick) {
    var btn = el('button', 'status-btn' + (kind === 'primary' ? ' status-btn-primary' : ''), text);
    btn.type = 'button';
    if (disabled) { btn.disabled = true; btn.setAttribute('aria-disabled', 'true'); }
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      onClick();
    });
    return btn;
  }

  /** compose 请求体：mode + template? + 模块 {name, spec} + 消息 + settings（契约 §17 / 第二批冻结接口）。
   *  【X2】extra（可选）：附加字段（code 模式的 feedback；diagnose 模式的 doc/code/exec/issue），
   *  值为 undefined 的字段不写入（不会出现在序列化结果里）。 */
  function composeBody(mode, mod, template, extra) {
    var spec = (mod && mod.spec) ? mod.spec : {};
    var body = {
      mode: mode,
      module: {
        name: (mod && mod.name) ? mod.name : '',
        type: mod && mod.type,
        mode: mod && mod.mode,
        doc: mod && mod.doc && mod.doc.status === 'approved' ? mod.doc : null,
        spec: {
          goal: spec.goal || '',
          todo: Array.isArray(spec.todo) ? spec.todo : [],
          output: spec.output || '',
          acceptance: spec.acceptance || ''
        }
      },
      messages: messagesFor(mod ? mod.id : null),
      settings: readLlmSettings(),
      credential: root.ApiKeys && typeof root.ApiKeys.getActiveCredential === 'function'
        ? root.ApiKeys.getActiveCredential() : null
    };
    // 文档与代码沿用同一适用模板。
    if (template) body.template = template;
    if (extra) {
      for (var key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key) && typeof extra[key] !== 'undefined') {
          body[key] = extra[key];
        }
      }
    }
    if (root.CodexUI && root.CodexUI.useCodex(mod)) {
      body.backend = 'codex';
      body.codexModel = root.CodexUI.getModel(mod);
      body.settings = null;
      body.credential = null;
    }
    return body;
  }

  /** POST /api/ai/compose，返回 {text, modelUsed, fallbackUsed}；
   *  网络/404/非 ok/空响应都转成语义化 Error（调用方降级显示）。
   *  【2026-10-21】服务端会在主通道拥塞时自动切到同网关的其它免费通道，
   *  modelUsed / fallbackUsed 用来把「这次实际是哪个模型出的结果」如实告诉用户。 */
  function postCompose(mode, mod, template, extra) {
    return fetch('/api/ai/compose', {
      method: 'POST',
      headers: collabAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(composeBody(mode, mod, template, extra))
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('服务返回 HTTP ' + response.status));
        if (!data || typeof data.text !== 'string' || !data.text.trim()) throw new Error('服务返回内容为空');
        return {
          text: data.text,
          modelUsed: (typeof data.modelUsed === 'string') ? data.modelUsed : '',
          fallbackUsed: data.fallbackUsed === true
        };
      });
    });
  }

  /** 降级提示语：只有在真的换了模型时才提示，正常通道下不打扰用户 */
  function modelNote(result) {
    if (!result || !result.fallbackUsed || !result.modelUsed) return '';
    return '（主通道拥塞，已自动改用 ' + result.modelUsed + ' 生成）';
  }

  function enterDocEdit(mod) {
    docEditingId = mod.id;
    docDraftText = (mod.doc && typeof mod.doc.content === 'string') ? mod.doc.content : '';
    notifyDiscussionDraftChanged(mod.id);
    uiOf(mod.id).notice = '';
    render();
    var ta = spaceEl ? spaceEl.querySelector('.doc-card .doc-editor') : null;
    if (ta) { try { ta.focus(); } catch (e) { /* 聚焦失败不影响编辑 */ } }
  }

  function downloadProfessionalRuleSection() {
    return [
      '### 专业核验规则',
      '',
      '| 编号 | 检查字段 | 检查方法 | 通过条件 | 适用条件 | 依据 |',
      '|---|---|---|---|---|---|',
      '| P01 | 待讨论 | 人工判断 | 待讨论 | 全部 | 待讨论 |'
    ].join('\n');
  }

  function downloadVerificationSection() {
    return [
      '## 核验与验收（候选，待讨论确认）',
      '',
      '### 1. 核什么',
      '- 与方案一致：来源与版本、对象/地区、年份、变量及单位口径是否符合本方案；模型输入需求沿用本方案已有说明。',
      '- 完整且可读：原始文件能否读取，文件、分页或批次是否获取完整；区分来源本身缺失、下载遗漏和空结果。',
      '- 更新与变化：有旧版时列出新增、历史修订、删除及字段/单位变化；首次获取则注明无旧版可比。',
      '',
      '### 2. 怎么核',
      '对照本方案与官方来源说明，保存文件、来源、版本和实际覆盖范围等证据；核对格式、读取结果、批次结束及可得的记录数。更新任务与旧版比较并解释变化，保留原文件和历史。文件大小或校验值不能单独证明数据正确。',
      '',
      '### 3. 谁核',
      '智能体逐文件做技术检查，按本方案已确认的专业规则检查可解析表格，并比较更新差异；正常检查折叠，只把未解决问题列给研究者。研究者仅决定范围歧义、无法解释的修订/记录减少、字段或单位变化及可接受缺口。需要独立代理复核时，再确定依据与分歧处理；未接通的能力仅列拟安排。',
      '',
      '### 4. 怎样通过或退回',
      '待处理清单逐项列出：问题、影响范围、依据（官方说明/具体记录/新旧差异）、已尝试的处理、建议和需要研究者决定什么。检查通过且无未决问题后，研究者一次确认文件并进入清洗；仍有问题则待处理或部分完成，错源/损坏/读取失败不能强行接受，修正后复核。审核方案不代表实际数据已通过验收。',
      '',
      '待确认：本任务特有的检查及可接受缺口。未给定依据的误差、缺失率、预期记录数和抽样数量不自行设定。',
      '',
      '专业要求在讨论下载方案时一起确定，由代理逐条整理到下表，你只需核对业务含义与依据，不用填写技术配置。正文中的专业要求也须入表；暂不明确、无依据或暂不支持的要求保留为“人工判断”，不遗漏、不冒充已自动执行。整份方案审核后，后台从冻结版本读取规则并检查实际文件，正常项折叠，拿不准或不符合的项给出依据后交你决定；下载阶段不改写或换算数据。下表是待讨论占位，不是已确认标准。',
      '',
      downloadProfessionalRuleSection()
    ].join('\n');
  }

  // Discussion stays in the existing proposal. Opening or cancelling never
  // saves a document, approves a plan, or starts a data acquisition job.
  function discussDownloadVerification(moduleId) {
    var state = getStore().getState();
    var mod = findModule(state.modules || [], moduleId);
    if (!mod || mod.type !== 'download-data' || state.activeModuleId !== moduleId || isBusy()) return false;
    if (docEditingId && docEditingId !== moduleId) throw new Error('另一个环节仍有未保存的方案草稿，请先返回保存或取消。');
    var currentDraft = docEditingId === moduleId ? docDraftText : (mod.doc && mod.doc.content || '');
    var hasSection = /(?:^|\n)\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)[.、．)）]\s*)?核验与验收(?:\*\*)?(?:\s*[（(][^\n）)]*[）)])?\s*[:：]?\s*(?:\n|$)/.test(currentDraft);
    var hasProfessionalRules = /(?:^|\n)\s{0,3}###\s+专业核验规则\s*(?:\n|$)/.test(currentDraft);
    var nextDraft = hasSection ? currentDraft : currentDraft.replace(/\s*$/, '') + (currentDraft.trim() ? '\n\n' : '') + downloadVerificationSection();
    if (hasSection && !hasProfessionalRules) nextDraft = currentDraft.replace(/\s*$/, '') + '\n\n专业要求也在本方案一起讨论，由代理整理成规则供你核对；未明确或暂不支持的要求保留为人工判断。审核后后台读取冻结规则检查实际文件，不改写或换算数据。下表仅为待讨论占位。\n\n' + downloadProfessionalRuleSection();
    if (nextDraft.length > MAX_DOC_CHARS) throw new Error('方案接近字数上限，请先精简原方案，再补充“核验与验收”。原方案未改动。');
    if (root.CodexUI && root.CodexUI.prepareRuleDiscussion) root.CodexUI.prepareRuleDiscussion(moduleId);
    docEditingId = moduleId;
    docDraftText = nextDraft;
    var ui = uiOf(moduleId);
    ui.verificationDiscussion = true;
    ui.notice = '这是同一份下载方案的讨论草稿，尚未保存。可先在下方对话讨论，再保存并统一审核；保存会保留原方案的历史版本。';
    if (!inputEl) inputEl = document.getElementById('composer-input');
    if (inputEl && !inputEl.value.trim()) {
      inputEl.value = '我们先讨论这份下载方案中的“核验与验收”：结合已有来源、范围和模型输入需求，一起确定专业规则及依据，由你整理到本方案的“专业核验规则”表，我核对业务要求后统一审核。所有专业要求都要入表；无依据、不明确或暂不支持的保留为人工判断，不自行定阈值，不让我填写技术配置。说明哪些能自动检查、哪些需要我决定；先不下载或更新数据。';
      autoGrow(inputEl);
    }
    notifyDiscussionDraftChanged(moduleId);
    render();
    var ta = spaceEl && spaceEl.querySelector('.doc-card .doc-editor');
    if (ta) {
      if (ta.value !== docDraftText) ta.value = docDraftText;
      ta.focus();
      var sectionAt = Math.max(0, docDraftText.indexOf('核验与验收'));
      if (ta.setSelectionRange) ta.setSelectionRange(sectionAt, sectionAt);
      if (sectionAt < 10) ta.scrollTop = 0;
      var card = spaceEl.querySelector('.doc-card');
      if (card && card.scrollIntoView) card.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    return true;
  }

  /** AI 生成标准文档：按所选模板调 compose；按钮 disable + 文案「生成中…」；失败卡片内 textContent 显示错误 */
  function generateDoc(mod, revise) {
    var ui = uiOf(mod.id);
    if (ui.gen || isBusy()) return;
    mod = findModule(getStore().getState().modules, mod.id);
    if (!mod) return;
    if (revise && inputEl && inputEl.value.trim()) { ui.genErr = '请先发送输入框中的修改意见，再点击“AI 总结并修改方案”。'; render(); return; }
    var basis = JSON.stringify(mod.doc || null);
    var discussionBasis = JSON.stringify((mod.messages || []).filter(function (message) { return message.role === 'user' || message.role === 'assistant'; }));
    ui.gen = true; ui.genErr = ''; ui.notice = '';
    render();
    return postCompose('doc', mod, templateOf(mod.id), revise ? { revision: { baseDoc: mod.doc } } : null).then(function (result) {
      ui.gen = false;
      var current = findModule(getStore().getState().modules, mod.id);
      if (!current || JSON.stringify(current.doc || null) !== basis) throw new Error('方案已发生变化，AI 返回内容未覆盖当前方案，请按当前版本重试。');
      if (revise && JSON.stringify((current.messages || []).filter(function (message) { return message.role === 'user' || message.role === 'assistant'; })) !== discussionBasis) throw new Error('讨论中又有新内容，AI 返回内容未覆盖当前方案，请按最新讨论重试。');
      var saved = getStore().saveDoc(mod.id, result.text);
      if (!saved) throw new Error('内容为空、超过 ' + MAX_DOC_CHARS + ' 字，或历史版本无法保存；原方案未改动。');
      ui.code = null; ui.exec = null; ui.codeErr = ''; ui.execErr = '';
      ui.notice = (revise ? '已生成修订草稿，请核对并重新审核。原版本可在“历史方案”中查看。' : '已生成标准文档（草稿），可直接审核或继续编辑。') + modelNote(result);
    }).catch(function (err) {
      ui.genErr = errorText('AI 生成失败', err);
    }).then(function () { ui.gen = false; render(); });
  }

  /** 生成代码：先 compose(code) 拿到代码，进入确认层（不自动执行）。
   *  【X2 · 2026-10-14】迭代闭环：上次执行失败（ui.exec.ok === false）时，把 stderr 尾部 2000 字
   *  作为 feedback 随请求发送，服务端注入提示词让 AI 针对性修复；无失败记录则请求体与旧行为一致。 */
  function composeCode(mod) {
    if (mod && mod.type === 'clean-data') { root.TaskManager && root.TaskManager.openPlan(); return; }
    var ui = uiOf(mod.id);
    if (ui.codeLoading) return;
    var feedback;   // 必须在清空 ui.exec 之前提取
    if (ui.exec && ui.exec.ok === false && typeof ui.exec.stderr === 'string' && ui.exec.stderr) {
      feedback = { stderr: ui.exec.stderr.slice(-2000) };
    }
    ui.codeLoading = true; ui.codeErr = ''; ui.code = null; ui.exec = null; ui.execErr = ''; ui.notice = '';
    ui.genErr = '';
    render();
    postCompose('code', mod, templateOf(mod.id), feedback ? { feedback: feedback } : null).then(function (result) {
      ui.codeLoading = false;
      ui.code = result.text;
      ui.notice = '代码已生成（草稿），确认后再执行。' + modelNote(result);
    }).catch(function (err) {
      ui.codeLoading = false;
      ui.codeErr = errorText('生成代码失败', err);
    }).then(function () { render(); });
  }

  /**
   * 确认执行：POST /api/code/exec（confirm:true, lang:'node'），把已选数据文件（files:[{name,content}]）
   * 一并发送；执行返回结果后写回卡片，并调 Store.markRun 记录执行（进入结果确认门）。
   * 任何网络/非 ok 失败都降级为卡片内 textContent 错误，不抛异常。
   */
  function execCode(mod) {
    if (mod && mod.type === 'clean-data') { root.TaskManager && root.TaskManager.openPlan(); return; }
    var ui = uiOf(mod.id);
    if (ui.execLoading || ui.filesBusy) return;
    if (typeof ui.code !== 'string' || !ui.code) return;
    if (totalFileSize(mod.id) > MAX_FILES_TOTAL) {   // 双保险：超限绝不发送
      ui.filesErr = '数据文件总量超过 1MB，已阻止执行，请移除部分文件。';
      render();
      return;
    }
    ui.execLoading = true; ui.execErr = ''; ui.exec = null;
    ui.filesErr = ''; ui.genErr = ''; ui.codeErr = '';
    render();
    var list = docFiles[mod.id] || [];
    var files = [];
    for (var i = 0; i < list.length; i++) {
      files.push({ name: list[i].name, content: list[i].content });
    }
    // 【X2】URL 数据源：与 files 并存，随 body.urls 发送（服务端逐条下载，结果在响应 downloaded）
    var urlPayload = [];
    var urlItems = urlList[mod.id] || [];
    for (var u = 0; u < urlItems.length; u++) {
      urlPayload.push({ url: urlItems[u].url });
    }
    var execPayload = { lang: 'node', code: ui.code, confirm: true, files: files };
    if (urlPayload.length) execPayload.urls = urlPayload;
    // 【上游产物汇聚 · 2026-10-20】把上游模块的产物目录与文献作业 id 一并带上，
    // 服务端会在脚本启动前复制进 upstream/<模块名>/（文章撰写环节靠它取上游图表与数据）。
    var upstream = collectUpstreamArtifacts(mod.id);
    if (upstream.dirs.length) execPayload.upstream = upstream.dirs;
    if (upstream.jobs.length) execPayload.upstreamJobs = upstream.jobs;
    // 【环节参数 · 2026-10-20】模块参数（如文章撰写的目标期刊）落成 params.json 供脚本读取。
    var modParams = (mod.params && typeof mod.params === 'object') ? mod.params : null;
    if (modParams && Object.keys(modParams).length) execPayload.params = modParams;
    fetch('/api/code/exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(execPayload)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('服务返回 HTTP ' + response.status));
        if (!data || typeof data !== 'object') throw new Error('服务返回无效响应');
        return data;
      });
    }).then(function (data) {
      ui.execLoading = false;
      ui.exec = data;
      previewOpen[mod.id] = {};   // 新一轮执行的产物与旧展开下标不对应，重置预览展开态
      // 执行真正发生（HTTP 200 拿到结果，无论脚本 ok 与否）→ 记录执行，进入结果确认门
      var Store = getStore();
      if (Store && Store.markRun) {
        Store.markRun(mod.id, { dir: data.dir, artifacts: data.artifacts });
      }
      ui.runReject = false; ui.runRejectCause = ''; ui.runRejectNote = ''; ui.runRejectErr = '';
      ui.notice = '';
    }).catch(function (err) {
      ui.execLoading = false;
      ui.execErr = errorText('执行失败', err);
    }).then(function () { render(); });
  }

  /* ---- 数据文件（数据清洗闭环）：UTF-8 文本读入，模块级变量持有，跨 render 保留 ---- */

  /**
   * 读取用户选择的数据文件为 UTF-8 文本，追加到 docFiles[mod.id]。
   * 选择前先按声明 size 估算总量，>1MB 直接拦（卡片内提示，不读取、不发送）；读取失败降级提示。
   */
  function addFiles(mod, fileList) {
    var ui = uiOf(mod.id);
    var list = filesOf(mod.id);
    var picked = [];
    for (var i = 0; i < fileList.length; i++) picked.push(fileList[i]);
    if (!picked.length) return;

    // 预估总量（选择时 file.size 已知）→ 超 1MB 前端先拦
    var projected = totalFileSize(mod.id);
    for (var k = 0; k < picked.length; k++) projected += (typeof picked[k].size === 'number' ? picked[k].size : 0);
    if (projected > MAX_FILES_TOTAL) {
      ui.filesBusy = false;
      ui.filesErr = '数据文件总量 ' + formatSize(projected) + ' 超过上限 1MB，已阻止（未读取、未发送）。请减少文件或拆分后再试。';
      render();
      return;
    }

    ui.filesBusy = true; ui.filesErr = '';
    render();

    var remaining = picked.length;
    function done() {
      remaining -= 1;
      if (remaining > 0) return;
      ui.filesBusy = false;
      if (totalFileSize(mod.id) > MAX_FILES_TOTAL) {
        ui.filesErr = '数据文件总量超过 1MB，已阻止执行，请移除部分文件。';
      }
      render();
    }
    for (var j = 0; j < picked.length; j++) {
      (function (file) {
        var reader = new FileReader();
        reader.onload = function () {
          list.push({ name: file.name, size: (typeof file.size === 'number' ? file.size : 0), content: String(reader.result || '') });
          done();
        };
        reader.onerror = function () {
          ui.filesErr = '读取文件失败：' + file.name;
          done();
        };
        try {
          reader.readAsText(file, 'utf-8');
        } catch (e) {
          ui.filesErr = '读取文件失败：' + file.name;
          done();
        }
      })(picked[j]);
    }
  }

  /** 生成区模板下拉：标准文档 / 对齐文档 / 参数挖掘，默认标准；切换写模块级变量（不触发重建） */
  function buildTemplateRow(mod) {
    var row = el('div', 'doc-template-row');
    var options = docProfile(mod).options;
    row.appendChild(el('label', 'doc-template-label', '规则类型'));
    if (options.length === 1) { row.appendChild(el('span', 'doc-template-label', options[0].label)); return row; }
    var sel = el('select', 'doc-template-select');
    sel.setAttribute('aria-label', '规则类型');
    var cur = templateOf(mod.id);
    for (var i = 0; i < options.length; i++) {
      var opt = el('option', 'doc-template-option', options[i].label);
      opt.value = options[i].value;
      if (options[i].value === cur) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', function () {
      docTemplate[mod.id] = sel.value;
      render();
    });
    row.appendChild(sel);
    return row;
  }

  /** 执行确认层的「数据文件」区：多选读入 + 已选清单（name+size，可移除）+ 超限提示 */
  function buildDocFilesArea(body, mod, ui) {
    var area = el('div', 'doc-files-area');
    area.appendChild(el('div', 'doc-exec-label', '数据文件（可选，UTF-8 文本，单文件与总量均受限）'));

    var input = el('input', 'doc-file-input');
    input.type = 'file';
    input.multiple = true;
    input.accept = FILE_ACCEPT;
    input.addEventListener('change', function () {
      addFiles(mod, input.files);
    });
    area.appendChild(input);

    var list = docFiles[mod.id] || [];
    if (list.length) {
      var ul = el('ul', 'doc-file-list');
      for (var i = 0; i < list.length; i++) {
        (function (file) {
          var li = el('li', 'doc-file-item');
          li.appendChild(el('span', 'doc-file-name', file.name));
          li.appendChild(el('span', 'doc-file-size', formatSize(file.size)));
          var rm = el('button', 'doc-file-remove', '移除');
          rm.type = 'button';
          rm.addEventListener('click', function () {
            var pos = list.indexOf(file);
            if (pos >= 0) list.splice(pos, 1);
            render();
          });
          li.appendChild(rm);
          ul.appendChild(li);
        })(list[i]);
      }
      area.appendChild(ul);
      area.appendChild(el('div', 'doc-file-total',
        '共 ' + list.length + ' 个文件 · ' + formatSize(totalFileSize(mod.id)) + ' / 上限 1MB'));
    } else {
      area.appendChild(el('div', 'doc-file-hint', '尚未选择数据文件'));
    }

    if (ui.filesBusy) area.appendChild(el('div', 'doc-file-hint', '正在读取文件…'));
    if (ui.filesErr) area.appendChild(el('div', 'doc-error', ui.filesErr));

    // 【X2 · 2026-10-14】URL 数据源：输入 URL 加入待下载清单（模块级 urlList），确认执行时随 urls 发送
    area.appendChild(el('div', 'doc-url-label', 'URL 数据源（可选，执行时下载到执行目录供脚本读取）'));
    var urlRow = el('div', 'doc-url-row');
    var urlInput = el('input', 'doc-url-input');
    urlInput.type = 'text';
    urlInput.placeholder = '请输入数据文件的 URL（http 或 https）';
    urlInput.setAttribute('aria-label', '数据文件 URL');
    urlRow.appendChild(urlInput);
    var urlAdd = el('button', 'doc-url-add', '添加');
    urlAdd.type = 'button';
    urlAdd.addEventListener('click', function () {
      var v = String(urlInput.value || '').trim();
      if (!v) { ui.urlErr = '请先填写 URL 再添加'; render(); return; }
      urlsOf(mod.id).push({ url: v });
      ui.urlErr = '';
      render();
    });
    urlRow.appendChild(urlAdd);
    area.appendChild(urlRow);

    var urls = urlList[mod.id] || [];
    if (urls.length) {
      var urlUl = el('ul', 'doc-file-list');
      for (var u = 0; u < urls.length; u++) {
        (function (item) {
          var li = el('li', 'doc-file-item');
          li.appendChild(el('span', 'doc-file-name', item.url));
          var rm = el('button', 'doc-file-remove', '移除');
          rm.type = 'button';
          rm.addEventListener('click', function () {
            var pos = urls.indexOf(item);
            if (pos >= 0) urls.splice(pos, 1);
            render();
          });
          li.appendChild(rm);
          urlUl.appendChild(li);
        })(urls[u]);
      }
      area.appendChild(urlUl);
    }
    if (ui.urlErr) area.appendChild(el('div', 'doc-error', ui.urlErr));
    body.appendChild(area);
  }

  /* ---- 结果确认门（契约 §18）：执行记录 run 的确认 / 三级归因打回 ---- */

  /**
   * 【X2 · 2026-10-14】AI 自动定位：compose(mode='diagnose')，携带文档/代码/上次执行结果/问题描述。
   * 成功解析 {level, reason} → 预选对应归因（高亮）+ 显示推断理由；降级 {text} → 原文展示；
   * 失败 → 卡片内 textContent 错误。预选可被用户改选覆盖（确认打回以最终选中的归因为准）。
   */
  function diagnoseRun(mod, ui) {
    if (ui.diagLoading) return;
    ui.diagLoading = true; ui.diagText = ''; ui.diagErr = '';
    render();
    var execPayload = null;
    if (ui.exec) {
      execPayload = {
        ok: !!ui.exec.ok,
        stderr: (typeof ui.exec.stderr === 'string') ? ui.exec.stderr.slice(-2000) : '',
        artifacts: Array.isArray(ui.exec.artifacts) ? ui.exec.artifacts : []
      };
    }
    var extra = {
      doc: (mod.doc && typeof mod.doc.content === 'string') ? mod.doc.content : undefined,
      code: (typeof ui.code === 'string') ? ui.code : '',
      exec: execPayload,
      issue: ui.runRejectNote || ''
    };
    // diagnose 的成功响应是 {level, reason}（降级 {text}），与 postCompose 期望的 {text} 契约不同，单独处理
    fetch('/api/ai/compose', {
      method: 'POST',
      headers: collabAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(composeBody('diagnose', mod, null, extra))
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('服务返回 HTTP ' + response.status));
        return data;
      });
    }).then(function (data) {
      ui.diagLoading = false;
      var parsed = (data && typeof data.text === 'string') ? parseDiagJson(data.text) : null;
      if (!parsed && data && DIAG_LEVEL_META[data.level]) {
        parsed = { level: data.level, reason: (typeof data.reason === 'string') ? data.reason : '' };
      }
      if (parsed) {
        var meta = DIAG_LEVEL_META[parsed.level];
        ui.runRejectCause = meta.cause; ui.runRejectErr = '';   // 预选对应归因（用户仍可改选）
        ui.diagText = 'AI 推断：' + meta.label + (parsed.reason ? '——' + parsed.reason : '');
      } else if (data && typeof data.text === 'string' && data.text.trim()) {
        ui.diagText = data.text;                                // 解析失败：原样降级展示
      } else {
        ui.diagErr = 'AI 自动定位失败：返回内容无法识别';
      }
    }).catch(function (err) {
      ui.diagLoading = false;
      ui.diagErr = errorText('AI 自动定位失败', err);
    }).then(function () { render(); });
  }

  /** 三级归因 + 反馈框（点「有问题」后展开）。【X2】顶部加 [AI 自动定位]：预选归因 + 推断理由。 */
  function buildRunRejectBox(container, mod, ui) {
    var box = el('div', 'doc-reject-box');
    box.appendChild(el('div', 'doc-exec-label', '三级归因：问题出在哪一环？'));
    var diagRow = el('div', 'doc-diag-row');
    diagRow.appendChild(docButton(ui.diagLoading ? '定位中…' : 'AI 自动定位', '', ui.diagLoading, function () {
      diagnoseRun(mod, ui);
    }));
    box.appendChild(diagRow);
    if (ui.diagText) box.appendChild(el('div', 'doc-diag-result', ui.diagText));
    if (ui.diagErr) box.appendChild(el('div', 'doc-error', ui.diagErr));
    var group = el('div', 'doc-cause-group');
    for (var i = 0; i < RUN_CAUSES.length; i++) {
      (function (c) {
        var active = (ui.runRejectCause === c.key);
        var btn = el('button', 'doc-cause-btn' + (active ? ' doc-cause-btn-active' : ''), c.label);
        btn.type = 'button';
        btn.setAttribute('data-cause', c.key);
        btn.addEventListener('click', function () {
          ui.runRejectCause = c.key; ui.runRejectErr = '';
          render();
        });
        group.appendChild(btn);
      })(RUN_CAUSES[i]);
    }
    box.appendChild(group);

    var ta = el('textarea', 'doc-reject-input');
    ta.maxLength = 2000;
    ta.placeholder = '补充说明（可留空）：例如单位换算导致偏差';
    ta.value = ui.runRejectNote || '';
    ta.addEventListener('input', function () { ui.runRejectNote = ta.value; });
    box.appendChild(ta);

    if (ui.runRejectErr) box.appendChild(el('div', 'doc-error', ui.runRejectErr));

    var acts = el('div', 'doc-actions');
    acts.appendChild(docButton('确认打回', 'primary', false, function () {
      if (!ui.runRejectCause) { ui.runRejectErr = '请先选择归因类型（数据 / 代码 / 标准）'; render(); return; }
      var Store = getStore();
      var ok = Store && Store.rejectRun ? Store.rejectRun(mod.id, ui.runRejectCause, ta.value) : false;
      if (!ok) { ui.runRejectErr = '打回失败：当前没有可打回的执行记录'; render(); return; }
      ui.runReject = false; ui.runRejectCause = ''; ui.runRejectNote = ''; ui.runRejectErr = '';
      render();
    }));
    acts.appendChild(docButton('取消', '', false, function () {
      ui.runReject = false; ui.runRejectCause = ''; ui.runRejectNote = ''; ui.runRejectErr = '';
      render();
    }));
    box.appendChild(acts);
    container.appendChild(box);
  }

  /** 结果确认门：run 存在时渲染护栏（ran→[确认结果]/[有问题]；confirmed→已确认徽标） */
  function buildRunGate(body, mod, ui) {
    if (mod.type === 'clean-data') {
      body.appendChild(el('span','status-hint','请在上方“清洗核验与待处理问题”核对本次结果；问题处理后统一确认并交给计算。原结果和报告保留。'));
      return;
    }
    if (mod.type === 'download-data') { body.appendChild(el('span', 'status-hint', '在上方下载区域核对文件与来源，确认后交给清洗。')); return; }
    var run = mod && mod.run;
    if (!run) return;
    var gate = el('div', 'doc-run-gate');
    gate.setAttribute('data-run-status', run.status);

    if (run.status === 'confirmed') {
      gate.appendChild(el('div', 'doc-run-confirmed', '本环节产出已确认'));
      var meta = [];
      var at = formatDateTime(run.at);
      if (at) meta.push('运行于 ' + at);
      if (run.dir) meta.push('目录 ' + run.dir);
      if (meta.length) gate.appendChild(el('div', 'doc-run-meta', meta.join(' · ')));
      body.appendChild(gate);
      return;
    }

    var execFailed = !!(ui.exec && ui.exec.ok === false);
    gate.appendChild(el('div', 'doc-run-label', execFailed
      ? '结果确认：最近一次执行未成功——建议走「有问题」归因修复；确有可用产出时也可强制确认。'
      : '结果确认：核对产物后确认通过，或标记有问题并归因。'));
    var acts = el('div', 'doc-actions');
    function confirmAct() {
      var Store = getStore();
      if (Store && Store.confirmRun) Store.confirmRun(mod.id);
      render();
    }
    function rejectAct() {
      ui.runReject = true; ui.runRejectErr = '';
      render();
    }
    if (execFailed) {
      // 【W4 修复】失败态：主按钮为「有问题」，确认降级为次级按钮
      acts.appendChild(docButton('有问题（推荐）', 'primary', false, rejectAct));
      acts.appendChild(docButton('仍要确认结果', '', false, confirmAct));
    } else {
      acts.appendChild(docButton('确认结果', 'primary', false, confirmAct));
      acts.appendChild(docButton('有问题', '', false, rejectAct));
    }
    gate.appendChild(acts);
    if (ui.runReject) buildRunRejectBox(gate, mod, ui);
    body.appendChild(gate);
  }

  /** 标题行：标题 + 状态徽标（data-doc-status + 语义类名）+ 执行状态徽标（data-run-status） */
  function buildDocHead(mod, st) {
    var head = el('div', 'doc-card-head');
    head.appendChild(el('div', 'doc-card-title', docProfile(mod).title));
    var meta = DOC_STATUS_META[st] || DOC_STATUS_META.none;
    var badge = el('span', 'doc-badge ' + meta.cls, meta.text);
    badge.setAttribute('data-doc-status', st);
    head.appendChild(badge);
    // 执行状态徽标：run 存在时显示（ran→待确认 / confirmed→已确认）
    if (mod.run) {
      var runCls = (mod.run.status === 'confirmed') ? 'doc-badge-run-confirmed' : 'doc-badge-run-ran';
      var runText = (mod.run.status === 'confirmed') ? '已确认' : '待确认';
      var runBadge = el('span', 'doc-run-badge ' + runCls, runText);
      runBadge.setAttribute('data-run-status', mod.run.status);
      head.appendChild(runBadge);
    }
    return head;
  }

  function buildDocEmpty(body, mod, ui) {
    body.appendChild(el('div', 'doc-empty-hint', docProfile(mod).hint + ' 先讨论，确定后再起草和审核。'));
    body.appendChild(buildTemplateRow(mod));
    var actions = el('div', 'doc-actions');
    actions.appendChild(docButton(ui.gen ? '生成中…（长任务可能需数分钟）' : 'AI 起草' + templateLabel(mod), 'primary', ui.gen, function () {
      generateDoc(mod);
    }));
    actions.appendChild(docButton('手动编写', '', false, function () {
      enterDocEdit(mod);
    }));
    body.appendChild(actions);
    if (ui.genErr) body.appendChild(el('div', 'doc-error', ui.genErr));
  }

  function buildDocRejectBox(body, mod, ui) {
    var box = el('div', 'doc-reject-box');
    box.appendChild(el('div', 'doc-exec-label', '打回反馈（会写入系统消息，可留空）'));
    var input = el('textarea', 'doc-reject-input');
    input.maxLength = 2000;
    input.placeholder = '例如：验收要点缺少异常场景，请补充后再提交';
    input.value = ui.rejectNote || '';
    input.addEventListener('input', function () { ui.rejectNote = input.value; });
    box.appendChild(input);
    var acts = el('div', 'doc-actions');
    acts.appendChild(docButton('提交打回', 'primary', false, function () {
      getStore().rejectDoc(mod.id, input.value);
      ui.reject = false; ui.rejectNote = '';
      render();
    }));
    acts.appendChild(docButton('取消', '', false, function () {
      ui.reject = false; ui.rejectNote = '';
      render();
    }));
    box.appendChild(acts);
    body.appendChild(box);
  }

  function buildDocCodeLayer(body, mod, ui) {
    var area = el('div', 'doc-exec-area');
    area.appendChild(el('div', 'doc-exec-label', 'AI 生成的执行代码（确认后在本机受限执行）'));
    var pre = el('pre', 'doc-code');
    pre.textContent = ui.code;                 // 代码用 textContent 写入，绝不拼 HTML
    area.appendChild(pre);
    buildDocFilesArea(area, mod, ui);          // 数据文件区（可选）：确认执行时一并 POST
    var acts = el('div', 'doc-actions');
    acts.appendChild(docButton(ui.execLoading ? '执行中…' : '确认执行', 'primary', ui.execLoading || ui.filesBusy, function () {
      execCode(mod);
    }));
    acts.appendChild(docButton('放弃', '', false, function () {
      ui.code = null; ui.exec = null; ui.execErr = ''; ui.codeErr = '';
      render();
    }));
    area.appendChild(acts);
    body.appendChild(area);
  }

  function buildDocExecResult(body, mod, ui) {
    var r = ui.exec;
    var area = el('div', 'doc-exec-result');
    var head = '执行结果：' + (r.ok ? '成功' : '失败');
    if (typeof r.ms === 'number') head += ' · 耗时 ' + r.ms + ' ms';
    area.appendChild(el('div', 'doc-exec-label', head));
    // 【W4 修复 · 2026-10-14】执行失败醒目提示：引导先归因修复，避免对失败结果直接确认
    if (!r.ok) {
      area.appendChild(el('div', 'doc-exec-warning', '脚本未成功执行（详见下方 stderr）。建议先点「有问题」归因并修复后重新执行，不要直接确认结果。'));
    }

    if (typeof r.stdout === 'string' && r.stdout) {
      area.appendChild(el('div', 'doc-exec-label', '标准输出 stdout'));
      var out = el('pre', 'doc-code'); out.textContent = r.stdout; area.appendChild(out);
    }
    if (typeof r.stderr === 'string' && r.stderr) {
      area.appendChild(el('div', 'doc-exec-label', '标准错误 stderr'));
      var errOut = el('pre', 'doc-code'); errOut.textContent = r.stderr; area.appendChild(errOut);
    }

    // 【X2】URL 下载结果：data.downloaded 每条列出（name/ok/error），成功绿 / 失败红
    var dl = Array.isArray(r.downloaded) ? r.downloaded : [];
    if (dl.length) {
      area.appendChild(el('div', 'doc-exec-label', 'URL 下载结果'));
      var dul = el('ul', 'doc-downloaded-list');
      for (var di = 0; di < dl.length; di++) {
        var dItem = dl[di] || {};
        var dName = (dItem.name === null || typeof dItem.name === 'undefined' || dItem.name === '') ? '(未命名)' : String(dItem.name);
        var dText = dItem.ok
          ? dName + ' 下载成功' + (typeof dItem.size === 'number' ? '（' + dItem.size + ' 字节）' : '')
          : dName + ' 下载失败' + (dItem.error ? '：' + dItem.error : '');
        dul.appendChild(el('li', 'doc-downloaded-item' + (dItem.ok ? ' doc-downloaded-ok' : ' doc-downloaded-fail'), dText));
      }
      area.appendChild(dul);
    }

    var arts = Array.isArray(r.artifacts) ? r.artifacts : [];
    if (arts.length) {
      area.appendChild(el('div', 'doc-exec-label', '产物文件'));
      var ul = el('ul', 'doc-artifact-list');
      for (var i = 0; i < arts.length; i++) {
        (function (a, idx) {
          var name = (a.name === null || typeof a.name === 'undefined') ? '(未命名)' : String(a.name);
          var size = (typeof a.size === 'number') ? a.size : null;
          var li = el('li', 'doc-artifact-item');
          li.appendChild(el('span', 'doc-artifact-name', size === null ? name : name + ' （' + size + ' 字节）'));
          // 【X2】产物预览：服务端带回 preview（文本前 50 行）的条目提供展开/收起（模块级展开态）
          var openMap = previewOpen[mod.id] || (previewOpen[mod.id] = {});
          if (typeof a.preview === 'string' && a.preview) {
            var tg = el('button', 'doc-preview-toggle', openMap[idx] ? '收起预览' : '预览');
            tg.type = 'button';
            tg.setAttribute('aria-expanded', openMap[idx] ? 'true' : 'false');
            tg.addEventListener('click', function () {
              if (openMap[idx]) delete openMap[idx]; else openMap[idx] = true;
              render();
            });
            li.appendChild(tg);
            if (openMap[idx]) {
              var pv = el('pre', 'doc-code doc-artifact-preview');
              pv.textContent = a.preview;   // textContent 写入，不拼 HTML
              li.appendChild(pv);
            }
          }
          ul.appendChild(li);
        })(arts[i], i);
      }
      area.appendChild(ul);
    } else {
      area.appendChild(el('div', 'doc-exec-line', '无产物文件'));
    }
    if (typeof r.dir === 'string' && r.dir) {
      area.appendChild(el('div', 'doc-exec-line', '输出目录：' + r.dir));
    }
    buildRunGate(area, mod, ui);      // 结果确认门：确认结果 / 有问题（三级归因）
    body.appendChild(area);
  }

  function buildDocView(body, mod, ui, st) {
    var d = mod.doc;
    body.appendChild(el('div', 'doc-content', d.content));

    var metaParts = [];
    var up = formatDateTime(d.updatedAt);
    if (up) metaParts.push('更新 ' + up);
    if (st === 'approved') {
      var ap = formatDateTime(d.approvedAt);
      if (ap) metaParts.push('审核 ' + ap);
    }
    if (metaParts.length) body.appendChild(el('div', 'doc-meta', metaParts.join(' · ')));

    if (ui.notice) body.appendChild(el('div', 'doc-notice', ui.notice));
    // 【2026-10-21】说清这份文档的职责：它是本环节的验收标准，批准后下游按它执行；
    // 环节本身是否完成、要不要进入下一模块，由上方状态条决定。
    body.appendChild(el('div', 'doc-role-hint',
      mod.type === 'clean-data' ? '清洗方案与核验规则一起确认。方案审核不代表数据验收；执行后请在上方核验卡处理问题，再一次确认交给计算。' : '这份文档是本环节的「标准与验收的契约」：批准后它就成为下游环节的输入。'
      + (mod.type === 'clean-data' ? '' : '批准文档 ≠ 环节通过——环节要在上方状态条里「完成并提交审核」→「通过本环节」才会进入下一模块。')));
    if (ui.reject) buildDocRejectBox(body, mod, ui);

    var actions = el('div', 'doc-actions');
    actions.appendChild(docButton('编辑', '', isBusy(), function () { enterDocEdit(mod); }));
    actions.appendChild(docButton(ui.gen ? 'AI 正在修订方案…' : 'AI 总结并修改方案', '', isBusy(), function () { generateDoc(mod, true); }));
    if (st === 'draft') {
      actions.appendChild(docButton('批准这份文档', 'primary', isBusy(), function () {
        getStore().approveDoc(mod.id);
        render();
      }));
      actions.appendChild(docButton('打回', '', isBusy(), function () {
        ui.reject = true; render();
      }));
    } else if (st === 'approved') {
      // run.status === 'confirmed'（本环节产出已确认）时不再提供重新执行入口，引导进入下一步 / 下一模块
      if (mod.run && mod.run.status === 'confirmed') {
        actions.appendChild(el('span', 'status-hint', '本环节产出已确认，请进入下一步或下一个模块'));
      } else if (mod.type === 'literature-mining') {
        actions.appendChild(el('span', 'status-hint', '方案已审核；在上方“文献任务”中核对本次检索设置，再开始执行。'));
      } else if (mod.type === 'download-data') {
        actions.appendChild(docButton('按方案开始下载', 'primary', isBusy(), function () { root.CodexUI.openDownload(mod); }));
      } else if (mod.type === 'calculation' && mod.mode === 'direct') {
        actions.appendChild(el('span', 'status-hint', '按上方“运行现有代码”执行，使用已有代码与输入数据。'));
      } else if (mod.type === 'clean-data') {
        actions.appendChild(docButton('查看清洗方案 / 确认后执行', 'primary', isBusy(), function () { root.TaskManager && root.TaskManager.openPlan(); }));
      } else if (mod.type === 'calculation') {
        actions.appendChild(docButton(ui.codeLoading ? '生成代码中…（长任务可能需数分钟）' : '生成代码并执行', 'primary', isBusy(), function () {
          composeCode(mod);
        }));
      } else {
        actions.appendChild(el('span', 'status-hint', '当前模块只支持文档协作，暂不开放网页代码执行'));
      }
    }
    body.appendChild(actions);
    body.appendChild(el('div', 'doc-meta', '先在下方对话说明修改要求，再点击“AI 总结并修改方案”。AI 只整理方案，修订后需重新审核。'));
    buildDocHistory(body, mod, ui);

    // 【2026-10-22】文档已批准后，把「环节推进」的操作**就近**放进卡片里。
    // 文档卡常常很长、内部还有滚动，而状态条在模块空间顶部——批准完要往上滚才点得到，很别扭。
    // 这里给的按钮与状态条是同一套动作，只是位置就近。
    if (st === 'approved') {
      var advStore = getStore();
      var advState = (advStore && advStore.getState) ? advStore.getState() : null;
      var advMods = (advState && advState.modules) || [];
      var modStatus = statusOf(mod);
      var nextMod = null;
      for (var mi = 0; mi < advMods.length; mi++) {
        if (advMods[mi].id === mod.id) {
          nextMod = (mi + 1 < advMods.length) ? advMods[mi + 1] : null;
          break;
        }
      }
      var advance = el('div', 'doc-advance');
      if (mod.type === 'clean-data' && (modStatus === 'todo' || modStatus === 'doing' || modStatus === 'review')) {
        advance.appendChild(el('span','status-hint','请在上方“清洗核验与待处理问题”处理未决项，再统一确认并交给计算。'));
      } else if (modStatus === 'todo' || modStatus === 'doing') {
        advance.appendChild(docButton(mod.type === 'clean-data' ? '确认结果并交给计算' : '提交本环节审核', 'primary', false, function () {
          if (mod.type === 'clean-data') { root.CodexUI && root.CodexUI.confirmCleanAcceptance(mod.id); return; }
          getStore().submitModule(mod.id);
          render();
        }));
      } else if (modStatus === 'review') {
        advance.appendChild(docButton(mod.type === 'clean-data' ? '确认结果并交给计算' : '通过本环节 → 下一模块', 'primary', false, function () {
          if (mod.type === 'clean-data') { root.CodexUI && root.CodexUI.confirmCleanAcceptance(mod.id); return; }
          getStore().approveModule(mod.id);
          render();
        }));
        advance.appendChild(docButton('打回重做', '', false, function () {
          getStore().rejectModule(mod.id, '需要补充后再提交');
          render();
        }));
      } else if (modStatus === 'approved' && nextMod) {
        advance.appendChild(docButton('进入下一模块：' + nextMod.name + ' →', 'primary', false, function () {
          getStore().selectModule(nextMod.id);
          render();
        }));
      }
      if (advance.childNodes.length) {
        advance.appendChild(el('span', 'doc-advance-hint', '与上方状态条是同一个动作，就近放在这里'));
        body.appendChild(advance);
      }
    }

    // 【X2】迭代闭环提示：上次执行失败 → 本次「生成代码并执行」已附带 stderr 反馈（仅在按钮可见时显示）
    if (st === 'approved' && !(mod.run && mod.run.status === 'confirmed') &&
        ui.exec && ui.exec.ok === false) {
      body.appendChild(el('div', 'doc-feedback-hint', '已附带上次失败信息，AI 将针对性修复'));
    }

    if (st === 'draft') body.appendChild(buildTemplateRow(mod));
    if (ui.genErr) body.appendChild(el('div', 'doc-error', ui.genErr));
    if (ui.codeErr) body.appendChild(el('div', 'doc-error', ui.codeErr));
    if (typeof ui.code === 'string' && ui.code) buildDocCodeLayer(body, mod, ui);
    if (ui.exec) buildDocExecResult(body, mod, ui);
    else if (mod.run) buildRunGate(body, mod, ui);   // 刷新后 ui.exec 丢失但 run 仍在：仍渲染确认门
    if (ui.execErr) body.appendChild(el('div', 'doc-error', ui.execErr));
  }

  function buildDocHistory(body, mod, ui) {
    var versions = getStore().getDocHistory(mod.id);
    if (!versions.length) return;
    var details = el('details', 'doc-plan-history');
    details.appendChild(el('summary', '', '历史方案 · ' + versions.length + ' 个版本'));
    versions.slice().reverse().forEach(function (version, index) {
      var entry = el('div', 'doc-plan-version');
      entry.appendChild(el('div', 'doc-meta', '版本 ' + (versions.length - index) + ' · ' + (version.status === 'approved' ? '曾审核通过' : '草稿') + ' · ' + formatDateTime(version.updatedAt)));
      entry.appendChild(el('div', 'doc-content', version.content));
      entry.appendChild(docButton('恢复为草稿', '', isBusy(), function () {
        if (!getStore().saveDoc(mod.id, version.content)) { ui.genErr = '历史版本无法保存，当前方案未改动。'; render(); return; }
        ui.genErr = ''; ui.notice = '历史方案已恢复为草稿；请核对并重新审核。';
        ui.code = null; ui.exec = null; render();
      }));
      details.appendChild(entry);
    });
    body.appendChild(details);
  }

  function buildDocEditor(body, mod) {
    var ui = uiOf(mod.id);
    if (ui.verificationDiscussion) body.appendChild(el('div', 'doc-notice', ui.notice));
    var ta = el('textarea', 'doc-editor');
    ta.setAttribute('aria-label', docProfile(mod).title + '草稿');
    ta.maxLength = MAX_DOC_CHARS;
    ta.placeholder = '撰写本环节的标准与验收契约…（最长 ' + MAX_DOC_CHARS + ' 字）';
    ta.value = docDraftText;
    ta.addEventListener('input', function () { docDraftText = ta.value; notifyDiscussionDraftChanged(mod.id); });
    body.appendChild(ta);

    var actions = el('div', 'doc-actions');
    actions.appendChild(docButton('保存', 'primary', false, function () {
      var text = ta.value;
      if (!String(text).trim()) { ui.genErr = '保存失败：内容不能为空'; render(); return; }
      if (String(text).length > MAX_DOC_CHARS) { ui.genErr = '保存失败：超过 ' + MAX_DOC_CHARS + ' 字'; render(); return; }
      var saved = getStore().saveDoc(mod.id, text);
      if (!saved) { ui.genErr = '保存失败：内容无效或历史版本无法保存，原方案未改动。'; render(); return; }
      ui.genErr = ''; ui.code = null; ui.exec = null; ui.codeErr = ''; ui.execErr = '';
      ui.notice = '文档已保存为草稿。';
      ui.verificationDiscussion = false;
      docEditingId = null; docDraftText = '';
      notifyDiscussionDraftChanged(mod.id);
      render();
    }));
    actions.appendChild(docButton('取消', '', false, function () {
      ui.verificationDiscussion = false; ui.notice = '';
      docEditingId = null; docDraftText = '';
      notifyDiscussionDraftChanged(mod.id);
      render();
    }));
    body.appendChild(actions);
    if (ui.genErr) body.appendChild(el('div', 'doc-error', ui.genErr));
  }

  /** 环节文档卡：标题行 + 状态徽标 + 依据状态渲染（无 / view / edit） */
  function buildDocCard(mod) {
    var st = docStatusOf(mod);
    var ui = uiOf(mod.id);
    var card = el('div', 'doc-card');
    card.setAttribute('data-module-id', mod.id);
    card.setAttribute('data-doc-status', st);
    if (mod.type === 'download-data' && docEditingId === mod.id && ui.verificationDiscussion) card.setAttribute('data-verification-discussion', 'true');
    if (mod.run && mod.run.status) card.setAttribute('data-run-status', mod.run.status);
    card.appendChild(buildDocHead(mod, st));

    var body = el('div', 'doc-body');
    card.appendChild(body);

    if (docEditingId === mod.id) {
      buildDocEditor(body, mod);
    } else if (st === 'none') {
      buildDocEmpty(body, mod, ui);
    } else {
      buildDocView(body, mod, ui, st);
    }
    return card;
  }

  // ------------------------------------------------------------------ 渲染

  /**
   * 渲染模块独立空间 + 输入区状态。幂等：只重建 #module-space 内部（自己的容器）。
   * 无模块 / 未选中模块时禁用输入框，并给出对应占位提示。
   */
  function render() {
    // 【修复 · 2026-11-26】refreshControls 必须隔离。
    // 它会深拷贝整个 state（store.getState → deepClone），在模块多、消息多时
    // 可能抛 Maximum call stack；一抛错整个 render 就死掉，界面永远停在旧内容。
    // 实测表现：文献调研的来源列表读取成功但界面一直显示"读取失败"，
    // 因为 render 在进入研究面板渲染之前就已经中断了——排查了很久才定位到。
    // 这里让它失败不影响主渲染：它只管侧栏那几个按钮的可用状态。
    if (root.TaskManager && root.TaskManager.refreshControls) {
      try { root.TaskManager.refreshControls(); }
      catch (error) { if (root.console) root.console.error('[chat] refreshControls 失败（已隔离，不影响主渲染）', error); }
    }
    if (!spaceEl) spaceEl = document.getElementById('module-space');
    if (!spaceEl) return;

    var Store = getStore();
    var state = Store ? Store.getState() : null;
    var modules = (state && state.modules) ? state.modules : [];
    var active = findModule(modules, state ? state.activeModuleId : null);
    var fallback = false; // activeModuleId 缺失时的渲染层兜底（不写 Store）
    var messageless = true; // 当前模块没有消息（决定渲染后滚到顶部还是底部）

    // 【修复 · 2026-11-26】在**动手重建之前**把用户当前的滚动位置记下来。
    // 关键点：重建（replaceChildren）会把 scrollTop 打回 0，所以必须在重建前抓，
    // 在结尾再读就只能读到 0——那样"恢复位置"等于永远恢复成顶部（实测踩过）。
    var viewBefore = {
      moduleId: msgListState.moduleId,
      top: spaceEl ? spaceEl.scrollTop : 0
    };

    if (!active && modules.length) {
      active = modules[modules.length - 1];
      fallback = true;
    }
    var messages = (active && active.messages) ? active.messages : [];

    // ---- 编辑态守卫：正在编辑当前模块且编辑卡仍在 DOM 中 -> 不重建（保住草稿与焦点）----
    if (docEditingId && active && docEditingId === active.id) {
      var liveEditor = spaceEl.querySelector('.doc-card .doc-editor');
      if (liveEditor) {
        var pendingLive = !!pendingModules[active.id];
        // Keep the editor and caret while allowing an ongoing verification
        // discussion (and its reply/error) to remain visible below it.
        if (uiOf(active.id).verificationDiscussion) {
          var editingList = spaceEl.querySelector('.msg-list');
          if (editingList) {
            while (editingList.firstChild) editingList.removeChild(editingList.firstChild);
            appendChatMessages(editingList, messages, 0, messages.length);
          }
          var editingPending = spaceEl.querySelector('.ai-pending');
          if (pendingLive && !editingPending) spaceEl.appendChild(el('div', 'ai-pending', 'AI 正在思考…'));
          if (!pendingLive && editingPending) editingPending.remove();
        }
        if (fallback) setComposerEnabled(false, PLACEHOLDER_NO_ACTIVE);
        else setComposerEnabled(!pendingLive, pendingLive ? 'AI 正在回复…' : PLACEHOLDER_DEFAULT);
        return;
      }
    }

    // ---- 增量快速路径：纯消息追加（含 AI pending 指示翻转），其余一律全量 ----
    // 文档卡任一变化（内容/状态/编辑态/生成与执行瞬态）都会使 docSigOf 改变 -> 强制全量重建。
    var pendingNow = active ? !!pendingModules[active.id] || !!uiOf(active.id).gen : false;
    var canFast = !!active && !fallback &&
      msgListState.moduleId === active.id &&
      msgListState.count >= 0 &&
      messages.length >= msgListState.count &&
      (msgListState.count === 0 || messages[0].id === msgListState.firstId) &&
      (active.status || 'todo') === msgListState.status &&
      pendingNow === msgListState.pending &&
      docSigOf(active, modules) === msgListState.docSig &&
      // 【修复 · 2026-11-26】研究面板的"来源清单已就绪"不属于消息/文档签名。
      // 只要当前是文献调研且来源清单还没到手，就不能走快速路径——
      // 否则加载完成后的那次 render 会命中快速路径提前 return，
      // 面板永远停在「正在读取可用来源…」（实测：缓存里已有 5 个来源，界面只有 3 个复选框）。
      !(active && active.type === 'literature-research' && !literatureSourceCache);
    if (canFast) {
      try {
        var fastList = spaceEl.querySelector('.msg-list');
        if (!fastList) throw new Error('msg-list missing');
        if (msgListState.count === 0) { // 首条消息：移除模块空状态提示
          var staleEmpty = fastList.querySelector('.empty-state');
          if (staleEmpty) staleEmpty.remove();
        }
        appendChatMessages(fastList, messages, msgListState.count, messages.length);
        // 模块名可能被重命名 / 条数变化：头部整体重建（节点少，代价可忽略）
        var oldHeader = spaceEl.querySelector('.module-header');
        if (oldHeader) {
          var fastHeader = el('div', 'module-header');
          fastHeader.appendChild(el('div', 'module-header-title', active.name));
          fastHeader.appendChild(el('div', 'module-header-meta',
            '依赖：' + depLabel(modules, active) + ' · 消息 ' + messages.length + ' 条'));
          oldHeader.replaceWith(fastHeader);
        }
        // AI pending 指示翻转
        var pendingEl = spaceEl.querySelector('.ai-pending');
        if (pendingNow && !pendingEl) spaceEl.appendChild(el('div', 'ai-pending', 'AI 正在思考…'));
        if (!pendingNow && pendingEl) pendingEl.remove();
        msgListState.count = messages.length;
        setComposerEnabled(!pendingNow, pendingNow ? 'AI 正在回复…' : PLACEHOLDER_DEFAULT);
        spaceEl.scrollTop = spaceEl.scrollHeight;
        return; // 快速路径完成
      } catch (e) {
        msgListState.moduleId = null; // 任何意外：作废增量状态，走全量兜底
      }
    }
    msgListState.moduleId = null;

    // 零 innerHTML：清空自己的容器时逐个移除子节点
    while (spaceEl.firstChild) spaceEl.removeChild(spaceEl.firstChild);

    if (!modules.length) {
      // 无模块：空状态 + 一键按流程图初始化 + 禁用输入
      var emptyBox = emptyState(EMPTY_NO_MODULE_TITLE, EMPTY_NO_MODULE_HINT);
      emptyBox.appendChild(flowInitButton());
      spaceEl.appendChild(emptyBox);
      setComposerEnabled(false, PLACEHOLDER_NO_MODULE);
    } else if (!active) {
      // 理论上不可达（modules 非空必有兜底），保底走同一分支
      spaceEl.appendChild(emptyState(EMPTY_NO_MODULE_TITLE, EMPTY_NO_MODULE_HINT));
      setComposerEnabled(false, PLACEHOLDER_NO_MODULE);
    } else {
      messageless = messages.length === 0;

      var header = el('div', 'module-header');
      header.appendChild(el('div', 'module-header-title', active.name));
      header.appendChild(el('div', 'module-header-meta',
        '依赖：' + depLabel(modules, active) + ' · 消息 ' + messages.length + ' 条'));
      spaceEl.appendChild(header);

      // 顺序：状态条（动作优先）-> 任务说明卡 -> 环节文档卡 -> 消息列表
      spaceEl.appendChild(buildStatusBar(active, modules));
      var specCard = buildSpecCard(active);
      if (specCard) spaceEl.appendChild(specCard);
      if (hasResearchActions(active)) {
        spaceEl.appendChild(root.ResearchModel.build(active));
        var discussion = root.GapDiscussion?.build(active, {
          taskId: root.TaskManager?.currentTaskId(), jobId: gapDiscussionJobId(active, modules),
          get: researchGet, post: researchPost, modelFields: function () { return root.ResearchModel.fields(active); }
        });
        if (discussion) spaceEl.appendChild(discussion);
      }
      var evidenceOwner = reviewEvidenceOwner(active, modules);
      if (evidenceOwner && root.ReviewEvidencePanel) {
        var evidencePanel = root.ReviewEvidencePanel.build(active, reviewEvidenceOptions(evidenceOwner));
        if (evidencePanel) spaceEl.appendChild(evidencePanel);
      }
      var researchPanel = buildResearchPanel(active);
      if (researchPanel) spaceEl.appendChild(researchPanel);
      var questionPanel = buildQuestionPanel(active);
      if (questionPanel) spaceEl.appendChild(questionPanel);
      // 【2026-11-12 审视】文献模块尚无文档时，把「提取规则」卡默认收起：
      // 空状态首屏应让"输入主题"成为主角，而不是三张待填的卡片。
      var docCard = (!(active.type === 'calculation' && active.mode === 'modify') && active.type !== 'plotting')
        ? buildDocCard(active) : null;
      if (docCard && active.type === 'literature-mining' && docStatusOf(active) === 'none'
          && docEditingId !== active.id) {
        var collapsed = el('details', 'doc-card-collapsed');
        collapsed.open = false;
        var summaryEl = el('summary', 'doc-card-collapsed-summary',
          '文献数据提取规则 · 待确认（点击展开）');
        collapsed.appendChild(summaryEl);
        collapsed.appendChild(docCard);
        spaceEl.appendChild(collapsed);
      } else if (docCard) {
        spaceEl.appendChild(docCard);
      }

      var list = el('div', 'msg-list');
      if (!messages.length) {
        // 【2026-11-12 审视】空状态提示按模块给具体引导，不再用通用的
        // "切换到 AI 对话后…"（用户已经在 AI 对话里，这句话没有信息量）。
        var hint = active.type === 'literature-mining'
          ? '在上方对话框写清研究主题，例如「肉鸡热应激 2020 年后」。AI 会整理成可核对的检索设置，核对后再开始检索。'
          : '输入研究目标或已有材料。助手会依据本模块工作流协助你补齐输入、推进执行并检查交付。';
        list.appendChild(emptyState('还没有对话', hint));
      } else {
        appendChatMessages(list, messages, 0, messages.length);
      }
      spaceEl.appendChild(list);

      if (pendingModules[active.id]) {
        spaceEl.appendChild(el('div', 'ai-pending', 'AI 正在思考…'));
      }

      // 有明确选中的模块才允许输入；兜底渲染（activeModuleId 缺失）时保持禁用
      if (fallback) {
        setComposerEnabled(false, PLACEHOLDER_NO_ACTIVE);
      } else {
        var busy = pendingModules[active.id] || (root.CodexUI && root.CodexUI.busy(active.id));
        setComposerEnabled(!busy, busy ? 'AI 正在回复…' : PLACEHOLDER_DEFAULT);
      }
    }

    // 滚动位置：有消息滚到底部；没有消息则停在顶部，保证「本模块要做什么」说明卡与审核状态条
    // 一进入模块就能看到（否则说明卡会被滚出视野）。
    // 【修复 · 2026-11-26】但不是每次重绘都该跳。
    // 用户勾个检索来源、点个登录按钮都会触发 render，原来一律把滚动位置重置，
    // 页面就"跳到最上端"——主人实测报的就是这个。
    // 现在区分两种情况：
    //   · 消息条数变了（真来了新内容）→ 自动滚到底，保持原有便利；
    //   · 消息没变（只是勾选/状态变）→ 恢复用户原来看到的滚动位置。
    // 记录本轮全量渲染结果，供下一次增量快速路径比对
    msgListState = {
      moduleId: (active && !fallback) ? active.id : null,
      count: (active && !fallback) ? messages.length : -1,
      firstId: (active && messages.length) ? messages[0].id : null,
      status: (active && !fallback) ? (active.status || 'todo') : null,
      pending: (active && !fallback) ? !!pendingModules[active.id] : false,
      docSig: (active && !fallback) ? docSigOf(active, modules) : null
    };

    var sameModule = (viewBefore.moduleId === (active && !fallback ? active.id : null));
    var messageCountChanged = !sameModule || scrollMemo.count !== messages.length;
    if (messageCountChanged) {
      if (messageless) spaceEl.scrollTop = 0;
      else spaceEl.scrollTop = spaceEl.scrollHeight;
    } else {
      // 内容条数没变（勾选来源、点登录按钮、状态翻转等）：恢复重建前用户看的位置。
      // 用重建前抓的 viewBefore.top，而不是上一次渲染存的 meMo——后者在重建后已经是 0。
      spaceEl.scrollTop = viewBefore.top;
    }
    scrollMemo = {
      moduleId: (active && !fallback) ? active.id : null,
      count: messages.length,
      top: spaceEl.scrollTop
    };
  }

  // ------------------------------------------------------------------ 发送

  function notifyDiscussionDraftChanged(moduleId) {
    var EventType = root.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (!moduleId || !EventType || typeof document.dispatchEvent !== 'function') return;
    document.dispatchEvent(new EventType('discussion-draft-change', { bubbles: true, detail: { moduleId: moduleId } }));
  }

  /** 发送：取输入框文本 -> Store.appendMessage(activeModuleId, text, 'user')；失败不动输入框 */
  function send() {
    if (!inputEl) inputEl = document.getElementById('composer-input');
    if (!inputEl) return;
    var id = activeModuleId();
    if (!id) return;                                    // 无选中模块 / 模块不存在 -> 忽略
    if (pendingModules[id] || (root.CodexUI && root.CodexUI.busy(id)) || docUi[id] && docUi[id].gen) return;
    if (docUi[id] && docUi[id].verificationDiscussion && root.CodexUI && root.CodexUI.prepareRuleDiscussion) root.CodexUI.prepareRuleDiscussion(id);
    var raw = inputEl.value;
    if (String(raw).trim().length > MAX_INPUT_CHARS) {  // 超长拦截（Store 同样会拒绝，这里提前给提示）
      if (root.alert) root.alert('单条记录最长 ' + MAX_INPUT_CHARS + ' 字，请拆分后再发送。');
      return;
    }
    var msg = getStore().appendMessage(id, raw, 'user');
    if (!msg) return;                                   // 空文本被 Store 拒绝 -> 保留原输入
    inputEl.value = '';
    autoGrow(inputEl);
    notifyDiscussionDraftChanged(id);
    render();                                           // 自渲染兜底（app.js 订阅后也会再渲染一次）
    requestReply(id);
  }

  function sendText(text) {
    if (!inputEl) inputEl = document.getElementById('composer-input');
    if (!inputEl || !text || !activeModuleId() || isBusy()) return false;
    inputEl.value = text;
    send();
    return true;
  }

  function isBusy() {
    if (root.LiteratureUI && root.LiteratureUI.isBusy()) return true;
    var state = getStore().getState();
    return (state.modules || []).some(function (mod) {
      var ui = docUi[mod.id];
      return !!(pendingModules[mod.id] || (root.CodexUI && root.CodexUI.busy(mod.id)) || ui && (ui.gen || ui.codeLoading || ui.execLoading));
    });
  }

  // A literature subtask keeps its discussion and unsent edits separate while
  // retaining the same workflow module. These helpers never send a request.
  function snapshotContext(moduleId) {
    var active = activeModuleId() === moduleId;
    return JSON.parse(JSON.stringify({
      ui: docUi[moduleId] || null, template: docTemplate[moduleId] || null,
      files: docFiles[moduleId] || [], urls: urlList[moduleId] || [], previews: previewOpen[moduleId] || {},
      editing: docEditingId === moduleId, draftText: docEditingId === moduleId ? docDraftText : '',
      composer: active && inputEl ? inputEl.value : ''
    }));
  }
  function resetContext(moduleId, snapshot) {
    if (isBusy()) return false;
    var value = snapshot ? JSON.parse(JSON.stringify(snapshot)) : {};
    delete docUi[moduleId]; delete docTemplate[moduleId]; delete docFiles[moduleId];
    delete urlList[moduleId]; delete previewOpen[moduleId];
    if (value.ui) docUi[moduleId] = value.ui;
    if (value.template) docTemplate[moduleId] = value.template;
    if (value.files) docFiles[moduleId] = value.files;
    if (value.urls) urlList[moduleId] = value.urls;
    if (value.previews) previewOpen[moduleId] = value.previews;
    if (docEditingId === moduleId) { docEditingId = null; docDraftText = ''; }
    if (value.editing) { docEditingId = moduleId; docDraftText = value.draftText || ''; }
    if (activeModuleId() === moduleId && inputEl) { inputEl.value = value.composer || ''; autoGrow(inputEl); }
    msgListState = { moduleId: null, count: -1, firstId: null, status: null, pending: false, docSig: null };
    // Invalidate the old editor DOM; its guard must not preserve another task's
    // textarea when Store emits the context replacement.
    var editor = spaceEl && spaceEl.querySelector('.doc-card .doc-editor');
    if (editor && typeof editor.remove === 'function') editor.remove();
    return true;
  }

  // -------------------------------------------------------------- 加载期绑定

  // Store may render while the task manager is still booting or switching.
  // Rebuild the two evidence views once their owning task is available.
  function showTaskEvidence() {
    var Store = getStore();
    var state = Store && Store.getState();
    var active = state && findModule(state.modules, state.activeModuleId);
    if (active && (hasResearchActions(active) || active.step === 'writing')) render();
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', showTaskEvidence);
    document.addEventListener('discussion-project-after-switch', showTaskEvidence);
    document.addEventListener('discussion-project-switch-cancelled', showTaskEvidence);
  }

  if (hintEl) hintEl.textContent = HINT_TEXT;           // 静态节点：只改文本

  if (inputEl) {
    inputEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.shiftKey) return;      // Shift+Enter：交给浏览器换行，不拦截
      if (e.isComposing || e.keyCode === 229) return;   // 输入法候选未上屏时回车不上屏即发送会误发
      e.preventDefault();
      send();
    });
    inputEl.addEventListener('input', function () {
      autoGrow(inputEl);
      notifyDiscussionDraftChanged(activeModuleId());
    });
    autoGrow(inputEl);
  }

  if (sendEl) {
    sendEl.addEventListener('click', function () {
      send();
    });
  }

  root.ModuleSpace = { render: render, sendText: sendText, isBusy: isBusy, discussDownloadVerification: discussDownloadVerification, snapshotContext: snapshotContext, resetContext: resetContext };
  // 【运行模式 · 2026-11-30 修复】以前只在 buildResearchPanel（进入文献调研环节）里才会
  // 拉来源清单 / 探测运行模式，于是 codex.js 的 renderConnection() 在工作台首页或别的
  // 环节渲染时，root.__yanxuRuntimeMode 还是空的 —— 服务器版照样显示「登录本机 Codex」
  // 和「未连接，请先安装 Codex CLI」（真机实测：等 6 秒、切到文献环节都还是未设置）。
  // 现在启动即探测一次，不依赖面板；失败按本机处理，不锁死本机用户。
  (function bootRuntimeMode() {
    var apply = function (mode) {
      runtimeMode = mode;
      try { root.__yanxuRuntimeMode = mode; } catch (e) { /* 忽略 */ }
      try {
        var depsBtn = document.getElementById('edit-dependencies-button');
        if (depsBtn) depsBtn.hidden = (mode === 'server');
      } catch (e) { /* 忽略 */ }
      if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
        try { root.dispatchEvent(new root.CustomEvent('yanxu:runtime-mode', { detail: { mode: mode } })); } catch (e) { /* 忽略 */ }
      }
    };
    if (runtimeMode) { apply(runtimeMode); return; }
    if (runtimeModeRequested) return;
    runtimeModeRequested = true;
    researchGet('/api/runtime').then(function (data) {
      apply(data && data.mode === 'server' ? 'server' : 'local');
    }).catch(function () { apply('local'); });
  })();

  // 【调试 · 2026-11-26】来源清单的加载状态，排查"一直显示正在读取"用
  root.ChatSourceDebug = function () {
    return {
      cacheLen: literatureSourceCache ? literatureSourceCache.length : null,
      loading: literatureSourceLoading,
      requested: literatureSourceRequested,
      error: literatureSourceError,
      chatKeys: literatureSourceCache ? literatureSourceCache.map(x => x.key) : null
    };
  };
  // 【调试 · 2026-11-26】把登录态判断的内部状态暴露出来，方便排查
  // "为什么某个库显示成已登录"。只读快照，不含任何凭据。
  root.ChatAccessDebug = function () {
    return {
      probeState: accessProbe.state,
      probeUnsupported: accessProbe.unsupported,
      probeReason: accessProbe.reason || '',
      probeResults: accessProbe.results ? accessProbe.results.map(function (r) { return { label: r.label, signedIn: r.signedIn }; }) : null,
      marks: readAccessMarks(),
      resolved: ['cnki', 'wanfang', 'web-of-science', 'scopus'].map(function (k) {
        var st = accessStateOf(k); return { key: k, signed: st.signed, known: st.known, source: st.source };
      })
    };
  };
})(typeof window !== 'undefined' ? window : this);
