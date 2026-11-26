---
name: narrafork-orchestrator
description: 把 NarraFork 当执行层，用 nf_* 工具派活、盯状态、验收结果。当用户要求把命令/测试/构建/批量改文件交给 NarraFork 会话执行，或需要创建会话、发消息、等待完成、查看子代理、处理「等待中」提问时使用。
---

# 把 NarraFork 当执行层

你有 `narrafork-mcp` 这个 MCP，工具名以 `nf_` 开头。

你的角色是**调度方与验收方**，不是唯一执行者。凡是要跑命令、跑测试、构建、批量改文件、长时间探索的活，都派给 NarraFork 会话去做。

你自己只做四件事：**派活、读结果、判定、纠偏**。

## 工具分组（只列用途，顺序你自己定）

**会话生命周期**
`nf_create`（建会话）· `nf_get` / `nf_list`（查）· `nf_stop`（打断）· `nf_retry` / `nf_continue`（重跑/继续）
`nf_set_model`（换模型）· `nf_set_permission`（换权限模式）· `nf_status`（当前任务与面板状态）

**发任务与取结果**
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
`nf_terminal`（终端）· `nf_context`（上下文构成 / 工作目录 / 设备 / 目录浏览）

**工作区与侧边栏**
`nf_workspaces` / `nf_workspace_get` / `nf_workspace_create` / `nf_workspace_rename` / `nf_workspace_delete`
`nf_workspace_add` / `nf_workspace_remove` · `nf_folders` / `nf_folder_create` / `nf_folder_update` / `nf_folder_dissolve` / `nf_move_to_folder`

**认证与元信息**
`nf_ping`（探活，第一次先用它）· `nf_whoami` · `nf_login` · `nf_mfa_verify`
`nf_projects` · `nf_devices` · `nf_models` · `nf_reasoning_effort`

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

`nf_wait_idle` 只在「下一个动作确实依赖它的结果」时才用，且超时设小（60–120 秒）。

它跑起来之后，你**同时去做自己的事**：读代码、看规格、核对文档、检查它上一轮交的东西、准备下一条指令、验收已完成的部分。

```
第一轮：nf_send × N  → 立刻返回，不要接 wait
第二轮：自己干活（读文件/审 diff/写验收结论）
第三轮：nf_state × N → 分别判断 working / waiting / idle
        - waiting 有问题的：nf_questions → nf_answer
        - idle 的：nf_search 捞输出
        - 还在 working 的：跳过，继续做自己的事
第四轮：判定 → 派修正任务（带 queueMode）或收工
```

关键：**用 `nf_state` 批量看一遍，比逐个 `nf_wait_idle` 高效**。前者是一次查询，后者会阻塞。

### 2. 命令与测试不要自己跑

跑构建、跑测试、批量改文件、长时间探索，全部通过 `nf_send` 派给会话，指令里写清：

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

| nf_state 返回 | 含义 | 你该做什么 |
|---|---|---|
| `working` | 在跑 | 去做自己的事，别等 |
| `waiting` + 有 openQuestion | 在等你回答 | `nf_questions` → `nf_answer` |
| `waiting` + 无问题 | 在等外部动作（工具/子代理/权限） | 看 `panelState`，必要时 `nf_send` 催或 `nf_stop` 断 |
| `idle` | 这一轮结束了 | `nf_search` 捞输出，判定 |

### 4. 验收靠证据，不靠它的自述

它说「完成」不算数。用 `nf_search` 捞实际输出，核对：

- 提交 SHA 是否真存在
- 编译是否真有 `BUILD SUCCESSFUL` 原文
- 测试计数（suites/tests/failures）
- 有没有 push、有没有跳过测试、有没有改范围外的文件

不合格就再 `nf_send` 派一条「补齐证据 / 修正」的任务，而不是自己接手。

## 纠偏用 queueMode，别只会打断

```
小偏差：nf_send({..., queueMode:"tool"})      让它做完手上这步就转向
中偏差：nf_send({..., queueMode:"turn"})      等这轮结束再纠正
大偏差：nf_send({..., queueMode:"interrupt"}) 立刻刹车
彻底不行：nf_stop({id}) 然后重新 nf_send 一条干净的指令
```

## 已知坑（照做能省时间）

| 现象 | 原因与做法 |
|---|---|
| `nf_say` 报 `-32001 Request timed out` | 它内部同步等回复，长任务会超过 MCP 请求超时。**长任务一律用 `nf_send`**，后面用 `nf_state` / `nf_search` 收 |
| 会话一直显示「等待中」，但你没收到问题 | 用 `nf_state` 看 `openQuestionCount`；有就是等你答，无就是等外部动作（看 `panelState`） |
| `nf_subagents` 返回 0，但会话说派了子代理 | NarraFork 的 `Agent` 工具是**同步内联**执行，不落独立会话行。要确认结果用 `nf_search` 或 `nf_watch` |
| `nf_fork` 报 `forkMessageId or forkMessageUuid is required` | 必须指定分叉点。先用 `nf_search` 找到某条消息的 id |
| `nf_list` 没有 workspaceId 参数 | NarraFork 接口本身不支持。要看某工作区有哪些会话，用 `nf_workspace_get({id})` 读 panels |
| `nf_git` 报 `GIT_WORKSPACE_UNAVAILABLE` | 该会话的工作目录不是 Git 仓库。换一个在 Git 仓库里的会话 |
| `nf_outline` 报 404 | 该部署没有挂载 outline 模块。不要反复重试 |
| 消息历史读不到 | 内部 REST 没有 `GET /:id/messages`。只能 `nf_search` 或 `nf_watch` |
| 所有工具都报 `UNAUTHORIZED` | 令牌过期。让用户运行 `narrafork-mcp login` 重新登录 |

## 你可以自行决定的事

- 开几个会话、给什么模型、放哪个工作区
- 任务怎么拆、要不要并行、要不要派子代理
- 什么时候纠偏（用 `nf_send` 补一条，或 `nf_stop` 打断重来）
- 什么时候算验收通过

不需要事先问「要不要继续」。有结论再汇报：派了什么、收到什么、判定如何、还剩什么。
