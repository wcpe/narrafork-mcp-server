import { call } from "../api.ts";
import { S, str, optStr, num, ok, fail, type ToolDef, type ToolHandler } from "./types.ts";

/** repo 模块的 4 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_git",
		description:
			"会话工作区的 git 操作。action 决定子路径：status/diff/log/branches/workspace/line-stats/modifications/commit/stash-list/stash/checkout/push/fetch/reset/stage/unstage/discard/commits/ai-commit-message。写操作需要 allowWrite。",
		inputSchema: S(
			{
				id: { type: "string", description: "会话 id（决定工作区）" },
				action: { type: "string", description: "见描述里的 action 列表" },
				body: { type: "object", description: "该 action 的请求体，例如 commit 传 {message}" },
				query: { type: "object", description: "该 action 的查询参数，例如 log 传 {limit:20}" },
				sha: { type: "string", description: "commits/commits-diff 用" },
				operation: { type: "string", description: "stage|unstage|discard 直连时用" },
			},
			["id", "action"],
		),
	},
	{
		name: "nf_browser",
		description:
			"会话的浏览器会话管理。action=list 列会话 / screenshot 取截图 / interact 交互 / ttl 改存活期 / close 关闭 / stop-tracing 停止录制。",
		inputSchema: S(
			{
				id: { type: "string", description: "会话 id" },
				action: { type: "string", description: "list|screenshot|interact|ttl|close|stop-tracing" },
				sessionId: { type: "string" },
				body: { type: "object", description: "interact / ttl 的请求体" },
			},
			["id", "action"],
		),
	},
	{
		name: "nf_outline",
		description:
			"大纲（outline）操作。action=spaces 列空间 / pages 列页面 / tree 取树 / search 搜索 / resolve 解析 / blocks 取块 / backlinks 反链 / history 历史。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description: "spaces|pages|tree|search|resolve|blocks|backlinks|history|commits",
				},
				spaceId: { type: "string" },
				pageId: { type: "string" },
				blockId: { type: "string" },
				narratorId: { type: "string" },
				projectId: { type: "string" },
				q: { type: "string", description: "search 用" },
				query: { type: "object" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_search",
		description: "在会话的消息历史里全文搜索（含 lazy fork 的祖先历史）。返回命中的消息片段。",
		inputSchema: S(
			{
				id: { type: "string" },
				q: { type: "string", description: "搜索词" },
				limit: { type: "number", description: "默认 60" },
			},
			["id", "q"],
		),
		annotations: { readOnlyHint: true },
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
			case "nf_git": {
				const id = str(args, "id");
				const action = str(args, "action");
				const body = (args.body as Record<string, unknown>) ?? undefined;
				const query = (args.query as Record<string, string | number>) ?? undefined;
				const WRITE_ACTIONS = new Set([
					"commit",
					"stash",
					"checkout",
					"push",
					"fetch",
					"reset",
					"stage",
					"unstage",
					"discard",
					"ai-commit-message",
				]);
				const READ_ACTIONS = new Set([
					"workspace",
					"status",
					"line-stats",
					"modifications",
					"diff",
					"stash-list",
					"log",
					"branches",
				]);
				let path: string;
				if (action === "commits" || action === "commits-diff") {
					const sha = str(args, "sha");
					path = `/api/narrators/${id}/git/commits/${sha}${action === "commits-diff" ? "/diff" : ""}`;
				} else if (action === "stage" || action === "unstage" || action === "discard") {
					path = `/api/narrators/${id}/git/${action}`;
				} else {
					path = `/api/narrators/${id}/git/${action}`;
				}
				const isWrite = WRITE_ACTIONS.has(action);
				if (
					!isWrite &&
					!READ_ACTIONS.has(action) &&
					action !== "commits" &&
					action !== "commits-diff"
				) {
					return fail(
						`未知 action：${action}。可用：${[...READ_ACTIONS, ...WRITE_ACTIONS, "commits", "commits-diff"].join(", ")}`,
					);
				}
				const res = await call(cfg, {
					method: isWrite ? "POST" : "GET",
					path,
					...(body ? { body } : {}),
					...(query ? { query } : {}),
					write: isWrite,
				});
				return ok(res);
			}
			case "nf_browser": {
				const id = str(args, "id");
				const action = str(args, "action");
				const base = `/api/narrators/${id}/browser-sessions`;
				switch (action) {
					case "list":
						return ok(await call(cfg, { path: base }));
					case "screenshot": {
						const sid = str(args, "sessionId");
						return ok(await call(cfg, { path: `${base}/${sid}/screenshot` }));
					}
					case "interact": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "POST",
								path: `${base}/${sid}/interact`,
								body: (args.body as Record<string, unknown>) ?? {},
								write: true,
							}),
						);
					}
					case "ttl": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "PATCH",
								path: `${base}/${sid}/ttl`,
								body: (args.body as Record<string, unknown>) ?? {},
								write: true,
							}),
						);
					}
					case "close": {
						const sid = str(args, "sessionId");
						return ok(await call(cfg, { method: "DELETE", path: `${base}/${sid}`, write: true }));
					}
					case "stop-tracing": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "POST",
								path: `${base}/${sid}/stop-tracing`,
								write: true,
							}),
						);
					}
					default:
						return fail("action 只能是 list|screenshot|interact|ttl|close|stop-tracing");
				}
			}
			case "nf_outline": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "spaces":
						return ok(await call(cfg, { path: "/api/outline/spaces" }));
					case "pages": {
						const sid = str(args, "spaceId");
						return ok(
							await call(cfg, { path: `/api/outline/spaces/${sid}/pages`, ...(query ? { query } : {}) }),
						);
					}
					case "tree":
						return ok(await call(cfg, { path: "/api/outline/tree", ...(query ? { query } : {}) }));
					case "search": {
						const q = optStr(args, "q");
						if (!q) return fail("search 需要 q");
						return ok(await call(cfg, { path: "/api/outline/search", query: { q } }));
					}
					case "resolve": {
						const q = optStr(args, "q");
						return ok(await call(cfg, { path: "/api/outline/resolve", ...(q ? { query: { q } } : {}) }));
					}
					case "blocks": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(await call(cfg, { path: `/api/outline/spaces/${sid}/blocks/${bid}` }));
					}
					case "backlinks": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(
							await call(cfg, {
								path: `/api/outline/spaces/${sid}/blocks/${bid}/backlinks`,
							}),
						);
					}
					case "history": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(await call(cfg, { path: `/api/outline/spaces/${sid}/blocks/${bid}/history` }));
					}
					default:
						return fail("action 只能是 spaces|pages|tree|search|resolve|blocks|backlinks|history");
				}
			}
			case "nf_search": {
				return ok(
					await call(cfg, {
						path: `/api/narrators/${str(args, "id")}/search`,
						query: { q: str(args, "q"), limit: num(args, "limit", 60) },
					}),
				);
			}
		default:
			return null;
	}
};
