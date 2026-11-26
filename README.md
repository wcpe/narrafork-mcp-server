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

一共 50 个工具，全部以 `nf_` 开头。

**分工是：** 本包提供「能力」，`narrafork-orchestrator` skill 提供「怎么用」。两者一起安装效果最好。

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

## 开发

```bash
pnpm run build     # 打包成单文件 bin/narrafork-mcp.mjs
pnpm run smoke     # 跑冒烟测试（29 项）
pnpm run serve     # 直接从源码以 MCP stdio 运行
pnpm run cli -- --help   # 从源码跑 CLI
```

改动 `skills/` 下的内容后必须重新 `pnpm run build`——skill 正文在构建时被 inline 进产物。

架构说明见 [ARCHITECTURE.md](ARCHITECTURE.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT
