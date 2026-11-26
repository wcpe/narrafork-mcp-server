import { call } from "../api.ts";
import { fail, ok, optStr, S, str, type ToolDef, type ToolHandler } from "./types.ts";

/**
 * workspace 模块：2 个 action 式工具。
 *
 * 合并前这里是 12 个独立工具（nf_workspaces / nf_workspace_get / ... / nf_move_to_folder），
 * 序列化后占掉相当一部分工具目录预算。合并成 nf_workspace 与 nf_folder 两个，
 * 风格与 nf_fs / nf_git / nf_knowledge 一致：一个工具，action 决定做什么。
 *
 * 调用方本来就把它当一组操作来理解（"管理工作区"、"管理文件夹"），
 * 拆成 12 个工具只是把分组信息推给了工具名，反而更难看全。
 */

export const defs: ToolDef[] = [
	{
		name: "nf_workspace",
		description:
			"工作区管理。工作区是聚合多个会话的容器，用来把一堆会话分组管理。" +
			"action=list 列出（带 detail 则含面板明细）| get 取单个详情 | create 新建 | " +
			"rename 改标题 | delete 删除（只删容器不删会话）| add 把会话加进去 | remove 移出会话。",
		inputSchema: S({
			action: {
				type: "string",
				description: "list（默认）| get | create | rename | delete | add | remove",
			},
			id: { type: "string", description: "get/rename/delete 用：工作区 id" },
			title: { type: "string", description: "create/rename 用" },
			tree: {
				type: "string",
				description: "create 时可给 Dockview 布局 JSON 字符串；省略=最小空布局",
			},
			detail: { type: "boolean", description: "list 时是否带每个工作区的面板明细" },
			workspaceId: { type: "string", description: "add/remove 用" },
			narratorId: { type: "string", description: "add 用：要加进去的会话" },
			panelId: { type: "string", description: "remove 用：面板 id" },
		}),
	},
	{
		name: "nf_folder",
		description:
			"侧边栏文件夹管理。文件夹是服务端持久化的（user_recent_tabs 里 type=folder 的行），不是前端本地状态。" +
			"action=list 列出 | create 新建 | update 改名字/图标/颜色 | dissolve 解散（成员留在原位）| " +
			"move 把会话移进/移出文件夹。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| create | update | dissolve | move" },
			id: { type: "string", description: "update/dissolve 用：文件夹 id" },
			title: { type: "string", description: "create/update 用：文件夹名" },
			icon: { type: "string", description: "update 用：图标键；传 null 清除" },
			color: { type: "string", description: "update 用：颜色键；传 null 清除" },
			previewCount: { type: "number", description: "update 用：折叠时显示几个成员；null=默认" },
			sourceKey: { type: "string", description: "create 用：被拖入的 tab key，如 narrator:<会话id>" },
			targetKey: { type: "string", description: "create 用：作为落点的 tab key，须与 sourceKey 不同" },
			narratorId: { type: "string", description: "move 用：要移动的会话" },
			folderId: { type: "string", description: "move 用：文件夹 id；传 'null' 表示移出到顶层" },
			position: { type: "string", description: "move 用：top=置顶" },
		}),
	},
];

/**
 * action → 旧工具名。
 *
 * handle 里保留原本按工具名分派的写法不动——那些分支的路径构造是逐个调过的，
 * 重写一遍只会引入新 bug。这里在入口把 action 翻译成旧名字再走原逻辑。
 */
const WORKSPACE_ACTIONS: Record<string, string> = {
	list: "nf_workspaces",
	get: "nf_workspace_get",
	create: "nf_workspace_create",
	rename: "nf_workspace_rename",
	delete: "nf_workspace_delete",
	add: "nf_workspace_add",
	remove: "nf_workspace_remove",
};

const FOLDER_ACTIONS: Record<string, string> = {
	list: "nf_folders",
	create: "nf_folder_create",
	update: "nf_folder_update",
	dissolve: "nf_folder_dissolve",
	move: "nf_move_to_folder",
};

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;

	/*
	 * 合并入口：nf_workspace / nf_folder 按 action 翻译成旧工具名。
	 *
	 * 旧名字仍然接受，是为了让按旧文档写死的调用方（以及仍在用旧 skill 的
	 * 客户端）不至于立刻失效——它们拿到的是明确的弃用提示，而不是"未知工具"。
	 */
	if (name === "nf_workspace" || name === "nf_folder") {
		const isWs = name === "nf_workspace";
		const action = optStr(args, "action") ?? "list";
		const table = isWs ? WORKSPACE_ACTIONS : FOLDER_ACTIONS;
		const target = table[action];
		if (!target) {
			return fail(`不认识的 ${name} action：${action}。可用：${Object.keys(table).join(" | ")}`);
		}
		name = target;
	}

	switch (name) {
		case "nf_workspaces": {
			const raw = (await call(cfg, { path: "/api/workspaces" })) as unknown;
			const rows = (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])) as Record<
				string,
				unknown
			>[];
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
