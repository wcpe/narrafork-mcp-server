# 更新日志

本文件记录 `narrafork-mcp` 的显著变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 本包尚未发布到 npm。以下内容为开发期记录。

---

## [0.2.0] - 未发布

首个可分发形态。核心变化是从「仓库内运行」转变为「可 npm 安装的独立客户端」。

### 新增

- **`install` 子命令**：把 skill 安装到 Claude Code / Cursor / Codex / VS Code 的 skills 目录
  - 默认只装 skill，不碰用户已有的 MCP 配置（改全局配置风险高）
  - 加 `--mcp` 才合并 MCP 配置，写入前先备份原文件为 `.bak-<时间戳>`
  - 加 `--skill-only` 明确只装 skill
  - 配置文件损坏时中止而非覆盖，原文件保持不动
- **`narrafork-orchestrator` skill**：把「怎么用这些工具」从提示词改造成标准 skill
  - 带 YAML frontmatter（`name` / `description`），可被各客户端自动发现
  - 修正原提示词中「共 41 个工具」的过时说法（实际 50 个）
  - 补齐「所有工具报 `UNAUTHORIZED` 说明令牌过期」的排查项
- **`status` / `renew` 子命令**：查看令牌剩余寿命、临近上限时就地重新登录
- **配置目录迁移**：从仓库目录迁移到用户配置目录，旧配置自动迁移一次
- **skill 内容构建期内联**：npm 包的 `files` 白名单只含 `bin/`，skill 正文通过 esbuild `define` 注入产物
- **发布保障 `prepack` 钩子**：`bin/` 被 gitignore，发布前自动构建，避免发出空包
- **构建越界防护**：产物若引用本仓库之外的模块则构建失败

### 变更

- **协议层改用官方 SDK**：`@modelcontextprotocol/sdk` 替换 139 行手写 JSON-RPC 实现
  - 协议版本跟进到 `2025-11-25`（手写版停留在 `2025-06-18`）
  - 工具 schema 改由 Zod 生成，参数校验统一由 SDK 负责
  - `tools.ts` 的 50 个工具参数声明与 900 行业务逻辑未改动，只替换了 `S()` 的实现
- **包管理器改为 pnpm**：`pnpm-lock.yaml` 为唯一锁文件
  - pnpm 11 默认拦截依赖的构建脚本，esbuild 需要 postinstall，通过 `pnpm-workspace.yaml` 的 `allowBuilds` 放行
- **安装配置默认用本地命令**：`narrafork-mcp serve` 而非 `npx -y narrafork-mcp@latest serve`
  - 原因：`@latest` 强制查 registry，包未发布时直接 404；本地命令始终指向用户手上这一份
  - 需要零安装运行时加 `--npx`
- **`nf_projects` / `nf_devices` 改用会话接口**
  - 原实现调用 `/api/external/v1/*`，该接口要求 OAuth token，会话令牌必然被拒
  - 改为 `/api/projects` 和 `/api/devices`，普通用户可正常使用，且自动按用户隔离
- 移除 `src/mcp.ts`（手写分帧代码，改用 SDK 后无引用）

### 修复

- **失效符号链接导致安装失败**：`~/.claude/skills` 若是指向不存在目录的符号链接，`mkdir` 只会报 `ENOENT` 且不提真正原因
  - 现在写入前先诊断，明确指出版链接目标并给出三种解决办法
  - 有效符号链接仍能正常穿透写入
- **`prepublishOnly` 里硬编码 `npm run`**：改用 `pnpm run`

### 移除

- `prompts/orchestrator.prompt.md`：已被 `skills/narrafork-orchestrator/SKILL.md` 取代

### 已知限制

- 服务端无消息历史 REST 接口，只能通过 `nf_search` 或 WebSocket 订阅获取
- 官方 SDK 只支持换行分隔分帧，失去对 `Content-Length` 旧式分帧的兼容
- 产物约 1.6 MB（内联 SDK 与 zod）
- `allowWrite` 是全局布尔开关，粒度为整个账号

---

## 开发期历史（0.1.0）

0.1.0 为仓库内自用版本，从未分发。主要形态：

- 手写 JSON-RPC stdio 协议层（含 `Content-Length` 分帧兼容）
- 配置与令牌写在仓库目录内
- 50 个 `nf_*` 工具，映射 NarraFork 内部 REST 与 WebSocket
- 编排指导以提示词形式提供（`prompts/orchestrator.prompt.md`）
