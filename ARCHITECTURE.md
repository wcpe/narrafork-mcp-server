# 架构说明

本文描述 `narrafork-mcp` 的整体结构、数据流和关键设计决策。面向要修改代码或排查问题的人。

- 版本：0.2.0
- 运行时：Node.js >= 22.5
- 分发形态：单个可执行 ESM 文件，零运行时依赖

---

## 1. 它在整个系统里的位置

NarraFork 是一个本地运行的 AI 会话服务（Bun + Hono + SQLite）。这个包不是 NarraFork 的一部分，而是一个**外部进程**：它站在 AI 应用和 NarraFork 之间，把 NarraFork 的 HTTP/WS 接口翻译成 MCP 工具。

```text
┌──────────────────────┐              ┌──────────────────────┐
│  AI 应用（本地）      │              │  AI 应用（云上）      │
│  Cursor / Claude Code │              │  ChatGPT / Devin     │
└──────────┬───────────┘              └──────────┬───────────┘
           │  MCP 协议（stdio）                    │  HTTPS
           │  由客户端按配置拉起本进程              │  Streamable HTTP
           │                                      ▼
           │                          ┌──────────────────────┐
           │                          │ 隧道 cloudflared/ngrok│
           │                          └──────────┬───────────┘
           ▼                                     │
┌──────────────────────────────────────────────┐ │
│  narrafork-mcp（本包，独立进程）               │ │
│                                              │ │
│  cli.ts ──► server.ts（stdio）  ◄────────────┘ │
│         └─► http.ts（HTTP 模式）                │
│                     │                        │
│                     ▼                        │
│              mcp.ts（建 McpServer，多实例）    │
│                     │                        │
│                tools/（59 个工具，8 模块）      │
│                     │                        │
│              api.ts │ ws.ts                  │
│            （HTTP） │ （WS）                  │
└──────────────────────┼───────────────────────┘
           │           │
           │ Bearer    │ ?token=xxx
           ▼           ▼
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
├── cli.ts      1147 行  命令行入口：登录、状态、安装、子命令帮助、serve 分发
├── server.ts     43 行  stdio 模式入口（薄壳，只接 transport）
├── http.ts      313 行  Streamable HTTP 模式：鉴权、会话、CORS、健康检查
├── mcp.ts       132 行  McpServer 工厂：注册工具、生成 instructions
├── api.ts       108 行  统一 HTTP 出口（鉴权 / 写开关 / 错误归一）
├── ws.ts        216 行  WebSocket 订阅与事件收集
├── auth.ts      161 行  登录与两步验证
├── config.ts    578 行  配置加载、迁移、令牌寿命
├── tty.ts       103 行  终端交互（隐藏密码输入）
├── smoke.ts     157 行  冒烟测试（不需要网络）
├── smoke-http.ts 278 行 HTTP 模式冒烟测试（28 项断言，自带服务）
└── tools/              59 个工具，按领域分模块
    ├── index.ts        87 行  聚合 defs、依次分派 handle
    ├── types.ts       134 行  ToolDef/ToolResult、S() 与参数辅助
    ├── shared.ts      120 行  跨模块共用：会话行、终态集合、事件压缩、等待循环
    ├── session.ts     193 行  会话 CRUD 与生命周期控制（8 个）
    ├── message.ts     190 行  发消息、订阅、取结果（5 个）
    ├── agent.ts       417 行  子代理、状态、问答、fork（11 个）
    ├── workspace.ts   322 行  工作区与侧边栏文件夹（12 个）
    ├── repo.ts        242 行  git、浏览器、outline、会话内搜索（4 个）
    ├── env.ts         448 行  连通性、模型、上下文、settings/fs/usage 等（15 个）
    ├── catalog.ts     158 行  知识库、定时任务（2 个）
    └── dispatch.ts    268 行  批量编排（2 个，含进程内状态）

scripts/build.mjs        esbuild 打包，注入两个 skill 正文
skills/narrafork-orchestrator/SKILL.md   编排指导（怎么用 nf_* 干活）
skills/narrafork-mcp-cli/SKILL.md        部署与排障指导（怎么配、怎么查）
```

### 为什么 tools 拆成目录而不是单个文件

`tools.ts` 曾经是 2440 行的单文件，其中 `callTool` 是一个 59 个 case、约 1600 行的巨型 switch。改任何一个工具都要在两千多行里逐行定位，成本随工具数线性上升。现在最大的模块文件是 448 行。

**只拆文件，不拆 npm 包。** 拆包会破坏单文件分发这个核心优势（`npx` 一拉就跑、不依赖 node_modules），而 MCP server 的用户不需要「只装一半工具」——工具开关已由 `--disable-tools` 提供，拆包只会增加多包版本协调的发布复杂度。

### 模块的分派方式

每个模块导出两样东西：

```ts
export const defs: ToolDef[]                        // 该模块的工具定义
export const handle: ToolHandler                    // 返回 null 表示「不是我的工具」
```

`index.ts` 按顺序询问各模块，谁认领谁处理。这样新增工具不必维护中央映射表，也就不存在「表里漏一行导致工具静默失效」的可能。

`handle` 内沿用拆分前的写法（直接引用 `cfg`），在 handler 开头解构一次 `ctx`，避免逐个改调用点。

### 三层职责

| 文件 | 负责 |
|---|---|
| `index.ts` | 聚合全部 `defs`；分派；**统一 try/catch 归一**（ApiError → `[CODE] message`，其它异常取 message） |
| `<module>.ts` | 只处理自己那几个工具，参数取值与路径构造 |
| `shared.ts` / `types.ts` | 公共实现与类型；不含任何具体工具 |

**`index.ts` 那层 try/catch 不能省。** 少了它，缺必填参数的调用会从「返回 `isError` 结果」退化成「抛异常」——拆分时确实漏过一次，被测试当场拦住。

### 为什么 mcp.ts 是独立的一层

`McpServer` 一个实例只能绑定一个 transport。stdio 模式下全进程只要一个，但 HTTP 模式下每个会话各自需要一个——共用会串消息。

因此「建 server + 注册工具 + 生成 instructions」被抽成 `createMcpServer()` 工厂，`server.ts` 和 `http.ts` 都从这里取。这是 HTTP 改造引入的唯一结构性变化。

### 职责边界

| 模块 | 负责 | 不负责 |
|---|---|---|
| `cli.ts` | 人与本地凭证、安装 skill、子命令帮助 | 不谈 MCP 协议 |
| `server.ts` | stdio 模式装配 | 不含业务逻辑 |
| `http.ts` | HTTP 鉴权、会话管理、传输细节 | 不知道有哪些工具 |
| `mcp.ts` | 建 server、注册工具、instructions | 不含业务逻辑 |
| `tools/index.ts` | 聚合定义、分派调用、异常归一 | 不实现具体工具 |
| `tools/<module>.ts` | 自己那几个工具的参数与行为 | 不碰协议、不管鉴权、不管异常归一 |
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
tools/index.ts callTool()  按 name 询问各模块
  │  ├─ 无人认领 → 报未知工具
  │  └─ 交接给 tools/<module>.ts 的 handle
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
返回 JSON → 模块组装 → index.ts 归一异常 → server.ts 回包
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
createMcpServer()（mcp.ts）
  └─ McpServer
       ├─ 分帧、协议版本协商、生命周期、错误码、JSON-RPC 校验
       ├─ 工具 schema 由 Zod 自动生成 JSON Schema
       │
       ├─► StdioServerTransport       （server.ts）
       └─► StreamableHTTPServerTransport（http.ts，每会话一个）
```

两种 transport 的生命周期不同，这是 HTTP 模式最需要注意的地方：

| | stdio | Streamable HTTP |
|---|---|---|
| transport 数量 | 1 个，进程期常驻 | 每会话 1 个，动态增删 |
| 会话标识 | 不需要（进程即会话） | `mcp-session-id` 头 |
| 断线 | 进程退出 | 需空闲超时回收 |

### 4.1 HTTP 模式的请求分发

```text
POST /mcp
  │
  ├─ 无 Authorization ──────────────► 401（在进入协议层之前拦下）
  ├─ 有 mcp-session-id
  │    ├─ 会话存在 ──────────────────► 复用该会话的 transport
  │    └─ 会话不存在 ────────────────► 404（要求重新 initialize）
  └─ 无 mcp-session-id
       ├─ 非 POST ────────────────────► 400
       └─ POST ───────────────────────► 新建会话 + McpServer
```

`session id` 由 SDK 在 `initialize` 响应时才生成，所以会话登记放在 `onsessioninitialized` 回调里。若 `initialize` 失败（协议版本不匹配等），立即回收该会话，不留垃圾。

### 4.2 鉴权为什么不能省

`http.ts` 强制要求 Bearer 令牌，没有「无鉴权」模式。原因不是洁癖：

工具集能通过 NarraFork 触发代码执行（`nf_git` 的写操作、会话自身的工具调用）。一旦无鉴权挂到公网，任何知道 URL 的人都能在你的机器上动手。所以：

- 无密钥时 CLI 拒绝启动
- 密钥短于 16 字符拒绝
- 令牌比较用 `timingSafeEqual`，避免用响应时间缩小搜索空间
- 唯一免鉴权的路径是 `/healthz`（隧道存活探测通常不带令牌）

> 这是**应用层鉴权，不是沙箱**。密钥泄露就等于失守，所以还需要配合 `allowWrite=false` 与 `--disable-tools`。

### 4.3 工具参数的写法

`tools/types.ts` 里的 `S()` 辅助函数接收一份简短的 JSON Schema 描述，产出 Zod 对象：

```ts
inputSchema: S(
  { id: { type: "string" }, message: { type: "string" } },
  ["id", "message"],        // 必填项
)
```

这样 60 个工具的参数声明保持紧凑，同时满足 SDK 对 Zod 的要求。支持的关键字刻意只有 `type` / `items` / `description` / `default`——出现其他关键字会抛错而不是静默忽略，避免「模型看得到字段、调用时被丢掉」这类难查的不一致。

### 曾经的取舍

早期版本手写了 139 行 JSON-RPC 分帧代码，额外支持 `Content-Length` 头的旧式分帧。迁移到官方 SDK 后：

- ✅ 协议版本跟进由 SDK 负责，不再自己追规范
- ❌ 失去 `Content-Length` 兼容（SDK 只认换行分隔）

MCP 现行规范就是换行分隔，`Content-Length` 是早期实验写法，因此这个损失可以接受。

---

## 5. 分发与构建

### 5.1 单文件产物

```text
src/*.ts  +  node_modules（SDK + zod）  ──esbuild──►  bin/narrafork-mcp.mjs  ≈1.7 MB
                                                                 │
                                    skills/*/SKILL.md ──define──┘（正文内联为字符串）
```

`package.json` 的 `files` 只含 `bin/` 和 `README.md`。安装后的包**没有 node_modules**，SDK 和 zod 已被 inline，所以 `npx` 拉起来即可运行。

skill 正文通过 esbuild 的 `define` 注入，因为 npm 包里不含 `skills/` 目录。直接跑源码时该常量不存在，代码会退回读仓库里的 `skills/`。

**每个 skill 一个独立常量**（`__BUNDLED_SKILL_ORCHESTRATOR__` / `__BUNDLED_SKILL_CLI__`），而不是一个 map。map 的键名要拼字符串，改错拼写只在运行时才炸；独立常量让构建侧和读取侧靠同一个字符串常量名对应，改名会立刻对不上。构建时缺任何一个 skill 文件都直接失败，不会产出一个 `install` 会报错的包。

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
| 覆盖面 | 全部 nf_* 工具 | 12 个端点 |

**为什么现在这样：** External API v1 尚未覆盖编排所需的关键能力（如 `set_model`、`fork`、`subagents`、`questions`、`status`、`wait`），且明确拒绝会话令牌。因此本包使用内部接口。

**迁移方向：** 等 External API v1 补齐覆盖面后，本包应迁移过去。那样权限可以从「等于整个人」降级到「等于一个受限 grant」，也才谈得上分享给别人使用。

### 已知的接口依赖风险

`tools/<module>.ts` 里共 70 处硬编码的 REST 路径，`ws.ts` 里另有独立的 URL、事件类型名和字段假设。NarraFork 内部接口一旦变更，这些会同时失效。这是当前架构最大的脆弱点，也是应当迁移到版本化 API 的根本原因。

---

## 8. skill 与 MCP 的分工

两者都随包分发，但作用不同：

| | MCP 工具 | skill |
|---|---|---|
| 是什么 | 可执行能力 | 行为指导（Markdown） |
| 谁读 | MCP 协议层 | AI 应用的上下文 |
| 解决什么 | 「能做什么」 | 「该怎么用、别踩哪些坑」 |

MCP 工具只声明「有什么」，不解释编排策略。真正的编排知识（不要阻塞等待、用 `nf_state` 批量查、`waiting` 时先答问题）写在 `skills/narrafork-orchestrator/SKILL.md` 里，由 `narrafork-mcp install` 装进各客户端的 skills 目录。

### 两个 skill 的分工

| skill | 装给谁 | 讲什么 |
|---|---|---|
| `narrafork-orchestrator` | 用 `nf_*` 干活的 agent | 编排策略：派活、盯状态、验收、处理「等待中」 |
| `narrafork-mcp-cli` | 管这台机器的 agent | 部署与排障：登录、配置、HTTP 模式、令牌寿命、安全边界 |

两者缺一不可。只装编排 skill 时，agent 会用工具但不知道 HTTP 模式怎么开、令牌过期该怎么办、`nf_login` 为什么在远程模式消失了——它只能靠猜。

`narrafork-mcp-cli` 还额外承担一件事：**把 CLI 的设计理由写进 agent 上下文**。例如「为什么没有密钥时拒绝启动」这类信息，放在帮助文本里用户不会看，但 agent 排障时需要它来判断该不该绕过。

**这个分工意味着：** 工具是薄壳，skill 才是产品。改工具时要同步考虑 skill 是否过时。

---

## 9. 已知限制

| 限制 | 原因 | 影响 |
|---|---|---|
| 看不到消息历史（REST） | NarraFork 无对应接口 | 只能靠 `nf_search` 或 WS 订阅 |
| `nf_subagents` 常返回 0 | `Agent` 工具同步内联执行，不落独立会话行 | 需用 `nf_search` 确认子代理结果 |
| 长任务不能用 `nf_say` | 内部同步等回复，超过 MCP 请求超时 | 长任务用 `nf_send` + `nf_state` |
| 无 `Content-Length` 兼容 | 官方 SDK 只认换行分隔 | 老客户端无法连接 |
| 包体积约 1.7 MB | 内联 SDK + zod | npx 首屏稍慢 |
| 写开关粒度粗 | 全局布尔值 | 无法只开放部分写能力 |
| **HTTP 模式下远程方共享服务端身份** | 令牌是进程级的，不按客户端区分 | 所有客户端看到同一批会话、同一份权限 |
| **长任务工具在隧道下易被切断** | 中间层有请求超时 | `nf_wait_idle` / `nf_watch` 改用轮询 |
| **会话状态在内存，重启即失** | 未接外部 session store | 服务重启后客户端必须重新 initialize |
| **HTTP 鉴权是应用层，非沙箱** | 只校验 Bearer 令牌 | 密钥泄露即失守，需配合工具白名单 |

> 前六项是 stdio 时代就存在的，后四项是 HTTP 模式引入的。**HTTP 模式下最需要注意的是身份共享**：它不区分「谁连上来」，只看进程手里那份令牌。要支持真正的多用户，需要等服务端 OAuth scope（见第 7 节）。

---

## 10. 修改代码前的检查清单

- 新增工具 → 在对应模块加 `defs` 与 `case`，两边必须成对；跑 `pnpm run test` 会验证每个声明工具都能被认领
- 改 `tools/<module>.ts` 的参数声明 → 跑 `pnpm run smoke`（会校验 schema 形态）
- 改协议层 → 跑 `pnpm run smoke:http`（自带服务，验证握手与鉴权）
- 改 `api.ts` → 注意它是唯一出口，写开关与鉴权都在这
- 改 `http.ts` 的鉴权逻辑 → **必须**重跑 `smoke:http`，其中 5 项专测鉴权拦截
- 改 `mcp.ts` 的工具注册 → 注意远程模式会额外过滤 `REMOTE_DISABLED_TOOLS`
- 改 `skills/` 内容 → 需要重新 `pnpm run build`（正文在构建时内联）
- 新增 skill → 同时改 `src/cli.ts` 的 `SKILL_NAMES` 和 `scripts/build.mjs` 的 `SKILLS`，两处必须一致
- 改 `package.json` 的 `files` → 确认 `bin/` 仍在白名单内，否则发布出空包
- 准备发布 → 先 `pnpm pack` 解包实测，确认产物能独立运行
