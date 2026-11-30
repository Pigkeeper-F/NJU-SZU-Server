#!/usr/bin/env node
/**
 * 研序工作台 · MCP 服务器
 *
 * 让 Claude Desktop / Cursor / 其它 MCP 客户端（agent）直接操作这个工作台：
 * 看环节进度、读文档、跑文献检索、提交给导师审核、审阅学生提交……
 *
 * 传输：stdio（JSON-RPC 2.0，一行一条消息）
 * 依赖：零依赖（只用 Node 内置模块）
 * 协议：MCP 2025-06-18
 *
 * 启动方式（客户端配置里通常这样写）：
 *   { "command": "node", "args": ["D:/zcode-work-2/nju/tools/mcp-server.js"] }
 *
 * 可选环境变量：
 *   WORKBENCH_URL   工作台地址，默认 http://127.0.0.1:8123
 *   WORKBENCH_TOKEN 协作会话 token（要提交/审核时才需要）
 *
 * 设计取舍：
 * - **不在 MCP 里重写业务逻辑**，一律转发到工作台已有的 HTTP 接口。
 *   这样网页上一改，agent 看到的行为也跟着变，不会两边跑偏。
 * - 每个工具都只做一次 HTTP 调用，不在本进程缓存任何东西 ——
 *   agent 拿到的永远是工作台此刻的真实状态。
 * - 危险动作（提交审核、审核裁决）在 description 里写明后果，让模型知道
 *   这不是只读操作；真正的权限仍由服务端按角色校验。
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'yanxu-workbench', title: '研序工作台', version: '1.0.0' };
const BASE = (process.env.WORKBENCH_URL || 'http://127.0.0.1:8123').replace(/\/+$/, '');
const TOKEN = String(process.env.WORKBENCH_TOKEN || '').trim();

/* ------------------------------------------------------------------ HTTP */

function callWorkbench(method, path, body) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(path, BASE + '/'); }
    catch (error) { reject(new Error('工作台地址无效：' + BASE)); return; }

    const isHttps = url.protocol === 'https:';
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { 'X-Workbench': '1', Accept: 'application/json' };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    // 协作类接口要 Bearer token；其它接口带了也无害
    if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;

    const options = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers,
      timeout: 120000
    };
    const req = (isHttps ? https : http).request(options, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text.slice(0, 4000) }; }
        if (res.statusCode >= 400) {
          const message = (data && (data.error || data.message)) || ('工作台返回 HTTP ' + res.statusCode);
          const error = new Error(message);
          error.statusCode = res.statusCode;
          error.code = data && data.code;
          error.payload = data;
          reject(error);
          return;
        }
        resolve(data);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('工作台响应超时（120 秒）')); });
    req.on('error', error => {
      reject(new Error('连不上工作台（' + BASE + '）：' + error.message
        + '。请先启动工作台（npm start），或用 WORKBENCH_URL 指到正确的地址。'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/* ----------------------------------------------------------------- 工具 */

/**
 * 每个工具：name / description / inputSchema / run(args) -> 任意可 JSON 化的值。
 * description 写清楚"什么时候该用、会改动什么"，因为 agent 只靠它选工具。
 */
const TOOLS = [
  {
    name: 'workbench_status',
    description: '查看工作台是否在运行、当前是什么模式（本机/服务器）、版本信息。'
      + '开始任何其它操作前先调这个确认连通性。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const runtime = await callWorkbench('GET', '/api/runtime');
      return runtime;
    }
  },
  {
    name: 'list_modules',
    description: '列出项目里所有研究环节（模块），含每个环节的 id、名称、状态'
      + '（todo 未开始 / doing 进行中 / review 待导师审核 / approved 已通过）。'
      + '需要知道"做到哪一步了、下一步该干什么"时用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      if (!TOKEN) throw new Error(authHint());
      const state = await callWorkbench('GET', '/api/collab/state');
      const modules = (state && state.state && Array.isArray(state.state.modules)) ? state.state.modules : [];
      return {
        revision: state && state.revision,
        activeModuleId: state && state.state && state.state.activeModuleId,
        modules: modules.map(m => ({
          id: m.id, name: m.name, type: m.type, status: m.status,
          step: m.step || null, approvedAt: m.approvedAt || null
        }))
      };
    }
  },
  {
    name: 'read_module_doc',
    description: '读取某个研究环节的文档正文与环节参数。写综述、核对既定标准、'
      + '判断学生是否按规范执行时用。',
    inputSchema: {
      type: 'object',
      properties: {
        moduleId: { type: 'string', description: '环节 id（用 list_modules 拿）' }
      },
      required: ['moduleId'],
      additionalProperties: false
    },
    run: async (args) => {
      if (!TOKEN) throw new Error(authHint());
      const state = await callWorkbench('GET', '/api/collab/state');
      const modules = (state && state.state && Array.isArray(state.state.modules)) ? state.state.modules : [];
      const mod = modules.find(m => m.id === args.moduleId);
      if (!mod) throw new Error('没有这个环节：' + args.moduleId + '（先调 list_modules 看有哪些）');
      return {
        id: mod.id, name: mod.name, status: mod.status, type: mod.type,
        params: mod.params || {},
        doc: mod.doc || null,
        messages: Array.isArray(mod.messages) ? mod.messages.slice(-10) : []
      };
    }
  },
  {
    name: 'list_literature_sources',
    description: '列出可用的文献检索来源（知网/万方/Web of Science/Scopus/Google Scholar），'
      + '以及每个来源在这台机器上是否可达。做检索前的第一步。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => callWorkbench('GET', '/api/literature/sources')
  },
  {
    name: 'list_literature_jobs',
    description: '列出已创建的文献检索作业（job）及其状态。想知道"之前检索过什么、结果在哪"时用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => callWorkbench('GET', '/api/literature/jobs')
  },
  {
    name: 'get_literature_job',
    description: '查看某个文献检索作业的详情：状态、进度、命中的候选文献清单。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '作业 id（用 list_literature_jobs 拿）' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    run: async (args) => callWorkbench('GET', '/api/literature/job?id=' + encodeURIComponent(args.jobId))
  },
  {
    name: 'get_literature_candidates',
    description: '取某个作业的候选文献清单（标题、作者、年份、来源库、是否已纳入）。'
      + '做初筛、核对纳入排除标准时用。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '作业 id' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    run: async (args) => callWorkbench('GET', '/api/literature/candidates?id=' + encodeURIComponent(args.jobId))
  },
  {
    name: 'list_materials',
    description: '列出一个文献作业已下载/上传的全文材料（PDF）及其解析状态。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '作业 id' }
      },
      required: ['jobId'],
      additionalProperties: false
    },
    run: async (args) => callWorkbench('GET', '/api/literature/materials?id=' + encodeURIComponent(args.jobId))
  },
  {
    name: 'codex_status',
    description: '检查本机 Codex CLI 是否可用、是否已登录、有哪些模型。'
      + '本机版用它判断"能不能直接用 Codex 干活"；服务器版会返回不可用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => callWorkbench('GET', '/api/codex/status')
  },
  {
    name: 'codex_login_start',
    description: '发起本机 Codex 的登录，返回一个必须由**用户本人**在浏览器里完成的官方授权地址。'
      + '注意：这一步不能由 agent 代办，把 url 原样给用户，让他自己扫码/登录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const result = await callWorkbench('POST', '/api/codex/login');
      if (result && result.loggedIn) return { loggedIn: true, message: '已经登录过了，无需再登。' };
      return {
        loggedIn: false,
        authUrl: result && result.authUrl,
        hint: '请把这个地址交给用户，在他的浏览器里打开并完成登录。登录成功后 codex_status 会显示 loggedIn: true。'
      };
    }
  },
  {
    name: 'list_submissions',
    description: '列出提交给导师审核的记录。学生身份只看到自己的；导师身份看到全部学生的。'
      + '想看"哪个环节交上来了、审到哪了"时用。',
    inputSchema: {
      type: 'object',
      properties: {
        moduleId: { type: 'string', description: '只看某个环节（可选）' },
        status: { type: 'string', description: 'pending / approved / rejected（可选）' }
      },
      additionalProperties: false
    },
    run: async (args) => {
      if (!TOKEN) throw new Error(authHint());
      const query = new URLSearchParams();
      if (args.moduleId) query.set('module', args.moduleId);
      if (args.status) query.set('status', args.status);
      const qs = query.toString();
      return callWorkbench('GET', '/api/collab/submissions' + (qs ? '?' + qs : ''));
    }
  },
  {
    name: 'get_submission',
    description: '查看某条提交的完整内容：学生提交那一刻冻结的快照、学生说明、导师批注历史。'
      + '审核前必须先看这个。',
    inputSchema: {
      type: 'object',
      properties: {
        submissionId: { type: 'string', description: '提交 id' }
      },
      required: ['submissionId'],
      additionalProperties: false
    },
    run: async (args) => {
      if (!TOKEN) throw new Error(authHint());
      return callWorkbench('GET', '/api/collab/submissions/' + encodeURIComponent(args.submissionId));
    }
  },
  {
    name: 'get_teacher_todo',
    description: '导师专用：列出所有待审的学生提交（跨全部学生分仓）。导师开工第一步。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      if (!TOKEN) throw new Error(authHint());
      return callWorkbench('GET', '/api/collab/todo');
    }
  },
  {
    name: 'add_review_comment',
    description: '【会写入】给某条提交加一条批注。批注是追加的，不会覆盖之前的；'
      + '只有导师身份可以调用。',
    inputSchema: {
      type: 'object',
      properties: {
        submissionId: { type: 'string', description: '提交 id' },
        text: { type: 'string', description: '批注正文（写清问题在哪、要怎么改）' }
      },
      required: ['submissionId', 'text'],
      additionalProperties: false
    },
    run: async (args) => {
      if (!TOKEN) throw new Error(authHint());
      return callWorkbench('POST', '/api/collab/comment', {
        submissionId: args.submissionId, text: args.text
      });
    }
  },
  {
    name: 'review_submission',
    description: '【会写入·不可撤销】导师裁决：approved 正式解锁学生下一步；'
      + 'rejected 打回重做（必须写明理由）。只有导师身份能调用，且每条提交只能裁决一次。',
    inputSchema: {
      type: 'object',
      properties: {
        submissionId: { type: 'string', description: '提交 id' },
        decision: { type: 'string', enum: ['approved', 'rejected'], description: '通过 或 打回' },
        note: { type: 'string', description: '审核意见（打回时必填）' }
      },
      required: ['submissionId', 'decision'],
      additionalProperties: false
    },
    run: async (args) => {
      if (!TOKEN) throw new Error(authHint());
      return callWorkbench('POST', '/api/collab/review', {
        submissionId: args.submissionId, decision: args.decision, note: args.note || ''
      });
    }
  },
  {
    name: 'list_changelog',
    description: '读取平台的更新日志（直接从 GitHub 拉提交记录，带中文说明）。'
      + '想了解"这个平台最近改了什么"时用。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多返回多少条，默认 20' }
      },
      additionalProperties: false
    },
    run: async (args) => {
      const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 20;
      return callWorkbench('GET', '/api/changelog?limit=' + limit);
    }
  }
];

function authHint() {
  return '这个工具需要登录态。请设置环境变量 WORKBENCH_TOKEN 为你的协作会话 token'
    + '（网页登录后从 localStorage 或 /api/collab/session 拿）。';
}

/* ------------------------------------------------------------- JSON-RPC */

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id, error });
}

async function handle(message) {
  const { id, method, params } = message || {};

  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: '研序工作台（南京大学/SZU 研究工作台）。这些工具直接操作真实项目：'
        + '读环节、查文献作业、审阅学生提交。带「会写入」标记的工具会改动数据，调用前先向用户确认。'
        + '工作台地址：' + BASE
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') { sendResult(id, {}); return; }

  if (method === 'tools/list') {
    sendResult(id, {
      tools: TOOLS.map(t => ({
        name: t.name,
        title: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      }))
    });
    return;
  }

  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) { sendError(id, -32602, '未知工具：' + name); return; }
    try {
      const value = await tool.run(args);
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      sendResult(id, { content: [{ type: 'text', text }], isError: false });
    } catch (error) {
      // 工具执行失败走 isError 而不是协议错误：让模型看到原因并能换个做法重试
      let text = error && error.message ? error.message : '工具执行失败';
      if (error && error.code) text += '（code: ' + error.code + '）';
      sendResult(id, { content: [{ type: 'text', text }], isError: true });
    }
    return;
  }

  if (method && method.startsWith('notifications/')) return;
  sendError(id, -32601, '不支持的方法：' + method);
}

/* ----------------------------------------------------------------- 启动 */

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  // 一行一条 JSON-RPC 消息（stdio 传输，不允许消息内出现裸换行）
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); }
    catch (error) {
      sendError(null, -32700, 'JSON 解析失败：' + error.message);
      continue;
    }
    if (Array.isArray(message)) {
      for (const item of message) void handle(item);
    } else {
      void handle(message);
    }
  }
});

process.stdin.on('end', () => process.exit(0));
// stdio 传输下绝不能往 stdout 写日志，否则会污染 JSON-RPC 流。诊断信息走 stderr。
process.on('uncaughtException', error => {
  process.stderr.write('[mcp] 未捕获异常：' + (error && error.stack || error) + '\n');
});
process.on('unhandledRejection', error => {
  process.stderr.write('[mcp] 未处理的 Promise 拒绝：' + (error && error.stack || error) + '\n');
});
process.stderr.write('[mcp] 研序工作台 MCP 已启动 · 目标 ' + BASE
  + (TOKEN ? ' · 已带会话 token' : ' · 未带 token（只读工具可用）') + '\n');
