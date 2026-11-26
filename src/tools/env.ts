import { call } from "../api.ts";
import { login, mfaVerify } from "../auth.ts";
import { S, str, optStr, num, optNum, ok, fail, type ToolDef, type ToolHandler } from "./types.ts";

/** env 模块的 15 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_login",
		description:
			"用账号密码登录，成功后令牌自动存到 tokenFile。返回 ok=false 且 mfaRequired=true 时说明该账号开了两步验证，需要再用 nf_mfa_verify 补验证码。",
		inputSchema: S({
			username: { type: "string", description: "用户名" },
			password: {
				type: "string",
				description: "密码（建议改用终端 `narrafork-mcp login`，不要在对话里传）",
			},
		}),
	},
	{
		name: "nf_mfa_verify",
		description:
			"两步验证第二步：拿 nf_login 返回的 mfaToken + 6 位验证码换真令牌。验证码必须由人提供，工具不会猜。",
		inputSchema: S(
			{
				mfaToken: { type: "string" },
				code: { type: "string", description: "6 位验证码或备用码" },
				method: { type: "string", description: "totp（默认）| backup_code" },
			},
			["mfaToken", "code"],
		),
	},
	{
		name: "nf_ping",
		description: "探活：确认 NarraFork 服务在跑、令牌有效、能否列会话。第一次用先跑这个。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_whoami",
		description: "看当前令牌对应的账号（GET /api/auth/me）。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_models",
		description:
			"模型与供应商。action=status/auto/card（/api/model-catalog/*）/ anthropic（/api/anthropic/models）/ gemini（/api/gemini/models）/ provider-models（指定 providerId）。NarraFork 没有统一的 /api/models，模型按供应商分支暴露。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description: "status|auto|card|anthropic|gemini|provider-models",
				},
				providerId: { type: "string", description: "provider-models 时必填" },
				query: { type: "object" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_reasoning_effort",
		description: "设置会话的思考强度（PATCH /api/narrators/:id/reasoning-effort）。",
		inputSchema: S(
			{
				id: { type: "string" },
				effort: {
					type: "string",
					description: "思考强度取值，例如 low/medium/high；也接受接口原样的字段名",
				},
				body: { type: "object", description: "直接给请求体时优先用它" },
			},
			["id"],
		),
	},
	{
		name: "nf_context",
		description:
			"会话上下文与工作目录信息。action=composition 看上下文构成（GET /:id/context-composition）/ dirs 看工作目录白名单（GET /:id/whitelist-dirs）/ devices 列执行设备 / browse 浏览工作区目录。",
		inputSchema: S(
			{
				action: { type: "string", description: "composition|dirs|devices|browse" },
				id: { type: "string", description: "composition / dirs 需要会话 id" },
				query: { type: "object", description: "browse 的查询参数，例如 path" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_projects",
		description:
			"列你有权限看到的项目，创建会话时可用 projectId 绑定。普通用户只会看到自己可访问的项目。",
		inputSchema: S({ limit: { type: "number" } }),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_devices",
		description:
			"列你创建的执行设备，创建会话时可用 deviceId 指定在哪个设备上执行。普通用户只会看到自己的设备。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_settings",
		description:
			"读 NarraFork 的配置与环境，只读不写。action=overview 看整体设置；runtime 看运行时；context-thresholds 看上下文阈值（可带 model）；search-protocols 看搜索协议；providers 看已配置的模型供应商。派活前用它确认这台 NarraFork 有哪些模型可用。",
		inputSchema: S({
			action: {
				type: "string",
				description: "overview（默认）| runtime | context-thresholds | search-protocols | providers",
			},
			model: { type: "string", description: "action=context-thresholds 时指定模型" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_fs",
		description:
			"只读浏览 NarraFork 所在机器的文件系统。action=browse 列目录（Windows 不传 path 时返回盘符）；preview 看文件内容预览；download-ticket 取下载凭据。不能写入、删除或改名。要看代码结构时，把文件读回来后自行解析，或让 NarraFork 的会话用它的结构化工具处理。",
		inputSchema: S({
			action: { type: "string", description: "browse（默认）| preview | download-ticket" },
			path: { type: "string", description: "绝对路径。browse 省略时 Windows 返回盘符、其它系统返回主目录" },
			showHidden: { type: "boolean", description: "browse 时是否显示隐藏项" },
			includeFiles: { type: "boolean", description: "browse 时是否连同文件一起列出（默认只列目录）" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_search_all",
		description:
			"全局搜索：跨越所有会话与内容找东西，可选范围（子代理/系统/工具/已归档）与时间、项目过滤。与已有的 nf_search（只在单个会话内搜）不同，这个工具不限定会话。",
		inputSchema: S(
			{
				query: { type: "string", description: "搜索词" },
				sort: { type: "string", description: "relevance（默认）| time" },
				include: {
					type: "string",
					description: "逗号分隔：subagents,system,tools,archived，扩展默认搜索范围",
				},
				projectId: { type: "string" },
				from: { type: "string", description: "起始时间" },
				to: { type: "string", description: "结束时间" },
				mine: { type: "boolean", description: "只搜自己拥有的会话" },
				limit: { type: "number", description: "返回条数，默认 20" },
			},
			["query"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_notifications",
		description:
			"读通知中心：action=list 列通知；unread-count 看未读数。只读，不提供已读标记或删除。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| unread-count" },
			limit: { type: "number", description: "返回条数，默认 20" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_prompts",
		description:
			"读提示词库：action=list 列出全部提示词；get 取单条详情（需 id）。只读，不提供创建或修改。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| get" },
			id: { type: "string", description: "action=get 时必填" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_usage",
		description:
			"读用量与花费统计：action=stats 汇总；timeseries 时间序列；breakdown 分项；providers 按供应商；user-totals 按用户；credential-totals 按凭据；balances 看各供应商余额。用于判断还能跑多少活。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"stats（默认）| timeseries | breakdown | providers | user-totals | credential-totals | balances",
			},
			from: { type: "string", description: "起始时间（ISO 或 yyyy-mm-dd）" },
			to: { type: "string", description: "结束时间（ISO 或 yyyy-mm-dd）" },
			narratorId: { type: "string", description: "限定某个会话" },
		}),
		annotations: { readOnlyHint: true },
	},
];

export const handle: ToolHandler = async (name, args, ctx) => {
	// 各分支沿用了拆分前的写法，直接引用 cfg；这里解构一次，避免逐个改调用点
	const { cfg } = ctx;
	switch (name) {
			case "nf_login": {
				// 账号密码只用于交互式登录这一条路径，用完即弃，不写盘。
				const username = optStr(args, "username") ?? "";
				const password = optStr(args, "password") ?? "";
				if (!username || !password) {
					return fail(
						"需要 username 与 password。注意：推荐在终端运行 `narrafork-mcp login` 交互式登录，不要在对话里传密码。",
					);
				}
				const r = await login(cfg, username, password);
				return ok({
					ok: r.ok,
					message: r.message,
					...(r.token ? { tokenSavedTo: cfg.tokenFile } : {}),
					...(r.mfaRequired ? { mfaRequired: true, mfaToken: r.mfaToken, methods: r.methods } : {}),
					...(r.user ? { user: r.user } : {}),
				});
			}
			case "nf_mfa_verify": {
				const method = (optStr(args, "method") ?? "totp") as "totp" | "backup_code";
				const r = await mfaVerify(cfg, str(args, "mfaToken"), str(args, "code"), method);
				return ok({
					ok: r.ok,
					message: r.message,
					...(r.token ? { tokenSavedTo: cfg.tokenFile } : {}),
				});
			}
			case "nf_ping": {
				const list = (await call(cfg, { path: "/api/narrators", query: { limit: 5 } })) as
					| unknown[]
					| { items?: unknown[] };
				const items = Array.isArray(list) ? list : (list.items ?? []);
				return ok({
					ok: true,
					baseUrl: cfg.baseUrl,
					allowWrite: cfg.allowWrite,
					narratorCountSample: items.length,
				});
			}
			case "nf_whoami": {
				return ok(await call(cfg, { path: "/api/auth/me" }));
			}
			case "nf_models": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "status":
						return ok(await call(cfg, { path: "/api/model-catalog/status" }));
					case "auto":
						return ok(await call(cfg, { path: "/api/model-catalog/auto" }));
					case "card":
						return ok(await call(cfg, { path: "/api/model-catalog/card" }));
					case "list":
						return ok(await call(cfg, { path: "/api/anthropic/models", ...(query ? { query } : {}) }));
					case "anthropic":
						return ok(await call(cfg, { path: "/api/anthropic/models", ...(query ? { query } : {}) }));
					case "gemini":
						return ok(await call(cfg, { path: "/api/gemini/models", ...(query ? { query } : {}) }));
					case "provider-models": {
						const pid = str(args, "providerId");
						return ok(await call(cfg, { path: `/api/anthropic/providers/${pid}/models` }));
					}
					default:
						return fail("action 只能是 status|auto|card|list|anthropic|gemini|provider-models");
				}
			}
			case "nf_reasoning_effort": {
				const body =
					(args.body as Record<string, unknown>) ??
					(args.effort !== undefined ? { reasoningEffort: args.effort } : undefined);
				if (!body) return fail("需要 effort 或 body");
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/narrators/${str(args, "id")}/reasoning-effort`,
					body,
					write: true,
				});
				return ok({ updated: true, result: res });
			}
			case "nf_context": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "composition": {
						const id = str(args, "id");
						return ok(await call(cfg, { path: `/api/narrators/${id}/context-composition` }));
					}
					case "dirs": {
						const id = str(args, "id");
						return ok(await call(cfg, { path: `/api/narrators/${id}/whitelist-dirs` }));
					}
					case "devices":
						return ok(await call(cfg, { path: "/api/narrators/workspace-devices" }));
					case "browse":
						return ok(
							await call(cfg, {
								path: "/api/narrators/workspace-directory-browse",
								...(query ? { query } : {}),
							}),
						);
					default:
						return fail("action 只能是 composition|dirs|devices|browse");
				}
			}
			case "nf_projects": {
				// 项目列表直接返回数组，按 limit 在本地截断；不传 limit 则全量返回。
				const limit = optNum(args, "limit");
				const projects = await call(cfg, { path: "/api/projects" });
				if (Array.isArray(projects) && limit !== undefined && limit > 0) {
					return ok(projects.slice(0, limit));
				}
				return ok(projects);
			}
			case "nf_devices": {
				// 设备接口不分页，非管理员只会拿到自己创建的设备。
				return ok(await call(cfg, { path: "/api/devices" }));
			}
			case "nf_settings": {
				const action = optStr(args, "action") ?? "overview";
				switch (action) {
					case "overview":
						return ok(await call(cfg, { path: "/api/settings" }));
					case "runtime":
						return ok(await call(cfg, { path: "/api/settings/runtime" }));
					case "context-thresholds":
						return ok(
							await call(cfg, {
								path: "/api/settings/context-thresholds",
								query: { model: optStr(args, "model") },
							}),
						);
					case "search-protocols":
						return ok(await call(cfg, { path: "/api/settings/search/protocols" }));
					case "providers":
						// providers/export 需要管理员；普通用户退回用模型目录看可用供应商
						return ok(
							await call(cfg, { path: "/api/model-catalog/status" }).catch(() =>
								call(cfg, { path: "/api/model-catalog/auto" }),
							),
						);
					default:
						return fail(
							`不认识的 action：${action}。可用：overview | runtime | context-thresholds | search-protocols | providers`,
						);
				}
			}
			case "nf_fs": {
				const action = optStr(args, "action") ?? "browse";
				switch (action) {
					case "browse":
						return ok(
							await call(cfg, {
								path: "/api/fs/browse",
								query: {
									path: optStr(args, "path"),
									showHidden: args["showHidden"] ? "1" : undefined,
									includeFiles: args["includeFiles"] ? "1" : undefined,
								},
							}),
						);
					case "preview":
						return ok(
							await call(cfg, {
								path: "/api/fs/preview",
								query: { path: str(args, "path") },
							}),
						);
					case "download-ticket":
						// 只取凭据，不代下载：远程客户端拿不到本机 cookie
						return ok(
							await call(cfg, {
								method: "POST",
								path: "/api/fs/download-ticket",
								body: { path: str(args, "path") },
								write: true,
							}),
						);
					default:
						return fail(`不认识的 action：${action}。可用：browse | preview | download-ticket`);
				}
			}
			case "nf_search_all": {
				return ok(
					await call(cfg, {
						path: "/api/search",
						query: {
							q: str(args, "query"),
							sort: optStr(args, "sort"),
							include: optStr(args, "include"),
							projectId: optStr(args, "projectId"),
							from: optStr(args, "from"),
							to: optStr(args, "to"),
							mine: args["mine"] ? "1" : undefined,
							limit: num(args, "limit", 20),
						},
					}),
				);
			}
			case "nf_notifications": {
				const action = optStr(args, "action") ?? "list";
				if (action === "unread-count") {
					return ok(await call(cfg, { path: "/api/notifications/unread-count" }));
				}
				if (action === "list") {
					return ok(
						await call(cfg, {
							path: "/api/notifications",
							query: { limit: num(args, "limit", 20) },
						}),
					);
				}
				return fail(`不认识的 action：${action}。可用：list | unread-count`);
			}
			case "nf_prompts": {
				const action = optStr(args, "action") ?? "list";
				if (action === "list") return ok(await call(cfg, { path: "/api/prompt-library" }));
				if (action === "get") {
					return ok(await call(cfg, { path: `/api/prompt-library/${str(args, "id")}` }));
				}
				return fail(`不认识的 action：${action}。可用：list | get`);
			}
			case "nf_usage": {
				const action = optStr(args, "action") ?? "stats";
				const range = {
					from: optStr(args, "from"),
					to: optStr(args, "to"),
					narratorId: optStr(args, "narratorId"),
				};
				switch (action) {
					case "stats":
						return ok(await call(cfg, { path: "/api/usage-history/stats", query: range }));
					case "timeseries":
						return ok(await call(cfg, { path: "/api/usage-history/timeseries", query: range }));
					case "breakdown":
						return ok(await call(cfg, { path: "/api/usage-history/breakdown", query: range }));
					case "providers":
						return ok(await call(cfg, { path: "/api/usage-history/providers", query: range }));
					case "user-totals":
						return ok(await call(cfg, { path: "/api/usage-history/user-totals", query: range }));
					case "credential-totals":
						return ok(
							await call(cfg, { path: "/api/usage-history/credential-totals", query: range }),
						);
					case "balances":
						return ok(await call(cfg, { path: "/api/provider-balances" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：stats | timeseries | breakdown | providers | user-totals | credential-totals | balances`,
						);
				}
			}
		default:
			return null;
	}
};
