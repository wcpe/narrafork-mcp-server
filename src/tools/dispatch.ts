import { ApiError, call } from "../api.ts";
import { DEFAULT_REFLECTION_LEVEL } from "../reflection.ts";
import { DEFAULT_PERMISSION_MODE } from "../scheduling.ts";
import type { NarratorRow } from "./shared.ts";
import { TERMINAL_STATUS } from "./shared.ts";
import { arr, fail, ok, optNum, optStr, S, str, type ToolDef, type ToolHandler } from "./types.ts";

/**
 * 批量派活的编排状态。
 *
 * 只存在进程内存里：dispatch 是「这一次编排」的临时账本，进程重启就该重来。
 * 真的需要跨重启追溯，会话本身在 NarraFork 里是持久化的，用 nf_list 找即可。
 * 加 TTL 是因为 HTTP 模式下进程长驻，不清理会无限增长。
 */
interface DispatchRecord {
	id: string;
	createdAt: number;
	/** 每个任务对应的会话 id；失败的项 id 为 null 并带 error */
	items: Array<{ label: string; narratorId: string | null; error?: string }>;
}

const DISPATCH_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时
const dispatches = new Map<string, DispatchRecord>();

/** 生成一个短 id：时间戳 + 随机，够用且无需依赖 uuid */
function newDispatchId(): string {
	return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 清掉过期记录，避免 HTTP 长驻进程里无限增长 */
function pruneDispatches(): void {
	const now = Date.now();
	for (const [key, rec] of dispatches) {
		if (now - rec.createdAt > DISPATCH_TTL_MS) dispatches.delete(key);
	}
}

/** dispatch 模块的 2 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_dispatch",
		description:
			"一次把多条任务并行派给多个会话，立即返回不等结果。这是给你这种「一次只能推进一件事、没有子代理」的客户端准备的：用一次调用换掉 N 次 nf_send，并行发生在 NarraFork 内部而不占用你的回合。每个任务可指定已有会话 id，或给 title 让它新建。返回 dispatchId，之后用 nf_collect 汇总结果。",
		inputSchema: S(
			{
				tasks: {
					type: "array",
					items: { type: "string" },
					description:
						'任务列表，每项为 JSON 字符串，形如 {"title":"改前端","message":"...","model":"..."}；给 id 则复用已有会话，给 title 则新建会话',
				},
				model: { type: "string", description: "默认模型，任务内省略时使用" },
				permissionMode: { type: "string", description: "新建会话时的权限模式" },
				deviceId: { type: "string", description: "新建会话时的执行设备" },
				queueMode: { type: "string", description: "interrupt | tool | turn，省略=接口默认" },
			},
			["tasks"],
		),
	},
	{
		name: "nf_collect",
		description:
			"汇总一次 nf_dispatch 里各会话的进度与结论。默认只快照当前状态（不阻塞）；给 waitSeconds 则在时限内轮询到全部结束或超时为止。用它在自己的回合里一次看完全部并行任务的进展，而不必逐个 nf_state。",
		inputSchema: S(
			{
				dispatchId: { type: "string", description: "nf_dispatch 返回的 dispatchId" },
				waitSeconds: {
					type: "number",
					description: "可选：最多等这么多秒。省略=立即返回当前快照",
				},
				pollSeconds: { type: "number", description: "轮询间隔，默认 3" },
			},
			["dispatchId"],
		),
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
		case "nf_dispatch": {
			pruneDispatches();
			const rawTasks = arr(args, "tasks");
			if (!rawTasks?.length) return fail("tasks 不能为空");
			const defaultModel = optStr(args, "model");
			const permissionMode = optStr(args, "permissionMode");
			const deviceId = optStr(args, "deviceId");
			const queueMode = optStr(args, "queueMode");
			if (queueMode && !["interrupt", "tool", "turn"].includes(queueMode)) {
				return fail("queueMode 只能是 interrupt | tool | turn");
			}

			// 每项是 JSON 字符串，解析失败就整批拒绝——避免"派了一半才发现格式错"
			const parsed: Array<Record<string, unknown>> = [];
			for (const [i, raw] of rawTasks.entries()) {
				let item: unknown;
				try {
					item = JSON.parse(raw);
				} catch {
					return fail(`tasks[${i}] 不是合法 JSON：${raw.slice(0, 80)}`);
				}
				if (!item || typeof item !== "object" || Array.isArray(item)) {
					return fail(`tasks[${i}] 必须是对象`);
				}
				const obj = item as Record<string, unknown>;
				if (!obj.id && !obj.title) return fail(`tasks[${i}] 必须给 id 或 title`);
				if (!obj.message) return fail(`tasks[${i}] 缺少 message`);
				parsed.push(obj);
			}

			const record: DispatchRecord = {
				id: newDispatchId(),
				createdAt: Date.now(),
				items: [],
			};

			// 先建会话（若需要），再并发发消息。两阶段是为了让新建的会话
			// 拿到 id 之后再发，且单个失败不拖垮整批。
			await Promise.all(
				parsed.map(async (obj, i) => {
					const label = String(obj.title ?? obj.id ?? `task-${i}`);
					try {
						let narratorId = typeof obj.id === "string" ? obj.id : null;
						if (!narratorId) {
							const body: Record<string, unknown> = { title: String(obj.title) };
							// 任务级覆盖优先于批次默认
							const model = typeof obj.model === "string" ? obj.model : defaultModel;
							if (model) body.model = model;
							// 任务级覆盖优先于批次默认；都没给则用无人值守的安全默认
							const pm = typeof obj.permissionMode === "string" ? obj.permissionMode : permissionMode;
							body.permissionMode = pm ?? DEFAULT_PERMISSION_MODE;
							const dev = typeof obj.deviceId === "string" ? obj.deviceId : deviceId;
							if (dev) body.deviceId = dev;
							// 与 nf_create 一致：新会话必须有显式反思级别，不能留成 inherit
							body.dangerReflectionOverride = DEFAULT_REFLECTION_LEVEL;
							const created = (await call(cfg, {
								method: "POST",
								path: "/api/narrators",
								body,
								write: true,
							})) as NarratorRow;
							narratorId = created?.id ?? null;
							if (!narratorId) throw new Error("创建会话未返回 id");
						}
						const sendBody: Record<string, unknown> = { message: String(obj.message) };
						if (queueMode) sendBody.queueMode = queueMode;
						await call(cfg, {
							method: "POST",
							path: `/api/narrators/${narratorId}/messages`,
							body: sendBody,
							write: true,
						});
						record.items.push({ label, narratorId });
					} catch (err) {
						record.items.push({
							label,
							narratorId: null,
							error: err instanceof ApiError ? `[${err.code}] ${err.message}` : (err as Error).message,
						});
					}
				}),
			);

			dispatches.set(record.id, record);

			const okCount = record.items.filter((it) => it.narratorId).length;
			const failCount = record.items.length - okCount;
			return ok({
				dispatchId: record.id,
				dispatched: okCount,
				failed: failCount,
				items: record.items,
				next:
					okCount > 0
						? `全部任务已并行启动。用 nf_collect({dispatchId:"${record.id}"}) 汇总进展；需要时就地等待可加 waitSeconds。`
						: "全部任务都失败了，检查上面的 error。",
			});
		}
		case "nf_collect": {
			pruneDispatches();
			const dispatchId = str(args, "dispatchId");
			const record = dispatches.get(dispatchId);
			if (!record) {
				return fail(
					`没有 dispatchId=${dispatchId} 的记录。dispatch 只存在本进程内，进程重启或超过 6 小时会失效；用 nf_list 找会话，或重新 nf_dispatch。`,
				);
			}
			const waitSeconds = optNum(args, "waitSeconds") ?? 0;
			const pollMs = Math.max(1000, (optNum(args, "pollSeconds") ?? 3) * 1000);
			const deadline = Date.now() + waitSeconds * 1000;

			/** 读一个会话的精简快照；失败不抛出，避免拖垮整批汇总 */
			const snapshot = async (narratorId: string) => {
				try {
					const [detail, questions] = await Promise.all([
						call(cfg, { path: `/api/narrators/${narratorId}` }),
						call(cfg, {
							path: `/api/narrators/${narratorId}/questions`,
							query: { status: "open", limit: 5 },
						}).catch(() => null),
					]);
					const d = detail as Record<string, unknown>;
					const q = questions as { items?: unknown[]; openCount?: number } | null;
					const openCount = typeof q?.openCount === "number" ? q.openCount : (q?.items?.length ?? 0);
					return {
						id: narratorId,
						title: d?.title,
						status: String(d?.status ?? "unknown").toLowerCase(),
						openQuestionCount: openCount,
						waitingForHuman: openCount > 0,
					};
				} catch (err) {
					return {
						id: narratorId,
						status: "unknown",
						error: err instanceof ApiError ? `[${err.code}] ${err.message}` : (err as Error).message,
					};
				}
			};

			const active = record.items.filter(
				(it): it is { label: string; narratorId: string } => !!it.narratorId,
			);

			let rows = await Promise.all(active.map((it) => snapshot(it.narratorId)));
			let timedOut = false;

			// 有 waitSeconds 就轮询到全部离开非终态或超时；否则只取一次快照
			while (waitSeconds > 0 && Date.now() < deadline) {
				const allSettled = rows.every((r) => TERMINAL_STATUS.has(String(r.status)));
				if (allSettled) break;
				await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
				rows = await Promise.all(active.map((it) => snapshot(it.narratorId)));
				if (Date.now() >= deadline) {
					timedOut = !rows.every((r) => TERMINAL_STATUS.has(String(r.status)));
					break;
				}
			}

			const byId = new Map(rows.map((r) => [r.id, r]));
			const items = record.items.map((it) => {
				if (!it.narratorId) return { label: it.label, failed: true, error: it.error };
				const snap = byId.get(it.narratorId);
				return { label: it.label, ...snap };
			});

			const done = rows.filter((r) => TERMINAL_STATUS.has(String(r.status))).length;
			const waiting = rows.filter((r) => r.waitingForHuman).length;
			return ok({
				dispatchId,
				total: items.length,
				done,
				waitingForHuman: waiting,
				stillRunning: Math.max(0, active.length - done),
				...(timedOut ? { timedOut: true } : {}),
				items,
				hint:
					waiting > 0
						? "有会话在等你回答：用 nf_questions 查看、nf_answer 作答，答完它自己继续。"
						: done === active.length
							? "全部已结束。要具体产出用 nf_search 或 nf_watch 按会话捞。"
							: "仍有会话在跑。可以再调 nf_collect 短等，或先去做别的事晚点再看。",
			});
		}
		default:
			return null;
	}
};
