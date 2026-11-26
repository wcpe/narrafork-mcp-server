import { call } from "../api.ts";
import { requireReflectionLevel } from "../reflection.ts";
import type { NarratorRow } from "./shared.ts";
import { pickNarrator, waitIdle } from "./shared.ts";
import {
	arr,
	fail,
	num,
	ok,
	optNum,
	optStr,
	S,
	str,
	type ToolDef,
	type ToolHandler,
} from "./types.ts";

/** agent 模块的 11 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_subagents",
		description:
			"列出某个会话派生出来的子代理（按父会话过滤）。返回每个子代理的 id、模型、状态、当前任务。",
		inputSchema: S({ parentId: { type: "string" }, limit: { type: "number" } }, ["parentId"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_set_subagent_model",
		description:
			"限制某会话派子代理时能用的模型（PUT /:id/custom-traits/subagent-model-restriction）。传空数组=取消限制。",
		inputSchema: S({ id: { type: "string" }, models: { type: "array", items: { type: "string" } } }, [
			"id",
			"models",
		]),
	},
	{
		name: "nf_status",
		description: "看会话当前任务与面板状态：是否在跑、跑到第几步、有没有待处理的东西。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_wait_idle",
		description: "阻塞等会话跑完当前回合（轮询其状态直到 idle 或超时）。用来替代自己写轮询循环。",
		inputSchema: S(
			{
				id: { type: "string" },
				timeout_seconds: { type: "number", description: "默认 300，最大 1800" },
				poll_seconds: { type: "number", description: "默认 2" },
			},
			["id"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_state",
		description:
			"把会话当前状态规范化成一目了然的快照：status（idle/working/waiting/archived）、是否等待人工、待答问题数、当前任务、面板待处理项。用于判断它是在跑、在等你回答、还是闲下来了。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_questions",
		description:
			'列出需要人工处理的事项。省略 id 时跨全部会话查询（走 /api/narrators/human-attention 统一收件箱），给 id 则只看该会话。收件箱同时包含阻塞式提问、权限确认和 outline 待办——比只查 questions 表更全，是发现"哪个会话卡住了"的正确入口。拿到后：提问类用 nf_question 看选项、nf_answer 作答；权限类看 summary 决定。注意回答问题是作答，不是往消息队列发消息。',
		inputSchema: S({
			id: { type: "string", description: "会话 id；省略则跨全部会话查询统一收件箱" },
			status: {
				type: "string",
				description: "会话内查询时按状态过滤：open|answered|dismissed|withdrawn",
			},
			filter: { type: "string", description: "会话内查询时用 filter；与 status 二选一" },
			cursor: { type: "string" },
			limit: { type: "number" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_question",
		description:
			"取单个待处理事项的详情（含选项）。questionId 既可以是 questions 表的问题 id，也可以是 nf_questions 返回的 attentionId（形如 permission:xxx）。后者对阻塞式提问才有效——AskUserQuestion 的阻塞项不在 questions 表里，只查表会 404。",
		inputSchema: S({ id: { type: "string" }, questionId: { type: "string" } }, ["id", "questionId"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_answer",
		description:
			"回答提问，让它继续跑。questionId 可以是 questions 表的问题 id，也可以是 nf_questions 返回的 attentionId（形如 permission:xxx，用于阻塞式 AskUserQuestion）。answers 是 {问题键: 答案文本} 映射，键通常用选项 header 或题目 header。阻塞式提问走 /permissions/:requestId/approve 并携带 answers。",
		inputSchema: S(
			{
				id: { type: "string" },
				questionId: { type: "string", description: "问题 id 或 attentionId（permission:xxx）" },
				answers: { type: "object", description: '形如 {"今天吃什么":"面条"}' },
				annotations: {
					type: "object",
					description: "可选，{键:{preview?,notes?}}，仅 questions 表路径支持",
				},
			},
			["id", "questionId", "answers"],
		),
	},
	{
		name: "nf_question_dismiss",
		description: "关闭/忽略一个问题（action=dismiss 或 ignore）。",
		inputSchema: S(
			{
				id: { type: "string" },
				questionId: { type: "string" },
				action: { type: "string", description: "dismiss | ignore" },
			},
			["id", "questionId", "action"],
		),
	},
	{
		name: "nf_fork",
		description:
			"从会话派生一个独立的子代理（fork）。可选从某条消息处分叉。新会话独立演进，用于并行探索。",
		inputSchema: S(
			{
				id: { type: "string", description: "源会话 id" },
				title: { type: "string", description: "新会话标题" },
				forkMessageUuid: { type: "string", description: "从哪条消息处分叉（uuid）" },
				forkMessageId: { type: "string", description: "从哪条消息处分叉（消息 id）" },
			},
			["id"],
		),
	},
	{
		name: "nf_fork_messages",
		description: "按指定消息集合派生一个新会话（只带这几条上下文）。",
		inputSchema: S(
			{
				id: { type: "string" },
				messageIds: { type: "array", items: { type: "string" } },
				title: { type: "string" },
			},
			["id", "messageIds"],
		),
	},
	{
		name: "nf_reflection",
		description:
			"设置会话的危险反思级别（PATCH /:id/reflection-overrides）。" +
			"dangerReflection 必填，且只能是 light / standard / strict 之一——" +
			"本服务不接受 inherit（跟随全局，防护会随全局静默消失）" +
			"或 off（彻底关闭，等于允许不经思考执行不可逆操作）。" +
			"危险反思控制 reset / push / 删除这类操作执行前是否强制先反思。",
		inputSchema: S(
			{
				id: { type: "string", description: "会话 id" },
				dangerReflection: {
					type: "string",
					description: "light | standard | strict（必填，不接受 inherit / off）",
				},
				planReflectionAutoApprove: {
					type: "string",
					description: "可选：on | off | inherit",
				},
				questionReflection: {
					type: "string",
					description: "可选：on | off | inherit",
				},
				autoContinuation: {
					type: "string",
					description: "可选：inherit | always | blockStop | protectedOnly | off",
				},
			},
			["id", "dangerReflection"],
		),
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
		case "nf_subagents": {
			const parentId = str(args, "parentId");
			const raw = (await call(cfg, {
				path: "/api/narrators",
				query: { limit: num(args, "limit", 100) },
			})) as unknown[] | { items?: NarratorRow[] };
			const items: NarratorRow[] = Array.isArray(raw) ? (raw as NarratorRow[]) : (raw.items ?? []);
			const subs = items.filter((n) => n.parentNarratorId === parentId);
			return ok({
				parentId,
				count: subs.length,
				subagents: subs.map(pickNarrator),
			});
		}
		case "nf_set_subagent_model": {
			const id = str(args, "id");
			const models = arr(args, "models") ?? [];
			const res = await call(cfg, {
				method: "PUT",
				path: `/api/narrators/${id}/custom-traits/subagent-model-restriction`,
				body: { models },
				write: true,
			});
			return ok({ updated: true, id, models, result: res });
		}
		case "nf_status": {
			const id = str(args, "id");
			const [detail, task, panel] = await Promise.all([
				call(cfg, { path: `/api/narrators/${id}` }).catch((e) => ({ error: (e as Error).message })),
				call(cfg, { path: `/api/narrators/${id}/tasks/current` }).catch(() => null),
				call(cfg, { path: `/api/narrators/${id}/panel-state` }).catch(() => null),
			]);
			// 把最常用的几个字段提到顶层：调用方几乎总是先看 status，
			// 只给嵌套的 detail 会让人误读成 undefined。
			const d = (detail ?? {}) as Record<string, unknown>;
			const status = typeof d.status === "string" ? d.status.toLowerCase() : "unknown";
			return ok({
				id,
				title: d.title,
				status,
				substatus: d.substatus ?? [],
				isRunning: status === "working",
				waitingForHuman: status === "waiting",
				lastStopReason: d.lastStopReason,
				errorMessage: d.errorMessage,
				model: d.model,
				permissionMode: d.permissionMode,
				cwd: d.cwd,
				detail,
				currentTask: task,
				panelState: panel,
			});
		}
		case "nf_wait_idle": {
			const timeout = Math.min(num(args, "timeout_seconds", 300), 1800) * 1000;
			const poll = Math.max(500, num(args, "poll_seconds", 2) * 1000);
			const res = await waitIdle(cfg, str(args, "id"), timeout, poll);
			return ok(res);
		}
		case "nf_state": {
			const id = str(args, "id");
			// 三路并发：会话详情、当前任务、面板状态；问题数单独查，失败不影响主体
			const [detail, task, panel, questions] = await Promise.all([
				call(cfg, { path: `/api/narrators/${id}` }).catch((e) => ({ error: (e as Error).message })),
				call(cfg, { path: `/api/narrators/${id}/tasks/current` }).catch(() => null),
				call(cfg, { path: `/api/narrators/${id}/panel-state` }).catch(() => null),
				call(cfg, {
					path: `/api/narrators/${id}/questions`,
					query: { status: "open", limit: 20 },
				}).catch(() => null),
			]);
			const d = detail as Record<string, unknown>;
			const status = String(d?.status ?? "unknown").toLowerCase();
			const q = questions as { items?: unknown[]; openCount?: number } | null;
			const openCount = typeof q?.openCount === "number" ? q.openCount : (q?.items?.length ?? 0);
			// waiting 不等于"在等你回答问题"：会话也可能在等外部动作、等权限确认、
			// 或者仅仅是上一轮结束后的残留状态。只有确实存在待答问题时才算等人。
			const hasQuestions = openCount > 0;
			const waitingForHuman = hasQuestions;
			// 说不清在等什么时如实说明，不要编一个原因让人按错误方向处理
			const waitingReason = hasQuestions
				? `有 ${openCount} 个待答问题，用 nf_questions 查看、nf_answer 作答`
				: status === "waiting"
					? "状态为 waiting 但没有待答问题：可能在等外部动作/权限确认，或为残留状态。可用 nf_status 看 currentTask 与 panelState"
					: undefined;
			return ok({
				id,
				title: d?.title,
				status,
				// 这四项直接对应界面上的观感
				isRunning: status === "working",
				waitingForHuman,
				waitingReason,
				openQuestionCount: openCount,
				archived: status === "archived",
				statusLabel:
					status === "waiting"
						? hasQuestions
							? "等待中（有问题是待你回答）"
							: "等待中（无待答问题，原因见 waitingReason）"
						: status === "working"
							? "在跑"
							: status === "idle"
								? "空闲"
								: status,
				model: d?.model,
				currentTask: task,
				panelState: panel,
				openQuestions: q?.items ?? [],
			});
		}
		case "nf_questions": {
			const id = optStr(args, "id");
			// 不传 id：走统一收件箱。这是发现"有会话卡住"的唯一可靠入口——
			// 只查 questions 表会漏掉阻塞式提问（它们记在 human-attention 的
			// permission 来源下），表现为"界面在等，工具却报没有问题"。
			if (!id) {
				const page = (await call(cfg, {
					path: "/api/narrators/human-attention",
					query: { cursor: optStr(args, "cursor"), limit: optNum(args, "limit") },
				})) as { items?: Record<string, unknown>[]; nextCursor?: string | null };
				const items = page.items ?? [];
				const blocking = items.filter((i) => i.blocking === true).length;
				return ok({
					scope: "all",
					count: items.length,
					blockingCount: blocking,
					nextCursor: page.nextCursor ?? null,
					items: items.map((i) => ({
						narratorId: i.narratorId,
						narratorTitle: i.narratorTitle,
						// attentionId 是作答/处理时要回传的标识
						attentionId: i.id,
						source: i.source,
						kind: i.kind,
						blocking: i.blocking,
						canAct: i.canAct,
						toolName: i.toolName,
						summary: typeof i.summary === "string" ? i.summary.slice(0, 400) : i.summary,
						createdAt: i.createdAt,
					})),
					hint:
						items.length > 0
							? `有 ${blocking} 项阻塞中。source=questions 的用 nf_question + nf_answer 处理；source=permission 的看 summary 判断。`
							: "当前没有等待人工处理的事项。",
				});
			}
			const query: Record<string, string | number | undefined> = {
				cursor: optStr(args, "cursor"),
				limit: optNum(args, "limit"),
			};
			const filter = optStr(args, "filter");
			const status = optStr(args, "status");
			if (filter) query.filter = filter;
			else if (status) query.status = status;
			return ok(await call(cfg, { path: `/api/narrators/${id}/questions`, query }));
		}
		case "nf_question": {
			const questionId = str(args, "questionId");
			// 阻塞式提问（AskUserQuestion）不在 questions 表里，只存在运行时内存中，
			// 必须走 human-attention 单项接口，否则会 404。
			if (questionId.includes(":")) {
				const detail = (await call(cfg, {
					path: `/api/narrators/human-attention/${encodeURIComponent(questionId)}`,
				})) as { item?: Record<string, unknown>; permission?: Record<string, unknown> };
				const input = detail.permission?.inputJson as
					| { questions?: Record<string, unknown>[] }
					| undefined;
				const questions = input?.questions ?? [];
				return ok({
					attentionId: questionId,
					narratorId: detail.item?.narratorId,
					narratorTitle: detail.item?.narratorTitle,
					kind: detail.item?.kind,
					toolName: detail.item?.toolName,
					canAct: detail.item?.canAct,
					// 把题目与选项摊平，调用方不必再解开 inputJson 的嵌套
					questions: questions.map((q, i) => ({
						index: i,
						header: q.header,
						description: q.description,
						multiSelect: q.multiSelect ?? false,
						options: Array.isArray(q.options)
							? (q.options as Record<string, unknown>[]).map((o) => ({
									header: o.header,
									description: o.description,
								}))
							: [],
					})),
					raw: input,
				});
			}
			return ok(
				await call(cfg, {
					path: `/api/narrators/${str(args, "id")}/questions/${questionId}`,
				}),
			);
		}
		case "nf_answer": {
			const answers = (args.answers as Record<string, string>) ?? {};
			const questionId = str(args, "questionId");
			// 阻塞式提问：不在 questions 表里，走权限决议接口，answers 一并带上。
			// requestId 就是 attentionId 去掉 "permission:" 前缀的部分。
			if (questionId.includes(":")) {
				const requestId = questionId.slice(questionId.indexOf(":") + 1);
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/permissions/${encodeURIComponent(requestId)}/approve`,
					body: { decision: "allow", answers },
					write: true,
				});
				return ok({ answered: true, via: "permissions/approve", requestId, result: res });
			}
			const body: Record<string, unknown> = { answers };
			if (args.annotations && typeof args.annotations === "object") {
				body.annotations = args.annotations;
			}
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${str(args, "id")}/questions/${questionId}/answer`,
				body,
				write: true,
			});
			return ok({ answered: true, via: "questions/answer", result: res });
		}
		case "nf_question_dismiss": {
			const action = str(args, "action");
			if (action !== "dismiss" && action !== "ignore") {
				return fail("action 只能是 dismiss 或 ignore");
			}
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${str(args, "id")}/questions/${str(args, "questionId")}/${action}`,
				body: {},
				write: true,
			});
			return ok({ [action]: true, result: res });
		}
		case "nf_fork": {
			// 实测：POST /:id/fork 要求 forkMessageId 或 forkMessageUuid，不能空体
			const body: Record<string, unknown> = {};
			const title = optStr(args, "title");
			if (title) body.title = title;
			const from = optStr(args, "forkMessageUuid");
			if (from) body.forkMessageUuid = from;
			const fromId = optStr(args, "forkMessageId");
			if (fromId) body.forkMessageId = fromId;
			if (!from && !fromId) {
				return fail(
					"fork 需要一个分叉点：给 forkMessageUuid（消息 uuid）或 forkMessageId。可以先用 nf_search 找到某条消息拿到 id。",
				);
			}
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${str(args, "id")}/fork`,
				body,
				write: true,
			});
			const created = res as NarratorRow;
			return ok({
				forked: true,
				...pickNarrator(created),
				next: created?.id ? `用 nf_say 给它派任务：{id:"${created.id}"}` : undefined,
			});
		}
		case "nf_fork_messages": {
			const ids = arr(args, "messageIds") ?? [];
			if (ids.length === 0) return fail("messageIds 不能为空");
			const body: Record<string, unknown> = { messageIds: ids };
			const title = optStr(args, "title");
			if (title) body.title = title;
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${str(args, "id")}/fork-messages`,
				body,
				write: true,
			});
			return ok({ forked: true, ...pickNarrator(res as NarratorRow) });
		}
		case "nf_reflection": {
			const id = str(args, "id");
			// 服务端字段名带 Override 后缀；工具参数名去掉它，对调用方更直观
			const body: Record<string, unknown> = {
				dangerReflectionOverride: requireReflectionLevel(args.dangerReflection),
			};
			const plan = optStr(args, "planReflectionAutoApprove");
			if (plan) body.planReflectionAutoApproveOverride = plan;
			const question = optStr(args, "questionReflection");
			if (question) body.questionReflectionOverride = question;
			const auto = optStr(args, "autoContinuation");
			if (auto) body.autoContinuationOverride = auto;

			const res = await call(cfg, {
				method: "PATCH",
				path: `/api/narrators/${id}/reflection-overrides`,
				body,
				write: true,
			});
			return ok({
				updated: true,
				id,
				dangerReflection: body.dangerReflectionOverride,
				result: res,
			});
		}
		default:
			return null;
	}
};
