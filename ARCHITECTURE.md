# 架构说明

本文描述 `narrafork-mcp` 的整体结构、数据流和关键设计决策。面向要修改代码或排查问题的人。

- 版本：0.2.0
- 运行时：Node.js >= 22.5
- 分发形态：单个可执行 ESM 文件，零运行时依赖

---

## 1. 它在整个系统里的位置

NarraFork 是一个本地运行的 AI 会话服务（Bun + Hono + SQLite）。这个包不是 NarraFork 的一部分，而是一个**外部进程**：它站在 AI 应用和 NarraFork 之间，把 NarraFork 的 HTTP/WS 接口翻译成 MCP 工具。

```text
┌──────────────────────┐
│  AI 应用（消费者）    │   Cursor / Claude Code / Codex / VS Code
│  想操作 NarraFork     │
└──────────┬───────────┘
           │  MCP 协议（stdio，换行分隔 JSON-RPC）
           │  由客户端按配置拉起本进程
           ▼
┌──────────────────────────────────────────┐
│  narrafork-mcp（本包，独立进程）           │
│                                          │
│  cli.ts ──► server.ts ──► tools.ts       │
│             （协议层）    （50 个工具）    │
│                              │           │
│                       api.ts │ ws.ts     │
│                    （HTTP）  │ （WS）     │
└──────────────────────────────┼───────────┘
           │                   │
           │ Bearer 令牌        │ ?token=xxx
           ▼                   ▼
┌──────────────────────────────────────────┐
│  NarraFork 服务（用户自己运行）            │
│  /api/*  REST        /ws/narrator  WS     │
└──────────────────────────────────────────┘
```

**关键点：进程边界。** 本包与 NarraFork 之间只有网络调用，没有代码依赖。这带来两个后果：

1. NarraFork 不需要为它做任何改动，也不需要加载任何插件。
2. 但它也无法访问 NarraFork 内部状态，只能用它对外暴露的接口——这一点决定了下面第 6 节的已知限制。

---

## 2. 模块结构

```text
src/
├── cli.ts       751 行  命令行入口：登录、状态、安装、serve
├── server.ts     99 行  MCP 协议层（官方 SDK）
├── tools.ts    1862 行  50 个工具的定义与实现
├── api.ts       108 行  统一 HTTP 出口（鉴权 / 写开关 / 错误归一）
├── ws.ts        217 行  WebSocket 订阅与事件收集
├── auth.ts      155 行  登录与两步验证
├── config.ts    541 行  配置加载、迁移、令牌寿命
├── tty.ts       103 行  终端交互（隐藏密码输入）
└── smoke.ts     147 行  冒烟测试（29 项断言）

scripts/build.mjs        esbuild 打包，注入 skill 正文
skills/narrafork-orchestrator/SKILL.md   给 AI 应用的行为指导
```

### 职责边界

| 模块 | 负责 | 不负责 |
|---|---|---|
| `cli.ts` | 人与本地凭证、安装 skill | 不谈 MCP 协议 |
| `server.ts` | MCP 协议协商、工具注册 | 不含业务逻辑 |
| `tools.ts` | 每个工具的参数与行为 | 不碰协议、不管鉴权 |
| `api.ts` | 鉴权、写开关、超时、错误归一 | 不知道有哪些工具 |
| `ws.ts` | 长连接订阅与事件缓冲 | 不解析业务语义 |

**设计原则：登录只发生在 `cli.ts`。** MCP 进程永远不需要密码，它只是令牌的消费者。这样 AI 应用拿不到也不需要用户的账号密码。

---

## 3. 数据流

### 3.1 一次工具调用

```text
AI 应用
  │ tools/call { name: "nf_send", arguments: {...} }
  ▼
server.ts          官方 SDK 校验参数（Zod）
  │ 校验失败 → 直接返回 -32602，不进入业务层
  ▼
tools.ts callTool()  按 name 分派
  │
  ▼
api.ts call()      ← 所有请求的唯一出口
  │  ├─ 写操作？检查 allowWrite，禁止则抛 403
  │  ├─ 取令牌（config.token > tokenFile）
  │  ├─ 拼 URL + 超时控制
  │  └─ 错误归一为 ApiError
  ▼
NarraFork /api/*
  │
  ▼
返回 JSON → tools.ts 组装 → server.ts 回包
```

### 3.2 为什么需要 WebSocket

NarraFork 的内部 REST **没有消息历史接口**（`GET /:id/messages` 不存在）。要看一个会话说了什么，只有两条路：

1. `nf_search` —— 全文搜索历史
2. `nf_watch` / `nf_say` —— 通过 WebSocket 订阅实时事件

`ws.ts` 连接 `ws://<base>/ws/narrator?token=<令牌>`，内部维护一个 2000 条事件的有界环形缓冲，按 `requestId` 关联等待者。`nf_watch` 的工作方式是「订阅 → 静默收集 N 秒 → 一次性返回」，**不是**逐事件推送。

> 这是一个真实的架构约束，不是设计选择。REST 缺消息接口是 NarraFork 侧的能力缺口。

---

## 4. 协议层

使用官方 SDK `@modelcontextprotocol/sdk`，而非手写 JSON-RPC。

```text
McpServer + StdioServerTransport
  ├─ 分帧、协议版本协商（2025-11-25 起支持）
  ├─ 生命周期、错误码、JSON-RPC 校验
  └─ 工具 schema 由 Zod 自动生成 JSON Schema
```

### 工具参数的写法

`tools.ts` 里的 `S()` 辅助函数接收一份简短的 JSON Schema 描述，产出 Zod 对象：

```ts
inputSchema: S(
  { id: { type: "string" }, message: { type: "string" } },
  ["id", "message"],        // 必填项
)
```

这样 50 个工具的参数声明保持紧凑，同时满足 SDK 对 Zod 的要求。支持的关键字刻意只有 `type` / `items` / `description` / `default`——出现其他关键字会抛错而不是静默忽略，避免「模型看得到字段、调用时被丢掉」这类难查的不一致。

### 曾经的取舍

早期版本手写了 139 行 JSON-RPC 分帧代码，额外支持 `Content-Length` 头的旧式分帧。迁移到官方 SDK 后：

- ✅ 协议版本跟进由 SDK 负责，不再自己追规范
- ❌ 失去 `Content-Length` 兼容（SDK 只认换行分隔）

MCP 现行规范就是换行分隔，`Content-Length` 是早期实验写法，因此这个损失可以接受。

---

## 5. 分发与构建

### 5.1 单文件产物

```text
src/*.ts  +  node_modules（SDK + zod）  ──esbuild──►  bin/narrafork-mcp.mjs  ≈1.6 MB
                                                                 │
                                          skills/SKILL.md ──define──┘（正文内联为字符串）
```

`package.json` 的 `files` 只含 `bin/` 和 `README.md`。安装后的包**没有 node_modules**，SDK 和 zod 已被 inline，所以 `npx` 拉起来即可运行。

skill 正文通过 esbuild 的 `define` 注入（`__BUNDLED_SKILL__`），因为 npm 包里不含 `skills/` 目录。直接跑源码时该常量不存在，代码会退回读仓库里的 `skills/`。

### 5.2 构建的越界防护

`scripts/build.mjs` 会检查产物是否引用了本仓库之外的模块。这不是洁癖——曾发生过 esbuild 顺父目录解析到另一个仓库的 `node_modules`，把无关代码整包打进来的事故。一旦越界，构建直接失败。

### 5.3 发布保障

```json
"prepack": "pnpm run build"
```

`prepack` 覆盖 `pack` / `publish` / 本地路径安装三种场景。因为 `bin/` 被 gitignore（产物不入库），新克隆的仓库必须先构建；`prepack` 保证发布时不会发出空包。

---

## 6. 安全模型

### 6.1 权限等于你本人

本包使用会话令牌（`nfs_` 前缀）工作，能力与你在 NarraFork 网页里完全一致。

隔离由 NarraFork 服务端保证：普通用户的会话列表查询会把可见性谓词推进 SQL（`narratorReadableWhere`），admin 才无限制。**因此「只能管自己的会话」不是本包的功劳，而是服务端的权限模型。**

### 6.2 写开关是全局布尔值

`allowWrite` 默认 `false`，是**单一全局开关**，不按工具细分。打开后，创建会话、发消息、执行终端、git 操作、浏览器控制全部放行。

这是一个已知的粗粒度设计：真正的细粒度控制应当由 OAuth scope 承担（见第 7 节），而不是在客户端做布尔判断。

### 6.3 不含鉴权的路径

以下调用**不经过** `allowWrite` 检查：

- `nf_login` / `nf_mfa_verify`（登录本身）
- WebSocket 订阅（`ws.ts` 直接握手）
- 所有读操作

### 6.4 令牌存放

| 平台 | 位置 |
|---|---|
| Windows | `%USERPROFILE%\.narrafork-mcp\` |
| macOS / Linux | `~/.config/narrafork-mcp/` |

可用 `NARRAFORK_CONFIG_DIR` 覆盖。POSIX 上令牌文件权限 `0600`。密码只用于换取令牌，不落盘。

---

## 7. 与 NarraFork 官方外部 API 的关系

NarraFork 另有一套正式对外接口：**OAuth 2.0 + External API v1**（`/api/external/v1/*`），有版本化路径、scope 授权、项目白名单、grant 级资源隔离，以及独立的 `external-narrators` WS 频道（ws-ticket 短票）。

本包**当前走的是内部接口**（`/api/*` + 内部 `/ws/narrator`），不是那套 OAuth API。

| | 本包当前 | External API v1 |
|---|---|---|
| 鉴权 | 会话令牌 | OAuth access token |
| 路径稳定性 | 内部接口，无版本承诺 | 版本化 `/v1` |
| 权限粒度 | 全局布尔开关 | scope + 项目白名单 + grant 隔离 |
| 覆盖面 | 50 个工具 | 12 个端点 |

**为什么现在这样：** External API v1 尚未覆盖编排所需的关键能力（如 `set_model`、`fork`、`subagents`、`questions`、`status`、`wait`），且明确拒绝会话令牌。因此本包使用内部接口。

**迁移方向：** 等 External API v1 补齐覆盖面后，本包应迁移过去。那样权限可以从「等于整个人」降级到「等于一个受限 grant」，也才谈得上分享给别人使用。

### 已知的接口依赖风险

`tools.ts` 里有 70 处硬编码的 REST 路径，`ws.ts` 里另有独立的 URL、事件类型名和字段假设。NarraFork 内部接口一旦变更，这些会同时失效。这是当前架构最大的脆弱点，也是应当迁移到版本化 API 的根本原因。

---

## 8. skill 与 MCP 的分工

两者都随包分发，但作用不同：

| | MCP 工具 | skill |
|---|---|---|
| 是什么 | 可执行能力 | 行为指导（Markdown） |
| 谁读 | MCP 协议层 | AI 应用的上下文 |
| 解决什么 | 「能做什么」 | 「该怎么用、别踩哪些坑」 |

MCP 工具只声明「有什么」，不解释编排策略。真正的编排知识（不要阻塞等待、用 `nf_state` 批量查、`waiting` 时先答问题）写在 `skills/narrafork-orchestrator/SKILL.md` 里，由 `narrafork-mcp install` 装进各客户端的 skills 目录。

**这个分工意味着：** 工具是薄壳，skill 才是产品。改工具时要同步考虑 skill 是否过时。

---

## 9. 已知限制

| 限制 | 原因 | 影响 |
|---|---|---|
| 看不到消息历史（REST） | NarraFork 无对应接口 | 只能靠 `nf_search` 或 WS 订阅 |
| `nf_subagents` 常返回 0 | `Agent` 工具同步内联执行，不落独立会话行 | 需用 `nf_search` 确认子代理结果 |
| 长任务不能用 `nf_say` | 内部同步等回复，超过 MCP 请求超时 | 长任务用 `nf_send` + `nf_state` |
| 无 `Content-Length` 兼容 | 官方 SDK 只认换行分隔 | 老客户端无法连接 |
| 包体积约 1.6 MB | 内联 SDK + zod | npx 首屏稍慢 |
| 写开关粒度粗 | 全局布尔值 | 无法只开放部分写能力 |

---

## 10. 修改代码前的检查清单

- 改 `tools.ts` 的参数声明 → 跑 `pnpm run smoke`（会校验 schema 形态）
- 改协议层 → 手工发一条 `initialize` + `tools/list` 验证
- 改 `api.ts` → 注意它是唯一出口，写开关与鉴权都在这
- 改 `skills/` 内容 → 需要重新 `pnpm run build`（正文在构建时内联）
- 改 `package.json` 的 `files` → 确认 `bin/` 仍在白名单内，否则发布出空包
- 准备发布 → 先 `pnpm pack` 解包实测，确认产物能独立运行
