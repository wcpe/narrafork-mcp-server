import { call } from "../api.ts";
import { fetchHistory, toTextSummary } from "../history.ts";
import { getWs } from "../ws.ts";
import { assembleAssistantText, summarizeEvent } from "./shared.ts";
import { arr, fail, num, ok, optStr, S, str, type ToolDef, type ToolHandler } from "./types.ts";

/** message 模块的 5 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_send",
		description:
			"给会话发消息并触发回合（POST /api/narrators/:id/messages）。\n\nqueueMode 必填，决定「会话正忙时这条消息什么时候被处理」：\n  turn      等当前整轮结束再作为下一轮。不打断，但长任务上可能等很久\n  tool      在下一个工具边界插入，已产出的文本与已完成调用都保留。适合中途补充信息\n  interrupt 停掉正在跑的工具立即介入。已有改动不回滚。方向错了要马上纠正时用\n\n区别只在「何时打断当前工作」，不是「发不发得出去」——三种都会送达。\n发完想知道排在第几，用 nf_monitor action=queue。\n\n" +
			"**这个工具不能用来回答会话的提问**。会话停在提问或权限确认上时，发消息只会进队列、\n" +
			"阻塞依旧；那种情况要用 nf_monitor action=questions 拿到题目，再 action=answer 作答。",
		inputSchema: S(
			{
				id: { type: "string" },
				message: { type: "string", description: "消息正文，上限 10000 字符" },
				locale: { type: "string", description: "en | zh-CN" },
				queueMode: {
					type: "string",
					description:
						"必填。turn=等整轮结束 | tool=工具边界插入 | interrupt=立刻打断。" +
						"省略会报错，因为默认 turn 会让消息在长任务上等很久。",
				},
				priority: { type: "boolean", description: "是否优先处理" },
			},
			["id", "message"],
		),
	},
	{
		name: "nf_watch",
		description:
			"订阅会话并收集这段时间内推来的事件（消息、状态变化、工具调用）。这是看它说了什么、干了什么的唯一途径——内部 REST 没有消息历史接口。",
		inputSchema: S(
			{
				id: { type: "string" },
				seconds: { type: "number", description: "收集窗口，默认 30，最大 300" },
				types: {
					type: "array",
					items: { type: "string" },
					description: "只收这些类型；省略=全部（message/stream_event/status_change/substatus_change）",
				},
			},
			["id"],
		),
	},
	{
		name: "nf_say",
		description:
			"发消息并同时订阅、收集回复，一次拿到它说了什么。比 nf_send + nf_wait_idle + nf_watch 三步省事。",
		inputSchema: S(
			{
				id: { type: "string" },
				message: { type: "string" },
				seconds: { type: "number", description: "收集窗口，默认 60，最大 300" },
			},
			["id", "message"],
		),
	},
	{
		name: "nf_messages",
		description:
			"读会话的消息历史（含它说过的话与调用过的工具）。这是看「它到底产出了什么」的正确方式——\n" +
			"nf_watch 只收订阅之后的实时推送，错过就没了。\n" +
			"\n" +
			"detail=text（默认）只给 seq/role/正文/工具名，适合快速扫读；full 带完整 blocks 与工具入参。\n" +
			"翻页：默认取最新一页；往旧读传 beforeSeq，往新读传 afterSeq（都用返回里的 nextBeforeSeq/nextAfterSeq）。\n" +
			"limit 默认 50，上限 100。",
		inputSchema: S(
			{
				id: { type: "string" },
				detail: { type: "string", description: "text（默认）| full" },
				order: { type: "string", description: "asc | desc（仅影响返回顺序）" },
				limit: { type: "number", description: "默认 50，上限 100" },
				beforeSeq: { type: "number", description: "往旧读：从这个 seq 之前开始" },
				afterSeq: { type: "number", description: "往新读：从这个 seq 之后开始" },
			},
			["id"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_tool_call",
		description: "看某次工具调用的完整详情（大载荷单独取，避免整页过大）。",
		inputSchema: S({ id: { type: "string" }, toolUseId: { type: "string" } }, ["id", "toolUseId"]),
		annotations: { readOnlyHint: true },
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
		case "nf_send": {
			const id = str(args, "id");
			const body: Record<string, unknown> = { message: str(args, "message") };
			const locale = optStr(args, "locale");
			if (locale) body.locale = locale;
			const queueMode = optStr(args, "queueMode");
			if (!queueMode) {
				// 不静默落到服务端默认 turn——那会让长任务上的消息等很久，
				// 调用方却以为"已经发出去了"。强制显式选择。
				return fail(
					"queueMode 必填，必须显式选择发送方式：\n" +
						"  turn      等当前整轮结束（不打断，但长任务上可能等很久）\n" +
						"  tool      下一个工具边界插入（中途补充信息用）\n" +
						"  interrupt 立刻打断当前工具（方向错了要马上纠正）",
				);
			}
			if (!["interrupt", "tool", "turn"].includes(queueMode)) {
				return fail("queueMode 只能是 interrupt | tool | turn");
			}
			body.queueMode = queueMode;
			if (args.priority === true) body.priority = true;
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${id}/messages`,
				body,
				write: true,
			});
			return ok({
				accepted: true,
				queueMode,
				note:
					"已受理（202）。用 nf_status 看是否 waiting/working，nf_wait_idle 等它空闲，" +
					"nf_monitor action=queue 看这条排在第几，nf_search 捞输出。",
				result: res,
			});
		}
		case "nf_watch": {
			const id = str(args, "id");
			const seconds = Math.min(num(args, "seconds", 30), 300);
			const types = arr(args, "types") ?? [
				"message_upserted",
				"block_delta",
				"status_change",
				"substatus_change",
			];
			const ws = getWs(cfg);
			await ws.subscribe([id]);
			const events = (await ws.collect(id, types, seconds * 1000)) as Record<string, unknown>[];
			const assistantText = assembleAssistantText(events);
			return ok({
				id,
				windowSeconds: seconds,
				count: events.length,
				...(assistantText ? { assistantText } : {}),
				events: events.map(summarizeEvent),
				...(events.length === 0
					? {
							hint:
								"这段时间没有推送。可能它已经跑完且没有新动作；试试加大 seconds，或先 nf_send 触发一轮再 watch。",
						}
					: {}),
			});
		}
		case "nf_say": {
			const id = str(args, "id");
			const seconds = Math.min(num(args, "seconds", 60), 300);
			const ws = getWs(cfg);
			await ws.subscribe([id]);
			const res = await call(cfg, {
				method: "POST",
				path: `/api/narrators/${id}/messages`,
				body: { message: str(args, "message") },
				write: true,
			});
			const events = (await ws.collect(
				id,
				["message_upserted", "block_delta", "status_change", "substatus_change"],
				seconds * 1000,
			)) as Record<string, unknown>[];
			const assistantText = assembleAssistantText(events);
			const lastStatus = [...events].reverse().find((e) => e.type === "status_change");
			return ok({
				accepted: true,
				id,
				windowSeconds: seconds,
				sentMessageId: (res as Record<string, unknown>)?.id,
				...(assistantText ? { assistantText } : {}),
				finalStatus: lastStatus?.status ?? null,
				eventCount: events.length,
				events: events.map(summarizeEvent),
				...(assistantText
					? {}
					: {
							hint: "没收到正文增量。可能窗口内还没开始回答：加长 seconds 或改用 nf_watch 继续观察。",
						}),
			});
		}
		case "nf_messages": {
			const id = str(args, "id");
			const detail = optStr(args, "detail") ?? "text";
			if (detail !== "text" && detail !== "full") return fail("detail 只能是 text | full");

			const beforeSeq = typeof args.beforeSeq === "number" ? args.beforeSeq : undefined;
			const afterSeq = typeof args.afterSeq === "number" ? args.afterSeq : undefined;
			if (beforeSeq !== undefined && afterSeq !== undefined) {
				return fail("beforeSeq 与 afterSeq 只能给一个：往旧读用 beforeSeq，往新读用 afterSeq");
			}

			const limit = typeof args.limit === "number" ? args.limit : undefined;
			const page = await fetchHistory(cfg, id, { beforeSeq, afterSeq, limit });

			const ordered =
				(optStr(args, "order") ?? "asc") === "desc" ? [...page.messages].reverse() : page.messages;

			return ok({
				narratorId: page.narratorId,
				count: ordered.length,
				...(page.minSeq !== undefined ? { minSeq: page.minSeq } : {}),
				...(page.maxSeq !== undefined ? { maxSeq: page.maxSeq } : {}),
				hasPrev: page.hasPrev,
				hasNext: page.hasNext,
				messages: detail === "full" ? ordered : ordered.map((m) => toTextSummary(m)),
				note:
					"正文可能为空但 tools 非空——那是它只调了工具、没有文字输出。" +
					(page.hasPrev ? "往旧读传 beforeSeq 继续。" : "") +
					(page.hasNext ? "往新读传 afterSeq 继续。" : ""),
				...(page.nextBeforeSeq !== undefined && page.hasPrev
					? { nextBeforeSeq: page.nextBeforeSeq }
					: {}),
				...(page.nextAfterSeq !== undefined && page.hasNext ? { nextAfterSeq: page.nextAfterSeq } : {}),
			});
		}
		case "nf_tool_call": {
			return ok(
				await call(cfg, {
					path: `/api/narrators/${str(args, "id")}/tool-calls/${str(args, "toolUseId")}`,
				}),
			);
		}
		default:
			return null;
	}
};
