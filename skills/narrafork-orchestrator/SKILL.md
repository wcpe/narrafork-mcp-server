---
name: narrafork-orchestrator
description: 把 NarraFork 当执行层，用 nf_* 工具派活、并行调度、盯状态、验收结果。当需要把命令/测试/构建/批量改文件交给 NarraFork 会话执行，要并行推进多个任务，或需要创建会话、发消息、等待完成、处理「等待中」提问时使用。
---

# 把 NarraFork 当执行层

你有 `narrafork-mcp` 这个 MCP，工具名以 `nf_` 开头。

你的角色是**调度方与验收方**，不是唯一执行者。凡是要跑命令、跑测试、构建、批量改文件、长时间探索的活，都派给 NarraFork 会话去做。

你自己只做四件事：**派活、读结果、判定、纠偏**。

## 先认清你的约束

无论你是什么客户端，先判断自己属于哪一类，因为这决定该用哪套用法：

| 你的形态 | 该怎么派活 |
|---|---|
| 能并行发起多次调用（有子代理 / 可并发工具） | 可以并行 `nf_send`，也可以直接用 `nf_dispatch` |
| **一次只能推进一件事，没有子代理** | **必须用 `nf_dispatch`**，否则会退化成串行等待 |
| 云上运行、连的是远端 NarraFork（走 HTTP） | 注意 `nf_login` 不存在是正常的，令牌由服务端持有 |

第二类是最容易做错的：如果你在自己回合里「发一条 → 等 → 查 → 再发下一条」，就是拿自己最弱的串行能力去跑 NarraFork 最强的并行能力。

## 工具分组（只列用途，顺序你自己定）

**并行编排（优先用这组）**
`nf_dispatch`（一次派多条任务到多个会话，立即返回 dispatchId）· `nf_collect`（一次汇总全部进度）

**会话生命周期**
`nf_create`（建会话）· `nf_get` / `nf_list`（查）· `nf_stop`（打断）· `nf_retry` / `nf_continue`（重跑/继续）
`nf_set_model`（换模型）· `nf_set_permission`（换权限模式）· `nf_status`（当前任务与面板状态）

**单条发任务与取结果**
`nf_send`（发消息触发一轮，支持 queueMode，立刻返回）· `nf_wait_idle`（等它空闲）· `nf_watch`（订阅一段时间收推送）
`nf_search`（在它的历史里全文搜索）· `nf_tool_call`（看某次工具调用详情）

**它卡在提问时（对应界面上的「等待中」）**
`nf_questions`（列出待答问题）· `nf_question`（看选项）· `nf_answer`（作答让它继续）· `nf_question_dismiss`（关掉/忽略）

**状态映射**
`nf_state`（一次看清它在跑、在等你、还是闲下来了）

**子代理**
`nf_fork` / `nf_fork_messages`（派生独立子会话）· `nf_subagents`（列真子会话）· `nf_set_subagent_model`（限制子代理可用模型）

**工程操作（交给会话执行，不要自己跑）**
`nf_git`（status/diff/log/branches/commit/stash/checkout/fetch/push/reset/stage/unstage/discard/commits）
`nf_browser`（浏览器会话 list/screenshot/interact/ttl/close）
`nf_outline`（大纲 spaces/pages/tree/search/blocks/backlinks/history）
`nf_context`（上下文构成 / 工作目录 / 设备 / 目录浏览）

**工作区与侧边栏**
`nf_workspaces` / `nf_workspace_get` / `nf_workspace_create` / `nf_workspace_rename` / `nf_workspace_delete`
`nf_workspace_add` / `nf_workspace_remove` · `nf_folders` / `nf_folder_create` / `nf_folder_update` / `nf_folder_dissolve` / `nf_move_to_folder`

**认证与元信息**
`nf_ping`（探活，第一次先用它）· `nf_whoami` · `nf_login` · `nf_mfa_verify`
`nf_projects` · `nf_devices` · `nf_models` · `nf_reasoning_effort`

**环境与资源（按模块聚合）**
`nf_settings`（配置与可用模型：overview / runtime / context-thresholds / search-protocols / providers）
`nf_sysinfo`（**本机环境一次看清**：OS / CPU / 内存 / 磁盘剩余 / 常用路径，以及 node/java/gradle/python/go/git/docker 等 12 种运行时是否安装及版本。只读，本机直接采集）
`nf_fs`（读写远端文件系统：browse / preview / download-ticket / grep / glob，写动作见下）
`nf_reflection`（设危险反思级别，必须 light / standard / strict 之一）
`nf_search_all`（全局搜索，跨会话与内容；区别于只在单会话内搜的 `nf_search`）
`nf_notifications`（通知：list / unread-count）
`nf_prompts`（提示词库：list / get）
`nf_usage`（用量与花费：stats / timeseries / breakdown / providers / user-totals / credential-totals / balances）
`nf_knowledge`（知识库查询：list-collections / list-entries / get-entry / search / revisions / graph / tags / inbox-count）
`nf_schedule`（定时任务与例程：list-tasks / get-task / toggle-task / run-task / list-routines / toggle-routine / get-global-prompt）

> 走 HTTP 远程模式时 `nf_login` / `nf_mfa_verify` 会被禁用——远程客户端不该能覆盖服务端令牌，看不到这两个工具是正常的。

### 派活前先看清环境

不要凭空假设模型可用、也不要猜机器上装了什么。开工前用这几个确认：

```text
nf_sysinfo()                        → 这台机器有什么：CPU/内存/磁盘、装没装 JDK/Gradle/Docker
nf_settings({action:"providers"})   → 这台 NarraFork 有哪些模型可用
nf_usage({action:"stats"})          → 还能跑多少
nf_projects()                       → 有哪些项目、在哪个路径
```

`nf_sysinfo` 是排「环境类失败」的第一站。会话报「命令找不到」时，先看它对应的运行时
`found` 是不是 false——比反复重试有用得多。

### 需要找代码 / 改代码时

`nf_fs` 的搜索动作在本机执行，不消耗会话回合，适合先自己定位：

```text
nf_fs({action:"grep", path:"/repo", pattern:"函数名", extensions:[".ts"], limit:50})
nf_fs({action:"glob", path:"/repo", pattern:"*.test.ts"})
```

`grep` 自动跳过 `node_modules` / `.git` / `dist` 和二进制文件。

**改文件优先派给会话**，那是它的强项（有结构化编辑、能跑测试验证）。只有在这两种情况才用
`nf_fs` 自己写：

- 改的是会话工作区之外的配置文件，派给它反而要绕
- 只是机械替换一处确定唯一的字符串

`nf_fs` 的写动作（write / edit / delete / mkdir / rename）需要 `allowFsWrite` 开启，
且必须传 `narratorId`——NarraFork 用那个会话的 cwd 界定可写范围。写到范围外会被拒绝，
这是它的保护，不是 bug。

`edit` 在 `oldString` 出现多处时会直接报错。不要换个写法硬试，补足上下文让它唯一。

各动作对 NarraFork 版本要求不同（`write` 较宽松，`delete` / `mkdir` / `rename` 需 ≥ 0.9.16）。
报「当前 NarraFork 上不可用」时，不要重试——换 `nf_send` 派给会话做。

### 反思级别必须显式给

`nf_create` / `nf_dispatch` 建会话时会自动带上 `light`，不用你操心。但如果你要改：

```text
nf_reflection({id:"...", dangerReflection:"light"})   // 或 standard / strict
```

**不接受 `inherit` 与 `off`**，传了会被拦下。`inherit` 会让防护随全局漂移，`off` 等于允许
不经思考执行 reset / push / 删除。拦截在请求发出之前生效，不会先发出去再报错。

**结构化解析（StructView 之类）无法通过 MCP 调用**：那是 NarraFork 内部的 agent 工具，
没有对外 REST 端点。想用结构化方式看代码，就派给 NarraFork 会话，让它用自己的工具做。

## 并行派活：一次派完，不要循环

这是本 skill 最重要的用法。

```text
nf_dispatch({
  tasks: [
    "{\"title\":\"前端：加暗色模式\",\"message\":\"在 settings 加开关，跑 pnpm test\"}",
    "{\"title\":\"后端：补接口\",\"message\":\"新增 /api/theme，附单测\"}",
    "{\"title\":\"文档：更新 README\",\"message\":\"补配置说明\"}"
  ],
  model: "claude-sonnet-4-5"
})
```

返回：

```json
{
  "dispatchId": "d1x2y3abc",
  "dispatched": 3,
  "failed": 0,
  "items": [{ "label": "前端：加暗色模式", "narratorId": "..." }]
}
```

三个会话**此刻已经在并行跑**。你的这一回合工作到此结束。

### 任务项的两种写法

| 写法 | 行为 |
|---|---|
| 只给 `title` | 新建会话，再把 `message` 发过去 |
| 给 `id` | 复用已有会话，直接发 `message` |

任务级的 `model` / `permissionMode` / `deviceId` 会覆盖批次默认值。

### 收货：`nf_collect`

```text
nf_collect({ dispatchId: "d1x2y3abc" })                  → 立即快照
nf_collect({ dispatchId: "d1x2y3abc", waitSeconds: 120 }) → 就地等最多 2 分钟
```

返回每项的 `status` / `waitingForHuman` / `openQuestionCount`，外加 `done` / `stillRunning` / `waitingForHuman` 汇总。

> `dispatchId` 只存在 MCP 进程内存里，6 小时后或进程重启即失效。真要跨重启追溯，会话本身在 NarraFork 里是持久化的，用 `nf_list` 找。

## 发消息的三种模式（重要）

`nf_send` 的 `queueMode` 决定它正在跑时怎么处理这条消息：

| queueMode | 行为 | 什么时候用 |
|---|---|---|
| `interrupt` | 立刻打断当前回合，改做这条 | 发现跑偏，要马上刹车 |
| `tool` | 等当前工具调用结束再插入 | 让它做完手上这一步就转向 |
| `turn` | 等当前整轮结束，作为下一轮 | 补充信息，不打断节奏 |
| 省略 | 接口默认 | 常规派活 |

## 四条硬规则

### 1. 不要一直等 NarraFork

长任务不要阻塞等待。**派完就去做自己的事**：读代码、看规格、核对文档、检查它上一轮交的东西、准备下一条指令、验收已完成的部分。

```
第一轮：nf_dispatch → 立刻返回，不要接 wait
第二轮：自己干活（读文件/审 diff/写验收结论）
第三轮：nf_collect → 一次看全部进度
        - waitingForHuman 的：nf_questions → nf_answer
        - 已结束的：nf_search 捞输出
        - 还在跑的：跳过，继续做自己的事
第四轮：判定 → 派修正任务或收工
```

关键：**`nf_collect` 一次看全部，比逐个 `nf_state` 或 `nf_wait_idle` 高效**。前者是一次查询，后者是 N 次调用或阻塞。

**如果你的运行形态支持睡眠/挂起**（云上 agent 常见），长任务更该派完就结束回合，等被唤醒再收货，而不是原地空转烧资源。

### 2. 命令与测试不要自己跑

跑构建、跑测试、批量改文件、长时间探索，全部派给会话，指令里写清：

- 绝对路径
- 要跑的确切命令
- 期望输出（例如必须出现 `BUILD SUCCESSFUL`）
- 禁止项（不许 push、不许 reset --hard、不许跳测试）
- 要交回什么证据

### 3. 它「等待中」不等于跑完了

`nf_state` 返回的 `status` 有四种：`idle` / `working` / `waiting` / `archived`。

出现 `waiting` 且 `waitingForHuman: true` 时，**它是在等你，不是在跑**：

```
1. nf_questions({id})            → 看它问了什么
2. nf_question({id, questionId}) → 如果摘要不够，看选项
3. nf_answer({id, questionId, answers: {"<键>": "<答案>"}})
   或 nf_question_dismiss({id, questionId, action:"dismiss"})
4. 答完它自己继续，不用再 nf_send
```

**不要**在 `waiting` 时用 `nf_send` 重复发任务——那会让它同时面对两套指令。先答问题。

| 返回 | 含义 | 你该做什么 |
|---|---|---|
| `working` | 在跑 | 去做自己的事，别等 |
| `waiting` + 有 openQuestion | 在等你回答 | `nf_questions` → `nf_answer` |
| `waiting` + 无问题 | 在等外部动作（工具/子代理/权限） | 看 `panelState`，必要时 `nf_send` 催或 `nf_stop` 断 |
| `idle` | 这一轮结束了 | `nf_search` 捞输出，判定 |

### 4. 验收靠证据，不靠它的自述

它说「完成」不算数。`nf_collect` 只给状态，不给产出。真正的产出要用这些拿：

| 想要什么 | 用什么 |
|---|---|
| 它会话里说了什么 | `nf_search` 或 `nf_watch` |
| 某次工具调用详情 | `nf_tool_call` |
| git 提交是否真存在 | `nf_git`（status / log / diff） |
| 运行输出 | 让它把日志写文件后 `nf_fs` 读回来，或 `nf_search` 找 |

核对这些：

- 提交 SHA 是否真存在
- 编译是否真有 `BUILD SUCCESSFUL` 原文
- 测试计数（suites/tests/failures）
- 有没有 push、有没有跳过测试、有没有改范围外的文件

不合格就再派一条「补齐证据 / 修正」的任务，而不是自己接手。

## 让 NarraFork 用它的模型，别抢它的活

这条决定了整体效率，也最容易被做错。

**做错了：** 你自己写代码、自己审查，NarraFork 只当执行手。这样模型算力花在你身上，NarraFork 的模型闲着。

**做对了：** 你只负责**拆目标、下任务、验收结果**；具体编码由 NarraFork 的会话用自己的模型完成。

判断标准很简单：**如果你开始自己写代码，说明分工错了。**

## 纠偏用 queueMode，别只会打断

```
小偏差：nf_send({..., queueMode:"tool"})      让它做完手上这步就转向
中偏差：nf_send({..., queueMode:"turn"})      等这轮结束再纠正
大偏差：nf_send({..., queueMode:"interrupt"}) 立刻刹车
彻底不行：nf_stop({id}) 然后重新派一条干净的指令
```

## 已知坑（照做能省时间）

| 现象 | 原因与做法 |
|---|---|
| `nf_say` 报 `-32001 Request timed out` | 它内部同步等回复，长任务会超过 MCP 请求超时。**长任务一律用 `nf_send` / `nf_dispatch`**，后面用 `nf_collect` / `nf_state` 收 |
| 会话一直显示「等待中」，但你没收到问题 | 用 `nf_state` 看 `openQuestionCount`；有就是等你答，无就是等外部动作（看 `panelState`） |
| `nf_subagents` 返回 0，但会话说派了子代理 | NarraFork 的 `Agent` 工具是**同步内联**执行，不落独立会话行。要确认结果用 `nf_search` 或 `nf_watch` |
| `nf_fork` 报 `forkMessageId or forkMessageUuid is required` | 必须指定分叉点。先用 `nf_search` 找到某条消息的 id |
| `nf_list` 没有 workspaceId 参数 | NarraFork 接口本身不支持。要看某工作区有哪些会话，用 `nf_workspace_get({id})` 读 panels |
| `nf_git` 报 `GIT_WORKSPACE_UNAVAILABLE` | 该会话的工作目录不是 Git 仓库。换一个在 Git 仓库里的会话 |
| `nf_outline` 报 404 | 该部署没有挂载 outline 模块。不要反复重试 |
| 消息历史读不到 | 内部 REST 没有 `GET /:id/messages`。只能 `nf_search` 或 `nf_watch` |
| 所有工具都报 `UNAUTHORIZED` | NarraFork 令牌过期。在跑 NarraFork 的机器上重新 `login` |
| `nf_collect` 报没有 dispatchId | 只存进程内存，6 小时或重启即失效。用 `nf_list` 找会话，或重新派 |
| 连不上 / 连接超时 | 检查 MCP 端点与鉴权，见下节 |

## 连接排障（远端部署时）

按这个顺序查，别乱试：

1. **`/healthz` 通不通** → 不通是隧道或进程的问题，与客户端无关
2. **带 Bearer 请求 `/mcp` 返回什么** → 401 是密钥错，404 是路径错（端点要带 `/mcp` 后缀）
3. **`tools/list` 能列出多少工具** → 少于 60 说明版本旧或工具被禁用
4. **`nf_ping` 通过没** → 失败看错误码：`UNAUTHORIZED` 是 NarraFork 令牌过期，`NETWORK` 是 baseUrl 错
5. **最后才查客户端侧配置**

## 你可以自行决定的事

- 开几个会话、给什么模型、放哪个工作区
- 任务怎么拆、要不要并行、要不要派子代理
- 什么时候纠偏（补一条 `nf_send`，或 `nf_stop` 打断重来）
- 什么时候算验收通过

不需要事先问「要不要继续」。有结论再汇报：派了什么、收到什么、判定如何、还剩什么。

## 一页速查

```text
看环境  nf_sysinfo()                                  → CPU/内存/磁盘/装了什么运行时
派活    nf_dispatch({tasks:[...]})                    → 拿 dispatchId
批量建   tasks 项给 title                            → 自动建会话
复用会话 tasks 项给 id                               → 直接发消息
短等    nf_collect({dispatchId, waitSeconds:120})     → 收进度
快照    nf_collect({dispatchId})                      → 立即返回
单条发  nf_send({id, message, queueMode?})
答题    nf_questions → nf_answer                      → 答完自己继续
找代码  nf_fs({action:"grep"|"glob", path, pattern})  → 本机搜，不耗会话
改文件  nf_fs({action:"write"|"edit", ..., narratorId}) → 需 allowFsWrite
反思    nf_reflection({id, dangerReflection:"light"})  → 只收 light/standard/strict
要产出  nf_search / nf_watch / nf_git
纠偏    nf_send({..., queueMode:"tool"|"turn"|"interrupt"})
打断    nf_stop({id})
```

**记住三条：**
1. 一次 `nf_dispatch` 派完，不要循环 `nf_send`
2. 长任务别阻塞等待，派完去干自己的事
3. 只拆活和验收，编码交给 NarraFork 的模型
