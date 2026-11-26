---
name: narrafork-mcp-cli
description: 用 narrafork-mcp 命令行部署、配置与排障 MCP 接入层。当用户要求安装 MCP 到客户端、登录 NarraFork、把 MCP 以 HTTP 方式暴露给 ChatGPT/Devin 等云上客户端、排查令牌或连通性问题、调整 baseUrl/allowWrite 时使用。
---

# narrafork-mcp 命令行机制

`narrafork-mcp` 是一个**独立的外部进程**，不隶属于 NarraFork 本体。它站在 AI 客户端和本地 NarraFork 之间，把 NarraFork 的 HTTP/WS 接口翻译成 MCP 工具（`nf_*`）。

理解这一点是理解全部命令的前提：**它有两种运行形态**，服务于两类完全不同的客户端。

```
本地客户端（Claude Code / Cursor / Codex / VS Code）
        │  stdio（fork 子进程，换行分隔 JSON-RPC）
        ▼
   narrafork-mcp serve  ──────┐
                              │  HTTP + WS
云上客户端（ChatGPT / Devin）  │        ▼
        │  HTTPS               │   NarraFork 127.0.0.1:3000
        ▼                     │
   隧道（cloudflared/ngrok）   │
        │                     │
   narrafork-mcp serve --http ┘
```

## 核心约束：凭证与进程分离

CLI 负责「人与本地凭证」，MCP server 只当令牌的消费者。

- 登录**只发生在 CLI**，MCP 进程永远不需要密码
- 令牌存在配置目录的 `token.txt`，不在仓库里
- 配置优先级：真实环境变量 > `.env.local` > `config.json` > 默认值

配置目录位置：

| 平台 | 路径 |
|---|---|
| Windows | `%USERPROFILE%\.narrafork-mcp\` |
| macOS/Linux | `$XDG_CONFIG_HOME/narrafork-mcp/` 或 `~/.config/narrafork-mcp/` |

可用 `NARRAFORK_CONFIG_DIR` 覆盖（测试与多实例场景）。

## 命令分组

### 第一步永远是登录

```bash
narrafork-mcp login          # 交互式，密码隐藏输入，支持两步验证
narrafork-mcp login --token <t>   # 直接用现成令牌（脚本化场景）
narrafork-mcp status         # 验证连通性 + 令牌状态
```

`status` 是排障的起点：它同时检查配置、令牌、连通性三件事。

**令牌有 30 天绝对上限**——从首次登录起算，无论中间怎么自动续期都突破不了。`status` 和 `renew` 会提前提醒。长任务跑到一半突然全部失败，几乎都是这个原因。

### 配置修改

```bash
narrafork-mcp set baseUrl http://127.0.0.1:3000
narrafork-mcp set allowWrite true    # 打开写操作（默认关闭）
narrafork-mcp set locale zh-CN
narrafork-mcp set timeoutMs 120000
```

`allowWrite` 默认 `false` 是**安全默认值**，不是疏漏。开启后外部 AI 可以创建会话、发消息、执行终端与 git 操作。

如果某个键改不动，多半是被环境变量覆盖了：`set` 会明确告诉你哪个环境变量在起作用。

### 安装到客户端

```bash
narrafork-mcp install claude              # 只装 skill，打印 MCP 配置片段
narrafork-mcp install claude --mcp        # 同时写入 MCP 配置（自动备份）
narrafork-mcp install cursor --mcp
narrafork-mcp install codex --mcp
narrafork-mcp install vscode --mcp
```

支持的客户端：`claude` / `cursor` / `codex` / `vscode`。

会安装**两个 skill**：

| skill | 作用 |
|---|---|
| `narrafork-orchestrator` | 教 agent 怎么用 `nf_*` 工具派活、盯状态、验收 |
| `narrafork-mcp-cli` | 教 agent 怎么部署配置与排障（本文） |

写 MCP 配置前一定会备份原文件；如果原文件不是合法 JSON，**中止而不覆盖**。

### 两种 serve 形态

```bash
narrafork-mcp serve                 # stdio，给本地客户端
narrafork-mcp serve --http          # Streamable HTTP，给云上客户端
```

## stdio 模式的要点

`serve` 不加参数就是 stdio 模式。协议层由官方 SDK 负责（分帧、版本协商、生命周期、错误码）。

关键事实：**stdout 是协议通道，绝不能写日志**。所有本包的日志走 stderr。

客户端配置形如：

```json
{
  "mcpServers": {
    "narrafork": { "command": "narrafork-mcp", "args": ["serve"] }
  }
}
```

## HTTP 模式的要点

云上客户端拿不到本机 `127.0.0.1`，也没法 fork 子进程，所以只能走 HTTP。

```bash
narrafork-mcp serve --http --port 8787 --api-key <长随机串>
```

**必须提供访问密钥**，否则拒绝启动。原因很直接：这个服务背后挂着 `nf_terminal`（执行终端命令）和 `nf_git`，无鉴权暴露到公网等于把宿主机 shell 交出去。密钥短于 16 字符同样拒绝。

密钥两种来源（命令行优先）：

```bash
narrafork-mcp serve --http --api-key <密钥>
NARRAFORK_HTTP_API_KEY=<密钥> narrafork-mcp serve --http
```

生成一个：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

### 可用参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port` | `8787` | 监听端口 |
| `--host` | `127.0.0.1` | 监听地址；有隧道时保持 127.0.0.1 即可 |
| `--path` | `/mcp` | MCP 端点路径 |
| `--api-key` | 必填 | 可重复传多个；也可用环境变量 |
| `--disable-tools` | 无 | 额外禁用工具，可重复 |
| `--cors` | 无 | 允许的来源，可重复；`*` 表示全部 |
| `--max-body` | 4MB | 请求体上限 |
| `--json-response` | 否 | 用 JSON 替代 SSE 返回，便于简单客户端 |

### 远程模式的三个自动行为

1. **`nf_login` / `nf_mfa_verify` 自动禁用**
   HTTP 下是多客户端共享进程，让任何客户端在线登录等于允许它把服务端令牌覆盖成自己的账号。令牌应在部署时用 `NARRAFORK_TOKEN` 预置。

2. **`instructions` 会提示改用轮询**
   `nf_wait_idle` / `nf_watch` 是同步等长任务的，经由隧道容易被中间层超时切断，因此提示模型改用 `nf_status` / `nf_messages` 轮询。

3. **`/healthz` 免鉴权**
   隧道侧做存活探测时通常不带令牌，所以健康检查不参与鉴权。MCP 端点本身始终需要密钥。

### 暴露到公网

隧道是最省事的方式，因为 HTTP 模式要求 HTTPS：

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

客户端配置：URL 填 `https://<域名>/mcp`，请求头带 `Authorization: Bearer <密钥>`。

**注意 URL 稳定性**：免登录的临时隧道每次重启换一个新地址，而客户端是手填 URL 的，重启一次就得回去改一次。要固定地址需要用 named tunnel。

## 排障顺序

按这个顺序查，能覆盖绝大多数问题：

1. `narrafork-mcp status` — 配置、令牌、连通性一次看清
2. 令牌是不是超过 30 天 — `status` / `renew` 会直接说
3. `baseUrl` 对不对 — NarraFork 到底跑在哪个端口
4. 是不是被环境变量覆盖了 — `config` 会列出实际生效值
5. HTTP 模式下再查：密钥对不对、客户端有没有带 `mcp-session-id`、隧道通不通

常见错误码：

| 错误码 | 含义 |
|---|---|
| `NO_TOKEN` | 没有令牌，先 `login` 或设置 `NARRAFORK_TOKEN` |
| `TOKEN_EXPIRED` / `UNAUTHORIZED` | 令牌失效，需要重新登录 |
| `WRITE_DISABLED` | 写操作被禁用，`set allowWrite true` |

## 安全边界（重要）

这个包默认是**只读**的（`allowWrite=false`）。

一旦开启写操作并暴露到公网，就等于允许远程方：

- 创建会话并让它执行终端命令
- 执行 git 操作（包括 push）
- 读取本机仓库内容

因此部署到公网时至少做到：

- 访问密钥用长随机串，不要用可猜的字符串
- 不需要的写能力就不开 `allowWrite`
- 用 `--disable-tools` 把 `nf_terminal` / `nf_git` 直接摘掉
- 隧道侧再加一层访问控制

## 不要做的事

- 不要替用户把密码写进命令行参数（会进 shell history 和 `ps`）——用 `login` 的隐藏输入
- 不要在对话里传密码给 `nf_login`（该工具已在远程模式禁用）
- 不要在没有密钥的情况下启动 `--http`，也不要用 `--host 0.0.0.0` 绕过隧道
- 不要假设令牌永久有效，30 天是硬上限
