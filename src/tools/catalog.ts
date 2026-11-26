import { call } from "../api.ts";
import { S, str, optStr, num, ok, fail, type ToolDef, type ToolHandler } from "./types.ts";

/** catalog 模块的 2 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_knowledge",
		description:
			"知识库：查集合与条目、全文搜索、看修订与关联。action=list-collections 列集合；list-entries 列条目；get-entry 取条目；search 全文搜索；revisions 看修订；graph 看关系图；tags 看标签；inbox-count 看待审数。只读，写操作请让会话自己做。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description:
						"list-collections（默认）| list-entries | get-entry | search | revisions | graph | tags | inbox-count",
				},
				id: { type: "string", description: "get-entry / revisions / graph 的条目 id" },
				collectionId: { type: "string", description: "限定集合" },
				query: { type: "string", description: "action=search 的搜索词" },
				limit: { type: "number", description: "返回条数，默认 20" },
			},
			[],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_schedule",
		description:
			"定时任务与例程：action=list-tasks 列定时任务；get-task 看单个任务及其运行记录；toggle-task 启停；run-task 立即执行；list-routines 列例程；toggle-routine 启停；get-global-prompt 看全局提示词。启停与执行属写操作，需 allowWrite。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"list-tasks（默认）| get-task | toggle-task | run-task | list-routines | toggle-routine | get-global-prompt",
			},
			id: { type: "string", description: "任务或例程 id" },
			projectId: { type: "string", description: "按项目限定例程" },
			enabled: { type: "boolean", description: "toggle 时为 true 启用、false 停用" },
		}),
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
			case "nf_knowledge": {
				const action = optStr(args, "action") ?? "list-collections";
				const limit = num(args, "limit", 20);
				const collectionId = optStr(args, "collectionId");
				switch (action) {
					case "list-collections":
						return ok(
							await call(cfg, { path: "/api/knowledge/collections", query: { limit } }),
						);
					case "list-entries":
						return ok(
							await call(cfg, {
								path: "/api/knowledge/entries",
								query: { collectionId, limit },
							}),
						);
					case "get-entry":
						return ok(await call(cfg, { path: `/api/knowledge/entries/${str(args, "id")}` }));
					case "search":
						return ok(
							await call(cfg, {
								path: "/api/knowledge/search",
								query: { q: str(args, "query"), collectionId, limit },
							}),
						);
					case "revisions":
						return ok(
							await call(cfg, {
								path: `/api/knowledge/entries/${str(args, "id")}/revisions`,
								query: { limit },
							}),
						);
					case "graph":
						return ok(
							await call(cfg, { path: `/api/knowledge/entries/${str(args, "id")}/graph` }),
						);
					case "tags":
						return ok(await call(cfg, { path: "/api/knowledge/tags" }));
					case "inbox-count":
						return ok(await call(cfg, { path: "/api/knowledge/review-inbox/count" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：list-collections | list-entries | get-entry | search | revisions | graph | tags | inbox-count`,
						);
				}
			}
			case "nf_schedule": {
				const action = optStr(args, "action") ?? "list-tasks";
				switch (action) {
					case "list-tasks":
						return ok(await call(cfg, { path: "/api/scheduled-tasks" }));
					case "get-task": {
						const id = str(args, "id");
						// 任务详情与运行记录一起给，省一次调用
						const [task, runs] = await Promise.all([
							call(cfg, { path: `/api/scheduled-tasks/${id}` }),
							call(cfg, { path: `/api/scheduled-tasks/${id}/runs` }).catch(() => null),
						]);
						return ok({ task, runs });
					}
					case "toggle-task":
						return ok(
							await call(cfg, {
								method: "POST",
								path: `/api/scheduled-tasks/${str(args, "id")}/toggle`,
								body: { enabled: args["enabled"] !== false },
								write: true,
							}),
						);
					case "run-task":
						return ok(
							await call(cfg, {
								method: "POST",
								path: `/api/scheduled-tasks/${str(args, "id")}/run`,
								write: true,
							}),
						);
					case "list-routines": {
						const projectId = optStr(args, "projectId");
						return ok(
							await call(cfg, {
								path: projectId ? `/api/routines/project/${projectId}` : "/api/routines",
							}),
						);
					}
					case "toggle-routine": {
						const projectId = optStr(args, "projectId");
						const id = str(args, "id");
						return ok(
							await call(cfg, {
								method: "POST",
								path: projectId
									? `/api/routines/project/${projectId}/${id}/toggle`
									: `/api/routines/${id}/toggle`,
								body: { enabled: args["enabled"] !== false },
								write: true,
							}),
						);
					}
					case "get-global-prompt":
						return ok(await call(cfg, { path: "/api/routines/global-prompt" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：list-tasks | get-task | toggle-task | run-task | list-routines | toggle-routine | get-global-prompt`,
						);
				}
			}
		default:
			return null;
	}
};
