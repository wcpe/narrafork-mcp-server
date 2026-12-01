---
name: narrafork-discover
description: 面对 narrafork-mcp 的几十个 nf_* 工具不知该用哪个时，用 nf_help 建立全局认识再动手。当工具目录太大只能探测式读取、不确定某个意图对应什么工具、或需要确认某工具的参数签名时使用。
---

# 不知道该用哪个工具时

你有 `narrafork-mcp` 这个 MCP，工具名以 `nf_` 开头，数量在 47 个以上。

工具目录很重（序列化后两万多字符），很多客户端不会一次塞进上下文，而是写到临时文件里让模型按需读。**你不必逐个读文件确认签名**——先用 `nf_help` 建立全局认识。

## 第一步永远是 nf_help

```
nf_help()                          → 全部工具分组 + 常见意图 → 该做什么
nf_help({topic:"nf_fs"})           → 该工具的完整描述与参数 schema
nf_help({topic:"文件"})             → 只列这一组
nf_help({topic:"grep"})            → 按关键词模糊匹配
```

**这比你凭猜测调用、被参数校验打回来的往返成本低得多。**

## 意图 → 工具速查

| 我想…… | 用这些 |
|---|---|
| 知道这台机器能干什么 | `nf_sysinfo` —— CPU/内存/磁盘/已装运行时（node/java/gradle/docker…） |
| 知道有哪些项目、在哪 | `nf_projects` |
| 确认能不能连上 | `nf_ping` |
| 让它干活 | `nf_create` 建会话 → `nf_send` 派任务 → `nf_status` 看进度 |
| 一次派多件事 | `nf_dispatch({tasks:[...]})` → `nf_collect({dispatchId})` |
| 看它跑到哪了 | `nf_status`（轻量）/ `nf_wait_idle`（等结束）/ `nf_watch`（看实时输出） |
| 看它说了什么、产出在哪 | `nf_monitor({action:"messages", id})` ← 首选，能翻页；`nf_search` 单会话搜 / `nf_search_all` 跨会话 |
| 它卡住不动了 | `nf_monitor({action:"questions"})` → 项上直接带题目与选项 → `nf_monitor({action:"answer"})` 作答 |
| 在代码库里找文本 | `nf_fs({action:"grep", path, pattern})` —— 本机执行，不消耗会话回合 |
| 按文件名找 | `nf_fs({action:"glob", pattern:"*.ts"})` |
| 读一个文件 | `nf_fs({action:"preview", path})` |
| 改文件 | 优先 `nf_send` 派给会话；确认唯一替换时用 `nf_fs({action:"edit", ...})` |
| 看 git 状态/提交 | `nf_git({id, action:"status"|"diff"|"commit"|...})` |
| 让它危险操作前先反思 | `nf_reflection({id, dangerReflection:"light"})` |
| 收掉不用的会话 | `nf_session({action:"archive", id})` —— 归档不删数据；`undo:true` 恢复；`status:"archived"` 列出已归档 |
| 还剩多少额度 | `nf_usage({action:"stats"})` |

## 建会话时的三个选择题

`nf_session({action:"create"})` 有三个参数直接影响结果，别一律留空：

**权限模式（默认 `bypassPermissions`，通常别改）**

| 模式 | 语义 |
|---|---|
| `bypassPermissions` | 危险操作交反思循环由模型自决。**无人值守会话的正确选择** |
| `readOnly` | 只读。纯探索用 |
| `dontAsk` | 需确认的直接拒绝。宁可失败也不越权 |
| `acceptEdits` | 自动接受编辑，其它仍确认。**远程会话别用**，没人可点会卡死 |
| `default` | 跟全局默认，远程时行为不确定 |

`bypassPermissions` 不等于跳过检查：灾难性命令仍被拒，反思无法决策时默认取消。

**模型** —— 机械动用轻量模型，架构/排查用强模型。`nf_env({action:"models"})` 查可用的。

**思考强度** —— `none|low|medium|high|xhigh|max`。机械操作 `low` 更快，架构/疑难 `high`，
`max` 只在确有极致要求时用（更慢更贵）。

**要不要先规划** —— `startInPlanMode:"true"` 让会话先出方案。任务含糊或改动面大时值得，
执行明确的活（跑测试、改名）则不必，规划会多花一轮。

## 几个容易踩的点

**`nf_devices` 返回 `[]` 不代表出错。** 它列的是你另外注册的远程执行设备。这台机器用的是内置 `local` 执行器，不会出现在那个列表里——建会话照常工作。

**`nf_messages` 走 `pretext-document` 分页接口，可用。** 默认取最新一页（`limit` 上限 100），往旧翻传 `beforeSeq`、往新翻传 `afterSeq`。注意正文在 `blocks` 里：`contentText` 常为 null，只读它会是空白。`detail:"full"` 才带工具入参。

**卡住不动时先想是不是在等你作答。** 往 `nf_send` 里塞消息只会排队，解不开阻塞。用 `nf_monitor({action:"questions"})` 看题目——待答项会直接带 `questions` 字段（题目 header、问句、选项 header）。作答格式是 `{题目 header: 选项 header}`，两边都用 header 原文。服务端对不上时会静默降级成"默认选第一项"，所以务必核对，别指望它报错。

**`nf_fs` 的写动作对版本有要求。** `write` / `edit` 较宽松，`delete` / `mkdir` / `rename` 需要 NarraFork ≥ 0.9.16。报「当前 NarraFork 上不可用」时**不要重试**——那是缺接口，不是路径问题。换 `nf_send` 派给会话做。

**`nf_reflection` 不接受 `inherit` 与 `off`。** 只能显式选 `light` / `standard` / `strict`。传错会被拦在请求发出之前。

**远程模式（HTTP）下 `nf_login` / `nf_mfa_verify` 不存在是正常的。** 令牌由服务端持有，客户端不该能覆盖它。

## 探索的正确顺序

不确定时按这个顺序，不要跳步：

```text
1. nf_help()                    建立全局认识（一次调用）
2. nf_ping()                    确认连得上
3. nf_sysinfo()                 确认机器会做什么
4. nf_help({topic:"xxx"})       只对要用的工具问细节
5. 真正调用
```

前四步都是只读的，加起来比盲目试错的代价小得多。

## 与其它 skill 的分工

| skill | 讲什么 |
|---|---|
| **本文（discover）** | 有什么工具、该用哪个 |
| `narrafork-orchestrator` | 怎么派活、并行调度、验收结果 |
| `narrafork-mcp-cli` | 怎么部署、配置、排障 |

先确认工具，再学用法，最后才需要部署知识。
