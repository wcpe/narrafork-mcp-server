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
`nf_send`（发消息触发一轮，queueMode 必填，立刻返回）· `nf_wait_idle`（等它空闲）· `nf_watch`（订阅一段时间收推送）
`nf_monitor({action:"messages"})`（读它的消息历史——**取产出的首选**）· `nf_search`（在历史里全文搜索）· `nf_tool_call`（看某次工具调用详情）

**它卡在提问时（对应界面上的「等待中」）**
`nf_monitor({action:"questions"})`（列出待答项，**题目与选项已内联**）· `nf_monitor({action:"answer"})`（作答让它继续）· `nf_question_dismiss`（关掉/忽略）
`nf_question`（仅当项上没有 `questions` 字段时补查详情）

**收尾**
`nf_session({action:"archive"})`（归档，不删数据）· 加 `undo:true` 恢复 · `status:"archived"` 列出已归档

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

### 权限模式：默认「全部允许」，别乱改

`nf_create` / `nf_dispatch` 建会话时**默认 `bypassPermissions`**。这是给无人值守会话的正确选择——
外部客户端建出来的会话没人盯着，别的模式会让它卡死或失败。

五种模式的区别，选错代价很大：

| 模式 | 语义 | 什么时候用 |
|---|---|---|
| `bypassPermissions` | 危险操作路由给**危险反思循环**，由模型自己评估后决定继续/放弃 | **默认。远程/无人值守会话** |
| `readOnly` | 只能读 | 纯探索：看代码、读日志、查配置 |
| `dontAsk` | 需要确认的操作**直接拒绝** | 宁可失败也不越权时 |
| `acceptEdits` | 自动接受编辑，其它仍要确认 | **远程会话千万别用**——没人可点，会一直挂着 |
| `default` | 跟全局默认 | 远程时行为不确定，不建议 |

**`bypassPermissions` 不等于「跳过所有检查」**，这点容易误解：

- 灾难性命令（`rm -rf /` 之类）仍被**无条件拒绝**
- 反思循环无法完成决策时，默认结果**取消**（fail-closed），不是放行
- `deviceAccess` 天花板仍然独立生效

所以它既不会卡住，也不是无差别放行。真要收紧就用 `readOnly`，别用 `acceptEdits`。

```text
nf_session({action:"create", title:"...", permissionMode:"readOnly"})   // 只探索
nf_session({action:"set_permission", id:"...", permissionMode:"readOnly"})  // 中途收紧
```

传错值会被拦下并列出合法取值——拼错的值会让服务端走全局默认，那是最难排查的一种"成功"。

### 模型与思考强度：自己判断，别一律用默认

会话用哪个模型、开多强的思考，**直接影响速度与成本**。全都传默认是浪费，全都开最大更浪费。

**按任务性质选模型**（`nf_env({action:"models"})` 查可用模型）：

| 任务性质 | 模型选择 |
|---|---|
| 机械改动（改名、格式化、加日志） | 轻量/快模型 |
| 常规开发、写测试、修 bug | 中等模型 |
| 架构设计、疑难排查、大范围重构 | 最强的那个 |

**按复杂度选思考强度**（`reasoningEffort`）：`none | low | medium | high | xhigh | max`

```text
机械操作    → low      更快，且结果通常一样
常规任务    → medium   性价比最好
分析/排查   → high     需要更充分的推理
极致要求    → max      更慢更贵，只在确有必要时
无需思考    → none     纯搬运
```

判据很简单：**这个活需要"想"吗？** 不需要就别开高。开高了不只是慢，还会让模型在
简单任务上过度发散。

```text
nf_session({action:"create", title:"改个变量名", model:"<轻量模型>", reasoningEffort:"low"})
nf_session({action:"create", title:"排查这个内存泄漏", model:"<强模型>", reasoningEffort:"high"})
```

### 要不要先规划

`startInPlanMode: true` 让会话先出方案再动手。**不是所有任务都值得**——规划本身要多花一轮。

| 情况 | 要不要规划 |
|---|---|
| 任务含糊、有多种做法 | 要。先看它打算怎么做，再决定放不放行 |
| 改动面大（跨多文件、动结构） | 要。规划错了比执行错了便宜得多 |
| 执行明确（跑测试、改名、加个字段） | 不要。多一轮纯属浪费 |

配合 `bypassPermissions` 时注意：NarraFork 会强制宽松规划，避免计划模式把无人值守路径卡住。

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

> **`nf_collect` 只给状态，不给产出。** 想知道它说了什么，用 `nf_monitor({action:"messages"})`。
> 有 `waitingForHuman` 的项要立刻处理（`nf_monitor({action:"questions"})` 拿到题目再 `answer`），否则它一直停着。

> `dispatchId` 只存在 MCP 进程内存里，6 小时后或进程重启即失效。真要跨重启追溯，会话本身在 NarraFork 里是持久化的，用 `nf_list` 找。

## 发消息的三种模式（重要）

`nf_send` 的 `queueMode` **必填**，它决定会话正在跑时怎么处理这条消息：

| queueMode | 行为 | 什么时候用 |
|---|---|---|
| `interrupt` | 立刻打断当前回合，改做这条 | 发现跑偏，要马上刹车 |
| `tool` | 等当前工具调用结束再插入 | 让它做完手上这一步就转向 |
| `turn` | 等当前整轮结束，作为下一轮 | 补充信息，不打断节奏 |
| 省略 | **报错**，不会静默落到默认值 | —— |

三者区别只在「何时打断当前工作」，不存在"发不出去"的情况。发完想知道排在第几，用 `nf_monitor({action:"queue"})`。

### 发消息**不能**回答它的提问

会话停在提问或权限确认上时，`nf_send` 只会把文本排进队列，阻塞纹丝不动。表现是"消息一条条发出去，它还是卡着"。

那种情况必须作答：

```
nf_monitor({action:"questions"})        → 待答项直接带 questions（题目与选项都在项上）
nf_monitor({action:"answer", questionId, answers})
```

`answers` 的格式是 `{题目 header: 选中选项的 header}`，两边都用 header 原文，不是序号。

**服务端对不上时会静默降级**——值写错或缺了就默认选第一个选项，键写错就当自由文本。所以作答前务必核对 header 原文（含空格）。MCP 侧会在提交前校验并拒绝，但别依赖它兜底。

## 四条硬规则

### 1. 不要一直等 NarraFork

长任务不要阻塞等待。**派完就去做自己的事**：读代码、看规格、核对文档、检查它上一轮交的东西、准备下一条指令、验收已完成的部分。

```
第一轮：nf_dispatch → 立刻返回，不要接 wait
第二轮：自己干活（读文件/审 diff/写验收结论）
第三轮：nf_collect → 一次看全部进度
        - 项上有 questions 的：nf_monitor({action:"answer"})
        - 已结束的：nf_monitor({action:"messages"}) 捞输出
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

出现 `waiting` 时，**它很可能是在等你，不是在跑**：

```
1. nf_monitor({action:"questions"})
   → 待答项会直接带 questions 字段：题目 header、问句、选项 header 都在项上
2. nf_monitor({action:"answer", questionId, answers: {"<题目header>": "<选项header>"}})
   → 答完它自己往下走
```

**不用先调 `nf_question` 看详情**——`questions` 已经内联在列表项里了。只有当某项没有 `questions` 字段时，才需要 `nf_question` 补查。

**不要**在 `waiting` 时用 `nf_send` 重复发任务——那会让它同时面对两套指令，且消息只会排队。先答问题。

| 返回 | 含义 | 你该做什么 |
|---|---|---|
| `working` | 在跑 | 去做自己的事，别等 |
| `waiting` + 项上有 `questions` | 在等你回答 | `nf_monitor({action:"answer", ...})` |
| `waiting` + 无 `questions` | 在等外部动作（工具/子代理/权限） | 看 `panelState`，必要时 `nf_send` 催或 `nf_stop` 断 |
| `idle` | 这一轮结束了 | `nf_monitor({action:"messages"})` 捞输出，判定 |

### 4. 验收靠证据，不靠它的自述

它说「完成」不算数。真正的产出用这些拿：

| 想要什么 | 用什么 |
|---|---|
| **它到底说了什么** | `nf_monitor({action:"messages", id})` ← 首选 |
| 某次工具调用详情 | `nf_monitor({action:"tool_call", ...})` |
| git 提交是否真存在 | `nf_fs` / `nf_git`（status / log / diff） |
| 运行输出 | 让它把日志写文件后用 `nf_files` 读回，或 `nf_monitor({action:"messages"})` |

`nf_messages` 的几个要点：

- 默认取最新一页，`limit` 上限 100。往旧翻传 `beforeSeq`、往新翻传 `afterSeq`，用返回里的 `nextBeforeSeq` / `nextAfterSeq`
- 一条消息**正文可能为空但 `tools` 非空**——那是它只调了工具、没写文字。这不是数据缺失
- `detail:"full"` 才带完整 blocks 与工具入参；默认 `text` 只给 seq/role/正文/工具名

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

## 收尾与归档

会话跑完不需要了，**归档掉**，别留着让列表变长：

```
nf_session({action:"archive", id})                 归档
nf_session({action:"archive", id, undo:true})      取消归档
nf_session({action:"archive", id, force:true})     它还在跑也强行归档
```

几个必须知道的点：

- **归档不是删除**。消息历史、文件快照都保留，`nf_monitor({action:"messages"})` 仍能读。它只是从活跃列表消失、不再接收新消息
- 归档后再给它发消息会失败
- 默认**拒绝归档仍在跑的会话**——那会打断它，并让正在等它的调用方 `Send` 直接报错。要先 `nf_stop` 再归档，或显式传 `force`
- 归档会**连带**同组的 ask-in-passing 子代理，返回里的 `archivedChildIds` 就是被一起归档的
- 想看已归档的：`nf_session({action:"list", status:"archived"})`

**删除会话必须先归档**，服务端硬性要求。所以清理顺序是：归档 → 删。

## 已知坑（照做能省时间）

| 现象 | 原因与做法 |
|---|---|
| 一直发消息但会话卡着不动 | 它在等你**作答**，不是等你催。用 `nf_monitor({action:"questions"})` 看题目，再 `{action:"answer"}`。`nf_send` 只会排队 |
| `nf_say` 报 `-32001 Request timed out` | 它内部同步等回复，长任务会超过 MCP 请求超时。**长任务一律用 `nf_send` / `nf_dispatch`**，后面用 `nf_collect` / `nf_state` 收 |
| 会话一直显示「等待中」，但你没收到问题 | 用 `nf_monitor({action:"questions"})`；项上有 `questions` 就是等你答，没有就是等外部动作（看 `panelState`） |
| `nf_subagents` 返回 0，但会话说派了子代理 | NarraFork 的 `Agent` 工具是**同步内联**执行，不落独立会话行。要确认结果用 `nf_monitor({action:"messages"})` 或 `nf_monitor({action:"watch"})` |
| `nf_fork` 报 `forkMessageId or forkMessageUuid is required` | 必须指定分叉点。先用 `nf_monitor({action:"messages"})` 找到某条消息的 id |
| `nf_list` 没有 workspaceId 参数 | NarraFork 接口本身不支持。要看某工作区有哪些会话，用 `nf_workspace_get({id})` 读 panels |
| `nf_git` 报 `GIT_WORKSPACE_UNAVAILABLE` | 该会话的工作目录不是 Git 仓库。换一个在 Git 仓库里的会话 |
| `nf_outline` 报 404 | 该部署没有挂载 outline 模块。不要反复重试 |
| 消息历史读不到 | 用 `nf_monitor({action:"messages", id})`——它走 `pretext-document` 分页接口。正文在 `blocks` 里，`contentText` 常为 null，只读它会是空白。翻页传 `beforeSeq` / `afterSeq` |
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
看环境  nf_env({action:"sysinfo"})                    → CPU/内存/磁盘/装了什么运行时
建会话  nf_session({action:"create", title, model?, reasoningEffort?, permissionMode?})
        默认 bypassPermissions；机械活 low，分析活 high；含糊任务加 startInPlanMode:"true"
派活    nf_batch({action:"dispatch", tasks:[...]})    → 拿 dispatchId
批量建   tasks 项给 title                            → 自动建会话
复用会话 tasks 项给 id                               → 直接发消息
短等    nf_batch({action:"collect", dispatchId, waitSeconds:120})
快照    nf_batch({action:"collect", dispatchId})      → 立即返回
单条发  nf_session({action:"send", id, message, queueMode})   queueMode 必填
答题    nf_monitor({action:"questions"}) → 项上带 questions → nf_monitor({action:"answer"})
找代码  nf_files({action:"grep"|"glob", path, pattern})  → 本机搜，不耗会话
改文件  nf_files({action:"write"|"edit", path, ...})     → 本机，不需会话
跑命令  nf_shell({action:"exec", command, args})         → 需 allowShell
反思    nf_session({action:"reflection", id, dangerReflection:"light"})
收紧权限 nf_session({action:"set_permission", id, permissionMode:"readOnly"})
要产出  nf_monitor({action:"messages", id})              ← 首选，能翻页
辅助    nf_monitor({action:"search"|"watch"}) / nf_files({action:"git"})
纠偏    nf_session({action:"send", ..., queueMode:"tool"|"turn"|"interrupt"})
打断    nf_session({action:"stop", id})
归档    nf_session({action:"archive", id})               undo:true 恢复
```

**记住四条：**
1. 一次 `nf_batch` 派完，不要循环 `send`
2. 长任务别阻塞等待，派完去干自己的事
3. 只拆活和验收，编码交给 NarraFork 的模型
4. 模型与思考强度按任务选——全都用默认是浪费，全都开最大更浪费

**最容易错的一件：** 它卡住不动时，先看是不是在等你作答。往 `nf_send` 里塞消息解不开任何阻塞。
