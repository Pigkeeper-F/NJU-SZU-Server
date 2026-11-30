# MCP 服务器 · 让 agent 连上工作台

`tools/mcp-server.js` 是一个标准 MCP（Model Context Protocol）服务器，
让 Claude Desktop / Cursor / 其它 MCP 客户端直接操作研序工作台：
看环节进度、查文献作业、审阅学生提交、写批注、做审核裁决。

**零依赖**、**stdio 传输**、**只转发工作台已有的 HTTP 接口**（不在 MCP 里重写业务逻辑，
网页上一改 agent 看到的行为也跟着变）。

## 零、其他人接入（照这个抄就行）

代码已在 **`main` 分支**（2026-11-30 快进合并，`6f05c3b` 起）。

```bash
# 1. 克隆（默认分支就是 main，不用指定 -b）
git clone https://github.com/Pigkeeper-F/NJU-SZU-Server.git
cd NJU-SZU-Server

# 2. 起工作台（另开一个终端，保持运行）
npm start                       # → http://127.0.0.1:8123
# 不需要 npm install：项目零依赖（MCP 也零依赖）
```

```bash
# 3. 自测一下 MCP 能不能跑（可选）
printf '%s\n' \
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
'{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
| node tools/mcp-server.js
# 应输出 protocolVersion 2025-06-18 + 16 个工具
```

然后配客户端，`args` 填**绝对的克隆路径**（客户端工作目录不确定，相对路径会失效）。

> **两个容易踩的点**
> 1. **只配 MCP 不起服务 → 所有工具报"连不上工作台"**。MCP 不存数据，必须 `npm start`。
> 2. **`args` 用绝对路径**。写成 `tools/mcp-server.js` 时，客户端不在仓库目录就找不到文件。

### 只读 / 需登录两种用法

| 想要 | 做法 |
|---|---|
| 看状态、文献来源、作业、更新日志 | 上面这套即可（不填 token） |
| 提交审核、写批注、做裁决 | 加 `WORKBENCH_TOKEN`（见第二节） |
| 不装本地环境 | `WORKBENCH_URL` 指向线上 `http://114.212.75.219:18700` |

## 一、先启动工作台

MCP 只是外壳，数据都在工作台服务里：

```bash
cd D:/zcode-work-2/nju
npm start          # 本机版，默认 http://127.0.0.1:8123
```

## 二、配置 MCP 客户端

### Claude Desktop

编辑 `%APPDATA%\Claude\claude_desktop_config.json`：

```json
{
  "mcpServers": {
    "yanxu": {
      "command": "node",
      "args": ["D:/zcode-work-2/nju/tools/mcp-server.js"],
      "env": {
        "WORKBENCH_URL": "http://127.0.0.1:8123"
      }
    }
  }
}
```

### Cursor

项目根目录建 `.cursor/mcp.json`，内容同上（`mcpServers` 键名相同）。

### 要用协作类工具（提交/批注/审核）时加 token

先在网页登录，然后从浏览器拿 token：

```javascript
// 浏览器 Console 里跑
JSON.parse(localStorage.getItem('yanxu_collab_session') || '{}').token
```

填进 `env`：

```json
"env": {
  "WORKBENCH_URL": "http://127.0.0.1:8123",
  "WORKBENCH_TOKEN": "<粘这里>"
}
```

不带 token 也能用只读工具（状态、文献来源、Codex 状态、更新日志）。

## 三、可用的 16 个工具

| 工具 | 作用 | 需 token |
|---|---|---|
| `workbench_status` | 工作台是否在跑、本机还是服务器模式 | |
| `list_modules` | 列出所有研究环节及状态 | ✓ |
| `read_module_doc` | 读某环节的文档、参数、最近对话 | ✓ |
| `list_literature_sources` | 五个检索来源 + 本机可达性 | |
| `list_literature_jobs` | 已建的文献检索作业 | |
| `get_literature_job` | 作业详情与进度 | |
| `get_literature_candidates` | 候选文献清单 | |
| `list_materials` | 已下载/上传的全文材料 | |
| `codex_status` | 本机 Codex 是否可用/已登录 | |
| `codex_login_start` | 发起 Codex 登录，返回**用户本人**要打开的授权地址 | |
| `list_submissions` | 提交记录（学生看自己、导师看全部） | ✓ |
| `get_submission` | 某条提交的冻结快照 + 批注历史 | ✓ |
| `get_teacher_todo` | 导师待办（跨全部学生） | ✓ |
| `add_review_comment` | **写入**：给提交加批注 | ✓ |
| `review_submission` | **写入·不可撤销**：通过 / 打回 | ✓ |
| `list_changelog` | 平台更新日志 | |

## 四、Codex 登录（本机版）

**只在本地版提供，服务器版已彻底关掉**（那台机器没桌面、也没人扫码）。

手工操作：网页右下角「AI 连接」区点「登录本机 Codex」→ 弹出官方 OpenAI 授权页 →
用户本人完成登录 → 按钮变「本机 Codex 已连接」。

让 agent 代劳到哪一步：

```
用户: 帮我把 Codex 登录一下
agent: 调 codex_login_start → 拿到 authUrl → 原样交给用户
用户: 自己在浏览器完成登录
agent: 再调 codex_status → loggedIn: true
```

**agent 不能替用户完成登录** —— 那需要用户本人的 OpenAI 账号授权。工具描述里已写明。

## 五、验证

```bash
# 握手 + 工具清单
printf '%s\n' \
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
'{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
| node tools/mcp-server.js
```

应输出 `protocolVersion: 2025-06-18` 和 16 个工具。

**已实测通过的链路**（2026-11-30，本地 18796）：

```
[initialize]    protocolVersion=2025-06-18 server=yanxu-workbench
[tools/list]    16 个工具
[workbench_status]         isError=False  mode=local platform=win32
[list_literature_sources]  isError=False  5 个来源含可达性
[codex_status]             isError=False  available=true loggedIn=false
[get_teacher_todo]         isError=False  看到学生提交 + projectId 分仓
[add_review_comment]       isError=False  批注写入成功
[review_submission]        isError=False  status=rejected
```

## 六、注意

- **stdout 只能出 JSON-RPC**。诊断信息一律走 stderr，否则会污染协议流。
- 每个工具只做一次 HTTP 调用，不在 MCP 进程里缓存 —— agent 看到的永远是此刻的真实状态。
- 写入类工具（批注、审核）的业务校验在服务端：角色不对照样 403，MCP 不是绕过权限的后门。
- 服务器版也能连（`WORKBENCH_URL=http://114.212.75.219:18700`），但协作工具需要该服务器上的会话 token。
