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

> 例外：`nf_fs` 的写动作可以开启，但要单独的 `allowFsWrite` 开关（见下），且默认关闭。

### 环境探测与文件搜索

**先看有什么，再决定做什么。** `nf_help` 给出能力地图：

```bash
nf_help()                      # 全部工具分组 + 常见意图 → 该做什么
nf_help({topic:"nf_fs"})       # 单工具的完整参数 schema
nf_help({topic:"文件"})         # 只列这一组
```

输出约 1.9K 字符，是完整工具目录（52 个工具、约 30K 字符）的 6%。工具多到放不进上下文时，用它建立全局认识比逐个试探省时间。

外部客户端连上来时对这台机器一无所知，只能反复试探。`nf_sysinfo` 一次性给全：

```json
{
  "os":     { "platform": "linux", "arch": "x64", "release": "..." },
  "cpu":    { "cores": 16, "model": "..." },
  "memory": { "totalBytes": 84611162112, "freeBytes": 42483978240 },
  "disks":  [{ "path": "...", "totalBytes": ..., "freeBytes": ... }],
  "paths":  { "home": "...", "cwd": "...", "projectsRootGuess": "..." },
  "runtimes": [{ "name": "node", "found": true, "version": "v22.23.5" }, ...]
}
```

探测 node / pnpm / npm / java / gradle / maven / python3 / go / dotnet / git / docker / cloudflared，只跑固定的 `--version`，不执行任意命令。

`nf_fs` 另有两个搜索动作，本机实现，不依赖 NarraFork：

```bash
nf_fs {action:"grep", path:"/path/to/repo", pattern:"函数名", extensions:[".ts"], limit:50}
nf_fs {action:"glob", path:"/path/to/repo", pattern:"*.test.ts"}
```

grep 自动跳过 `node_modules` / `.git` / `dist` 等目录和二进制文件。

### 文件写：独立的 allowFsWrite

默认关闭。开启后 `nf_fs` 支持 `write` / `edit` / `delete` / `mkdir` / `rename`：

```bash
narrafork-mcp set allowFsWrite true
narrafork-mcp restart
```

**与 `allowWrite` 分开是有意的**：那个管 NarraFork 自己的数据（会话、消息、git），这个管磁盘上的文件。写文件受会话 `cwd` 界定，但那是边界不是沙箱——持有 HTTP 密钥的一方可以改源码与配置。

写动作需要传 `narratorId`：NarraFork 用该会话的 `cwd` 作为可写根，这是它自带的保护（还有拒绝密钥路径、拒绝符号链接逃逸、乐观锁、写前快照）。本包刻意转发到 `/api/fs/*` 而不是自己写盘，就是为了保留这些保护。

各动作对 NarraFork 版本有要求，不满足时会明确告知而不是抛裸 404：

| 动作 | 要求 |
|---|---|
| `write` / `edit` | 已实测可用 |
| `delete` / `mkdir` / `rename` | 需 NarraFork ≥ 0.9.16 |

### 命令执行与策略

独立的 `allowShell` 开关（默认关闭）：

```bash
narrafork-mcp set allowShell true
narrafork-mcp restart
```

**它与 `allowFsWrite` 分开是有意的**：文件写错可以回滚，`rm -rf` 不行。

执行入口是 `nf_shell` 的 `exec` / `bgStart` / `bgList` / `bgOutput` / `kill`。`exec` 默认走 `execFile` 直接跑、不经 shell——`; rm -rf /` 在非 shell 模式下只是个普通参数。需要管道时显式 `shell:true`。

**策略两层，第二层不可绕过**：

1. **内置硬拒绝** —— `rm` 全系、`dd`、`mkfs`、`fdisk`、`wipefs`、`chmod -R`、`chown -R`、`shutdown` / `reboot` / `poweroff`、`insmod` / `rmmod`、fork bomb 等。**任何配置都放不行**，因为它们执行一次就无法回滚，几乎不可能是善意调用方的本意。
2. **NarraFork 配置** —— 读 `~/.narrafork/settings.json` 的 `agent.commandBlacklist` / `commandWhitelist`，语义完全对齐：

```json
{
  "agent": {
    "commandBlacklist": [{ "pattern": "git push", "denyPrompt": "禁止推送" }],
    "commandWhitelist": [{ "pattern": "git *" }, { "pattern": "npm *" }]
  }
}
```

按空白分词、逐 token glob（`*` 匹配任意）、黑名单优先、白名单非空则要求全部命中。与 NarraFork 保持同一套匹配语义很重要——两处行为不一致会让调用方猜不透「为什么会话能跑而 MCP 不能」。

`sudo` / `env` / `nohup` 前缀会被剥掉，所以 `sudo rm -rf /` 仍命中内置规则。**不展开 `$VAR`**，因此 `rm -rf $HOME` 里的变量不会被替换成真实路径——判定偏保守，宁可误拒。

### 端口预览

会话起的 dev server 外部看不到。挂到 MCP 的 HTTP 入口下：

```bash
nf_ui {action:"previewExpose", port:5173, label:"vite"}
→ /<随机前缀>/   http://127.0.0.1:8787/<前缀>/
```

- 只有显式 expose 过的端口可访问；前缀随机、带 TTL（默认 2 小时）
- 只转发到 `127.0.0.1`，不接受目标主机参数，无法被诱导探测内网
- **预览通道同样需要 Bearer 令牌**——它能访问本机服务，不能因路径不同就跳过鉴权
- 挂隧道时把 `localUrl` 的主机换成你的公网域名

### GUI 桌面

```bash
nf_ui {action:"guiStart"}          # 起独立 Xvfb（默认 :99）
nf_ui {action:"guiScreenshot"}     # 截图
nf_ui {action:"guiClick", x:100, y:100}
nf_ui {action:"guiType", text:"hello"}
nf_ui {action:"guiOpen", target:"https://example.com"}
```

需要 `Xvfb` / `xdotool` / `imagemagick`（Debian：`sudo apt install xvfb xdotool imagemagick`）。缺依赖时会直接给出这条命令，不会静默失败。

**用独立显示（`:99`）而不接管机器上已有的 `:1`**：接管会让我们与用户的桌面互相干扰。`guiOpen` 只放行 http/https——`file://` 能读本机任意文件，等于绕过所有路径校验。

GUI 与命令执行共用 `allowShell`：两者都能直接改变机器状态。

### 附件

```bash
nf_ui {action:"attachSave", name:"note.txt", content:"..."}
nf_ui {action:"attachList"}
nf_ui {action:"attachGet", id:"..."}     # 返回 base64
```

存在配置目录的 `attachments/`，不散落在用户路径里。`attachAdopt` 可登记本机已有文件，走与 `nf_files` 同一套主目录边界检查。

### 危险反思强制显式选择
NarraFork 的会话有个 `dangerReflectionOverride` 字段，控制 `reset` / `push` / 删除这类不可逆操作执行前是否强制模型先反思。服务端接受六种值：

```
inherit | on | off | light | standard | strict
```

其中 `inherit` 和 `off` 是逃生口，本包在工具层一律拒绝：

- **`inherit`** —— 跟随全局。看着无害，但全局一改，会话的防护就静默消失，而调用方以为自己设过、不会再管。
- **`off`** —— 彻底关闭危险反思，等于允许不经思考就执行不可逆操作。

`nf_reflection` 只接受 `light` / `standard` / `strict`，且必填。`nf_create` 与 `nf_dispatch` 新建会话时自动补 `light`，不会留成 `inherit`。

拦截在 [src/api.ts](src/api.ts) 的唯一出口 `call()` 里实现——所有写操作都经过那里，一处拦截覆盖全部调用点，且**在请求发出之前**生效。

> ⚠ **这是应用层约定，不是安全边界。** NarraFork 服务端仍然接受 `inherit` 与 `off`，任何绕过本包直连 REST 的客户端都不受此约束。要真正锁死必须在 NarraFork 的 `parseDangerReflectionOverride` 里改。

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

### 1. 关于访问密钥

`narrafork-mcp start` 首次运行时会自动生成一个密钥并保存到 `~/.narrafork-mcp/http-key.txt`（权限 0600），不需要你手工准备。用 `narrafork-mcp key` 可以把它打印出来填进客户端。

想自己指定一个也行：

```bash
narrafork-mcp set httpApiKey <你自己的密钥>   # 至少 16 字符
```

或者直接生成一段随机串再交给 `set`：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

密钥不会出现在命令行参数里，也不会通过环境变量传给服务进程——前者能被 `ps` 看到，后者能被 `/proc/<pid>/environ` 读到。服务自己从那个 0600 文件读。

### 2. 启动服务

配一次，以后只用 `start`：

```bash
narrafork-mcp set httpPort 8787    # 端口、监听地址、路径都可在这一步定好
narrafork-mcp start
```

`start` 会做三件事：缺密钥就自动生成一个存进 `~/.narrafork-mcp/http-key.txt`（权限 0600）、把服务拉到后台、**等健康检查真的通过**才报成功。失败时直接把日志末尾打出来，不会出现"报成功但其实没起来"。

```text
已生成访问密钥并保存到 /home/you/.narrafork-mcp/http-key.txt
HTTP 服务已启动
  端点      http://127.0.0.1:8787/mcp
  健康检查  http://127.0.0.1:8787/healthz
  进程      2924196
  访问密钥  vwbR0U…u6nU（共 43 字符）
  写操作    已禁用（只读）
  日志      /home/you/.narrafork-mcp/http.log
```

配套命令：

| 命令 | 作用 |
|---|---|
| `narrafork-mcp start` | 后台启动；已在跑则直接返回（幂等） |
| `narrafork-mcp stop` | 停止（SIGTERM，10 秒不退才 SIGKILL） |
| `narrafork-mcp restart` | 改配置、轮换密钥后用它生效 |
| `narrafork-mcp status` | 同时报告登录状态与 HTTP 服务状态 |
| `narrafork-mcp key` | 打印密钥；`key --rotate` 轮换 |

也能只在前台跑（调试时方便看输出）：

```bash
narrafork-mcp serve --http --port 8787 --api-key <密钥>
```

前台模式不写 pidfile，因此不受 `stop` 管理，用 Ctrl+C 结束。如果端口上有服务在响应但找不到 pidfile，`stop` 不会去猜该杀谁，而是提示你回原终端处理。

> **不做开机自启。** `start` 起的是一个 detached 进程，机器重启后不会自动拉起，需要再执行一次 `start`；进程崩溃同理。需要自启可自行加进登录脚本，或改用 systemd 用户单元。

### 3. 挂隧道暴露出去

HTTP 模式要求 HTTPS，最省事的办法是隧道：

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

它会给你一个 `https://xxx.trycloudflare.com` 地址。客户端填 `https://xxx.trycloudflare.com/mcp`，请求头带 `Authorization: Bearer <密钥>`。

> 免登录的临时隧道每次重启换一个新地址，而客户端是手填 URL 的，重启一次就得回去改一次。要固定地址需要用 named tunnel（需域名托管在 Cloudflare）。

### 参数

常驻模式用 `set` 配置（写进 `config.json`），前台模式用下面的命令行参数覆盖。

| 参数 | 配置键 | 默认 | 说明 |
|---|---|---|---|
| `--port` | `httpPort` | `8787` | 监听端口 |
| `--host` | `httpHost` | `127.0.0.1` | 监听地址；有隧道时保持默认即可 |
| `--path` | `httpPath` | `/mcp` | MCP 端点路径 |
| `--api-key` | `httpApiKey` | 密钥文件 | 可重复传多个；也可用 `NARRAFORK_HTTP_API_KEY`（逗号分隔） |
| `--disable-tools` | — | 无 | 额外禁用工具，可重复 |
| `--cors` | — | 无 | 允许的来源，可重复；`*` 表示全部 |
| `--max-body` | — | 4 MB | 请求体上限 |
| `--json-response` | — | 否 | 用 JSON 替代 SSE 返回，便于简单客户端 |

命令行参数的优先级高于配置文件，所以前台调试时可以临时改端口而不动配置。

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
narrafork-mcp status            # 登录状态 + 令牌寿命 + HTTP 服务状态
narrafork-mcp renew             # 临近 30 天上限时重新登录
narrafork-mcp config            # 显示配置位置与当前设置
narrafork-mcp set baseUrl http://127.0.0.1:3000
narrafork-mcp set allowWrite true      # 允许写操作（默认只读）
narrafork-mcp tools             # 列出全部工具
narrafork-mcp logout            # 清除本地令牌并吊销服务端会话
```

管理常驻 HTTP 服务：

```bash
narrafork-mcp start             # 后台启动（首次自动生成密钥）
narrafork-mcp stop              # 停止
narrafork-mcp restart           # 配置或密钥变更后生效
narrafork-mcp key               # 打印访问密钥；--rotate 轮换
narrafork-mcp set httpPort 8787 # 也有 httpHost / httpPath / httpApiKey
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
| macOS / Linux | `~/.narrafork-mcp/` |

用 `NARRAFORK_CONFIG_DIR` 可以覆盖。从老版本（配置写在仓库目录里）升级时会自动迁移一次。

目录里的文件：

| 文件 | 内容 | 权限 |
|---|---|---|
| `config.json` | baseUrl、allowWrite、httpPort 等普通配置 | 默认 |
| `token.txt` | 登录令牌 | `0600` |
| `http-key.txt` | HTTP 访问密钥 | `0600` |
| `http.pid` | 常驻服务的 pid，仅运行时存在 | 默认 |
| `http.log` | 常驻服务的 stdout/stderr | 默认 |
| `.env.local` | 可选的环境变量覆盖 | 默认 |

密钥单独放一个文件而不是塞进 `config.json`：后者是普通配置文件，容易被复制、备份或贴进 issue，单独文件才能收紧到 `0600`。

## 安全说明

- **权限等于你本人。** 这个包用你的会话令牌工作，能做的事和你在 NarraFork 网页里完全一样。只连接你自己运行的 NarraFork，不要把这个包和令牌给别人用。
- **「只能管自己的会话」由 NarraFork 保证**，不是本包实现的。服务端会把可见性过滤推进 SQL 查询。
- **密码只用于换取令牌。** 密码不会保存到磁盘，也不会进入配置文件或环境变量。要清掉登录状态用 `narrafork-mcp logout`。
- **令牌存在本机。** POSIX 系统上文件权限为 `0600`。
- **写开关粒度粗。** `allowWrite` 是全局布尔值，打开后所有写操作一起放行，无法只开放部分能力。
- **HTTP 模式另需访问密钥。** 没有密钥拒绝启动。但要注意这是**应用层鉴权**，不是沙箱：密钥泄露就等于失守。公网部署时至少用长随机密钥，并用 `--disable-tools` 摘掉不需要的危险工具。
- **密钥不经命令行传递。** `start` 拉起后台服务时既不把密钥放进 argv（`ps` 可见），也不放进环境变量（`/proc/<pid>/environ` 可读），而是让服务自己读 0600 文件。
- **配置目录应属当前用户。** 常驻服务靠 `http.pid` 判断该停哪个进程。如果配置目录被多用户共享，`stop` 有误杀他人进程的风险。

## 开发

```bash
pnpm run build        # 打包成单文件 bin/narrafork-mcp.mjs
pnpm run smoke        # 冒烟测试（29 项，不依赖网络）
pnpm run smoke:http   # HTTP 模式冒烟测试（30 项，自带服务，随机端口）
pnpm run test         # 单元测试（163 项）
pnpm run check        # typecheck + lint:strict + test（提交前应通过）
pnpm run lint         # 格式与风格检查（警告也算失败）
pnpm run lint:fix     # 自动修复可修的部分
pnpm run serve        # 直接从源码以 MCP stdio 运行
pnpm run cli -- --help   # 从源码跑 CLI
```

### 格式与风格是强制的

`pnpm run lint` 用 `--error-on-warnings`：**0 error 且 0 warning** 才算通过。这不是洁癖——仓库里曾出现过 `biome.json` 的 schema 版本与实际 CLI 不匹配，biome 检查 0 个文件后返回 0，让"lint 通过"长期是假的。

三层门禁：

| 入口 | 检查范围 |
|---|---|
| `pnpm run lint:strict` | 全项目代码文件 |
| `.githooks/pre-commit` | **只查暂存文件**，不因无关的未完成改动阻塞 |
| `pnpm run check` | 类型 + 风格 + 全部测试 |

新克隆后启用钩子：

```bash
pnpm run hooks:install
```

钩子只检查暂存内容是有意的：检查整个工作区会因无关文件而不通过，逼人用 `--no-verify` 绕过，门禁就废了。

改动 `skills/` 下的内容后必须重新 `pnpm run build`——skill 正文在构建时被 inline 进产物。`smoke:http` 不需要真实 NarraFork，它把 baseUrl 指向不可达地址，验证的是协议层与鉴权，不是业务逻辑。

架构说明见 [ARCHITECTURE.md](ARCHITECTURE.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT
