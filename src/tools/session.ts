import { call } from "../api.ts";
import { DEFAULT_REFLECTION_LEVEL } from "../reflection.ts";
import {
	DEFAULT_PERMISSION_MODE,
	isPermissionMode,
	isReasoningEffort,
	PERMISSION_MODES,
	REASONING_EFFORTS,
} from "../scheduling.ts";
import type { NarratorRow } from "./shared.ts";
import { pickNarrator } from "./shared.ts";
import { fail, num, ok, optStr, S, str, type ToolDef, type ToolHandler } from "./types.ts";

/**
 * 权限模式选错时的提示。
 *
 * 放进多处错误信息里：调用方看到"不认识的值"时，真正需要的是
 * "那我该选哪个"，而不只是"你错了"。
 */
const OBJECTIVES_HINT =
	"选择建议：无人值守的远程会话用 bypassPermissions（危险操作交给反思循环，不会卡在等人确认）；" +
	"只读探索用 readOnly；明确要人工把关再用 acceptEdits / default。" +
	"bypassPermissions 不等于跳过检查——灾难性命令仍被拒，反思无法决策时默认取消。";

/** session 模块的 8 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_list",
		description:
			"列出会话（GET /api/narrators）。原样支持接口本身的过滤参数：projectId / status / sortBy / sortOrder / limit。按工作区筛选请用 nf_workspace_get 取面板，NarraFork 接口本身没有 workspaceId 过滤。",
		inputSchema: S({
			kind: { type: "string", description: "本地按 type 过滤：main | subagent（接口无此参数）" },
			projectId: { type: "string" },
			status: { type: "string" },
			sortBy: { type: "string" },
			sortOrder: { type: "string" },
			limit: { type: "number", description: "默认 50" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_get",
		description: "取单个会话详情：模型、状态、父会话、工作目录、权限模式、trait。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_create",
		description:
			"创建一个新会话。可选：标题、系统提示、模型、权限模式、思考强度、工作目录、规划模式。" +
			"**权限模式默认 bypassPermissions**——无人值守会话的正确选择：危险操作路由给反思循环，" +
			"不会卡在等人确认。各模式区别见 permissionMode 参数说明。创建后用 nf_send 发第一条任务。",
		inputSchema: S(
			{
				title: { type: "string", description: "会话标题" },
				model: {
					type: "string",
					description:
						"模型名；省略=跟随账号默认。按任务选：机械改动用轻量模型，架构/排查用强模型。可用 nf_models 查",
				},
				systemPrompt: { type: "string", description: "系统提示词" },
				permissionMode: {
					type: "string",
					description:
						`权限模式，默认 ${DEFAULT_PERMISSION_MODE}。取值与区别：\n` +
						`  readOnly          —— 只读。探索代码、看日志\n` +
						`  dontAsk           —— 需确认的操作直接拒绝。宁可失败也不越权\n` +
						`  acceptEdits       —— 自动接受编辑，其它仍要确认。**远程会话别用**，没人可点会卡死\n` +
						`  default           —— 跟全局默认。远程无人值守时行为不确定\n` +
						`  bypassPermissions —— 危险操作路由给反思循环，由模型自决。远程会话的正确选择\n` +
						`注意 bypassPermissions 不等于跳过检查：灾难性命令仍被无条件拒绝，反思无法决策时默认取消`,
				},
				reasoningEffort: {
					type: "string",
					description:
						`思考强度：${REASONING_EFFORTS.join(" | ")}。省略则跟随账号默认。\n` +
						"**可用档位取决于所选模型**——NarraFork 按模型的 reasoning_effort_levels 做 clamp，" +
						"模型不支持某档时会被降级而不是报错。所以要开 xhigh/max，先确认模型支持。" +
						"用 nf_env({action:'models'}) 查模型信息，或直接用下面这份估算：\n" +
						"  机械操作（改名/格式化/查看）→ low，更快\n" +
						"  常规开发 → medium\n" +
						"  架构设计、疑难排查 → high\n" +
						"  需要极致推理且模型支持 → xhigh / max（更慢更贵，但该用时就用）\n" +
						"  纯搬运无需思考 → none",
				},
				contextProjectId: { type: "string", description: "绑定的项目 id" },
				deviceId: { type: "string", description: "执行设备 id，省略=默认设备" },
				startInPlanMode: {
					type: "string",
					description:
						"true/false，是否以规划模式启动。任务含糊或改动面大时值得先规划；" +
						"执行明确的活则不必——规划会多花一轮",
				},
			},
			["title"],
		),
	},
	{
		name: "nf_stop",
		description: "打断会话当前正在跑的回合（POST /:id/interrupt）。已产出的内容保留。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_set_model",
		description:
			"切换会话使用的模型（PATCH /:id/model）。传具体模型名，或传 inherit/跟随父 让子代理继承父会话模型。",
		inputSchema: S(
			{
				id: { type: "string" },
				model: { type: "string", description: "模型名；子代理也可传继承标记" },
			},
			["id", "model"],
		),
	},
	{
		name: "nf_set_permission",
		description:
			"切换会话权限模式（PATCH /:id/permission-mode）。取值与区别：\n" +
			"  readOnly          —— 只读。探索代码、看日志\n" +
			"  dontAsk           —— 需确认的操作直接拒绝。宁可失败也不越权\n" +
			"  acceptEdits       —— 自动接受编辑，其它仍要确认。远程会话别用（没人可点会卡死）\n" +
			"  default           —— 跟全局默认，远程无人值守时行为不确定\n" +
			"  bypassPermissions —— 危险操作路由给反思循环由模型自决；远程会话的正确选择\n" +
			"注意 bypassPermissions 不等于跳过检查：灾难性命令仍被拒，反思无法决策时默认取消。",
		inputSchema: S(
			{
				id: { type: "string" },
				permissionMode: {
					type: "string",
					description: PERMISSION_MODES.join(" | "),
				},
			},
			["id", "permissionMode"],
		),
	},
	{
		name: "nf_retry",
		description: "重跑会话最后一次回合（POST /:id/retry）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_continue",
		description: "让会话继续上一回合（POST /:id/continue），用于它停下来后没有新指令的场景。",
		inputSchema: S({ id: { type: "string" }, message: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_archive",
		description:
			"归档会话（PATCH /:id/archive）或取消归档（PATCH /:id/unarchive）。\n" +
			"\n" +
			"归档不是删除：消息历史与文件快照都保留，nf_messages 仍能读，只是它不再出现在\n" +
			"活跃列表里、也不再接收新消息。归档后再给它发消息会失败。\n" +
			"\n" +
			"会连带处理同组的 ask-in-passing 子代理（响应里的 archivedChildIds 就是被一起归档的），\n" +
			"取消归档只恢复当初跟随它归档的那些。\n" +
			"\n" +
			"默认拒绝归档仍在跑的会话——归档后别的调用方 Send 会直接报错。确实要归档时传 force。",
		inputSchema: S(
			{
				id: { type: "string" },
				undo: {
					type: "boolean",
					description: "true=取消归档（恢复为 idle）；省略=false 即归档",
				},
				force: {
					type: "boolean",
					description: "true=即使会话仍在跑也归档（会打断它，且让它的调用方 Send 失败）",
				},
			},
			["id"],
		),
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
		case "nf_list": {
			// 原样映射 GET /api/narrators 支持的查询参数，不自造 workspace 过滤。
			const raw = (await call(cfg, {
				path: "/api/narrators",
				query: {
					limit: num(args, "limit", 50),
					projectId: optStr(args, "projectId"),
					status: optStr(args, "status"),
					sortBy: optStr(args, "sortBy"),
					sortOrder: optStr(args, "sortOrder"),
				},
			})) as unknown[] | { items?: NarratorRow[] };
			const items: NarratorRow[] = Array.isArray(raw) ? (raw as NarratorRow[]) : (raw.items ?? []);
			const kind = optStr(args, "kind");
			const filtered = kind
				? items.filter((n) => (n.type ?? "").toLowerCase() === kind.toLowerCase())
				: items;
			const subCount = new Map<string, number>();
			for (const n of items) {
				const p = n.parentNarratorId;
				if (p) subCount.set(p, (subCount.get(p) ?? 0) + 1);
			}
			return ok({
				count: filtered.length,
				narrators: filtered.map((n) => ({
					...pickNarrator(n),
					subagentCount: subCount.get(n.id) ?? 0,
				})),
			});
		}
		case "nf_get": {
			return ok(await call(cfg, { path: `/api/narrators/${str(args, "id")}` }));
		}
		case "nf_create": {
			const body: Record<string, unknown> = { title: str(args, "title") };
			for (const k of [
				"model",
				"systemPrompt",
				"contextProjectId",
				"deviceId",
				"relaxedPlan",
				"startInPlanMode",
			]) {
				const v = optStr(args, k);
				if (v) body[k] = v;
			}

			/*
			 * 权限模式默认「全部允许」。
			 *
			 * 外部客户端建出来的是无人值守会话：`acceptEdits` 会让每个编辑
			 * 请求等人点确认，而远程侧没人可点，会话就卡死在那里。
			 * `bypassPermissions` 把这类请求路由给危险反思循环，由模型自己
			 * 决策——不卡死，也不是无差别放行（灾难性命令仍被拒，
			 * 反思无法决策时默认取消）。
			 *
			 * 显式传值则尊重调用方的选择，但要校验合法性——传个拼错的值
			 * 会让服务端走全局默认，那正是我们要避免的。
			 */
			const requested = optStr(args, "permissionMode");
			if (requested !== undefined) {
				if (!isPermissionMode(requested)) {
					return fail(
						`不认识的 permissionMode：${requested}。可用：${PERMISSION_MODES.join(" | ")}。\n` +
							OBJECTIVES_HINT,
					);
				}
				body.permissionMode = requested;
			} else {
				body.permissionMode = DEFAULT_PERMISSION_MODE;
			}

			/*
			 * 新会话必须带显式反思级别。
			 *
			 * 不传就是服务端默认的 inherit，而 inherit 会随全局漂移——
			 * 正是本包禁止的状态。这里主动补上默认值，配合 api.ts 的
			 * 前置拦截，形成"要么显式给、要么用安全默认"的闭环。
			 */
			body.dangerReflectionOverride = DEFAULT_REFLECTION_LEVEL;

			// 思考强度：显式给了就校验，没给则不动（跟随账号默认）。
			// 只校验取值是否合法；模型是否支持某档交给服务端 clamp——
			// 提前查出模型支持的档位要多打一次接口，而服务端的降级行为是安全的。
			const effort = optStr(args, "reasoningEffort");
			if (effort !== undefined && !isReasoningEffort(effort)) {
				return fail(
					`不认识的 reasoningEffort：${effort}。可用：${REASONING_EFFORTS.join(" | ")}。\n` +
						"注意可用档位还取决于所选模型——模型不支持时服务端会降级到它支持的最高档。",
				);
			}

			const res = await call(cfg, { method: "POST", path: "/api/narrators", body, write: true });
			const created = res as NarratorRow;

			// 思考强度是会话级的独立接口，建会话的 body 里不收它，得单独打一次
			if (effort && created?.id) {
				try {
					await call(cfg, {
						method: "PATCH",
						path: `/api/narrators/${created.id}/reasoning-effort`,
						body: { reasoningEffort: effort },
						write: true,
					});
				} catch {
					// 会话已经建好了，思考强度设失败不该让整个创建回滚；
					// 在返回值里说明，调用方可以自己再调 nf_reasoning_effort 补
					return ok({
						created: true,
						...pickNarrator(created),
						warning: `会话已创建，但思考强度 ${effort} 设置失败，可用 nf_reasoning_effort 补设`,
						next: created?.id ? `用 nf_send 给它发第一条任务：{id:"${created.id}"}` : undefined,
					});
				}
			}

			return ok({
				created: true,
				...pickNarrator(created),
				permissionMode: body.permissionMode,
				...(effort ? { reasoningEffort: effort } : {}),
				next: created?.id
					? `用 nf_send 给它发第一条任务：{id:"${created.id}", message:"..."}`
					: undefined,
			});
		}
		case "nf_stop": {
			return ok(
				await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/interrupt`,
					write: true,
				}),
			);
		}
		case "nf_set_model": {
			const id = str(args, "id");
			const model = str(args, "model");
			const res = await call(cfg, {
				method: "PATCH",
				path: `/api/narrators/${id}/model`,
				body: { model },
				write: true,
			});
			return ok({ updated: true, id, model, result: res });
		}
		case "nf_set_permission": {
			const id = str(args, "id");
			const permissionMode = str(args, "permissionMode");
			// 校验而不是透传：拼错的值会让服务端走全局默认，那是最难排查的一种"成功"
			if (!isPermissionMode(permissionMode)) {
				return fail(
					`不认识的 permissionMode：${permissionMode}。可用：${PERMISSION_MODES.join(" | ")}。\n` +
						OBJECTIVES_HINT,
				);
			}
			const res = await call(cfg, {
				method: "PATCH",
				path: `/api/narrators/${id}/permission-mode`,
				body: { permissionMode },
				write: true,
			});
			return ok({ updated: true, id, permissionMode, result: res });
		}
		case "nf_retry": {
			return ok(
				await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/retry`,
					write: true,
				}),
			);
		}
		case "nf_continue": {
			const body = optStr(args, "message");
			return ok(
				await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/continue`,
					...(body ? { body: { message: body } } : {}),
					write: true,
				}),
			);
		}
		case "nf_archive": {
			const id = str(args, "id");
			const undo = args.undo === true;
			const force = args.force === true;

			/*
			 * 归档前先看状态。
			 *
			 * 服务端不做这个检查——归档一个正在跑的会话会直接打断它，
			 * 而且它的调用方之后 Send 会收到 "Target narrator is archived"，
			 * 那个错误对调用方毫无解释力。所以在这里拦，给出可理解的说明。
			 *
			 * 取消归档不需要这层：把已归档的恢复成 idle 不打断任何东西。
			 */
			if (!undo && !force) {
				const cur = (await call(cfg, { path: `/api/narrators/${id}` })) as Record<string, unknown>;
				const status = typeof cur.status === "string" ? cur.status : "";
				if (status === "working" || status === "waiting") {
					return fail(
						`会话当前是 ${status}，直接归档会打断它，并让正在等它的调用方 Send 失败。\n` +
							"先 nf_stop 停掉再归档；确需强行归档就传 force: true。",
					);
				}
			}

			const res = await call(cfg, {
				method: "PATCH",
				path: `/api/narrators/${id}/${undo ? "unarchive" : "archive"}`,
				write: true,
			});
			const body = (res ?? {}) as Record<string, unknown>;
			const children = Array.isArray(body.archivedChildIds) ? body.archivedChildIds : [];
			return ok({
				ok: true,
				id,
				action: undo ? "unarchive" : "archive",
				...(children.length > 0 ? { archivedChildIds: children, cascaded: children.length } : {}),
				note: undo
					? "已恢复为 idle。历史与文件都在，可以继续给它发消息。"
					: "已归档。历史仍可读（nf_messages），但它不再接收新消息；用 undo: true 可恢复。" +
						(children.length > 0 ? `连带归档了 ${children.length} 个子代理会话。` : ""),
			});
		}
		default:
			return null;
	}
};
