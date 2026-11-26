import { call } from "../api.ts";
import { DEFAULT_REFLECTION_LEVEL } from "../reflection.ts";
import type { NarratorRow } from "./shared.ts";
import { pickNarrator } from "./shared.ts";
import { num, ok, optStr, S, str, type ToolDef, type ToolHandler } from "./types.ts";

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
			"创建一个新会话。可选：标题、系统提示、模型、权限模式、工作目录。创建后可用 nf_send 给它发第一条任务。",
		inputSchema: S(
			{
				title: { type: "string", description: "会话标题" },
				model: { type: "string", description: "模型名；省略=跟随账号默认" },
				systemPrompt: { type: "string", description: "系统提示词" },
				permissionMode: {
					type: "string",
					description: "权限模式，例如 readOnly / default / acceptEdits",
				},
				contextProjectId: { type: "string", description: "绑定的项目 id" },
				deviceId: { type: "string", description: "执行设备 id，省略=默认设备" },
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
			"切换权限模式（PATCH /:id/permission-mode），例如 readOnly / default / acceptEdits。",
		inputSchema: S({ id: { type: "string" }, permissionMode: { type: "string" } }, [
			"id",
			"permissionMode",
		]),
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
			for (const k of ["model", "systemPrompt", "permissionMode", "contextProjectId", "deviceId"]) {
				const v = optStr(args, k);
				if (v) body[k] = v;
			}
			/*
			 * 新会话必须带显式反思级别。
			 *
			 * 不传就是服务端默认的 inherit，而 inherit 会随全局漂移——
			 * 正是本包禁止的状态。这里主动补上默认值，配合 api.ts 的
			 * 前置拦截，形成"要么显式给、要么用安全默认"的闭环。
			 */
			body.dangerReflectionOverride = DEFAULT_REFLECTION_LEVEL;
			const res = await call(cfg, { method: "POST", path: "/api/narrators", body, write: true });
			const created = res as NarratorRow;
			return ok({
				created: true,
				...pickNarrator(created),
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
		default:
			return null;
	}
};
