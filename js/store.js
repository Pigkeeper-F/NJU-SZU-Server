/*!
 * 流程智能体 —— 数据层 window.Store
 * 纯浏览器 script（无 module / 无框架 / 无第三方依赖），file:// 双击 index.html 即可运行。
 *
 * ============================ 数据结构 ============================
 * state = {
 *   sidebar: { collapsed: false, width: 240 },   // collapsed 布尔；width 数字，夹取 180~520
 *   tabs:    [ { id:"flow", name:"流程" } ],      // 左侧栏选项卡（当前仅 flow，逻辑通用）
 *   activeTabId: "flow",
 *   modules: [ module ],                          // 展示顺序；真实上游由 getUpstreamModules 查询
 *   activeModuleId: null                          // 当前模块 id 或 null
 * }
 * module = {
 *   id: "mod_xxx",           // 唯一字符串 id
 *   name: "模块1",
 *   dependsOn: null,         // 单上游 id；并列准备与汇合点为 null（使用 getUpstreamModules）
 *   createdAt: "ISO 字符串",
 *   messages: [ message ],
 *   doc: null,               // 环节文档；无文档时为 null（见下方 doc 结构）
 *   run: null                // 执行记录；未执行为 null（见下方 run 结构）
 * }
 * message = { id:"msg_xxx", role:"user"|"assistant"|"system", text:"非空字符串", at:"ISO 字符串" }
 * doc = {                    // 环节文档（用户与 AI 协商的标准文档，可人工审核，见契约 §16）
 *   content: "非空字符串",    // 已 trim；长度 ≤ MAX_DOC_CHARS
 *   status: "draft"|"approved",
 *   updatedAt: "ISO 字符串",
 *   approvedAt: "ISO 字符串"|null
 * }
 * run = {                    // 执行记录（结果确认门，见契约 §18）
 *   status: "ran"|"confirmed",        // ran=已运行待确认；confirmed=人工已确认
 *   at: "ISO 字符串",                 // 本次运行时间
 *   dir: "工作目录字符串",            // 执行产物所在目录（可为空串）
 *   artifacts: [ { name:"文件名", size:数字 } ] // 产物清单
 * }
 *
 * ============================== API ==============================
 * 以下方法全部同步：
 *   getState()                             -> state 的深拷贝（只读快照；不要修改它，改状态请用下面的方法）
 *   subscribe(fn)                          -> unsubscribe()；fn 在每次变更时收到 { type, payload }
 *   addModule(name?)                       -> module 深拷贝（按固定名称建立，按展示顺序插入）
 *   getUpstreamModules(id)                  -> 直接上游模块深拷贝数组
 *   selectModule(id)                       -> boolean
 *   removeModule(id)                       -> { ok:true } | { ok:false, reason:"..." }
 *   renameModule(id, name)                 -> boolean
 *   appendMessage(moduleId, text, role)    -> message 深拷贝 | null
 *   saveDoc(moduleId, content)             -> doc 深拷贝 | null（content 空/超长 → null；已存在则改稿回 draft）
 *   approveDoc(moduleId)                   -> boolean（无 doc → false；置 approved + approvedAt）
 *   rejectDoc(moduleId, note)              -> boolean（无 doc → false；置回 draft，note 非空时追加系统消息）
 *   markRun(moduleId, info)                -> run 深拷贝 | null（无模块 → null；info={dir?,artifacts?}；置 ran）
 *   confirmRun(moduleId)                   -> boolean（无 run 或 status!=='ran' → false；置 confirmed）
 *   rejectRun(moduleId, cause, note)       -> boolean（cause 非 data|code|doc 或无 run → false；run 清空 + 系统消息）
 *   setSidebar({collapsed,width})          -> sidebar 深拷贝（width 夹取 180~520）
 *   selectTab(id)                          -> boolean
 *   resetAll()                             -> 重置为默认 state 深拷贝
 *
 * 变更事件 type 约定：
 *   module:add / module:select / module:remove / module:rename / message:append / sidebar:change / tab:select / state:reset
 *   / doc:save / doc:approve / doc:reject
 *   / run:mark / run:confirm / run:reject
 *
 * 持久化：localStorage 键 "fa_state_v1"；解析失败或结构非法 -> 回默认值且不抛异常；
 *         localStorage 不可用（隐私模式/配额满）时静默降级为纯内存，不影响内存状态。
 * 约定：任何状态变更 -> 先落盘 -> 再同步 emit；订阅回调抛错被捕获，不影响其它订阅者。
 */
;(function (root) {
  'use strict';

  var STORAGE_KEY = 'fa_state_v1';
  var DOC_HISTORY_KEY = 'fa_doc_history_v1';
  var SIDEBAR_MIN = 180;
  var SIDEBAR_MAX = 520;
  var SIDEBAR_DEFAULT = 240;
  var FIXED_MODULES = [
    { id: 'download-data', name: '下载数据', mode: null },
    { id: 'clean-data', name: '数据清洗', mode: null },
    { id: 'literature-mining', name: '文献挖掘', mode: null },
    { id: 'calculation', name: '模型调整与计算', mode: null },
    { id: 'parameter-update', name: '参数更新', mode: null, conditional: true },
    { id: 'activity-data-update', name: '活动数据更新', mode: null, conditional: true },
    { id: 'plotting', name: '绘图', mode: null },
    { id: 'result-audit', name: '结果核查与定位', mode: null },
    { id: 'manual-review', name: '人工审核', mode: null }
  ];
  var LEGACY_MODULE_TYPES = ['download-data', 'clean-data', 'calculation', 'result-audit', 'literature-mining', 'manual-review', 'plotting'];
  var PREPARATION_TYPES = ['download-data', 'clean-data', 'literature-mining'];
  var DATA_MODEL_MODULE_TYPES = ['download-data', 'clean-data', 'literature-mining', 'calculation', 'plotting', 'result-audit', 'manual-review'];

  // 业务拓扑由 type 推导，不给旧存储添加第二份依赖列表。
  function upstreamModules(mod, modules) {
    if (!mod) return [];
    if (mod.step || mod.type === 'legacy-writing') return modules.filter(function (item) { return item.id === mod.dependsOn; });
    var types = [];
    if (mod.type === 'calculation') types = PREPARATION_TYPES;
    else if (mod.type === 'parameter-update' || mod.type === 'activity-data-update') types = ['calculation'];
    else if (mod.type === 'plotting') {
      var calc = modules.filter(function (item) { return item.type === 'calculation'; })[0];
      var children = modules.filter(function (item) { return calc && item.type === calc.mode && (item.type === 'parameter-update' || item.type === 'activity-data-update'); });
      return children.length ? children : modules.filter(function (item) { return item.type === 'calculation'; });
    } else if (mod.type === 'result-audit') types = modules.some(function (item) { return item.type === 'plotting'; }) ? ['plotting'] : ['calculation'];
    else if (mod.type === 'manual-review') types = ['result-audit'];
    return modules.filter(function (item) { return types.indexOf(item.type) >= 0; });
  }

  function arrangeModules(modules) {
    var fixed = modules.filter(function (item) { return !item.step && item.type !== 'legacy-writing'; });
    var ranks = FIXED_MODULES.map(function (item) { return item.id; });
    fixed.sort(function (a, b) { return ranks.indexOf(a.type) - ranks.indexOf(b.type); });
    // 写作流程保留自己的位置与依赖，固定数据环节只在原有固定环节的位置重排。
    var cursor = 0;
    var arranged = modules.map(function (item) { return item.step || item.type === 'legacy-writing' ? item : fixed[cursor++]; });
    arranged.forEach(function (mod) {
      if (mod.step || mod.type === 'legacy-writing') return;
      var definition = FIXED_MODULES.filter(function (item) { return item.id === mod.type; })[0];
      if (definition) mod.name = definition.name;
      var upstream = upstreamModules(mod, arranged);
      mod.dependsOn = upstream.length === 1 && mod.type !== 'calculation' ? upstream[0].id : null;
    });
    return arranged;
  }
  var CALCULATION_SUBMODULES = [
    { id: 'parameter-update', name: '参数更新' },
    { id: 'activity-data-update', name: '活动数据更新' }
  ];
  // 【九步研究流程 · 2026-10-20】九步业务环节对应的新增能力节点类型。
  // 其中 ③④⑤（数据获取与清洗 / 模型选择与运行 / 图表绘制）复用既有 FIXED_MODULES 能力，
  // 下面这六个是本轮新补的环节。
  var RESEARCH_TYPES = [
    { id: 'literature-research', name: '文献调研' },
    { id: 'question-formation', name: '科学问题凝练' },
    { id: 'writing', name: '文章撰写' },
    { id: 'submit', name: '投稿前核验与投稿' },
    { id: 'rebuttal', name: '回复审稿意见' },
    { id: 'proof', name: '校稿核验' }
  ];
  // 业务环节 → 展开成哪些能力模块（按链上顺序串联）。一个环节可对应多个模块
  // （如「数据获取、清洗处理」= 下载数据 + 数据清洗）。
  var RESEARCH_STEP_IMPL = {
    literature: ['literature-research'],
    question: ['question-formation'],
    data: ['download-data', 'clean-data'],
    model: ['calculation'],
    chart: ['plotting'],
    writing: ['writing'],
    submit: ['submit'],
    rebuttal: ['rebuttal'],
    proof: ['proof']
  };
  // 业务环节 → 环节契约文档（文件名与 server.js 的 WORKFLOW_FILES 键一致）。
  var RESEARCH_STEP_WORKFLOW = {
    literature: 'literature-research-workflow-draft.md',
    question: 'question-formation-workflow-draft.md',
    data: 'download-data-workflow-draft.md',
    model: 'calculation-workflow-draft.md',
    chart: 'plotting-workflow-draft.md',
    writing: 'writing-workflow-draft.md',
    submit: 'submit-workflow-draft.md',
    rebuttal: 'rebuttal-workflow-draft.md',
    proof: 'proof-workflow-draft.md'
  };
  // 【安全修复 · 2026-10-13】单条记录上限。原来不限长，超长输入（MB 级）会撑爆 localStorage
  // 配额，persist() 静默失败降级为纯内存，刷新即丢且用户无感知。2 万字远超日常单条记录，
  // 又远离配额红线；超长时 appendMessage 返回 null，由 UI 层给出明确提示。
  var MAX_MESSAGE_CHARS = 20000;
  // 【能力节点 · 2026-10-14】环节文档上限。与单条消息同量级（2 万字），超长返回 null 由 UI 提示，
  // 避免超长文档撑爆 localStorage 配额（配额满会静默降级为纯内存，刷新即丢）。
  var MAX_DOC_CHARS = 20000;
  var REVIEW_EVIDENCE_LIMITS = { claim: 1000, source: 500, locator: 300, excerpt: 2000, url: 2048 };
  var REVIEW_EVIDENCE_LABELS = { claim: '结论', source: '文献来源', locator: '原文位置', excerpt: '原文摘录', url: '来源链接' };
  var TABS_DEFAULT = [{ id: 'flow', name: '流程' }];
  var ROLES = ['user', 'assistant', 'system'];
  // 必须与其他常量一起放在顶部：normalizeModule() 在**文件开头加载 localStorage** 时就会用到它
  // （若把它声明在文件后段，var 提升会让加载期的值为 undefined → 归一化抛错 → 状态回退成空）。
  var MODULE_STATUSES = ['todo', 'doing', 'review', 'approved'];
  var DOC_STATUSES = ['draft', 'approved'];
  // 【能力节点 · 2026-10-14】执行记录状态（见契约 §18）：ran=已运行待人工确认；confirmed=已确认。
  var RUN_STATUSES = ['ran', 'confirmed'];
  function cleanAcceptanceMarker(value) {
    if (!value || !/^[a-f0-9-]{36}$/.test(value.runId || '') || !/^[a-f0-9-]{36}$/.test(value.reportId || '') || !/^[a-f0-9]{64}$/.test(value.planSha256 || '') || typeof value.planText !== 'string' || !value.planText.trim() || value.planText.length > 20000) return null;
    return { runId: value.runId, reportId: value.reportId, planSha256: value.planSha256, planText: value.planText };
  }
  function cleanAcceptanceCurrent(mod) {
    var marker = cleanAcceptanceMarker(mod && mod.run && mod.run.cleanAcceptance);
    if (!marker) return false;
    var rules = root.TaskManager && root.TaskManager.rulesForModule && root.TaskManager.rulesForModule(mod.id);
    var text = rules && rules.text || (mod.doc && mod.doc.status === 'approved' ? mod.doc.content : '');
    return text === marker.planText;
  }
  // 结果复核打回的三级归因：数据 / 代码 / 标准（doc）。归因决定问题回溯到哪一环。
  var RUN_CAUSES = ['data', 'code', 'doc'];
  var RUN_CAUSE_LABELS = { data: '数据', code: '代码', doc: '标准' };

  // ---------------------------------------------------------------- 工具

  var seq = 0;
  function uid(prefix) {
    seq += 1;
    return prefix + Date.now().toString(36) + seq.toString(36) + Math.floor(Math.random() * 46656).toString(36);
  }

  function nowISO() {
    return new Date().toISOString();
  }

  function reviewEvidenceFields(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: '依据格式有误' };
    var fields = {};
    var keys = Object.keys(REVIEW_EVIDENCE_LIMITS);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i], label = REVIEW_EVIDENCE_LABELS[key], limit = REVIEW_EVIDENCE_LIMITS[key];
      if (raw[key] != null && typeof raw[key] !== 'string') return { reason: label + '须为文本' };
      var value = (raw[key] || '').trim();
      if (!value && (key === 'claim' || key === 'source' || key === 'locator')) return { reason: '请填写' + label };
      if (value.length > limit) return { reason: label + '最多可填 ' + limit + ' 个字符' };
      fields[key] = value;
    }
    if (fields.url) {
      try {
        if (!/^https?:\/\/[^/\\?#\s]/i.test(fields.url) || !new URL(fields.url).hostname) throw new Error();
      } catch (_) { return { reason: '来源链接须为完整的 HTTP 或 HTTPS 网页地址' }; }
    }
    return { value: fields };
  }

  function isEvidenceOwner(mod) {
    return !!mod && mod.step === 'literature' && mod.type === 'literature-research';
  }

  function restoreReviewEvidence(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = Object.create(null), entries = [];
    raw.forEach(function (item) {
      var fields = reviewEvidenceFields(item).value;
      if (!fields || typeof item.id !== 'string' || !item.id || seen[item.id]) return;
      seen[item.id] = true;
      fields.id = item.id;
      var date = typeof item.verifiedAt === 'string' ? new Date(item.verifiedAt) : null;
      fields.verifiedAt = date && isFinite(date.getTime()) && date.toISOString() === item.verifiedAt ? item.verifiedAt : null;
      entries.push(fields);
    });
    return entries;
  }

  function deepClone(value) {
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) arr.push(deepClone(value[i]));
      return arr;
    }
    if (value && typeof value === 'object') {
      var obj = {};
      for (var k in value) {
        if (Object.prototype.hasOwnProperty.call(value, k)) obj[k] = deepClone(value[k]);
      }
      return obj;
    }
    return value;
  }

  /** 返回夹取后的整数宽度；无法转成有限数字时返回 null（表示忽略本次输入） */
  function clampWidth(value) {
    var n = Number(value);
    if (typeof value === 'undefined' || value === null || value === '' || !isFinite(n)) return null;
    n = Math.round(n);
    if (n < SIDEBAR_MIN) n = SIDEBAR_MIN;
    if (n > SIDEBAR_MAX) n = SIDEBAR_MAX;
    return n;
  }

  function defaultState() {
    return {
      sidebar: { collapsed: false, width: SIDEBAR_DEFAULT },
      tabs: deepClone(TABS_DEFAULT),
      activeTabId: TABS_DEFAULT[0].id,
      modules: [],
      activeModuleId: null
    };
  }

  // ---------------------------------------------------------- 结构校验

  /** 校验并修复单个模块；seen 为“此前已接受模块 id 的集合”，用于保证依赖只能指向上游（天然无环） */
  function normalizeModule(raw, seen) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var id = (typeof raw.id === 'string') ? raw.id : '';
    if (!id || seen[id]) return null;
    var name = (typeof raw.name === 'string' && raw.name) ? raw.name : '模块';
    var dependsOn = (typeof raw.dependsOn === 'string' && seen[raw.dependsOn]) ? raw.dependsOn : null;
    var createdAt = (typeof raw.createdAt === 'string' && raw.createdAt) ? raw.createdAt : nowISO();
    var messages = [];
    if (Array.isArray(raw.messages)) {
      for (var i = 0; i < raw.messages.length; i++) {
        var m = raw.messages[i];
        if (!m || typeof m !== 'object' || typeof m.text !== 'string') continue;
        messages.push({
          id: (typeof m.id === 'string' && m.id) ? m.id : uid('msg_'),
          role: ROLES.indexOf(m.role) >= 0 ? m.role : 'user',
          text: m.text,
          at: (typeof m.at === 'string' && m.at) ? m.at : nowISO()
        });
      }
    }
    var type = typeof raw.type === 'string' ? raw.type : '';
    var mode = typeof raw.mode === 'string' ? raw.mode : null;
    // 流程字段（v4 新增）：step / spec / status / approvedAt 必须在归一化时保留，
    // 否则刷新页面后流程说明与审核状态会被丢掉。
    var step = (typeof raw.step === 'string' && raw.step) ? raw.step : null;
    // 环节参数（2026-10-20）：如文章撰写环节的「目标期刊」。必须归一化保留，否则刷新即丢。
    var params = {};
    if (raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)) {
      for (var pk in raw.params) {
        if (!Object.prototype.hasOwnProperty.call(raw.params, pk)) continue;
        var pv = raw.params[pk];
        if (typeof pv === 'string') {
          params[pk] = pv.slice(0, 2000);
        } else if (pv && typeof pv === 'object') {
          // 【持久化 · 2026-11-26】结构化草稿（如文献调研的想法/检索式）也要保留，
          // 原来这里只认字符串，刷新一次对象参数就被丢掉 —— 与 setModuleParam 是同一处问题的两半。
          try {
            var encoded = JSON.stringify(pv);
            if (encoded.length <= 8000) params[pk] = JSON.parse(encoded);
          } catch (e) { /* 无法序列化就跳过这一项，不污染整份参数 */ }
        }
      }
    }
    var approvedAt = (typeof raw.approvedAt === 'string' && raw.approvedAt) ? raw.approvedAt : null;
    var spec = null;
    if (raw.spec && typeof raw.spec === 'object' && !Array.isArray(raw.spec)) {
      var todo = [];
      if (Array.isArray(raw.spec.todo)) {
        for (var t = 0; t < raw.spec.todo.length; t++) {
          if (typeof raw.spec.todo[t] === 'string') todo.push(raw.spec.todo[t]);
        }
      }
      spec = {
        goal: (typeof raw.spec.goal === 'string') ? raw.spec.goal : '',
        todo: todo,
        output: (typeof raw.spec.output === 'string') ? raw.spec.output : '',
        acceptance: (typeof raw.spec.acceptance === 'string') ? raw.spec.acceptance : ''
      };
    }
    // 环节文档（v7 新增）：必须在归一化时保留，否则刷新页面后与 AI 协商好的文档会丢。
    // 空/非法文档一律降级为 null（与 saveDoc 的入参校验同一套规则，保证落盘-读取幂等）。
    var doc = null;
    if (raw.doc && typeof raw.doc === 'object' && !Array.isArray(raw.doc)) {
      var docContent = (typeof raw.doc.content === 'string') ? raw.doc.content : '';
      if (docContent && docContent.trim() && docContent.length <= MAX_DOC_CHARS) {
        var docOk = (raw.doc.status === 'approved');
        doc = {
          content: docContent,
          status: docOk ? 'approved' : 'draft',
          updatedAt: (typeof raw.doc.updatedAt === 'string' && raw.doc.updatedAt) ? raw.doc.updatedAt : nowISO(),
          // approvedAt 只在 approved 时保留，draft 强制为 null（避免 draft 残留过期通过时间）
          approvedAt: (docOk && typeof raw.doc.approvedAt === 'string' && raw.doc.approvedAt) ? raw.doc.approvedAt : null
        };
      }
    }

    // 执行记录（v8 新增）：必须在归一化时保留，否则刷新页面后"已运行/已确认"状态会丢。
    // 脏数据（缺 status / status 非法）一律降级为 null；artifacts 仅保留合法的 {name,size} 项。
    var run = null;
    if (raw.run && typeof raw.run === 'object' && !Array.isArray(raw.run) &&
        RUN_STATUSES.indexOf(raw.run.status) >= 0) {
      var artifacts = [];
      if (Array.isArray(raw.run.artifacts)) {
        for (var r = 0; r < raw.run.artifacts.length; r++) {
          var art = raw.run.artifacts[r];
          if (!art || typeof art !== 'object' || typeof art.name !== 'string' || !art.name) continue;
          artifacts.push({
            name: art.name,
            size: (typeof art.size === 'number' && isFinite(art.size)) ? art.size : 0
          });
        }
      }
      run = {
        status: raw.run.status,
        at: (typeof raw.run.at === 'string' && raw.run.at) ? raw.run.at : nowISO(),
        dir: (typeof raw.run.dir === 'string') ? raw.run.dir : '',
        artifacts: artifacts
      };
      var cleanMarker = cleanAcceptanceMarker(raw.run.cleanAcceptance);
      if (cleanMarker) run.cleanAcceptance = cleanMarker;
    }

    var out = {
      id: id, name: name, dependsOn: dependsOn, createdAt: createdAt,
      type: type, mode: mode, messages: messages,
      status: normalizeStatus(raw.status), doc: doc, run: run,
      params: params
    };
    if (step) out.step = step;
    if (isEvidenceOwner(out)) out.reviewEvidence = restoreReviewEvidence(raw.reviewEvidence);
    if (spec) out.spec = spec;
    if (approvedAt) out.approvedAt = approvedAt;
    return out;
  }

  /** 把任意 JS 值规整成合法 state；非法输入返回 null（调用方回默认值） */
  function sanitize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var st = defaultState();

    var sb = raw.sidebar;
    if (sb && typeof sb === 'object' && !Array.isArray(sb)) {
      if (typeof sb.collapsed === 'boolean') st.sidebar.collapsed = sb.collapsed;
      var w = clampWidth(sb.width);
      if (w !== null) st.sidebar.width = w;
    }

    if (Array.isArray(raw.tabs) && raw.tabs.length) {
      var tabs = [];
      for (var i = 0; i < raw.tabs.length; i++) {
        var t = raw.tabs[i];
        if (!t || typeof t !== 'object') continue;
        if (typeof t.id !== 'string' || !t.id) continue;
        if (typeof t.name !== 'string' || !t.name) continue;
        tabs.push({ id: t.id, name: t.name });
      }
      if (tabs.length) st.tabs = tabs;
    }

    var modules = [];
    var seen = {};
    if (Array.isArray(raw.modules)) {
      for (var j = 0; j < raw.modules.length; j++) {
        var mod = normalizeModule(raw.modules[j], seen);
        if (mod) {
          // 【九步研究流程 · 2026-10-20】带 step 的模块现在允许携带自己的 type：
          // ①②⑥⑦⑧⑨ 是新环节类型，③④⑤ 复用既有能力节点（download-data / clean-data /
          // calculation / plotting）。认不出的（老版本遗留的写作流记录）仍落到 legacy-writing，
          // 只作历史展示，不丢数据。
          if (mod.step) {
            if (!RESEARCH_TYPES.some(function (item) { return item.id === mod.type; })
                && !FIXED_MODULES.some(function (item) { return item.id === mod.type; })) {
              mod.type = 'legacy-writing';
            }
            modules.push(mod);
            seen[mod.id] = true;
            continue;
          }
          // 旧版模块没有 type；按固定流程顺序补齐类型，非流程外模块不再恢复。
          if (!mod.type) {
            var legacyType = LEGACY_MODULE_TYPES[modules.filter(function (item) { return !item.step; }).length];
            if (legacyType) mod.type = legacyType;
          }
          if (!FIXED_MODULES.some(function (item) { return item.id === mod.type; })) continue;
          var fixed = FIXED_MODULES.filter(function (item) { return item.id === mod.type; })[0];
          mod.name = fixed.name;
          if (fixed.id !== 'calculation') mod.mode = null;
          modules.push(mod);
          seen[mod.id] = true;
        }
      }
    }
    st.modules = arrangeModules(modules);

    st.activeTabId = pickTabId(st, raw.activeTabId);
    st.activeModuleId = pickModuleId(st, raw.activeModuleId);
    return st;
  }

  function pickTabId(st, candidate) {
    for (var i = 0; i < st.tabs.length; i++) {
      if (st.tabs[i].id === candidate) return candidate;
    }
    return st.tabs.length ? st.tabs[0].id : null;
  }

  function pickModuleId(st, candidate) {
    for (var i = 0; i < st.modules.length; i++) {
      if (st.modules[i].id === candidate) return candidate;
    }
    return st.modules.length ? st.modules[st.modules.length - 1].id : null;
  }

  // -------------------------------------------------------- 读写与广播

  // 核对依据的保存会替换当前任务快照；用最近读取或写入的原文检测其他页面的更新。
  var lastStoredSnapshot = null;
  function readStorage() {
    try {
      if (!root.localStorage || typeof root.localStorage.getItem !== 'function') return null;
      var raw = root.localStorage.getItem(STORAGE_KEY);
      lastStoredSnapshot = raw;
      if (!raw) return null;
      return sanitize(JSON.parse(raw));
    } catch (e) {
      return null; // 解析失败 / 结构非法 / 读取被拒 -> 回默认值，绝不抛异常
    }
  }

  function persist() {
    try {
      if (!root.localStorage || typeof root.localStorage.setItem !== 'function') return false;
      var snapshot = JSON.stringify(state);
      root.localStorage.setItem(STORAGE_KEY, snapshot);
      lastStoredSnapshot = snapshot;
      return true;
    } catch (e) {
      return false;
    }
  }

  var state = readStorage() || defaultState();
  var listeners = [];

  function emit(type, payload, requireStorage) {
    if (!persist() && requireStorage) return false;
    var snapshot = { type: type, payload: payload };
    var list = listeners.slice();
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](snapshot);
      } catch (e) {
        if (root.console && root.console.error) root.console.error('[Store] 订阅回调异常（已忽略）:', e);
      }
    }
    return true;
  }

  function indexOfModule(id) {
    for (var i = 0; i < state.modules.length; i++) {
      if (state.modules[i].id === id) return i;
    }
    return -1;
  }

  function findModule(id) {
    var idx = indexOfModule(id);
    return idx < 0 ? null : state.modules[idx];
  }

  function getUpstreamModules(id) {
    return deepClone(upstreamModules(findModule(id), state.modules));
  }

  // -------------------------------------------------------------- API

  /**
   * 返回 state 的深拷贝（只读快照）。
   * 选“深拷贝”而非只读引用：调用方随手改返回值不会污染内部状态；state 体积很小，复制开销可忽略。
   * 渲染时读一次即可（不要把 getState() 写进循环体）。
   */
  function getState() {
    return deepClone(state);
  }

  /** 注册变更监听；返回 unsubscribe()。注册时不会立即回调，只在变更时回调 ({ type, payload }) */
  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    var active = true;
    return function unsubscribe() {
      if (!active) return;
      active = false;
      for (var i = 0; i < listeners.length; i++) {
        if (listeners[i] === fn) {
          listeners.splice(i, 1);
          break;
        }
      }
    };
  }

  /* ------------------------------------------------------------------
   * 项目管理（本地多项目）
   *   当前项目 = state.modules（键 fa_state_v1）+ 项目名（键 research_workspace_meta_v1，
   *   由 workspace.js 读写；这里只读写其中的 name 字段）。
   *   归档项目 = 键 fa_projects_v1：[{ id, name, savedAt, modules, activeModuleId }]
   *   新建项目会把当前工作区（模块+消息）归档后再清空，因此不会丢数据；
   *   历史项目可随时打开（打开前同样会先归档当前工作区）。
   * ------------------------------------------------------------------ */
  var PROJECTS_KEY = 'fa_projects_v1';
  var PROJECT_META_KEY = 'research_workspace_meta_v1';
  // 【本地修复 · 2026-09-24】当前项目的稳定 id。
  // 原来「当前项目」只在 fa_state_v1 里，没有 id，因此无法在项目列表里标识自己；
  // 于是「列表 = 非当前项目」，打开一个项目就从列表里移除它 —— 空项目（没有模块）
  // 被打开时旧项目又不会被归档，用户看到的现象是「点过往的项目，那个项目就消失了」。
  // 现在给当前项目一个固定 id，列表改为保存**全部**项目（含当前），条目永不移除。
  var CURRENT_ID_KEY = 'fa_current_project_id_v1';
  var PROJECT_NAME_DEFAULT = '我的研究项目';

  function readJSON(key, fallback) {
    try {
      if (!root.localStorage || typeof root.localStorage.getItem !== 'function') return fallback;
      var raw = root.localStorage.getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (error) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      if (!root.localStorage || typeof root.localStorage.setItem !== 'function') return false;
      root.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  }

  /** 当前项目名（取自 workspace.js 的 meta 键；缺失时用默认名） */
  function currentProjectName() {
    var meta = readJSON(PROJECT_META_KEY, null);
    if (meta && typeof meta === 'object' && typeof meta.name === 'string' && meta.name.trim()) {
      return meta.name.trim();
    }
    return PROJECT_NAME_DEFAULT;
  }

  /** 只更新 meta 里的 name，保留 note */
  function setProjectName(name) {
    var meta = readJSON(PROJECT_META_KEY, null);
    var note = (meta && typeof meta.note === 'string') ? meta.note : '';
    return writeJSON(PROJECT_META_KEY, { name: name, note: note });
  }

  /** 当前项目的 id：没有就生成一个并持久化（首次使用即完成迁移）。
   *  【安全修复 · 2026-10-13】首次生成时同步把当前项目写进列表——原来列表为空，
   *  listProjects() 返回 0 条、历史区整体隐藏，用户看不到当前项目条目也无法右键管理。 */
  function currentProjectId() {
    var id = readJSON(CURRENT_ID_KEY, null);
    if (typeof id === 'string' && id) return id;
    id = uid('prj_');
    writeJSON(CURRENT_ID_KEY, id);
    var list = readJSON(PROJECTS_KEY, []);
    if (Array.isArray(list)) {
      var exists = false;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === id) { exists = true; break; }
      }
      if (!exists) {
        list.push({
          id: id,
          name: currentProjectName(),
          savedAt: nowISO(),
          modules: deepClone(state.modules),
          activeModuleId: state.activeModuleId
        });
        writeJSON(PROJECTS_KEY, list);
      }
    }
    return id;
  }

  /** 项目列表（轻量视图，不含模块内容）。包含当前项目，用 isCurrent 标识 */
  function listProjects() {
    var id = currentProjectId();
    var list = readJSON(PROJECTS_KEY, []);
    if (!Array.isArray(list)) list = [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p || typeof p.id !== 'string') continue;
      var isCurrent = (p.id === id);
      out.push({
        id: p.id,
        // 当前项目的名字以 meta 键为准（用户改名后立刻生效）
        name: isCurrent
          ? currentProjectName()
          : ((typeof p.name === 'string' && p.name) ? p.name : PROJECT_NAME_DEFAULT),
        savedAt: (typeof p.savedAt === 'string') ? p.savedAt : '',
        // 当前项目的模块数取内存里的实时值，避免列表条目滞后
        moduleCount: isCurrent
          ? state.modules.length
          : (Array.isArray(p.modules) ? p.modules.length : 0),
        isCurrent: isCurrent
      });
    }
    return out;
  }

  /**
   * 把当前工作区（名称 + 模块 + 选中项）写回它在项目列表里的那一条。
   * 条目已存在则**原地更新**，不存在则补一条 —— 不再 push 新条目、也不再移除任何条目。
   * -> { id, name } | null（写失败返回 null）
   */
  function saveCurrentProject() {
    var id = currentProjectId();
    var list = readJSON(PROJECTS_KEY, []);
    if (!Array.isArray(list)) list = [];
    var name = currentProjectName();
    var modules = deepClone(state.modules);
    var target = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { target = list[i]; break; }
    }
    if (target) {
      target.name = name;
      target.savedAt = nowISO();
      target.modules = modules;
      target.activeModuleId = state.activeModuleId;
    } else {
      list.push({
        id: id,
        name: name,
        savedAt: nowISO(),
        modules: modules,
        activeModuleId: state.activeModuleId
      });
    }
    if (!writeJSON(PROJECTS_KEY, list)) return null;
    return { id: id, name: name };
  }

  /** 新建项目：当前项目存回列表 → 追加一个空项目 → 切到新项目。列表条目只增不减 */
  function createProject(name) {
    var nm = (typeof name === 'string') ? name.trim() : '';
    if (!nm) return { ok: false, reason: '项目名不能为空' };
    var saved = saveCurrentProject();
    var id = uid('prj_');
    var list = readJSON(PROJECTS_KEY, []);
    if (!Array.isArray(list)) list = [];
    list.push({ id: id, name: nm, savedAt: nowISO(), modules: [], activeModuleId: null });
    if (!writeJSON(PROJECTS_KEY, list)) {
      return { ok: false, reason: '本地存储写入失败，未创建项目' };
    }
    writeJSON(CURRENT_ID_KEY, id);
    state.modules = [];
    state.activeModuleId = null;
    setProjectName(nm);
    emit('project:create', { name: nm, id: id, archived: saved });
    return { ok: true, name: nm, id: id, archived: saved };
  }

  /**
   * 删除项目。
   * 【本地修复 · 2026-09-24】删的是当前项目时：自动切到列表里剩下的第一个；
   * 一个都不剩就新建一个空的默认项目（保证工作区始终有效，不出现"没有项目"的僵尸态）。
   * -> { ok, deleted, switchedTo?, created? } | { ok:false, reason }
   */
  function deleteProject(id) {
    if (typeof id !== 'string' || !id) return { ok: false, reason: '项目不存在' };
    var list = readJSON(PROJECTS_KEY, []);
    if (!Array.isArray(list)) return { ok: false, reason: '项目不存在' };
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) { idx = i; break; }
    if (idx < 0) return { ok: false, reason: '项目不存在' };
    var removed = list[idx];
    list.splice(idx, 1);
    if (!writeJSON(PROJECTS_KEY, list)) return { ok: false, reason: '本地存储写入失败' };

    if (id !== currentProjectId()) {
      emit('project:delete', { id: id, name: removed.name });
      return { ok: true, deleted: removed.name };
    }

    if (list.length) {
      var next = list[0];
      var seen = {};
      var modules = [];
      var incoming = Array.isArray(next.modules) ? next.modules : [];
      for (var k = 0; k < incoming.length; k++) {
        var mod = normalizeModule(incoming[k], seen);
        if (mod) { modules.push(mod); seen[mod.id] = true; }
      }
      writeJSON(CURRENT_ID_KEY, next.id);
      state.modules = modules;
      state.activeModuleId = modules.length ? pickModuleId({ modules: modules }, next.activeModuleId) : null;
      setProjectName((typeof next.name === 'string' && next.name) ? next.name : PROJECT_NAME_DEFAULT);
      emit('project:delete', { id: id, name: removed.name, switchedTo: next.id });
      return { ok: true, deleted: removed.name, switchedTo: next.name };
    }

    var fresh = uid('prj_');
    writeJSON(PROJECTS_KEY, [{ id: fresh, name: PROJECT_NAME_DEFAULT, savedAt: nowISO(), modules: [], activeModuleId: null }]);
    writeJSON(CURRENT_ID_KEY, fresh);
    state.modules = [];
    state.activeModuleId = null;
    setProjectName(PROJECT_NAME_DEFAULT);
    emit('project:delete', { id: id, name: removed.name, switchedTo: fresh });
    return { ok: true, deleted: removed.name, created: PROJECT_NAME_DEFAULT };
  }

  /**
   * 打开项目：当前项目存回列表 → 载入所选项目。
   * 【本地修复 · 2026-09-24】列表条目**一律保留**（原来会把被打开的项目从列表里删掉，
   * 而旧项目在没有模块时又不会被写回，于是「点过往的项目，那个项目就消失」）。
   * 已经打开的项目再次点击是安全的空操作。
   */
  function openProject(id) {
    if (typeof id !== 'string' || !id) return { ok: false, reason: '项目不存在' };
    if (id === currentProjectId()) {
      return { ok: true, name: currentProjectName(), moduleCount: state.modules.length, noop: true };
    }
    var list = readJSON(PROJECTS_KEY, []);
    if (!Array.isArray(list)) return { ok: false, reason: '项目不存在' };
    var target = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { target = list[i]; break; }
    }
    if (!target) return { ok: false, reason: '项目不存在' };

    saveCurrentProject();          // 当前项目原地存回（含 0 模块的空项目），不新增条目

    var seen = {};
    var modules = [];
    var incoming = Array.isArray(target.modules) ? target.modules : [];
    for (var k = 0; k < incoming.length; k++) {
      var mod = normalizeModule(incoming[k], seen);
      if (mod) { modules.push(mod); seen[mod.id] = true; }
    }
    writeJSON(CURRENT_ID_KEY, id);
    state.modules = modules;
    state.activeModuleId = modules.length ? pickModuleId({ modules: modules }, target.activeModuleId) : null;
    setProjectName((typeof target.name === 'string' && target.name) ? target.name : PROJECT_NAME_DEFAULT);
    emit('project:open', { id: id, name: target.name });
    return { ok: true, name: target.name, moduleCount: modules.length };
  }

  /* ------------------------------------------------------------------
   * 流程模块规格（FLOW_STEPS）
   *   按业务流程图整理：两阶段共 9 步，每步给出「目标 / 要做的事 / 产出 / 验收要点」，
   *   供模块空间展示"这个模块要做什么"。文案可自行修改，改这里即可。
   * ------------------------------------------------------------------ */
  var FLOW_STEPS = [
    { key: 'literature', name: '① 文献调研', spec: {
      goal: '弄清这个题目别人已经做到哪一步，空白在哪里。',
      todo: ['围绕选题检索相关文献（近 5 年为主，含综述与高被引工作）',
             '逐篇记录：研究问题、数据来源、方法、结论',
             '归纳共识与分歧，指出现有工作的不足'],
      output: '文献清单 + 综述要点（每篇的贡献与局限）',
      acceptance: '覆盖主要工作；能指出至少 1 个具体空白；每条结论可溯源（作者/年份/来源）'
    } },
    { key: 'question', name: '② 科学问题的凝练与提取', spec: {
      goal: '把文献空白转成可检验的科学问题。',
      todo: ['从空白中提炼 1 个可验证的问题或假设',
             '明确研究对象、关键变量与边界条件',
             '说明为什么值得做（意义与预期贡献）'],
      output: '一句话研究问题 + 假设 + 边界条件',
      acceptance: '问题可验证；变量与边界清晰；与文献空白一一对应'
    } },
    { key: 'data', name: '③ 数据获取、清洗处理', spec: {
      goal: '拿到可直接用于计算的高质量数据。',
      todo: ['确定数据来源与获取方式（活动数据 / 公开数据集 / 文献挖掘）',
             '用自然语言明确清洗标准（缺失、异常、单位、去重）',
             '按不同数据类型采用不同清洗方法，并留存记录'],
      output: '清洗后的数据集 + 清洗标准文档',
      acceptance: '清洗标准经人工确认；获取与清洗可复现；异常处理有记录'
    } },
    { key: 'model', name: '④ 模型的选择与运行', spec: {
      goal: '选定方法并把结果跑出来。',
      todo: ['依据问题性质选择模型/方法，并说明选择理由',
             '明确输入、参数与评价指标',
             '运行并保存结果与运行日志'],
      output: '模型/方法说明 + 结果数据 + 运行日志',
      acceptance: '结果可复现（含参数与版本）；结果经人工检查'
    } },
    { key: 'chart', name: '⑤ 图表的绘制', spec: {
      goal: '把结果组织成"一眼能读懂"的证据。',
      todo: ['明确每张图要回答哪个问题',
             '选择合适图型（趋势 / 对比 / 分布 / 关系）',
             '统一坐标轴、单位、图例与配色'],
      output: '图表文件（矢量优先）+ 图注',
      acceptance: '每张图配图注即可独立读懂；无坐标/量纲/误导性刻度问题'
    } },
    { key: 'writing', name: '⑥ 文章的撰写和修改', spec: {
      goal: '形成逻辑闭环的完整稿件。',
      todo: ['按目标期刊结构撰写（引言/方法/结果/讨论/结论）',
             '让每个结论都能追溯到图表或数据',
             '逐轮修改，保留版本以便回看'],
      output: '稿件全文（含图表与参考文献）',
      acceptance: '结论均有数据支撑；结构完整；格式符合目标期刊要求'
    } },
    { key: 'submit', name: '⑦ 投稿前的全流程校验与投稿', spec: {
      goal: '投出去之前把全流程自查一遍。',
      todo: ['校验数据 / 代码 / 图表 / 稿件四者一致（文中数字与图一致）',
             '核对格式、作者信息、资助与伦理声明',
             '生成投稿材料并完成投稿'],
      output: '投稿材料 + 自查清单',
      acceptance: '自查清单逐项通过；稿件版本与投稿材料一致'
    } },
    { key: 'rebuttal', name: '⑧ 回复评审意见与最终校验', spec: {
      goal: '逐条回应评审意见并完成终稿。',
      todo: ['拆解评审意见并分类（接受 / 需补充 / 有异议）',
             '补实验或补充说明，撰写逐点回复',
             '修改稿件后做一次全文一致性校验'],
      output: '逐点回复 + 修改稿',
      acceptance: '每条意见都有明确落点（改了哪里）；修改后全文数字与图表一致'
    } },
    { key: 'proof', name: '⑨ 文章接收后校稿阶段的校验', spec: {
      goal: '保证见刊版与终稿一致。',
      todo: ['逐项核对校样与终稿差异',
             '检查作者、单位、基金、图表编号与引用',
             '确认版权与出版信息'],
      output: '校样确认 + 勘误记录（如有）',
      acceptance: '校样差异逐项确认；无遗留的编号/引用错误'
    } }
  ];

  function normalizeStatus(value) {
    return MODULE_STATUSES.indexOf(value) >= 0 ? value : 'todo';
  }

  /**
   * 开始九步研究流程：**只建第 1 个环节（文献调研）**，后续环节在每一步通过审核后自动补齐。
   * 一个业务环节可展开成多个能力模块（如「数据获取、清洗处理」= 下载数据 + 数据清洗）。
   * -> { ok, id, name, step, created }
   */
  function startFlow() {
    if (!FLOW_STEPS.length) return { ok: false, reason: '流程未定义' };
    var step = FLOW_STEPS[0];
    var created = ensureStepModules(step, true);
    var first = created[0] || findModuleByStep(step.key);
    if (first && !findModule(state.activeModuleId)) state.activeModuleId = first.id;
    emit('flow:start', {
      id: first ? first.id : null, name: first ? first.name : '',
      step: step.key, created: created.length
    });
    return {
      ok: true, id: first ? first.id : null, name: first ? first.name : '',
      step: step.key, created: created.length
    };
  }

  /**
   * 按九步研究流程一次性创建全部环节（已存在的能力类型跳过），并选中第一个新建模块。
   * 与 startFlow 的区别：一次性铺满整条链，便于先看全貌。
   */
  function initFlowModules() {
    var created = [];
    for (var i = 0; i < FLOW_STEPS.length; i++) {
      created = created.concat(ensureStepModules(FLOW_STEPS[i], false));
    }
    if (!created.length) return { created: 0, firstId: null };
    if (!findModule(state.activeModuleId)) state.activeModuleId = created[0].id;
    emit('flow:init', { created: created.length, ids: created.map(function (m) { return m.id; }) });
    return { created: created.length, firstId: created[0].id };
  }

  /**
   * 一次建立日常数据与模型科研任务的固定模块。
   * 参数更新和活动数据更新由计算模块按需选择，选择后再建立对应的更新子模块。
   * 下游模块先建立用于配置，真正执行时仍由各模块检查前置结果。
   */
  function initDataModelModules() {
    var created = [];
    for (var i = 0; i < DATA_MODEL_MODULE_TYPES.length; i++) {
      var typeId = DATA_MODEL_MODULE_TYPES[i];
      if (state.modules.some(function (item) { return item.type === typeId && !item.step; })) continue;
      var definition = FIXED_MODULES.filter(function (item) { return item.id === typeId; })[0];
      if (!definition) continue;
      var mod = {
        id: uid('mod_'),
        name: definition.name,
        type: definition.id,
        mode: definition.mode,
        dependsOn: null,
        status: 'todo',
        createdAt: nowISO(),
        messages: [],
        doc: null,
        run: null
      };
      state.modules.push(mod);
      created.push(deepClone(mod));
    }
    state.modules = arrangeModules(state.modules);
    if (created.length && !findModule(state.activeModuleId)) state.activeModuleId = created[0].id;
    if (created.length) emit('data-model:init', { created: created.length, ids: created.map(function (m) { return m.id; }) });
    return { created: created.length, firstId: created.length ? created[0].id : null };
  }

  /** 改模块状态：todo | doing | review | approved（非法值按 todo 处理） */
  function setModuleStatus(id, status) {
    var mod = findModule(id);
    if (!mod) return false;
    var next = normalizeStatus(status);
    if (mod.status === next) return true;
    mod.status = next;
    emit('module:status', { id: id, status: next });
    return true;
  }

  /** 提交人工审核（doing -> review） */
  function submitModule(id) {
    var mod = findModule(id);
    if (mod && mod.type === 'download-data' && (!mod.run || mod.run.status !== 'confirmed')) {
      appendMessage(id, '请先开始下载、检查文件并确认交给清洗，再提交本环节审核。', 'system');
      return false;
    }
    return setModuleStatus(id, 'review');
  }

  /**
   * 人工审核通过：置 approved，并自动把选中模块切到链上的下一个模块。
   * -> { ok, nextId, nextName }（已是最后一个模块时 nextId 为 null）
   */
  function approveModule(id) {
    var mod = findModule(id);
    if (!mod) return { ok: false, reason: '模块不存在' };
    // 【审核归属 · 2026-11-25】学生不能自己批准环节。
    // 只在"该环节已经在等审核"（review）时拦：todo/doing 阶段本来就没有待批的东西，
    // 而 review 意味着内容已经送到导师那里了，此时学生自己点通过等于绕过审核。
    // 放在 Store 层而不是只删按钮，是因为删按钮只能挡住不会开控制台的人
    // （实测：直接调 window.Store.approveModule 仍能推进）。
    if (mod.status === 'review'
        && root.Collab && typeof root.Collab.isStudent === 'function' && root.Collab.isStudent()) {
      return { ok: false, reason: '这一环节已提交导师审核，需要导师在「审核待办」里通过，学生不能自己批准' };
    }
    if (mod.type === 'download-data' && (!mod.run || mod.run.status !== 'confirmed')) return { ok: false, reason: '下载文件尚未确认，不能跳过下载进入下游' };
    if (mod.type === 'clean-data' && (!mod.run || mod.run.status !== 'confirmed' || !cleanAcceptanceCurrent(mod))) return { ok: false, reason: '清洗结果尚未按当前方案完成核验确认，请在清洗核验区处理问题后交接' };
    var idx = indexOfModule(id);
    var next = null;
    var targetType = PREPARATION_TYPES.indexOf(mod.type) >= 0 ? 'calculation'
      : mod.type === 'calculation' ? (CALCULATION_SUBMODULES.some(function (item) { return item.id === mod.mode; }) ? mod.mode : 'plotting')
      : mod.type === 'parameter-update' || mod.type === 'activity-data-update' ? 'plotting'
      : mod.type === 'plotting' ? 'result-audit' : mod.type === 'result-audit' ? 'manual-review' : null;
    if (targetType) next = state.modules.filter(function (item) { return item.type === targetType; })[0] || null;
    else if (mod.step) next = (idx >= 0 && idx + 1 < state.modules.length) ? state.modules[idx + 1] : null;
    var created = null;
    mod.status = 'approved';
    mod.approvedAt = nowISO();
    if (!next) {
      // 【本地修复 · 2026-09-24】按步解锁：链上还没有下一个模块时现场建一个再跳过去。
      // 【九步研究流程 · 2026-10-20】带 step 的模块走业务环节推进；
      // 【数据链 · 2026-10-22】无 step 的固定模块按 FIXED_MODULES 的名字补建。两条链互不干扰。
      var target = targetType ? FIXED_MODULES.filter(function (item) { return item.id === targetType; })[0] : null;
      created = mod.step
        ? buildNextFlowModule(mod)
        : target
          ? addModule(target.name)
          : (!mod.type ? buildNextFlowModule(mod) : null);
      next = created;
    }
    if (next) state.activeModuleId = next.id;
    emit('module:status', {
      id: id, status: 'approved', nextId: next ? next.id : null,
      createdId: created ? created.id : null
    });
    return {
      ok: true,
      nextId: next ? next.id : null,
      nextName: next ? next.name : null,
      created: created ? deepClone(created) : null
    };
  }

  /**
   * 设置环节参数（如文章撰写环节的「目标期刊」）。
   * 只接受字符串键值，单值截断 500 字符；非法入参返回 false，不改状态。
   */
  /**
   * 静默写模块参数：只落盘，不发 emit。
   * 【2026-11-26】给"边输入边保存"用的。走 setModuleParam 会 emit('module:param')，
   * App 订阅到就全量重渲染 —— 输入框被重建，于是每按一个键就丢焦点、
   * 页面还跳回顶部（实测主人遇到的"只能输入一个字"）。这里只更新内存并持久化。
   */
  function setModuleParamSilent(id, key, value) {
    var mod = findModule(id);
    if (!mod) return false;
    if (typeof key !== 'string' || !key) return false;
    if (!mod.params || typeof mod.params !== 'object' || Array.isArray(mod.params)) mod.params = {};
    if (typeof value === 'string') {
      mod.params[key] = value.slice(0, 2000);
    } else if (value && typeof value === 'object') {
      var encoded;
      try { encoded = JSON.stringify(value); } catch (e) { return false; }
      if (typeof encoded !== 'string' || encoded.length > 8000) return false;
      // 【防覆盖 · 2026-11-29】绝不用"全空的新值"盖掉"有内容的旧值"。
      // 实测：刷新/切标签时若用空状态写一次，之前存好的草稿就永久丢了
      // （`topic` 变空、`plan`/`result` 变 null），而用户什么都没做。
      var previous = mod.params[key];
      if (previous && typeof previous === 'object' && !Array.isArray(previous)) {
        var prevHasContent = Object.keys(previous).some(function (k) {
          var v = previous[k];
          if (typeof v === 'string') return v.trim() !== '';
          if (v && typeof v === 'object') return Object.keys(v).length > 0 || (Array.isArray(v) && v.length > 0);
          return v !== null && v !== undefined;
        });
        var nextHasContent = Object.keys(value).some(function (k) {
          var v = value[k];
          if (typeof v === 'string') return v.trim() !== '';
          if (Array.isArray(v)) return v.length > 0;
          if (v && typeof v === 'object') return Object.keys(v).length > 0;
          return v !== null && v !== undefined;
        });
        if (prevHasContent && !nextHasContent) return false;   // 拒绝清空
      }
      try { mod.params[key] = JSON.parse(encoded); } catch (e) { return false; }
    } else {
      mod.params[key] = '';
    }
    persist();   // 只写 localStorage，不广播
    return true;
  }

  function setModuleParam(id, key, value) {
    var mod = findModule(id);
    if (!mod) return false;
    if (typeof key !== 'string' || !key) return false;
    if (!mod.params || typeof mod.params !== 'object' || Array.isArray(mod.params)) mod.params = {};
    // 【持久化 · 2026-11-26】原来只接受字符串，传对象会被静默写成空串。
    // 需要保存面板输入（想法/检索式/勾选的库）这类结构化草稿，所以放开到普通对象/数组。
    // 仍然限制体积（序列化后 ≤ 2000 字符），避免把整个 state 塞进一个参数里。
    if (typeof value === 'string') {
      mod.params[key] = value.slice(0, 2000);
    } else if (value && typeof value === 'object') {
      var encoded;
      try { encoded = JSON.stringify(value); } catch (e) { return false; }
      if (typeof encoded !== 'string' || encoded.length > 8000) return false;
      // 存序列化后的副本：调用方之后改动原对象不会影响已保存的草稿
      try { mod.params[key] = JSON.parse(encoded); } catch (e) { return false; }
    } else {
      mod.params[key] = '';
    }
    emit('module:param', { id: id, key: key });
    return true;
  }

  /** 该模块的 step 在 FLOW_STEPS 里的下标；不是流程模块返回 -1 */
  function flowIndexOf(stepKey) {
    for (var i = 0; i < FLOW_STEPS.length; i++) if (FLOW_STEPS[i].key === stepKey) return i;
    return -1;
  }

  /** 链上第一个属于该业务环节的模块 */
  function findModuleByStep(stepKey) {
    for (var i = 0; i < state.modules.length; i++) {
      if (state.modules[i].step === stepKey) return state.modules[i];
    }
    return null;
  }

  function reviewEvidenceOwner(moduleId) {
    var mod = findModule(moduleId);
    if (isEvidenceOwner(mod)) return { owner: mod };
    if (!mod || mod.step !== 'writing' || mod.type !== 'writing') return { reason: '请在当前九步任务的文献调研或文章撰写环节操作' };
    var owners = state.modules.filter(isEvidenceOwner);
    if (owners.length !== 1) return { reason: owners.length ? '当前任务存在多个文献调研模块，无法确定依据归属' : '当前任务缺少文献调研模块，无法保存综述依据' };
    return { owner: owners[0] };
  }

  function getReviewEvidence(moduleId) {
    var owner = reviewEvidenceOwner(moduleId).owner;
    return deepClone(owner && owner.reviewEvidence || []);
  }

  function getReviewEvidenceOwnerId(moduleId) {
    var owner = reviewEvidenceOwner(moduleId).owner;
    return owner ? owner.id : null;
  }

  function sameEvidenceContent(left, right) {
    return Object.keys(REVIEW_EVIDENCE_LIMITS).every(function (key) { return left[key] === right[key]; });
  }

  function reviewEditConflict(guard, previous) {
    var taskManager = root.TaskManager;
    if (taskManager && typeof taskManager.currentTaskId === 'function') {
      var taskId = taskManager.currentTaskId();
      if (!taskId || (guard && guard.taskId != null && guard.taskId !== taskId)) return '当前科研任务已切换，请重新打开依据';
    }
    if (guard && guard.original && (!previous || guard.original.id !== previous.id ||
      guard.original.verifiedAt !== previous.verifiedAt || !sameEvidenceContent(guard.original, previous))) {
      return '这条依据已变更，请重新打开后核对';
    }
    try {
      if (root.localStorage.getItem(STORAGE_KEY) !== lastStoredSnapshot) return '另一个页面已更新任务，请刷新后再保存';
    } catch (_) { return '浏览器存储不可用，无法保存依据'; }
    return '';
  }

  function commitReviewEvidence(owner, moduleId, entries, id) {
    var previous = owner.reviewEvidence;
    owner.reviewEvidence = entries;
    if (!emit('review-evidence:change', { moduleId: moduleId, ownerId: owner.id, id: id }, true)) {
      owner.reviewEvidence = previous;
      return { ok: false, reason: '浏览器存储写入失败，请检查可用空间后重试' };
    }
    return { ok: true, id: id };
  }

  function saveReviewEvidence(moduleId, entry, guard) {
    var scope = reviewEvidenceOwner(moduleId);
    if (!scope.owner) return { ok: false, reason: scope.reason };
    var fields = reviewEvidenceFields(entry);
    if (fields.reason) return { ok: false, reason: fields.reason };
    var entries = (scope.owner.reviewEvidence || []).slice();
    var editing = Object.prototype.hasOwnProperty.call(entry, 'id');
    var index = editing ? entries.findIndex(function (item) { return item.id === entry.id; }) : -1;
    if (editing && index < 0) return { ok: false, reason: '该条依据已移除或属于其他任务' };
    var previous = entries[index];
    var conflict = reviewEditConflict(guard, previous);
    if (conflict) return { ok: false, reason: conflict };
    var next = fields.value;
    next.id = editing ? previous.id : uid('ev_');
    var changedAfterCheck = previous && previous.verifiedAt && !sameEvidenceContent(previous, next);
    next.verifiedAt = entry.verified === true && !changedAfterCheck ? (previous && previous.verifiedAt || nowISO()) : null;
    if (editing) entries[index] = next;
    else entries.push(next);
    return commitReviewEvidence(scope.owner, moduleId, entries, next.id);
  }

  function removeReviewEvidence(moduleId, entryId, guard) {
    var scope = reviewEvidenceOwner(moduleId);
    if (!scope.owner) return { ok: false, reason: scope.reason };
    var entries = (scope.owner.reviewEvidence || []).slice();
    var index = entries.findIndex(function (item) { return item.id === entryId; });
    if (index < 0) return { ok: false, reason: '该条依据已移除或属于其他任务' };
    var conflict = reviewEditConflict(guard, entries[index]);
    if (conflict) return { ok: false, reason: conflict };
    entries.splice(index, 1);
    return commitReviewEvidence(scope.owner, moduleId, entries, entryId);
  }

  /** 能力类型 → 显示名（既有 FIXED_MODULES 与新增 RESEARCH_TYPES） */
  function typeName(typeId, mode) {
    if (typeId === 'calculation' && mode === 'direct') return '直接计算';
    if (typeId === 'calculation' && mode === 'modify') return '修改计算';
    var hit = FIXED_MODULES.filter(function (item) { return item.id === typeId; })[0]
      || RESEARCH_TYPES.filter(function (item) { return item.id === typeId; })[0];
    return hit ? hit.name : typeId;
  }

  /**
   * 把一个业务环节展开成能力模块并追加到链尾；已存在同类型的跳过，只返回新建的。
   * 单模块的环节用环节名（如「① 文献调研」），多模块的环节用各能力模块名（如「下载数据」「数据清洗」）。
   */
  function ensureStepModules(step, onlyOne) {
    var impl = RESEARCH_STEP_IMPL[step.key] || [];
    var created = [];
    for (var i = 0; i < impl.length; i++) {
      var typeId = impl[i];
      var exists = false;
      for (var j = 0; j < state.modules.length; j++) {
        if (state.modules[j].type === typeId) { exists = true; break; }
      }
      if (exists) continue;
      var last = state.modules.length ? state.modules[state.modules.length - 1] : null;
      var mod = {
        id: uid('mod_'),
        name: impl.length === 1 ? step.name : typeName(typeId),
        type: typeId,
        step: step.key,
        spec: deepClone(step.spec),
        status: 'todo',
        dependsOn: last ? last.id : null,
        createdAt: nowISO(),
        messages: [],
        doc: null,
        run: null,
        // 文章撰写环节默认目标期刊为 AAAI（主人 2026-10-20 指定）；可随时改。
        params: typeId === 'writing' ? { journal: 'AAAI' } : {}
      };
      if (isEvidenceOwner(mod)) mod.reviewEvidence = [];
      state.modules.push(mod);
      created.push(deepClone(mod));
      // 流程语义是"先有 1 再有 2"：一次只放一个模块出来，等它过审核门再放下一个。
      // onlyOne 为真时（正常推进路径）到此为止；initFlowModules 传 false 才会一次铺满。
      if (onlyOne) break;
    }
    return created;
  }

  /**
   * 审核通过后该出现的下一个模块：
   * 先补齐当前业务环节里还没建的能力模块；当前环节齐了才推进到下一个业务环节。
   */
  function buildNextFlowModule(approved) {
    var i = flowIndexOf(approved.step);
    if (i < 0) return null;
    var pending = ensureStepModules(FLOW_STEPS[i], true);
    if (pending.length) return pending[0];
    if (i + 1 >= FLOW_STEPS.length) return null;
    var nextCreated = ensureStepModules(FLOW_STEPS[i + 1], true);
    return nextCreated[0] || null;
  }

  /** 人工审核打回（review -> doing），可附一句原因（写入系统消息） */
  function rejectModule(id, note) {
    var mod = findModule(id);
    if (!mod) return false;
    var text = (typeof note === 'string') ? note.trim() : '';
    mod.status = 'doing';
    if (text) {
      mod.messages.push({ id: uid('msg_'), role: 'system', text: '审核打回：' + text, at: nowISO() });
    }
    emit('module:status', { id: id, status: 'doing', note: text });
    return true;
  }

  /** 建立指定环节或下一个缺失环节；并列准备可独立进入，不按展示序强制解锁。 */
  function addModule(name) {
    var list = state.modules;
    var nextFixed = null;
    var calc = list.filter(function (item) { return item.type === 'calculation'; })[0];
    var requested = typeof name === 'string' ? name.trim() : '';
    if (['计算', '直接计算', '修改计算'].indexOf(requested) >= 0) requested = '模型调整与计算';
    if (requested) {
      nextFixed = FIXED_MODULES.filter(function (item) { return item.name === requested; })[0];
      if (!nextFixed || list.some(function (item) { return item.type === nextFixed.id; })) return null;
      if (nextFixed.conditional && (!calc || calc.mode !== nextFixed.id)) return null;
    } else if (calc && CALCULATION_SUBMODULES.some(function (item) { return item.id === calc.mode; }) && !list.some(function (item) { return item.type === calc.mode; })) {
      var calculationChild = CALCULATION_SUBMODULES.filter(function (item) { return item.id === calc.mode; })[0];
      if (!list.some(function (item) { return item.type === calc.mode; })) nextFixed = calculationChild;
    } else {
      for (var fi = 0; fi < FIXED_MODULES.length; fi++) {
        if (!FIXED_MODULES[fi].conditional && !list.some(function (item) { return item.type === FIXED_MODULES[fi].id; })) {
          nextFixed = FIXED_MODULES[fi];
          break;
        }
      }
    }
    if (nextFixed) {
      var calculation = calc;
      var isDownstream = ['plotting', 'result-audit', 'manual-review'].indexOf(nextFixed.id) >= 0;
      if (isDownstream && (!calculation || !calculation.mode)) return null;
      name = nextFixed.name;
    } else {
      return null; // 流程模块固定，不创建列表以外的额外模块
    }
    var nm = (typeof name === 'string') ? name.trim() : '';
    if (!nm) {
      var n = list.length + 1;
      var used = {};
      for (var i = 0; i < list.length; i++) used[list[i].name] = true;
      while (used['模块' + n]) n += 1;
      nm = '模块' + n; // 自动命名：模块1 / 模块2 / 模块3 …
    }
    var last = list.length ? list[list.length - 1] : null;
    var mod = {
      id: uid('mod_'),
      name: nm,
      type: nextFixed.id,
      mode: nextFixed.mode,
      dependsOn: last ? last.id : null,
      status: 'todo',
      createdAt: nowISO(),
      messages: [],
      doc: null,
      run: null
    };
    list.push(mod);
    state.modules = arrangeModules(list);
    state.activeModuleId = mod.id;
    emit('module:add', {
      module: deepClone(mod),
      index: state.modules.indexOf(mod),
      activeModuleId: mod.id
    });
    return deepClone(mod);
  }

  /** 计算模块的固定子方式：直接计算 / 参数更新 / 活动数据更新 */
  function setModuleMode(id, mode) {
    var mod = findModule(id);
    if (!mod || mod.type !== 'calculation') return false;
    if (['direct', 'modify', 'parameter-update', 'activity-data-update'].indexOf(mode) < 0) return false;
    if (mod.mode === mode) return true;
    mod.mode = mode;
    mod.name = '模型调整与计算';
    state.modules = arrangeModules(state.modules);
    emit('module:mode', { id: id, mode: mode });
    return true;
  }

  /** 选中模块；id 非法返回 false；已选中同一模块返回 true 且不触发 emit */
  function selectModule(id) {
    if (!findModule(id)) return false;
    if (state.activeModuleId === id) return true;
    state.activeModuleId = id;
    emit('module:select', { id: id });
    return true;
  }

  /** 删除模块：存在依赖它的下游模块时必须拒绝 */
  function removeModule(id) {
    var idx = indexOfModule(id);
    if (idx < 0) return { ok: false, reason: '模块不存在' };
    for (var i = 0; i < state.modules.length; i++) {
      if (upstreamModules(state.modules[i], state.modules).some(function (item) { return item.id === id; })) {
        return { ok: false, reason: '有下游模块依赖，不能删除' };
      }
    }
    var removed = state.modules.splice(idx, 1)[0];
    if (state.activeModuleId === id) {
      state.activeModuleId = state.modules.length ? state.modules[state.modules.length - 1].id : null;
    }
    emit('module:remove', {
      id: id,
      module: deepClone(removed),
      activeModuleId: state.activeModuleId
    });
    return { ok: true };
  }

  /** 重命名模块；name 去首尾空白后为空或模块不存在 -> false */
  function renameModule(id, name) {
    var nm = (typeof name === 'string') ? name.trim() : '';
    if (!nm) return false;
    var mod = findModule(id);
    if (!mod) return false;
    if (mod.name === nm) return true;
    mod.name = nm;
    emit('module:rename', { id: id, name: nm });
    return true;
  }

  /**
   * 追加消息。返回新增 message 的深拷贝；text 去首尾空白后为空 / 模块不存在 -> null。
   * role 非 user|assistant|system 时按 "user" 处理。不会改变 activeModuleId。
   */
  function appendMessage(moduleId, text, role) {
    var mod = findModule(moduleId);
    if (!mod) return null;
    var body = (text === null || typeof text === 'undefined') ? '' : String(text);
    body = body.trim();
    if (!body) return null;
    if (body.length > MAX_MESSAGE_CHARS) return null; // 超长拒绝，UI 层负责提示
    var r = (typeof role === 'string' && ROLES.indexOf(role) >= 0) ? role : 'user';
    var msg = { id: uid('msg_'), role: r, text: body, at: nowISO() };
    mod.messages.push(msg);
    emit('message:append', { moduleId: moduleId, message: deepClone(msg), role: r });
    return deepClone(msg);
  }

  /* ------------------------------------------------------------------
   * 环节文档（v7 新增，见契约 §16）
   *   每个模块可挂一份「用户与 AI 协商的标准文档」，作为环节间契约，支持人工审核：
   *     draft（草稿） --approveDoc--> approved（已通过）
   *     approved --rejectDoc(note)--> draft（打回，note 写入系统消息）
   *     任何一次 saveDoc（改稿）都会把状态打回 draft 并清空 approvedAt。
   *   全部同步；风格对齐 appendMessage（校验入参 → 先落盘 → 再 emit → 返回深拷贝）。
   * ------------------------------------------------------------------ */

  /**
   * 保存/更新某模块的环节文档。返回 doc 的深拷贝；下列情况返回 null（不改变状态）：
   *   - 模块不存在；content 非字符串；content.trim() 为空；content 长度 > MAX_DOC_CHARS。
   * 首次创建 status='draft'；已存在则覆盖 content 并把 status 打回 'draft'、approvedAt=null。
   */
  function saveDoc(moduleId, content) {
    var mod = findModule(moduleId);
    if (!mod) return null;
    if (typeof content !== 'string') return null;
    var body = content.trim();
    if (!body) return null;
    if (body.length > MAX_DOC_CHARS) return null; // 超长拒绝，UI 层负责提示
    var created = !(mod.doc && typeof mod.doc === 'object');
    if (!created && !archiveDoc(moduleId, mod.doc)) return null;
    mod.doc = {
      content: body,
      status: 'draft',
      updatedAt: nowISO(),
      approvedAt: null
    };
    if (mod.type === 'clean-data' && mod.run && mod.run.cleanAcceptance) { delete mod.run.cleanAcceptance; mod.run.status = 'ran'; }
    emit('doc:save', { moduleId: moduleId, doc: deepClone(mod.doc), created: created });
    return deepClone(mod.doc);
  }

  function readDocHistory() {
    try {
      var raw = root.localStorage.getItem(DOC_HISTORY_KEY);
      if (!raw) return Object.create(null);
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.assign(Object.create(null), parsed) : null;
    } catch (error) { return null; }
  }

  function getDocHistory(moduleId) {
    var history = readDocHistory();
    var entries = history && history[moduleId];
    return Array.isArray(entries) ? entries.filter(function (item) {
      return item && typeof item.content === 'string' && item.content.trim() && item.content.length <= MAX_DOC_CHARS && ['draft', 'approved'].indexOf(item.status) >= 0;
    }).map(function (item) {
      return {content:item.content, status:item.status, updatedAt:item.updatedAt || '', approvedAt:item.approvedAt || null, archivedAt:item.archivedAt || ''};
    }) : [];
  }

  function archiveDoc(moduleId, doc) {
    var history = readDocHistory();
    if (!history) return false;
    var entries = getDocHistory(moduleId);
    var last = entries[entries.length - 1];
    if (last && last.content === doc.content && last.status === doc.status && last.updatedAt === doc.updatedAt && last.approvedAt === doc.approvedAt) return true;
    entries.push({content:doc.content, status:doc.status, updatedAt:doc.updatedAt, approvedAt:doc.approvedAt, archivedAt:nowISO()});
    history[moduleId] = entries;
    try { root.localStorage.setItem(DOC_HISTORY_KEY, JSON.stringify(history)); return true; }
    catch (error) { return false; }
  }

  /** 人工审核通过：无 doc 返回 false；否则置 approved + approvedAt=now，emit 'doc:approve' */
  function approveDoc(moduleId) {
    var mod = findModule(moduleId);
    if (!mod || !mod.doc) return false;
    mod.doc.status = 'approved';
    mod.doc.approvedAt = nowISO();
    mod.doc.updatedAt = nowISO();
    emit('doc:approve', { moduleId: moduleId, doc: deepClone(mod.doc) });
    return true;
  }

  /**
   * 人工审核打回：无 doc 返回 false；否则置回 draft（approvedAt=null）。
   * note 去首尾空白后非空时，向该模块消息流追加一条 system 消息「文档打回：<note>」。
   */
  function rejectDoc(moduleId, note) {
    var mod = findModule(moduleId);
    if (!mod || !mod.doc) return false;
    if (mod.doc.status === 'approved' && !archiveDoc(moduleId, mod.doc)) return false;
    var text = (typeof note === 'string') ? note.trim() : '';
    mod.doc.status = 'draft';
    mod.doc.approvedAt = null;
    if (text) {
      mod.messages.push({ id: uid('msg_'), role: 'system', text: '文档打回：' + text, at: nowISO() });
    }
    emit('doc:reject', { moduleId: moduleId, note: text, doc: deepClone(mod.doc) });
    return true;
  }

  /* ------------------------------------------------------------------
   * 执行记录与结果确认门（v8 新增，见契约 §18）
   *   每个模块可挂一份「执行记录」，记录本次运行的结果（状态 / 时间 / 工作目录 / 产物）：
   *     (null) --markRun--> ran --confirmRun--> confirmed
   *                          `--rejectRun(cause,note)--> (null)（打回，归因写入系统消息）
   *   设计原话：『数据一旦出错后面全白干，结果必须人确认』—— 因此 ran 只是"跑完了"，
   *   必须经 confirmRun 人工确认才算通过；rejectRun 时连同三级归因（数据/代码/标准）打回。
   *   全部同步；风格对齐 saveDoc（校验入参 → 先落盘 → 再 emit → 返回深拷贝）。
   * ------------------------------------------------------------------ */

  /**
   * 记录一次执行结果。返回 run 的深拷贝；模块不存在 -> null。
   * info = { dir?, artifacts? }（均可选）：dir 非字符串按 '' 处理；artifacts 仅保留 {name,size} 合法项。
   * 无论此前是否有 run，本次都会用 status='ran'、at=now 覆盖（再次执行即重新进入待确认）。
   */
  function markRun(moduleId, info) {
    var mod = findModule(moduleId);
    if (!mod) return null;
    var src = (info && typeof info === 'object' && !Array.isArray(info)) ? info : {};
    var artifacts = [];
    if (Array.isArray(src.artifacts)) {
      for (var i = 0; i < src.artifacts.length; i++) {
        var art = src.artifacts[i];
        if (!art || typeof art !== 'object' || typeof art.name !== 'string' || !art.name) continue;
        artifacts.push({
          name: art.name,
          size: (typeof art.size === 'number' && isFinite(art.size)) ? art.size : 0
        });
      }
    }
    mod.run = {
      status: 'ran',
      at: nowISO(),
      dir: (typeof src.dir === 'string') ? src.dir : '',
      artifacts: artifacts
    };
    var marker = cleanAcceptanceMarker(src.cleanAcceptance);
    if (marker) mod.run.cleanAcceptance = marker;
    emit('run:mark', { moduleId: moduleId, run: deepClone(mod.run) });
    return deepClone(mod.run);
  }

  /** 人工确认执行结果：无 run 或 status!=='ran' 返回 false；否则置 confirmed，emit 'run:confirm' */
  function confirmRun(moduleId) {
    var mod = findModule(moduleId);
    if (!mod || !mod.run || mod.run.status !== 'ran') return false;
    if (mod.type === 'clean-data' && !cleanAcceptanceCurrent(mod)) return false;
    mod.run.status = 'confirmed';
    emit('run:confirm', { moduleId: moduleId, run: deepClone(mod.run) });
    return true;
  }

  /** Withdraw only a cleaning acceptance; keep the actual run and all artifacts. */
  function invalidateCleanAcceptance(moduleId, runId, note) {
    var mod = findModule(moduleId);
    var marker = mod && mod.run && mod.run.cleanAcceptance;
    if (!mod || mod.type !== 'clean-data' || !marker || (runId && marker.runId !== runId)) return false;
    delete mod.run.cleanAcceptance;
    mod.run.status = 'ran';
    mod.status = 'doing';
    var text = typeof note === 'string' ? note.trim() : '';
    if (text) mod.messages.push({ id: uid('msg_'), role: 'system', text: '清洗验收需重新确认：' + text, at: nowISO() });
    emit('run:invalidate', { moduleId: moduleId, runId: marker.runId, note: text });
    return true;
  }

  /**
   * 结果复核打回：cause 必须是 'data' | 'code' | 'doc'（否则 false）；无 run 或模块不存在 -> false。
   * 成功则把 run 清空（置 null），并向该模块消息流追加系统消息
   * 「结果复核打回（归因：数据/代码/标准）」（note 去首尾空白后非空时追加 '：' + note）。
   */
  function rejectRun(moduleId, cause, note) {
    if (RUN_CAUSES.indexOf(cause) < 0) return false;
    var mod = findModule(moduleId);
    if (!mod || !mod.run) return false;
    var text = (typeof note === 'string') ? note.trim() : '';
    var body = '结果复核打回（归因：' + RUN_CAUSE_LABELS[cause] + '）';
    if (text) body += '：' + text;
    mod.run = null;
    mod.messages.push({ id: uid('msg_'), role: 'system', text: body, at: nowISO() });
    emit('run:reject', { moduleId: moduleId, cause: cause, note: text });
    return true;
  }

  /**
   * 更新侧栏：patch.collapsed 布尔、patch.width 数字（可转数字的字符串也接受）夹取 180~520。
   * 仅在值真正变化时才 emit "sidebar:change"。返回新的 sidebar 深拷贝。
   */
  function setSidebar(patch) {
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      var changed = [];
      if (typeof patch.collapsed === 'boolean' && patch.collapsed !== state.sidebar.collapsed) {
        state.sidebar.collapsed = patch.collapsed;
        changed.push('collapsed');
      }
      if (typeof patch.width !== 'undefined' && patch.width !== null) {
        var w = clampWidth(patch.width);
        if (w !== null && w !== state.sidebar.width) {
          state.sidebar.width = w;
          changed.push('width');
        }
      }
      if (changed.length) {
        emit('sidebar:change', {
          collapsed: state.sidebar.collapsed,
          width: state.sidebar.width,
          changed: changed
        });
      }
    }
    return deepClone(state.sidebar);
  }

  /** 切换左侧栏选项卡；id 非法返回 false；同一选项卡返回 true 且不 emit */
  function selectTab(id) {
    var found = null;
    for (var i = 0; i < state.tabs.length; i++) {
      if (state.tabs[i].id === id) found = state.tabs[i];
    }
    if (!found) return false;
    if (state.activeTabId === id) return true;
    state.activeTabId = id;
    emit('tab:select', { id: id, name: found.name });
    return true;
  }

  /** 清空回默认（便于调试）：内存重置 -> 落盘默认值 -> emit "state:reset" */
  function resetAll() {
    state = defaultState();
    emit('state:reset', { state: deepClone(state) });
    return deepClone(state);
  }

  /** 切换独立任务时恢复其模块、消息与当前选中位置。 */
  function restoreState(raw) {
    var restored = sanitize(raw);
    if (!restored) return false;
    state = restored;
    emit('state:reset', { state: deepClone(state) });
    return true;
  }

  /* ------------------------------------------------------------------
   * 模型设置（模型分组 v2；契约 §15.6）
   *   一个 Base URL + 一个 API Key = 一个分组；分组内维护模型列表。
   *   存储键沿用 fa_llm_settings_v1；旧 v1 单配置读取时自动迁移为「默认分组」。
   * ------------------------------------------------------------------ */
  var LLM_SETTINGS_KEY = 'fa_llm_settings_v1';
  var LLM_PROTOCOLS = ['chat-completions', 'responses'];

  function llmStr(value, max) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
  }

  function llmNewId() {
    return 'g-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  /** 单个分组字段归一化；models 去重，且当前模型必然在列表内 */
  function llmSanitizeGroup(raw, fallbackName) {
    var src = (raw && typeof raw === 'object') ? raw : {};
    var models = [];
    if (Array.isArray(src.models)) {
      for (var i = 0; i < src.models.length && models.length < 50; i++) {
        var item = llmStr(src.models[i], 200);
        if (item && models.indexOf(item) < 0) models.push(item);
      }
    }
    var model = llmStr(src.model, 200);
    if (model && models.indexOf(model) < 0) models.push(model);
    return {
      id: llmStr(src.id, 60) || llmNewId(),
      name: llmStr(src.name, 60) || fallbackName || '',
      baseUrl: llmStr(src.baseUrl, 500),
      apiKey: llmStr(src.apiKey, 500),
      protocol: LLM_PROTOCOLS.indexOf(src.protocol) >= 0 ? src.protocol : 'chat-completions',
      model: model,
      models: models,
      systemPrompt: llmStr(src.systemPrompt, 2000)
    };
  }

  /** 任意形状 → 规范 v2（含 v1 迁移与脏数据容错） */
  function llmNormalize(raw) {
    var out = { version: 2, activeGroupId: '', groups: [] };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    if (Array.isArray(raw.groups)) {
      for (var i = 0; i < raw.groups.length && out.groups.length < 20; i++) {
        out.groups.push(llmSanitizeGroup(raw.groups[i], '分组 ' + (out.groups.length + 1)));
      }
    } else if (raw.baseUrl || raw.apiKey || raw.model) {
      out.groups.push(llmSanitizeGroup(raw, '默认分组'));
    }
    var want = llmStr(raw.activeGroupId, 60);
    for (var j = 0; j < out.groups.length; j++) {
      if (out.groups[j].id === want) { out.activeGroupId = want; break; }
    }
    if (!out.activeGroupId && out.groups.length) out.activeGroupId = out.groups[0].id;
    return out;
  }

  /** 当前激活分组（activeGroupId 失效时回落第一个；无分组返回 null） */
  function llmActiveGroup(norm) {
    if (!norm || !Array.isArray(norm.groups) || !norm.groups.length) return null;
    for (var i = 0; i < norm.groups.length; i++) {
      if (norm.groups[i].id === norm.activeGroupId) return norm.groups[i];
    }
    return norm.groups[0];
  }

  /** 读 + 规范化（localStorage 不可用时返回空结构） */
  function llmRead() {
    return llmNormalize(readJSON(LLM_SETTINGS_KEY, null));
  }

  /** 规范化后写回（v2）；返回是否写入成功 */
  function llmWrite(norm) {
    return writeJSON(LLM_SETTINGS_KEY, llmNormalize(norm));
  }

  /** 清空全部模型设置（回落服务端 .env） */
  function llmClear() {
    try {
      if (!root.localStorage || typeof root.localStorage.removeItem !== 'function') return false;
      root.localStorage.removeItem(LLM_SETTINGS_KEY);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** 请求体 settings 解析：激活分组 → {baseUrl, apiKey, model, protocol, systemPrompt}；全空 → null */
  function llmResolve(raw) {
    var norm = (raw && raw.version === 2 && Array.isArray(raw.groups)) ? raw : llmNormalize(raw);
    var group = llmActiveGroup(norm);
    if (!group) return null;
    var out = {};
    if (group.baseUrl) out.baseUrl = group.baseUrl;
    if (group.model) out.model = group.model;
    if (group.apiKey) out.apiKey = group.apiKey;
    if (group.protocol === 'responses' || group.protocol === 'chat-completions') out.protocol = group.protocol;
    if (group.systemPrompt) out.systemPrompt = group.systemPrompt;
    return Object.keys(out).length ? out : null;
  }

  /** 追加分组并设为激活；返回新分组深拷贝 */
  function llmAddGroup(norm, name) {
    if (!norm || !Array.isArray(norm.groups)) return null;
    var group = llmSanitizeGroup({ name: name }, '分组 ' + (norm.groups.length + 1));
    norm.groups.push(group);
    norm.activeGroupId = group.id;
    return deepClone(group);
  }

  /** 删除分组（最后一个不允许删）；删除的是激活项时回退到相邻项 */
  function llmRemoveGroup(norm, groupId) {
    if (!norm || !Array.isArray(norm.groups) || norm.groups.length <= 1) return false;
    var index = -1;
    for (var i = 0; i < norm.groups.length; i++) {
      if (norm.groups[i].id === groupId) { index = i; break; }
    }
    if (index < 0) return false;
    var wasActive = norm.activeGroupId === groupId;
    norm.groups.splice(index, 1);
    if (wasActive) norm.activeGroupId = norm.groups[Math.min(index, norm.groups.length - 1)].id;
    return true;
  }

  /** 用表单字段更新分组（字段先归一化；model 自动并入 models）；找不到分组返回 null */
  function llmUpdateGroup(norm, groupId, fields) {
    if (!norm || !Array.isArray(norm.groups)) return null;
    var input = fields || {};
    for (var i = 0; i < norm.groups.length; i++) {
      var group = norm.groups[i];
      if (group.id !== groupId) continue;
      var merged = llmSanitizeGroup({
        id: group.id,
        name: group.name,
        baseUrl: input.baseUrl !== undefined ? input.baseUrl : group.baseUrl,
        apiKey: input.apiKey !== undefined ? input.apiKey : group.apiKey,
        protocol: input.protocol !== undefined ? input.protocol : group.protocol,
        model: input.model !== undefined ? input.model : group.model,
        models: group.models,
        systemPrompt: input.systemPrompt !== undefined ? input.systemPrompt : group.systemPrompt
      }, group.name);
      norm.groups[i] = merged;
      return deepClone(merged);
    }
    return null;
  }

  root.Store = {
    // —— 状态读写
    getState: getState,
    subscribe: subscribe,
    // —— 模块链
    addModule: addModule,
    getUpstreamModules: getUpstreamModules,
    selectModule: selectModule,
    removeModule: removeModule,
    renameModule: renameModule,
    setModuleMode: setModuleMode,
    appendMessage: appendMessage,
    // —— 流程模块与人工审核（规格 + 状态机）
    initFlowModules: initFlowModules,
    initDataModelModules: initDataModelModules,
    startFlow: startFlow,
    setModuleStatus: setModuleStatus,
    submitModule: submitModule,
    approveModule: approveModule,
    rejectModule: rejectModule,
    // —— 环节参数（2026-10-20：文章撰写环节的「目标期刊」等）
    setModuleParam: setModuleParam,
    setModuleParamSilent: setModuleParamSilent,
    // —— 环节文档（用户与 AI 协商的标准文档 + 人工审核）
    saveDoc: saveDoc,
    saveReviewEvidence: saveReviewEvidence,
    removeReviewEvidence: removeReviewEvidence,
    getReviewEvidence: getReviewEvidence,
    getReviewEvidenceOwnerId: getReviewEvidenceOwnerId,
    getDocHistory: getDocHistory,
    approveDoc: approveDoc,
    rejectDoc: rejectDoc,
    // —— 执行记录与结果确认门（跑完待确认 + 三级归因打回）
    markRun: markRun,
    confirmRun: confirmRun,
    invalidateCleanAcceptance: invalidateCleanAcceptance,
    rejectRun: rejectRun,
    // —— 项目管理（本地多项目：归档 / 新建 / 打开）
    createProject: createProject,
    openProject: openProject,
    listProjects: listProjects,
    currentProjectName: currentProjectName,
    // —— 侧栏 / 选项卡
    setSidebar: setSidebar,
    selectTab: selectTab,
    resetAll: resetAll,
    restoreState: restoreState,
    // —— 常量（可选使用，避免各处硬编码字符串）
    EVENT: {
      MODULE_ADD: 'module:add',
      MODULE_SELECT: 'module:select',
      MODULE_REMOVE: 'module:remove',
      MODULE_RENAME: 'module:rename',
      MESSAGE_APPEND: 'message:append',
      SIDEBAR_CHANGE: 'sidebar:change',
      TAB_SELECT: 'tab:select',
      STATE_RESET: 'state:reset',
      MODULE_STATUS: 'module:status',
      FLOW_INIT: 'flow:init',
      PROJECT_CREATE: 'project:create',
      PROJECT_OPEN: 'project:open',
      DOC_SAVE: 'doc:save',
      DOC_APPROVE: 'doc:approve',
      DOC_REJECT: 'doc:reject',
      RUN_MARK: 'run:mark',
      RUN_CONFIRM: 'run:confirm',
      RUN_INVALIDATE: 'run:invalidate',
      RUN_REJECT: 'run:reject'
    },
    LIMITS: {
      STORAGE_KEY: STORAGE_KEY,
      SIDEBAR_MIN: SIDEBAR_MIN,
      SIDEBAR_MAX: SIDEBAR_MAX,
      SIDEBAR_DEFAULT: SIDEBAR_DEFAULT,
      MAX_MESSAGE_CHARS: MAX_MESSAGE_CHARS,
      MAX_DOC_CHARS: MAX_DOC_CHARS,
      REVIEW_EVIDENCE: deepClone(REVIEW_EVIDENCE_LIMITS),
      ROLES: ROLES.slice(),
      MODULE_STATUSES: MODULE_STATUSES.slice(),
      DOC_STATUSES: DOC_STATUSES.slice(),
      RUN_STATUSES: RUN_STATUSES.slice()
    },
    // 流程规格（只读快照）：9 步的 key / 名称 / 说明
    FLOW_STEPS: deepClone(FLOW_STEPS),
    // 九步研究流程的能力映射（2026-10-20）：环节 → 能力模块 / 契约文档
    RESEARCH_TYPES: deepClone(RESEARCH_TYPES),
    RESEARCH_STEP_IMPL: deepClone(RESEARCH_STEP_IMPL),
    RESEARCH_STEP_WORKFLOW: deepClone(RESEARCH_STEP_WORKFLOW),
    // 存储键常量（项目管理用）
    PROJECTS_KEY: PROJECTS_KEY,
    PROJECT_META_KEY: PROJECT_META_KEY,
    // 【本地修复 · 2026-09-24】当前项目 id / 把当前项目原地存回列表
    CURRENT_ID_KEY: CURRENT_ID_KEY,
    currentProjectId: currentProjectId,
    saveCurrentProject: saveCurrentProject,
    deleteProject: deleteProject,
    // —— 模型设置（模型分组 v2；契约 §15.6）
    llmSettings: {
      KEY: LLM_SETTINGS_KEY,
      normalize: llmNormalize,
      resolve: llmResolve,
      read: llmRead,
      write: llmWrite,
      clear: llmClear,
      activeGroup: llmActiveGroup,
      addGroup: llmAddGroup,
      removeGroup: llmRemoveGroup,
      updateGroup: llmUpdateGroup
    }
  };
})(typeof window !== 'undefined' ? window : this);
