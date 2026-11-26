import { call } from "../api.ts";
import { S, str, optStr, ok, fail, type ToolDef, type ToolHandler } from "./types.ts";

/** workspace 模块的 12 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_workspaces",
		description:
			"列出工作区及其面板（会话）。工作区是聚合多个会话的容器，用来把一堆会话分组管理，避免列表太乱。",
		inputSchema: S({ detail: { type: "boolean", description: "true=带每个工作区的面板明细" } }),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_workspace_get",
		description: "取单个工作区详情与面板列表。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_workspace_create",
		description:
			"新建工作区。tree 是 Dockview 布局的 JSON 字符串；不传则用最小空布局。建好后用 nf_workspace_add 把会话加进去。",
		inputSchema: S(
			{
				title: { type: "string" },
				tree: { type: "string", description: "布局 JSON 字符串；省略=最小空布局" },
			},
			["title"],
		),
	},
	{
		name: "nf_workspace_rename",
		description: "改工作区标题。",
		inputSchema: S({ id: { type: "string" }, title: { type: "string" } }, ["id", "title"]),
	},
	{
		name: "nf_workspace_delete",
		description: "删除工作区（只删容器，不删里面对话）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_workspace_add",
		description: "把会话加进工作区。一次一个 narratorId；重复添加是幂等的（已存在不会报错）。",
		inputSchema: S(
			{
				workspaceId: { type: "string" },
				narratorId: { type: "string" },
			},
			["workspaceId", "narratorId"],
		),
	},
	{
		name: "nf_workspace_remove",
		description: "把会话从工作区移出（不删会话）。",
		inputSchema: S({ workspaceId: { type: "string" }, panelId: { type: "string" } }, [
			"workspaceId",
			"panelId",
		]),
	},
	{
		name: "nf_folders",
		description:
			"列出侧边栏文件夹及其成员。文件夹是服务端持久化的（user_recent_tabs 里 type=folder 的行），不是前端本地状态。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_folder_create",
		description:
			"新建文件夹。必须给两个不同的 tab key（格式 type:id，例如 narrator:abc）：sourceKey 是被拖进去的会话，targetKey 是它落到的位置。文件夹会占 targetKey 的位置。",
		inputSchema: S(
			{
				sourceKey: { type: "string", description: "被拖入的 tab key，如 narrator:<会话id>" },
				targetKey: { type: "string", description: "作为落点的 tab key，必须与 sourceKey 不同" },
				title: { type: "string", description: "文件夹名" },
			},
			["sourceKey", "targetKey", "title"],
		),
	},
	{
		name: "nf_folder_update",
		description: "改文件夹的名字 / 图标 / 颜色 / 折叠时显示成员数。",
		inputSchema: S(
			{
				id: { type: "string", description: "文件夹 id" },
				title: { type: "string" },
				icon: { type: "string", description: "图标键；传 null 清除" },
				color: { type: "string", description: "颜色键；传 null 清除" },
				previewCount: { type: "number", description: "折叠时显示几个成员；null=默认" },
			},
			["id"],
		),
	},
	{
		name: "nf_folder_dissolve",
		description: "解散文件夹，成员留在原位置（不删会话）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_move_to_folder",
		description:
			"把会话移进/移出文件夹。folderId 传文件夹 id=加入；传 'null' 字符串=移出到顶层；省略=不改归属只调顺序。",
		inputSchema: S(
			{
				narratorId: { type: "string" },
				folderId: { type: "string", description: "文件夹 id；'null' 表示移出" },
				position: { type: "string", description: "top=置顶" },
			},
			["narratorId"],
		),
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
			case "nf_workspaces": {
				const raw = (await call(cfg, { path: "/api/workspaces" })) as unknown;
				const rows = (
					Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])
				) as Record<string, unknown>[];
				if (!args.detail) {
					return ok({
						count: rows.length,
						workspaces: rows.map((w) => ({
							id: w.id,
							title: w.title,
							updatedAt: w.updatedAt,
						})),
					});
				}
				const detailed: Record<string, unknown>[] = [];
				for (const w of rows) {
					const id = String(w.id);
					const panels = (await call(cfg, { path: `/api/workspaces/${id}/panels` }).catch(
						() => [],
					)) as unknown;
					const list = (
						Array.isArray(panels) ? panels : ((panels as { panels?: unknown[] }).panels ?? [])
					) as Record<string, unknown>[];
					detailed.push({
						id,
						title: w.title,
						panelCount: list.length,
						panels: list.map((p) => ({
							id: p.id,
							kind: p.kind,
							narratorId: p.narratorId ?? null,
						})),
					});
				}
				return ok({ count: detailed.length, workspaces: detailed });
			}
			case "nf_workspace_get": {
				const id = str(args, "id");
				const [ws, panels] = await Promise.all([
					call(cfg, { path: `/api/workspaces/${id}` }),
					call(cfg, { path: `/api/workspaces/${id}/panels` }).catch(() => []),
				]);
				return ok({ workspace: ws, panels });
			}
			case "nf_workspace_create": {
				const body: Record<string, unknown> = {
					// 最小可用 Dockview 布局；不传就自己造一个
					tree: optStr(args, "tree") ?? JSON.stringify({ grid: { root: {} } }),
				};
				const title = optStr(args, "title");
				if (title) body.title = title;
				const res = await call(cfg, {
					method: "POST",
					path: "/api/workspaces",
					body,
					write: true,
				});
				const created = res as Record<string, unknown>;
				return ok({
					created: true,
					id: created?.id,
					title: created?.title,
					next: created?.id
						? `用 nf_workspace_add 把会话加进去：{workspaceId:"${created.id}", narratorId:"..."}`
						: undefined,
				});
			}
			case "nf_workspace_rename": {
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/workspaces/${str(args, "id")}`,
					body: { title: str(args, "title") },
					write: true,
				});
				return ok({ updated: true, result: res });
			}
			case "nf_workspace_delete": {
				const res = await call(cfg, {
					method: "DELETE",
					path: `/api/workspaces/${str(args, "id")}`,
					write: true,
				});
				return ok({ deleted: true, result: res });
			}
			case "nf_workspace_add": {
				const wsId = str(args, "workspaceId");
				const res = await call(cfg, {
					method: "POST",
					path: `/api/workspaces/${wsId}/panels`,
					body: { kind: "narrator", narratorId: str(args, "narratorId") },
					write: true,
				});
				return ok({ added: true, result: res });
			}
			case "nf_workspace_remove": {
				const wsId = str(args, "workspaceId");
				const res = await call(cfg, {
					method: "DELETE",
					path: `/api/workspaces/${wsId}/panels/${str(args, "panelId")}`,
					write: true,
				});
				return ok({ removed: true, result: res });
			}
			case "nf_folders": {
				// 文件夹就是 user_recent_tabs 里 type=folder 的行，成员靠 folderId 归属。
				// 两个 section 都要读：projects 与 work 各自独立。
				const rows: Record<string, unknown>[] = [];
				for (const section of ["projects", "work"]) {
					const raw = (await call(cfg, {
						path: "/api/user-preferences/recent-tabs",
						query: { section, limit: 50 },
					})) as unknown;
					const items = (
						Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])
					) as Record<string, unknown>[];
					for (const it of items) rows.push({ ...it, __section: section });
				}
				const folders = rows.filter((r) => r.type === "folder");
				const members = new Map<string, { key: string; title: string }[]>();
				for (const r of rows) {
					const fid = typeof r.folderId === "string" ? r.folderId : null;
					if (!fid) continue;
					const key = `${String(r.type)}:${String(r.entityId)}`;
					const list = members.get(fid) ?? [];
					list.push({ key, title: String(r.title ?? "") });
					members.set(fid, list);
				}
				return ok({
					count: folders.length,
					folders: folders.map((f) => {
						const id = String(f.entityId);
						return {
							id,
							title: f.title,
							section: f.__section,
							icon: f.folderIcon ?? null,
							color: f.folderColor ?? null,
							previewCount: f.folderPreviewCount ?? null,
							members: members.get(id) ?? [],
						};
					}),
				});
			}
			case "nf_folder_create": {
				const res = await call(cfg, {
					method: "POST",
					path: "/api/user-preferences/recent-tabs/folders",
					body: {
						sourceKey: str(args, "sourceKey"),
						targetKey: str(args, "targetKey"),
						title: str(args, "title"),
					},
					write: true,
				});
				return ok({ created: true, result: res });
			}
			case "nf_folder_update": {
				const body: Record<string, unknown> = {};
				const title = optStr(args, "title");
				if (title) body.title = title;
				if ("icon" in args) body.icon = args.icon === null ? null : args.icon;
				if ("color" in args) body.color = args.color === null ? null : args.color;
				if ("previewCount" in args) {
					body.previewCount = args.previewCount === null ? null : args.previewCount;
				}
				if (Object.keys(body).length === 0) {
					return fail("至少给一个要改的字段：title / icon / color / previewCount");
				}
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/user-preferences/recent-tabs/folders/${str(args, "id")}`,
					body,
					write: true,
				});
				return ok({ updated: true, result: res });
			}
			case "nf_folder_dissolve": {
				const res = await call(cfg, {
					method: "POST",
					path: `/api/user-preferences/recent-tabs/folders/${str(args, "id")}/dissolve`,
					write: true,
				});
				return ok({ dissolved: true, result: res });
			}
			case "nf_move_to_folder": {
				const narratorId = str(args, "narratorId");
				const body: Record<string, unknown> = { key: `narrator:${narratorId}` };
				const raw = optStr(args, "folderId");
				if (raw !== undefined) body.folderId = raw === "null" ? null : raw;
				const pos = optStr(args, "position");
				if (pos === "top") body.position = "top";
				const res = await call(cfg, {
					method: "PATCH",
					path: "/api/user-preferences/recent-tabs/move",
					body,
					write: true,
				});
				return ok({ moved: true, key: body.key, folderId: body.folderId ?? "(不变)", result: res });
			}
		default:
			return null;
	}
};
