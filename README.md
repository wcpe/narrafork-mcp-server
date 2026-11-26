# narrafork-mcp

连接本地 NarraFork 的 MCP 客户端。让任意支持 [Model Context Protocol](https://modelcontextprotocol.io) 的 AI 应用（Claude Code、Cursor、Codex、VS Code 等）管理你自己的 NarraFork 会话。

> **当前未发布到 npm。** 请从本仓库安装，见下方「安装」。

## 它解决什么问题

你正在别的地方写代码（比如 Cursor），手头有一堆 NarraFork 会话在跑。这个包让那些 AI 应用能直接操作它们：

- 列会话、读状态、看子代理
- 发任务、等跑完、取结果
- 打断、重试、切换模型、调权限模式
- 回答会话卡住时提出的问题
- 管理终端、git、浏览器会话、工作区布局
- **并行派活**：一次把多条任务分给多个会话同时跑（`nf_dispatch` / `nf_collect`）
- **看清环境**：读配置与可用模型、浏览文件系统、查用量花费、查知识库与定时任务（全部只读）

全部工具以 `nf_` 开头，用 `narrafork-mcp tools` 可随时列出当前版本的全部工具（当前 60 个）。

**分工是：** 本包提供「能力」，两个 skill 提供「怎么用」——`narrafork-orchestrator` 讲编排，`narrafork-mcp-cli` 讲部署与排障。一起安装效果最好。

### 只读与写操作的边界

读配置、浏览文件、查用量、查知识库、查定时任务都**只对外开放读**：

- `nf_fs` 不能写入、删除、改名——那等于把整台服务器的写权限交给外部 AI
- `nf_settings` / `nf_knowledge` 不能改配置与条目
- 需要改文件或写知识库时，让 NarraFork 的会话用它的工具做

`nf_schedule` 的启停与立即执行、以及所有会话写操作，受 `allowWrite` 总闸控制（默认关闭）。

## 两种运行形态

这是理解本项目的前提：它有两种形态，服务于两类完全不同的客户端。

```text
本地客户端（Claude Code / Cursor / Codex / VS Code）
        │  stdio：客户端 fork 子进程，换行分隔 JSON-RPC
        ▼
   narrafork-mcp serve  ──────┐
                              │
云上客户端（ChatGPT / Devin）  │  HTTP + WS
        │  HTTPS               │
        ▼                     ▼
   隧道（cloudflared/ngrok）   NarraFork 127.0.0.1:3000
        │
   narrafork-mcp serve --http ┘
```

| | stdio | HTTP |
|---|---|---|
| 命令 | `narrafork-mcp serve` | `narrafork-mcp serve --http` |
| 适用 | 能 fork 子进程的本地应用 | 云上 web 应用 |
| 鉴权 | 靠进程边界 | **必须**配访问密钥 |
| 工具数 | 60 | 58（`nf_login` / `nf_mfa_verify` 被禁用） |

## 安装

因为包尚未发布到 npm，从本仓库安装：

```bash
git clone <本仓库>
cd narrafork-mcp-server
pnpm install
pnpm run build

# 全局安装指向本仓库（便于后续更新）
npm link
```

或者直接跑构建产物，不 link：

```bash
node bin/narrafork-mcp.mjs --help
```

## 登录

这是唯一的登录入口。MCP 客户端不需要配置账号密码。

```bash
narrafork-mcp login
```

会提示输入服务地址、用户名和密码。密码输入时不回显，开启了两步验证的账号会接着提示输入验证码。登录成功后令牌保存在本机配置目录，其它命令自动复用。

**令牌失效时不用重启 MCP 客户端**，重新运行 `narrafork-mcp login` 即可。

## 接到你的 AI 应用

```bash
narrafork-mcp install claude          # Claude Code
narrafork-mcp install cursor          # Cursor
narrafork-mcp install codex           # Codex
narrafork-mcp install vscode          # VS Code
```

默认只装 skill（不碰你已有的 MCP 配置）。要同时写入 MCP 配置：

```bash
narrafork-mcp install cursor --mcp
```

写入前会先备份原配置为 `.bak-<时间戳>`。如果原配置文件不是合法 JSON，命令会中止而不是覆盖。

### 会装哪两个 skill

| skill | 解决的问题 |
|---|---|
| `narrafork-orchestrator` | 怎么用 `nf_*` 工具派活、盯状态、验收结果 |
| `narrafork-mcp-cli` | 怎么部署、配置、排障（本文讲的那套机制） |

两者职责不同、缺一不可：只装前者时，agent 会用工具但不知道 HTTP 模式怎么开、令牌为什么过期。

### 关于启动方式

`install` 默认在配置里写本地命令：

```json
{ "command": "narrafork-mcp", "args": ["serve"] }
```

这要求你已经全局安装或 `npm link` 过。换到未安装的机器、且包已发布到 npm 时，改用：

```bash
narrafork-mcp install cursor --npx
```

生成的是 `npx -y narrafork-mcp@latest serve`。

> 注意：`@latest` 会强制查询 npm registry。包未发布时它直接返回 404，即使本地已 link 也不会生效。

## 接到云上客户端（ChatGPT / Devin）

ChatGPT、Devin 这类跑在别人云上的应用拿不到你的 `127.0.0.1`，也没法 fork 子进程。它们只能连一个**公网可达的 HTTPS 端点**，所以要用 HTTP 模式。

### 1. 生成访问密钥

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

### 2. 启动服务

```bash
narrafork-mcp serve --http --port 8787 --api-key <上面生成的密钥>
```

启动后打印：

```text
MCP Streamable HTTP 已启动
  监听      127.0.0.1:8787
  端点      http://127.0.0.1:8787/mcp
  健康检查  http://127.0.0.1:8787/healthz
  工具      已注册（数量见启动日志）
```

### 3. 挂隧道暴露出去

HTTP 模式要求 HTTPS，最省事的办法是隧道：

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

它会给你一个 `https://xxx.trycloudflare.com` 地址。客户端填 `https://xxx.trycloudflare.com/mcp`，请求头带 `Authorization: Bearer <密钥>`。

> 免登录的临时隧道每次重启换一个新地址，而客户端是手填 URL 的，重启一次就得回去改一次。要固定地址需要用 named tunnel（需域名托管在 Cloudflare）。

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port` | `8787` | 监听端口 |
| `--host` | `127.0.0.1` | 监听地址；有隧道时保持默认即可 |
| `--path` | `/mcp` | MCP 端点路径 |
| `--api-key` | **必填** | 可重复传多个；也可用 `NARRAFORK_HTTP_API_KEY`（逗号分隔） |
| `--disable-tools` | 无 | 额外禁用工具，可重复 |
| `--cors` | 无 | 允许的来源，可重复；`*` 表示全部 |
| `--max-body` | 4 MB | 请求体上限 |
| `--json-response` | 否 | 用 JSON 替代 SSE 返回，便于简单客户端 |

### 为什么必须配密钥

这个服务能通过 NarraFork 触发代码执行（`nf_git` 的写操作、会话本身的工具调用）。无鉴权暴露到公网，等于把你的机器交出去。

因此**没有密钥时服务拒绝启动**，密钥短于 16 字符同样拒绝。这不是可关闭的保护。

> 注：`nf_terminal`（终端命令入口）已从工具集移除，不对外开放。

### 远程模式的三个自动行为

1. **`nf_login` / `nf_mfa_verify` 被禁用**
   HTTP 是多客户端共享一个进程，让任何客户端在线登录等于允许它把服务端令牌覆盖成自己账号的。令牌应在部署时预置：

   ```bash
   NARRAFORK_TOKEN=nfs_xxx narrafork-mcp serve --http --api-key <密钥>
   ```

2. **`instructions` 提示改用轮询**
   `nf_wait_idle` / `nf_watch` 同步等长任务，经隧道容易被中间层超时切断，因此提示模型改用 `nf_status` / `nf_messages` 轮询。

3. **`/healthz` 免鉴权**
   隧道存活探测通常不带令牌。MCP 端点本身始终需要密钥。

### 只想给只读能力

```bash
narrafork-mcp serve --http --api-key <密钥> \
  --disable-tools nf_git
```

配合 `allowWrite=false`（默认值），远程方就只能读。

## 常用命令

```bash
narrafork-mcp status            # 检查连通性、登录状态与令牌剩余寿命
narrafork-mcp renew             # 临近 30 天上限时重新登录
narrafork-mcp config            # 显示配置位置与当前设置
narrafork-mcp set baseUrl http://127.0.0.1:3000
narrafork-mcp set allowWrite true      # 允许写操作（默认只读）
narrafork-mcp tools             # 列出全部工具
narrafork-mcp logout            # 清除本地令牌并吊销服务端会话
```

每个命令都有详细帮助，两种写法等价：

```bash
narrafork-mcp help serve
narrafork-mcp serve --help
```

帮助里会解释设计的**原因**，而不只是罗列参数。例如 `serve` 的说明会讲清为什么没有密钥时拒绝启动、远程模式为什么禁用登录工具。

## 令牌生命周期

会话令牌在使用中会**自动续期**：剩余不足 3 天时，任意一次请求都会把它往后推，日常不需要重新登录。

但从**首次登录起算满 30 天**必须重新认证一次，这是服务端的硬性上限。

`status` 会显示距上限还剩多少天；`renew` 检查后会在到期前提醒并就地重新登录。MCP 服务启动时也会把这条信息告诉 AI 客户端，避免长任务跑到一半突然全部失败。

> 密码不会被保存。服务端不接受刷新令牌，所以「自动续期」实现为主动提醒 + 交互式重新登录，而不是把密码留在磁盘上。

## 处理卡在提问上的会话

会话调用 `AskUserQuestion` 时会停下来等人回答。不传 `id` 调用 `nf_questions` 可跨全部会话查出这些阻塞项：

```
nf_questions                        → 列出所有需要人工处理的事项
nf_question  {questionId}           → 看题目和选项
nf_answer    {questionId, answers}  → 作答，会话继续
```

`questionId` 直接用返回的 `attentionId`（形如 `permission:xxx`）即可。

> `nf_questions` 走的是统一收件箱接口，同时覆盖阻塞式提问、权限确认和 outline 待办。只查 `questions` 表会漏掉阻塞式提问，表现为「界面在等，工具却说没有问题」。

## 写操作默认关闭

`allowWrite` 默认 `false`，此时只能读（列会话、读消息、看状态）。发消息、创建会话、打断、改模型、执行终端命令等全部被拒绝。

确认需要时再打开：

```bash
narrafork-mcp set allowWrite true
```

打开后，连接这个 MCP 的 AI 应用就能以你的身份做这些操作，包括在你配置的工作目录里执行命令和改文件。

## 配置位置

| 平台 | 路径 |
|---|---|
| Windows | `%USERPROFILE%\.narrafork-mcp\` |
| macOS / Linux | `~/.config/narrafork-mcp/` |

用 `NARRAFORK_CONFIG_DIR` 可以覆盖。从老版本（配置写在仓库目录里）升级时会自动迁移一次。

## 安全说明

- **权限等于你本人。** 这个包用你的会话令牌工作，能做的事和你在 NarraFork 网页里完全一样。只连接你自己运行的 NarraFork，不要把这个包和令牌给别人用。
- **「只能管自己的会话」由 NarraFork 保证**，不是本包实现的。服务端会把可见性过滤推进 SQL 查询。
- **密码只用于换取令牌。** 密码不会保存到磁盘，也不会进入配置文件或环境变量。要清掉登录状态用 `narrafork-mcp logout`。
- **令牌存在本机。** POSIX 系统上文件权限为 `0600`。
- **写开关粒度粗。** `allowWrite` 是全局布尔值，打开后所有写操作一起放行，无法只开放部分能力。
- **HTTP 模式另需访问密钥。** 没有密钥拒绝启动。但要注意这是**应用层鉴权**，不是沙箱：密钥泄露就等于失守。公网部署时至少用长随机密钥，并用 `--disable-tools` 摘掉不需要的危险工具。

## 开发

```bash
pnpm run build        # 打包成单文件 bin/narrafork-mcp.mjs
pnpm run smoke        # 冒烟测试（29 项，不依赖网络）
pnpm run smoke:http   # HTTP 模式冒烟测试（28 项，自带服务，随机端口）
pnpm run test         # 单元测试
pnpm run check        # typecheck + lint + test
pnpm run serve        # 直接从源码以 MCP stdio 运行
pnpm run cli -- --help   # 从源码跑 CLI
```

改动 `skills/` 下的内容后必须重新 `pnpm run build`——skill 正文在构建时被 inline 进产物。`smoke:http` 不需要真实 NarraFork，它把 baseUrl 指向不可达地址，验证的是协议层与鉴权，不是业务逻辑。

架构说明见 [ARCHITECTURE.md](ARCHITECTURE.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT
