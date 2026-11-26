import { readFile } from "node:fs/promises";
import { call } from "../api.ts";
import { login, mfaVerify } from "../auth.ts";
import type { Config } from "../config.ts";
import { globFiles, grepFiles } from "../filesearch.ts";
import { buildHelp } from "../help.ts";
import { collectSystemInfo } from "../sysinfo.ts";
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

/**
 * 各写动作在 NarraFork 上的可用性。
 *
 * 实测发现：0.9.14 上 `/api/fs/write` 可用（能真实落盘），但
 * `/api/fs/delete` 返回 404。也就是说这批端点并非同一版本引入，
 * 不能整批假设可用。
 *
 * 与其让调用方看到一个裸的 HTTP 404 去猜"是路径错还是接口没有"，
 * 这里直接把已知的版本要求写进错误信息——两种情况的修复动作完全不同，
 * 混在一起只会让调用方反复重试同一个请求。
 */
const FS_WRITE_VERSION_NOTES: Record<string, string> = {
	delete: "delete 需要 NarraFork ≥ 0.9.16",
	rename: "rename 需要 NarraFork ≥ 0.9.16",
	mkdir: "mkdir 需要 NarraFork ≥ 0.9.16",
};

/**
 * 文件写动作。
 *
 * 这些全部转给 NarraFork 的 /api/fs/*，而不是在本进程直接写盘。理由是
 * NarraFork 的写入路径自带一串本进程没有的保护：会话 cwd 界定可写范围、
 * 拒绝密钥类路径、拒绝符号链接逃逸、乐观锁、写前快照。绕过它直接写等于
 * 把这些保护全部丢掉。
 *
 * 代价是必须带 narratorId——服务端用它查会话的 cwd，那就是可写根。
 */
async function fsWriteActions(action: string, args: Record<string, unknown>, cfg: Config) {
	// 独立开关：文件写权限比 allowWrite 覆盖面更广，不能共用一把闸
	if (!cfg.allowFsWrite) {
		return fail(
			"文件写操作被禁用。运行 `narrafork-mcp set allowFsWrite true` 才允许改这台机器上的文件。" +
				"注意它与 allowWrite 是两个独立开关：那个管 NarraFork 的数据，这个管磁盘上的文件。",
		);
	}

	const narratorId = str(args, "narratorId");
	const path = str(args, "path");

	try {
		return await runFsWrite(action, args, cfg, narratorId, path);
	} catch (err) {
		// 把"接口不存在"与"路径/权限问题"区分开：前者只能升级 NarraFork，后者改参数即可
		const code = (err as { code?: string })?.code;
		if (code === "HTTP_404" && FS_WRITE_VERSION_NOTES[action]) {
			return fail(
				`${action} 在当前 NarraFork 上不可用（${FS_WRITE_VERSION_NOTES[action]}）。` +
					`这不是路径或权限问题，请不要重试同一请求。` +
					`可用的替代：用 nf_send 让会话执行，或让 NarraFork 升级后再用。`,
			);
		}
		throw err;
	}
}

async function runFsWrite(
	action: string,
	args: Record<string, unknown>,
	cfg: Config,
	narratorId: string,
	path: string,
) {
	switch (action) {
		case "write": {
			const body: Record<string, unknown> = {
				path,
				content: str(args, "content"),
				narratorId,
			};
			if (args["overwrite"] === true) {
				// baseHash 为 null 表示"我要新建"；服务端在目标已存在时会拒绝。
				// 允许覆盖时先读当前内容算出 sha256，构成乐观锁。
				try {
					const { createHash } = await import("node:crypto");
					const cur = await readFile(path);
					body.baseHash = createHash("sha256").update(cur).digest("hex");
				} catch {
					// 读不到（不存在）就保持不传，语义即"新建"
				}
			}
			return ok(await call(cfg, { method: "POST", path: "/api/fs/write", body, write: true }));
		}
		case "edit": {
			const oldString = str(args, "oldString");
			const newString = str(args, "newString");
			if (oldString === newString) return fail("oldString 与 newString 相同，没有意义");
			let original: string;
			try {
				original = await readFile(path, "utf8");
			} catch (err) {
				return fail(`读不到目标文件：${(err as Error).message}`);
			}
			const first = original.indexOf(oldString);
			if (first < 0) return fail("目标文件里找不到 oldString");
			if (original.indexOf(oldString, first + 1) >= 0) {
				// 多处匹配时静默替换第一处是最容易造成事故的行为，必须让调用方改得更精确
				return fail("oldString 在文件中出现多次，请提供更多上下文使其唯一");
			}
			const next = original.slice(0, first) + newString + original.slice(first + oldString.length);
			const { createHash } = await import("node:crypto");
			const body = {
				path,
				content: next,
				narratorId,
				baseHash: createHash("sha256").update(original).digest("hex"),
			};
			return ok(await call(cfg, { method: "POST", path: "/api/fs/write", body, write: true }));
		}
		case "delete": {
			return ok(
				await call(cfg, {
					method: "POST",
					path: "/api/fs/delete",
					body: { path, narratorId },
					write: true,
				}),
			);
		}
		case "mkdir": {
			// 服务端契约是 parent + name，不是一个完整路径
			const parent = optStr(args, "path");
			const name = str(args, "name");
			if (!parent) return fail("mkdir 需要 path（父目录）与 name（新目录名）");
			return ok(
				await call(cfg, {
					method: "POST",
					path: "/api/fs/mkdir",
					body: { parent, name },
					write: true,
				}),
			);
		}
		case "rename": {
			return ok(
				await call(cfg, {
					method: "POST",
					path: "/api/fs/rename",
					body: { path, narratorId, name: str(args, "name") },
					write: true,
				}),
			);
		}
		default:
			return fail(`未处理的写动作：${action}`);
	}
}

/** env 模块的 15 个工具 */

export const defs: ToolDef[] = [
	{
		name: "nf_help",
		description:
			"能力地图。不传参：一次看清全部工具分组 + 常见意图该用什么。" +
			'topic 传工具名（如 "nf_fs"）：返回它的完整参数 schema。' +
			'topic 传分组名（如 "派活与编排"）：只列那组。' +
			"topic 传任意关键词：模糊匹配相关工具。" +
			"不知道该用哪个工具时先调它，比逐个试探省时间。",
		inputSchema: S({
			topic: {
				type: "string",
				description: "可选。工具名 / 分组名 / 关键词；省略则给全景与常见意图",
			},
		}),
		annotations: { readOnlyHint: true },
	},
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
			"读写 NarraFork 所在机器的文件系统。只读动作：browse 列目录、preview 看内容、" +
			"download-ticket 取下载凭据、grep 搜内容、glob 按名找文件。" +
			"写动作（需 allowFsWrite 开启）：write 覆盖写、edit 精确替换、delete 删文件、" +
			"mkdir 建目录、rename 改名。写动作需要 narratorId —— NarraFork 用会话的 cwd " +
			"界定可写范围，写到范围外会被拒绝。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"browse | preview | download-ticket | grep | glob | write | edit | delete | mkdir | rename",
			},
			path: {
				type: "string",
				description: "绝对路径。browse 省略时 Windows 返回盘符、其它系统返回主目录",
			},
			showHidden: { type: "boolean", description: "browse 时是否显示隐藏项" },
			includeFiles: { type: "boolean", description: "browse 时是否连同文件一起列出（默认只列目录）" },
			// grep / glob
			pattern: { type: "string", description: "grep 的正则/字面量，或 glob 的文件名模式（如 *.ts）" },
			literal: { type: "boolean", description: "grep 时把 pattern 当字面量而非正则" },
			ignoreCase: { type: "boolean", description: "grep 时忽略大小写" },
			extensions: {
				type: "array",
				items: { type: "string" },
				description: 'grep 时只搜这些扩展名，如 [".ts",".md"]',
			},
			limit: { type: "number", description: "grep/glob 最多返回条数（默认 grep 100、glob 200）" },
			// 写动作
			narratorId: {
				type: "string",
				description: "写动作必填：用哪个会话的 cwd 作为可写范围",
			},
			content: { type: "string", description: "write 的完整文件内容" },
			oldString: { type: "string", description: "edit 时被替换的原文（须唯一）" },
			newString: { type: "string", description: "edit 时的替换文本" },
			name: { type: "string", description: "mkdir / rename 的新名字（不含路径分隔符）" },
			overwrite: { type: "boolean", description: "write 时允许覆盖已存在文件" },
		}),
	},
	{
		name: "nf_sysinfo",
		description:
			"探测本机环境：操作系统、CPU、内存、磁盘剩余、常用路径，以及 node/java/gradle/" +
			"maven/python/go/dotnet/git/docker/cloudflared 等运行时是否安装及版本。" +
			"在派活或建会话前用它确认这台机器能做什么，避免盲目试探。只读，本机直接采集。",
		inputSchema: S({}),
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
		case "nf_help": {
			return ok(buildHelp(optStr(args, "topic")));
		}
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
				case "grep": {
					const root = optStr(args, "path") ?? process.cwd();
					const r = await grepFiles({
						root,
						pattern: str(args, "pattern"),
						literal: args["literal"] === true,
						ignoreCase: args["ignoreCase"] === true,
						extensions: arr(args, "extensions"),
						limit: optNum(args, "limit") ?? 100,
					});
					return ok({ root, ...r });
				}
				case "glob": {
					const root = optStr(args, "path") ?? process.cwd();
					const r = await globFiles(root, str(args, "pattern"), optNum(args, "limit") ?? 200);
					return ok({ root, ...r });
				}
				case "write":
				case "edit":
				case "delete":
				case "mkdir":
				case "rename": {
					return await fsWriteActions(action, args, cfg);
				}
				default:
					return fail(
						`不认识的 action：${action}。可用：browse | preview | download-ticket | grep | glob | write | edit | delete | mkdir | rename`,
					);
			}
		}
		case "nf_sysinfo": {
			return ok(await collectSystemInfo());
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
					return ok(await call(cfg, { path: "/api/usage-history/credential-totals", query: range }));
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
