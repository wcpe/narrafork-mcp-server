# 更新日志

本文件记录 `narrafork-mcp` 的显著变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

> 本包尚未发布到 npm。以下内容为开发期记录。

---

## [0.2.0] - 未发布

首个可分发形态。核心变化是从「仓库内运行」转变为「可 npm 安装的独立客户端」。

### 新增

- **命令执行策略：与 NarraFork 配置同步 + 不可绕过的内置硬拒绝**
  `nf_shell` 是能跑任意命令的入口，光有 `allowShell` 开关不够——NarraFork 的 `commandBlacklist` / `commandWhitelist` **默认是空的**，只跟着它走等于毫无过滤
  - 内置硬拒绝（**任何配置都放不行**）：`rm` 全系、`dd`、`mkfs`、`fdisk`、`wipefs`、`chmod -R`、`chown -R`、`shutdown` / `reboot` / `poweroff`、`insmod` / `rmmod`、fork bomb 等。执行一次就无法回滚，且几乎不可能是善意调用方的本意
  - 读 `~/.narrafork/settings.json` 的 `agent.commandBlacklist` / `commandWhitelist`，语义**完全对齐** NarraFork：按空白分词、逐 token glob、黑名单优先、白名单非空则要求全部命中。匹配语义不一致会让调用方猜不透「为什么会话能跑而 MCP 不能」
  - `sudo` / `env` / `nohup` 前缀会被剥掉，`sudo rm -rf /` 仍命中内置规则
  - 不展开 `$VAR`，所以 `rm -rf $HOME` 里的变量不会被替换成真实路径——判定偏保守（宁可误拒）
  - 策略检查接在 `execCommand` 与 `startBackground` **两者的任何执行动作之前**
  - 30 秒策略缓存，改配置后无需重启即可生效
- **端口预览 `nf_ui.preview*`**
  会话起的 dev server 外部看不到。现在可以挂到 MCP 的 HTTP 入口下：`previewExpose({port})` 拿到 `/<随机前缀>/` 地址
  - 只有显式 expose 过的端口可访问；前缀随机、带 TTL（默认 2 小时）
  - 只转发到 `127.0.0.1`，不接受目标主机参数，因此无法被诱导探测内网
  - **预览通道同样需要 Bearer 令牌**——它能访问本机服务，不能因路径不同就跳过鉴权
  - 用 `http.request` 而非 fetch：要支持流式响应，HMR 与 SSE 都是长连接
- **附件 `nf_ui.attach*`**
  `save` / `adopt` / `list` / `get`（base64）/ `remove` / `clear`。存在配置目录的 `attachments/`，不散落在用户路径里。`adopt` 走与 `nf_files` 同一套主目录边界检查
- **GUI 桌面 `nf_ui.gui*`**
  受管的虚拟显示，可截图、点击、键盘输入、开链接、列窗口
  - 起独立 Xvfb（默认 `:99`），**不接管**机器上已有的 `:1`——接管会让我们与用户的桌面互相干扰
  - 等 X socket 就绪才返回，不靠固定 sleep
  - 缺 Xvfb / xdotool / imagemagick 时给出明确的 apt 安装命令，而不是静默失败
  - `open` 只放行 http/https：`file://` 能读本机任意文件，等于绕过所有路径校验
  - 与命令执行共用 `allowShell`：两者都能直接改变机器状态
- **代码风格强制检查**
  之前 `pnpm run lint` 通过是**假的**：`biome.json` 的 schema 版本写着 2.3.4，实际 CLI 是 2.6.9，biome 检查 0 个文件后返回 0
  - 迁移配置；`files.includes` 从白名单改为显式排除（白名单会漏掉新目录），但只针对代码文件——`**` 会把 Markdown 也纳入，biome 会重写表格破坏文档
  - `lint` 改为 `--error-on-warnings`：警告也失败。3 个长期挂着的 `useOptionalChain` 一并修掉
  - 三层门禁：`lint:strict`（脚本）/ `.githooks/pre-commit`（只查暂存文件）/ `check`（类型+风格+测试）
  - 钩子只检查暂存内容：检查整个工作区会因无关的未完成文件而阻塞，逼人用 `--no-verify` 绕过
- **默认只暴露 8 个聚合工具（52 → 8，目录 30K → 8.8K 字符）**
  上一版把工具从 59 压到 52，但真正的成本不是字符数，而是**工具槽位的数量**：一半工具只占 200-500 字符，却各自需要一个条目才能被认识。52 个仍然需要"探索"
  - 按功能域收成 8 个：`nf_session`（13 个 action）· `nf_monitor`（13）· `nf_files`（11）· `nf_env`（11）· `nf_ui`（5）· `nf_admin`（5）· `nf_batch`（2）· `nf_agent`（1）
  - 聚合层只做翻译——(聚合工具, action) 还原成内部工具名，再走原有 handle。原有 52 个工具的路径构造一行不动
  - `serve --profile=full` 可切回全部 52 个精确工具；默认 `compact`
  - 内层工具被单独 `--disable-tools` 时，聚合入口也会拦住，不让它成为绕过禁用的后门
  - `nf_watch` 与内部同名工具冲突，聚合版改名为 `nf_monitor`
  - `nf_files` 的 grep/glob 等要落到 `nf_fs`，而后者正是用 `action` 区分这几件事。聚合层必须把外层 action 透传下去，否则 grep 会静默变成列目录——不报错，只给错结果。判断依据是看目标工具 schema 里有没有 `action` 字段，而不是维护一张名单
  - 权衡如实写进代码注释：参数变宽、Zod 层的必填校验变弱，因此每个 action 的必填参数在 handler 里显式校验
- **能力地图 `nf_help`**
  工具目录序列化后有 3 万字符，很多客户端不会一次放进上下文，而是写到临时文件里让模型按需读——每用一个工具都要先读文件确认签名，且容易漏掉不知道存在的工具
  - `nf_help()` 一次给出全部分组 + 常见意图 → 该做什么；`nf_help({topic:"nf_fs"})` 给单工具完整 schema；`topic` 传分组名只列那组，传关键词则模糊匹配
  - 输出约 1.7K 字符，是完整目录（含 schema，约 26K）的 6.6%
  - 新增 `narrafork-discover` skill：讲「不知道用什么工具时怎么办」，含意图 → 工具对照表与探索顺序
  - 配套测试守住两条：分组里引用的工具必须真实存在；全景输出必须是完整目录的 10% 以内。这个测试当场发现 4 个工具没被任何分组覆盖
- **环境探测 `nf_sysinfo`**
  外部客户端连上来时对这台机器一无所知，只能反复试探「装没装 JDK」「磁盘还剩多少」。这个工具一次给全：OS / CPU / 内存 / 磁盘剩余 / 常用路径，以及 12 种运行时是否安装及版本
  - 本机直接采集，不转嫁给会话——后者要建会话、发消息、等回合结束，几十秒才拿到同样的数据，且要消耗模型调用
  - 唯一的子进程调用是跑固定白名单里的 `--version`，参数写死在本文件，不接受外部输入
  - 并发探测所有运行时；串行的话 12 个子进程最坏要等近 50 秒
  - 磁盘剩余不足 5% 时主动给出提示，避免调用方在快满的盘上安排构建
- **`nf_fs` 支持文件搜索与写入**
  外部客户端最常做的两件事是「在代码库里找一段文本」和「改一下这个文件」，此前只能靠会话代劳
  - `grep`：正则或字面量、大小写开关、按扩展名过滤、行号与上下文。自动跳过 `node_modules` / `.git` / `dist` 等目录与二进制文件
  - `glob`：按后缀或文件名找文件，带出大小
  - `write` / `edit` / `delete` / `mkdir` / `rename`：转发到 NarraFork 的 `/api/fs/*` 而不是自己写盘，保留它自带的保护（会话 cwd 界定可写根、拒绝密钥路径、拒绝符号链接逃逸、乐观锁、写前快照）
  - `edit` 在 `oldString` 出现多处时拒绝执行——静默替换第一处是最容易造成事故的行为
  - 各动作对 NarraFork 版本要求不同。实测 0.9.14 上 `write` 可用而 `delete` 返回 404，因此不满足时给出「需要 ≥ 0.9.16」的明确提示，而不是让调用方对着裸 404 猜是路径错还是接口没有
- **`allowFsWrite` 独立开关**
  文件写不能并进 `allowWrite`：后者管 NarraFork 自己的数据（会话、消息、git），前者管磁盘上的文件，爆炸半径不是一个量级。默认关闭
- **危险反思强制显式选择：`nf_reflection`**
  NarraFork 允许把会话的 `dangerReflectionOverride` 设成 `inherit`（跟随全局）或 `off`（彻底关闭）。对能被外部 AI 驱动的服务来说这是两个逃生口：前者让防护随全局静默漂移，后者允许不经思考执行 reset / push / 删除这类不可逆操作
  - 新增 `nf_reflection` 工具封装 `PATCH /:id/reflection-overrides`，`dangerReflection` 必填且只接受 `light` / `standard` / `strict`
  - 拦截实现在 `api.ts` 的唯一出口 `call()` 里：所有写操作都经过它，一处覆盖全部调用点，且在请求发出**之前**生效——只拦值不拦缺失的话，传个不含该字段的 body 就能绕过
  - `nf_create` / `nf_dispatch` 新建会话时自动补 `light`，不留成 `inherit`
  - 报错文案区分「缺失 / 被禁用的逃生口 / 拼错」三种情况，因为修复动作不同，混在一起只会让调用方反复重试同一个错值
  - **这是应用层约定，不是安全边界**：服务端仍接受 `inherit` 与 `off`，直连 REST 的客户端不受约束。要锁死必须在 NarraFork 服务端改
- **HTTP 服务常驻化：`start` / `stop` / `restart` / `status` / `key`**
  之前每次都要在前台拼一长串参数启动 `serve --http --port ... --api-key ...`，密钥进 shell history、终端一关服务就死。现在配置一次，以后只敲 `start`
  - 配置项 `httpPort` / `httpHost` / `httpPath` / `httpApiKey` 走 `set` 写进 `config.json`，`start` 不带参数也能起对
  - 首次 `start` 自动生成密钥存进 `http-key.txt`（0600），不需要用户先准备
  - **密钥不经 argv 与 env 传给后台服务**：前者 `ps` 可见，后者 `/proc/<pid>/environ` 可读。服务自己读 0600 文件
  - `start` 会等 `/healthz` 真通过才报成功；失败时打印日志末尾，避免「报成功其实没起来」
  - 判活以 `/healthz` 为准而非 pid 存在性：pid 会被系统复用，只看 pid 会把已死服务报成运行中
  - `key --rotate` 轮换密钥，提示需 `restart` 才生效（运行中的进程仍持有旧值）
  - 未知 pidfile（手工前台跑的 `serve --http`）时 `stop` 拒绝猜测该杀谁，提示回原终端处理
  - 刻意不做开机自启与崩溃重启：`start` 起的是 detached 进程，重启机器或进程退出后需重新 `start`
- **并行编排工具 `nf_dispatch` / `nf_collect`**：外部客户端调 NarraFork 时有两种形态——能并发的，和一次只能推进一件事且没有子代理的。后者若在自己的回合里「发一条→等→查→再发」，就是拿最弱的串行去跑 NarraFork 最强的并行，属资源错配
  - `nf_dispatch` 一次把多条任务并行派给多个会话，立即返回 `dispatchId`。每项可给 `id` 复用已有会话，或给 `title` 自动新建
  - 任务级 `model` / `permissionMode` / `deviceId` 可覆盖批次默认值
  - 整批派发前先校验完，避免「派了一半才发现格式错」；单项失败记录在该项上，不拖垮其余任务
  - `nf_collect` 汇总一次 dispatch 各会话的进度，默认只取快照不阻塞；给 `waitSeconds` 才在时限内轮询
  - 编排状态只存进程内存并带 6 小时 TTL：dispatch 是「这一次编排」的临时账本，会话本身在 NarraFork 里持久化，需要追溯用 `nf_list`
- **`narrafork-orchestrator` skill 扩充为通用调度指南**
  - 按客户端形态分流：能否并发决定用 `nf_dispatch` 还是 `nf_send`
  - 并行派活与收货的标准流程
  - 验收靠证据：`nf_collect` 只给状态，产出要用 `nf_search` / `nf_git` 拿
  - 模型分工：只拆活和验收，编码交给 NarraFork 的模型
  - 远端部署的连接排障顺序与常见错误对照
- **只读环境与资源工具**：派活前先确认环境，避免「模型没配好就派活」
  - `nf_settings`：读配置与运行时（overview / runtime / context-thresholds / search-protocols / providers）。用它在派活前确认这台 NarraFork 有哪些模型可用
  - `nf_fs`：只读浏览 NarraFork 所在机器的文件系统（browse / preview / download-ticket），不能写、删、改名
  - `nf_search_all`：跨全部会话与内容的全局搜索，可按范围、时间、项目过滤。与只搜单个会话历史的 `nf_search` 区分
  - `nf_notifications`：读通知中心（list / unread-count），不提供已读标记或删除
  - `nf_prompts`：读提示词库（list / get），不提供创建或修改
  - `nf_usage`：读用量与花费统计（stats / timeseries / breakdown / providers / user-totals / credential-totals / balances），用于判断还能跑多少活
  - 全部带 `readOnlyHint` 标记，且 `nf_usage` 需要管理员权限，普通账号会得到 `FORBIDDEN`
- **Streamable HTTP 模式**：`serve --http` 让 ChatGPT / Devin 等云上 web 客户端也能接入
  - 云上应用拿不到本机 `127.0.0.1`，也无法 fork 子进程，只能连公网 HTTPS 端点
  - 强制 Bearer 鉴权，无密钥拒绝启动；密钥短于 16 字符同样拒绝
  - 令牌比较用 `timingSafeEqual`，避免用响应时间缩小搜索空间
  - 每会话独立 `McpServer` 实例（SDK 一个实例只能绑一个 transport）
  - 会话空闲超时自动回收；`initialize` 失败立即清理，不留垃圾会话
  - `/healthz` 免鉴权，供隧道存活探测
  - 参数：`--port` / `--host` / `--path` / `--api-key` / `--disable-tools` / `--cors` / `--max-body` / `--json-response`
  - 密钥也可用 `NARRAFORK_HTTP_API_KEY`（逗号分隔多个），便于 systemd / docker 部署时不落盘
- **`src/mcp.ts`：McpServer 工厂**：把「建 server + 注册工具 + 生成 instructions」抽出，供 stdio 与 HTTP 两种入口复用
  - 远程模式自动禁用 `nf_login` / `nf_mfa_verify`：多客户端共享进程时，让任何客户端在线登录等于允许它把服务端令牌覆盖成自己账号
  - 远程模式 instructions 提示长任务改用 `nf_status` / `nf_messages` 轮询，因为 `nf_wait_idle` / `nf_watch` 经隧道易被中间层超时切断
- **`narrafork-mcp-cli` skill**：教 agent 理解 CLI 机制——两种运行形态、凭证与进程分离、命令分组、HTTP 模式参数、五步排障顺序、安全边界
  - `install` 现在装两个 skill（编排 + CLI），两者职责不同、缺一不可
- **子命令级帮助**：`help <命令>` 与 `<命令> --help` 两种写法等价，覆盖 10 个命令
  - 帮助不只列参数，还解释设计理由（为什么无密钥拒绝启动、为什么禁用登录工具）
  - 未知命令明确报错并列出可用命令
- **`smoke:http` 冒烟测试**：28 项断言，自带服务、随机端口、不依赖真实 NarraFork
  - 覆盖鉴权拦截、initialize/tools/list/tools/call 往返、会话隔离与过期处理、路径与方法校验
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
- 移除手写的 JSON-RPC 分帧代码（原 `src/mcp.ts`），改用 SDK 后无引用
  - 注意：本版新增的 `src/mcp.ts` 是**同名不同物**，内容为 McpServer 工厂，与这个已删除的手写分帧模块无关
- **`server.ts` 变薄**：工具注册移入新建的 `src/mcp.ts`，本文件只负责 stdio 装配
- **构建脚本支持多 skill**：每个 skill 一个独立 define 常量（而非 map，避免键名拼错只在运行时才炸）；缺任何一个 skill 文件都直接构建失败

### 修复

- **`serve --help` 会误启动服务**：`--help` 被吞掉，实际启动了 stdio 服务并挂住等 stdin，用户只看到一个卡住的进程
  - 现在子命令帮助在任何实际动作之前拦下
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
