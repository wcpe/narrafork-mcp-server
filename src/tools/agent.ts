import { call } from "../api.ts";
import type { Config } from "../config.ts";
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
			"列出需要人工处理的事项。省略 id 时跨全部会话查询（走 /api/narrators/human-attention 统一收件箱），给 id 则只看该会话。\n" +
			"收件箱同时包含阻塞式提问、权限确认和 outline 待办——比只查 questions 表更全，是发现「哪个会话卡住了」的正确入口。\n" +
			"\n" +
			"**待答类项目直接带 questions 字段**（题目 header、问句、选项 header 都摊平在项上），\n" +
			"一次调用就能决定答什么，不必再调 nf_question。若某项没有 questions 字段，说明它不是待答题目。\n" +
			"\n" +
			"作答格式：nf_answer 的 answers 是 {题目 header: 选中的选项 header}。\n" +
			"缺值会默认取第一个选项——所以不要传空答案，那等于替人做决定。\n" +
			"\n" +
			"**回答问题是作答，不是发消息。** 用 nf_send 只会把文本排进队列，阻塞依旧解不开。",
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
			"回答提问，让它继续跑。**这是解开阻塞的唯一正确方式**，发消息替代不了。\n" +
			"\n" +
			"questionId 用 nf_questions 返回的 attentionId（形如 permission:xxx），或 questions 表的问题 id。\n" +
			"answers 是 {题目 header: 选中的选项 header}——两个都用 header，不是序号也不是 id。\n" +
			"多选题目可传逗号分隔的多个 header。\n" +
			"\n" +
			"服务端对缺值会默认取第一个选项，所以务必把每个题目都填上，别让它替你选。",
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

/**
 * 取一条阻塞式请求的题目与选项。
 *
 * 为什么需要：human-attention 列表项对 AskUserQuestion 的 summary 实测是空字符串，
 * 只有单项详情里的 permission.inputJson.questions 才有题目。调用方如果只看列表，
 * 会拿到一条"什么都没有"的待办，无从作答。
 *
 * 只读、失败即返回空——内联失败不该让整个列表查询失败，调用方仍可用 nf_question 补查。
 */
async function loadInlineQuestions(
	cfg: Config,
	attentionId: string,
): Promise<Record<string, unknown>[]> {
	try {
		const detail = (await call(cfg, {
			path: `/api/narrators/human-attention/${encodeURIComponent(attentionId)}`,
		})) as { permission?: { inputJson?: { questions?: Record<string, unknown>[] } } };
		const questions = detail.permission?.inputJson?.questions;
		if (!Array.isArray(questions)) return [];
		return questions.map((q, i) => ({
			index: i,
			// header 既是给人看的标题，也是 nf_answer 里 answers 的键
			header: q.header,
			question: q.question,
			description: q.description,
			multiSelect: q.multiSelect ?? false,
			// 选项的 header 就是作答时该填的值
			options: Array.isArray(q.options)
				? (q.options as Record<string, unknown>[]).map((o) => ({
						header: o.header,
						description: o.description,
					}))
				: [],
		}));
	} catch {
		return [];
	}
}

/**
 * 校验作答的键与值能否精确对上题目与选项。
 *
 * 存在的理由：服务端归一化是静默降级的——
 *   键对不上 → 把你传的原文当自由文本；
 *   值对不上或缺失 → 退化成第一个选项。
 * 两件事都不报错，后果却是"替用户做了他没做过的选择"。
 * 所以宁可在这里失败，也不让一次拼写错误变成一次无声的决定。
 *
 * 多选允许逗号分隔多个选项 header。
 */
async function validateAnswers(
	cfg: Config,
	attentionId: string,
	answers: Record<string, string>,
): Promise<{ error?: string }> {
	let questions: Record<string, unknown>[] = [];
	try {
		const detail = (await call(cfg, {
			path: `/api/narrators/human-attention/${encodeURIComponent(attentionId)}`,
		})) as { permission?: { inputJson?: { questions?: Record<string, unknown>[] } } };
		questions = detail.permission?.inputJson?.questions ?? [];
	} catch {
		// 查不到详情就不拦：可能是非提问类请求，交给服务端判断
		return {};
	}
	if (questions.length === 0) return {};

	const keys = Object.keys(answers);
	if (keys.length === 0) {
		return {
			error:
				"answers 为空。服务端对缺值会默认选第一个选项，等于替人做了决定。\n" +
				"请给每个题目都填一个选项 header。",
		};
	}

	const problems: string[] = [];
	for (const q of questions) {
		const qHeader = typeof q.header === "string" ? q.header : "";
		const options = Array.isArray(q.options)
			? (q.options as Record<string, unknown>[])
					.map((o) => (typeof o.header === "string" ? o.header : ""))
					.filter(Boolean)
			: [];
		const multi = q.multiSelect === true;

		// 键必须精确等于某个题目 header
		if (!Object.hasOwn(answers, qHeader)) {
			problems.push(`缺少题目「${qHeader}」的答案（键要对上题目 header，注意空格）`);
			continue;
		}

		const raw = answers[qHeader];
		const picked = String(raw ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);

		if (picked.length === 0) {
			problems.push(`题目「${qHeader}」的答案为空，服务端会默认选第一项「${options[0] ?? "?"}」`);
			continue;
		}
		if (multi && picked.length > options.length) {
			problems.push(
				`题目「${qHeader}」是多选，但给了 ${picked.length} 个值，选项只有 ${options.length} 个`,
			);
		}
		const bad = picked.filter((p) => !options.includes(p));
		if (bad.length > 0) {
			problems.push(
				`题目「${qHeader}」里没有选项 ${bad.map((b) => `「${b}」`).join("、")}。可选：` +
					options.map((o) => `「${o}」`).join(" / "),
			);
		}
	}

	// 多给了不存在的题目键也算问题：它会被当成自由文本，通常不是本意
	const validHeaders = new Set(questions.map((q) => (typeof q.header === "string" ? q.header : "")));
	const extra = keys.filter((k) => !validHeaders.has(k));
	if (extra.length > 0) {
		problems.push(
			`answers 里有对不上任何题目的键：${extra.map((k) => `「${k}」`).join("、")}。` +
				`正确键：${[...validHeaders].map((h) => `「${h}」`).join(" / ")}`,
		);
	}

	return problems.length > 0
		? { error: `答案与题目对不上，已拒绝提交：\n- ${problems.join("\n- ")}` }
		: {};
}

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

				/*
				 * 内联题目。
				 *
				 * 收件箱只给 summary，而阻塞式 AskUserQuestion 的 summary 实测是**空字符串**，
				 * 题目与选项躺在 human-attention 的单项详情里。原先要求调用方再走一次
				 * nf_question——但拿到一条没有任何内容的待办时，最自然的反应是"那我发消息
				 * 问问"，于是消息进了队列，题目一直没人答。
				 *
				 * 这里直接补上：只对 permission: 前缀的存活项查详情，把题目与选项摊平
				 * 附在项上，一次调用即可决定答什么。
				 */
				const enriched = await Promise.all(
					items.map(async (i) => {
						const base: Record<string, unknown> = {
							narratorId: i.narratorId,
							narratorTitle: i.narratorTitle,
							// attentionId 是作答时要回传的标识
							attentionId: i.id,
							source: i.source,
							kind: i.kind,
							blocking: i.blocking,
							canAct: i.canAct,
							toolName: i.toolName,
							summary: typeof i.summary === "string" ? i.summary.slice(0, 400) : i.summary,
							createdAt: i.createdAt,
						};
						const attentionId = typeof i.id === "string" ? i.id : "";
						if (!attentionId.startsWith("permission:")) return base;
						const qs = await loadInlineQuestions(cfg, attentionId);
						return qs.length > 0 ? { ...base, questions: qs } : base;
					}),
				);

				const withQuestions = enriched.filter((i) => "questions" in i).length;
				return ok({
					scope: "all",
					count: enriched.length,
					blockingCount: blocking,
					nextCursor: page.nextCursor ?? null,
					items: enriched,
					hint:
						enriched.length === 0
							? "当前没有等待人工处理的事项。"
							: withQuestions > 0
								? `有 ${blocking} 项阻塞中，其中 ${withQuestions} 项直接带 questions（题目与选项已在项上）。` +
									"作答用 nf_answer：answers 的键是题目 header，值选一个选项 header。" +
									"不要用 nf_send——那是排队发消息，解不开阻塞。"
								: `有 ${blocking} 项阻塞中，但没有待答题目，看 summary 判断怎么处理。`,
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

				/*
				 * 先校验答案的键与值。
				 *
				 * 服务端的归一化是**静默降级**的：
				 *   exact ?? stringParts[0] ?? fallback
				 * 键对不上 → 退化成"把你传的原文当自由文本"；
				 * 值对不上或缺 → 退化成 headers[0]，也就是**默认选第一个选项**。
				 *
				 * 两者都不报错。agent 少打一个空格，用户就会被"自动选中"某个选项，
				 * 而且没人知道他其实没选。这种错误必须在这里拦住。
				 */
				const guard = await validateAnswers(cfg, questionId, answers);
				if (guard.error) return fail(guard.error);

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
