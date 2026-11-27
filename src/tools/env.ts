import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { call } from "../api.ts";
import { login, mfaVerify } from "../auth.ts";
import { CONFIG_PATH, type Config } from "../config.ts";
import { globFiles, grepFiles } from "../filesearch.ts";
import {
	checkGuiDeps,
	click,
	inspectWindows,
	listGui,
	openTarget,
	screenshot,
	screenshotBase64,
	sendKey,
	startGui,
	stopGui,
	typeText,
} from "../gui.ts";
import { buildHelp } from "../help.ts";
import { collectInbox } from "../inbox.ts";
import {
	appendTo,
	editFile,
	listDir,
	makeDir,
	readRange,
	readWhole,
	removePath,
	renamePath,
	resolveUserPath,
	statPath,
	writeWhole,
} from "../localfs.ts";
import { closePreview, createAttachmentStore, exposePort, listPreviews } from "../preview.ts";
import {
	execCommand,
	killProcess,
	listBackground,
	readProcessOutput,
	startBackground,
} from "../shell.ts";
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
 * nf_fs 的总入口。
 *
 * 两套语义刻意分开，不互相兜底：
 *   - local*   → 本进程直接操作。快，不需要会话，但**没有快照**
 *   - sess*    → 转发 NarraFork。受会话 cwd 约束，有快照可回溯
 *
 * 之所以不在同一 action 上"自动选路"：调用方需要明确知道自己牺牲了什么。
 * 大改应该走会话（可回滚），轻量改走本机（快）。
 */
async function handleFs(action: string, args: Record<string, unknown>, cfg: Config) {
	const path = optStr(args, "path");
	const needPath = (): string => {
		if (!path) throw new Error(`${action} 需要 path`);
		return path;
	};

	// ── 本机直连 ────────────────────────────────────────────────
	switch (action) {
		case "list":
			return ok(
				await listDir(path ?? "~", {
					showHidden: args["showHidden"] === true,
					recursive: args["recursive"] === true,
					maxEntries: optNum(args, "limit") ?? 500,
				}),
			);
		case "read":
			// maxBytes 而不是 limit：limit 在 grep/glob 里表示"条数"，
			// 同一个名字表示字节上限会让调用方误以为读 200 行。
			return ok(await readWhole(needPath(), optNum(args, "maxBytes") ?? 1024 * 1024));
		case "readRange":
			return ok(
				await readRange(needPath(), optNum(args, "offset") ?? 0, optNum(args, "length") ?? 200),
			);
		case "stat":
			return ok(await statPath(needPath()));
		case "grep": {
			const root = path ?? "~";
			const r = await grepFiles({
				root: resolveUserPath(root),
				pattern: str(args, "pattern"),
				literal: args["literal"] === true,
				ignoreCase: args["ignoreCase"] === true,
				extensions: arr(args, "extensions"),
				limit: optNum(args, "limit") ?? 100,
				contextLines: optNum(args, "contextLines"),
				exclude: arr(args, "exclude"),
			});
			return ok({ root, ...r });
		}
		case "glob": {
			const root = path ?? "~";
			const r = await globFiles(
				resolveUserPath(root),
				str(args, "pattern"),
				optNum(args, "limit") ?? 200,
			);
			return ok({ root, ...r });
		}
		case "write":
		case "append":
		case "edit":
		case "delete":
		case "mkdir":
		case "rename": {
			if (!cfg.allowFsWrite) {
				return fail(
					"文件写操作被禁用。运行 `narrafork-mcp set allowFsWrite true` 才允许改文件。" +
						"注意它与 allowWrite 是两个独立开关：那个管 NarraFork 的数据，这个管磁盘上的文件。",
				);
			}
			switch (action) {
				case "write":
					return ok(await writeWhole(needPath(), str(args, "content", false)));
				case "append":
					return ok(await appendTo(needPath(), str(args, "content", false)));
				case "edit": {
					/*
					 * 支持两种写法：
					 *  - 单条：oldString + newString
					 *  - 批量：edits 数组，全部成功才落盘（MultiEdit 等价）
					 */
					const rawEdits = args["edits"];
					if (Array.isArray(rawEdits) && rawEdits.length > 0) {
						const edits = rawEdits.map((e, i) => {
							const o = e as Record<string, unknown>;
							if (typeof o.oldString !== "string" || typeof o.newString !== "string") {
								throw new Error(`edits[${i}] 需要 oldString 与 newString`);
							}
							return {
								oldString: o.oldString,
								newString: o.newString,
								replaceAll: o.replaceAll === true,
							};
						});
						return ok(await editFile(needPath(), edits));
					}
					return ok(
						await editFile(needPath(), [
							{
								oldString: str(args, "oldString"),
								newString: str(args, "newString", false),
								replaceAll: args["replaceAll"] === true,
							},
						]),
					);
				}
				case "delete":
					return ok(await removePath(needPath(), args["recursive"] === true));
				case "mkdir":
					return ok(await makeDir(needPath()));
				case "rename": {
					const to = str(args, "name");
					return ok(await renamePath(needPath(), to));
				}
				default:
					return fail(`未处理的写动作：${action}`);
			}
		}
		default:
			break;
	}

	// ── 会话级（转发 NarraFork）──────────────────────────────────
	const SESSION_ACTIONS = [
		"sessBrowse",
		"sessPreview",
		"sessWrite",
		"sessEdit",
		"sessDelete",
		"sessMkdir",
		"sessRename",
		"download-ticket",
	];
	if (!SESSION_ACTIONS.includes(action)) {
		return fail(
			`不认识的 action：${action}。\n` +
				`本机级：list | read | readRange | stat | grep | glob | write | append | edit | delete | mkdir | rename\n` +
				`会话级：${SESSION_ACTIONS.join(" | ")}`,
		);
	}

	switch (action) {
		case "sessBrowse":
			return ok(
				await call(cfg, {
					path: "/api/fs/browse",
					query: {
						path,
						showHidden: args["showHidden"] ? "1" : undefined,
						includeFiles: args["recursive"] ? "1" : undefined,
					},
				}),
			);
		case "sessPreview":
			return ok(await call(cfg, { path: "/api/fs/preview", query: { path: needPath() } }));
		case "download-ticket":
			// 只取凭据，不代下载：远程客户端拿不到本机 cookie
			return ok(
				await call(cfg, {
					method: "POST",
					path: "/api/fs/download-ticket",
					body: { path: needPath() },
					write: true,
				}),
			);
		case "sessWrite":
			return await fsWriteActions("write", args, cfg);
		case "sessEdit":
			return await fsWriteActions("edit", args, cfg);
		case "sessDelete":
			return await fsWriteActions("delete", args, cfg);
		case "sessMkdir":
			return await fsWriteActions("mkdir", args, cfg);
		case "sessRename":
			return await fsWriteActions("rename", args, cfg);
		default:
			return fail(`未处理的会话动作：${action}`);
	}
}

/** nf_preview 的总入口 */
async function handlePreview(action: string, args: Record<string, unknown>, cfg: Config) {
	switch (action) {
		case "expose": {
			const port = num(args, "port");
			const entry = exposePort(port, {
				ttlMs: optNum(args, "ttlMs"),
				label: optStr(args, "label"),
			});
			// 拼出客户端可直接用的绝对地址。base 从配置的 HTTP 端口推，
			// 外部部署（隧道）时调用方需要把它换成自己的公网域名。
			const localBase = `http://${cfg.httpHost === "0.0.0.0" ? "127.0.0.1" : cfg.httpHost}:${cfg.httpPort}`;
			return ok({
				exposed: true,
				port,
				prefix: entry.prefix,
				path: `/${entry.prefix}/`,
				localUrl: `${localBase}/${entry.prefix}/`,
				expiresAt: new Date(entry.expiresAt).toISOString(),
				note:
					"客户端访问时请把 localUrl 的协议与主机换成它连 MCP 用的那个（例如隧道域名），" +
					"并带上同一个 Authorization: Bearer 令牌——预览通道同样需要鉴权。",
			});
		}
		case "list":
			return ok({
				count: listPreviews().length,
				previews: listPreviews().map((e) => ({
					...e,
					expiresAt: new Date(e.expiresAt).toISOString(),
				})),
			});
		case "close":
			return ok(closePreview(optStr(args, "prefix")));
		default:
			return fail(`不认识的 action：${action}。可用：expose | list | close`);
	}
}

/** nf_attachment 的总入口 */
async function handleAttachment(action: string, args: Record<string, unknown>, cfg: Config) {
	const store = createAttachmentStore(join(CONFIG_PATH.replace(/config\.json$/, ""), "attachments"));
	switch (action) {
		case "save": {
			if (!cfg.allowFsWrite) {
				return fail("附件写操作被禁用。运行 `narrafork-mcp set allowFsWrite true` 才允许写入。");
			}
			const meta = await store.save(str(args, "name"), str(args, "content", false));
			return ok(meta);
		}
		case "adopt": {
			if (!cfg.allowFsWrite) {
				return fail("附件写操作被禁用。运行 `narrafork-mcp set allowFsWrite true` 才允许写入。");
			}
			return ok(await store.adopt(str(args, "path")));
		}
		case "list":
			return ok({ attachments: await store.list() });
		case "get": {
			const got = store.readStream(str(args, "id"));
			if (!got) return fail(`没有 id 为 ${str(args, "id")} 的附件`);
			const chunks: Buffer[] = [];
			for await (const c of got.stream) chunks.push(c as Buffer);
			const buf = Buffer.concat(chunks);
			return ok({
				id: str(args, "id"),
				name: got.meta.name,
				sizeBytes: buf.length,
				base64: buf.toString("base64"),
			});
		}
		case "remove":
			return ok(await store.remove(str(args, "id")));
		case "clear":
			return ok(await store.clear());
		default:
			return fail(`不认识的 action：${action}。可用：save | adopt | list | get | remove | clear`);
	}
}

/** nf_gui 的总入口 */
async function handleGui(action: string, args: Record<string, unknown>, cfg: Config) {
	// GUI 操作会在本机起进程、驱动输入，风险与命令执行同级，共用 allowShell
	if (!cfg.allowShell) {
		return fail(
			"GUI 操作被禁用。运行 `narrafork-mcp set allowShell true` 才允许启动虚拟显示与输入注入。" +
				"它与命令执行共用同一个开关，因为两者都能直接改变这台机器的状态。",
		);
	}

	const display = optStr(args, "display");
	switch (action) {
		case "start": {
			const s = await startGui({
				width: optNum(args, "width"),
				height: optNum(args, "height"),
				display,
			});
			return ok({
				started: true,
				display: s.display,
				pid: s.pid,
				size: `${s.width}x${s.height}`,
				shotDir: s.dir,
			});
		}
		case "stop":
			return ok(await stopGui(display));
		case "status": {
			const deps = await checkGuiDeps();
			return ok({
				sessions: listGui().map((s) => ({
					display: s.display,
					pid: s.pid,
					size: `${s.width}x${s.height}`,
					uptimeMs: Date.now() - s.startedAt,
				})),
				deps: { xvfb: !!deps.xvfb, xdotool: !!deps.xdotool, import: !!deps.import },
				missing: deps.missing,
				hint: deps.missing.length > 0 ? "sudo apt install xvfb xdotool imagemagick" : undefined,
			});
		}
		case "screenshot":
			if (args["base64"] === true) {
				return ok(await screenshotBase64({ display }));
			}
			return ok(await screenshot({ display, path: optStr(args, "path") }));
		case "click":
			return ok(
				await click({
					x: num(args, "x"),
					y: num(args, "y"),
					button: (optNum(args, "button") ?? 1) as 1 | 2 | 3,
					display,
				}),
			);
		case "type":
			return ok(await typeText({ text: str(args, "text"), display }));
		case "key":
			return ok(await sendKey({ key: str(args, "key"), display }));
		case "open":
			return ok(await openTarget({ target: str(args, "target"), display }));
		case "windows":
			return ok(await inspectWindows({ display }));
		default:
			return fail(
				`不认识的 action：${action}。可用：start | stop | status | screenshot | click | type | key | open | windows`,
			);
	}
}

/** nf_shell 的总入口 */
async function handleShell(action: string, args: Record<string, unknown>, cfg: Config) {
	if (!cfg.allowShell) {
		return fail(
			"命令执行被禁用。运行 `narrafork-mcp set allowShell true` 才允许在本机跑命令。\n" +
				"这个开关独立于 allowWrite 与 allowFsWrite：文件写错可以回滚，命令执行可以 rm -rf，风险不是一个量级。",
		);
	}

	switch (action) {
		case "exec": {
			const r = await execCommand({
				command: str(args, "command"),
				args: arr(args, "args"),
				cwd: optStr(args, "cwd"),
				timeoutMs: optNum(args, "timeoutMs"),
				shell: args["shell"] === true,
				env: (args["env"] as Record<string, string> | undefined) ?? undefined,
				maxBytes: optNum(args, "maxBytes"),
			});
			return ok(r);
		}
		case "bgStart": {
			const r = await startBackground(
				str(args, "command"),
				arr(args, "args") ?? [],
				optStr(args, "cwd"),
			);
			return ok({
				...r,
				next: `用 nf_shell({action:"bgOutput", pid:${r.pid}}) 回读输出，bgList 看全部`,
			});
		}
		case "bgList":
			return ok({ processes: listBackground() });
		case "bgOutput":
			return ok(await readProcessOutput(num(args, "pid"), optNum(args, "lines") ?? 100));
		case "kill":
			return ok(await killProcess(num(args, "pid"), args["force"] === true));
		default:
			return fail(`不认识的 action：${action}。可用：exec | bgStart | bgList | bgOutput | kill`);
	}
}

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
			"文件操作，两套语义刻意分开。" +
			"【local · MCP 本机直连，不需要会话】list 列目录 | read 读全文 | readRange 按行读 | " +
			"grep 搜内容 | glob 按名找 | stat 元信息 | write 覆盖写 | append 追加 | " +
			"edit 精确替换（支持 edits 批量原子应用）| delete 删 | mkdir 建目录 | rename 改名。" +
			"限定在用户主目录内，且拒绝凭证类路径。" +
			"【session · 走 NarraFork，需要 narratorId】sessBrowse 列目录 | sessPreview 预览 | " +
			"sessWrite | sessEdit | sessDelete | sessMkdir | sessRename | download-ticket。" +
			"会话级有快照可回溯，适合大改；本机级快但不留快照。" +
			"local 写动作需 allowFsWrite；session 写动作同样需 allowFsWrite 且必须给 narratorId。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"local: list | read | readRange | grep | glob | stat | write | append | edit | delete | mkdir | rename；" +
					"session: sessBrowse | sessPreview | sessWrite | sessEdit | sessDelete | sessMkdir | sessRename | download-ticket",
			},
			path: { type: "string", description: "路径（本机级用 ~ 或绝对路径；会话级用绝对路径）" },
			// local 读
			showHidden: { type: "boolean", description: "list 时是否显示隐藏项" },
			recursive: { type: "boolean", description: "list/delete 时是否递归" },
			offset: { type: "number", description: "readRange 起始行（0 基）" },
			length: { type: "number", description: "readRange 读多少行，默认 200" },
			// 搜索
			pattern: { type: "string", description: "grep 的正则/字面量，或 glob 的文件名模式" },
			literal: { type: "boolean", description: "grep 按字面量而非正则" },
			ignoreCase: { type: "boolean", description: "grep 忽略大小写" },
			extensions: {
				type: "array",
				items: { type: "string" },
				description: 'grep 限定扩展名，如 [".ts"]',
			},
			contextLines: { type: "number", description: "grep 每个匹配前后带几行上下文（ripgrep 的 -C）" },
			exclude: { type: "array", items: { type: "string" }, description: "grep 排除路径片段" },
			limit: { type: "number", description: "grep/glob 最多返回条数" },
			maxBytes: { type: "number", description: "read 的字节上限，默认 1MB" },
			// 写
			content: { type: "string", description: "write/append 的内容" },
			oldString: { type: "string", description: "edit 时被替换的原文（须唯一）" },
			newString: { type: "string", description: "edit 时的替换文本" },
			edits: {
				type: "array",
				items: { type: "string" },
				description:
					'edit 批量：每项形如 {"oldString":"...","newString":"...","replaceAll":false}，全部成功才落盘',
			},
			name: { type: "string", description: "mkdir/rename 的新名字或目标路径" },
			// session 级
			narratorId: {
				type: "string",
				description: "session 级动作必填：用哪个会话的 cwd 作为可写根",
			},
		}),
	},
	{
		name: "nf_shell",
		description:
			"在本机执行命令与管理进程（需 allowShell 开启）。" +
			"action=exec 同步跑一条命令并返回退出码与输出 | bgStart 后台启动长驻进程 | " +
			"bgList 列出本服务拉起的后台进程 | bgOutput 回读某个后台进程的输出 | kill 结束进程。" +
			"exec 默认不经 shell（更安全），需要管道/重定向时显式给 shell:true。" +
			"工作目录限定在用户主目录内，有超时与输出上限。",
		inputSchema: S({
			action: { type: "string", description: "exec | bgStart | bgList | bgOutput | kill" },
			command: { type: "string", description: "exec/bgStart 用：可执行文件名或 shell 命令" },
			args: { type: "array", items: { type: "string" }, description: "exec/bgStart 用：参数数组" },
			cwd: { type: "string", description: "工作目录；默认 ~，须在主目录内" },
			timeoutMs: { type: "number", description: "exec 超时毫秒，默认 60000，上限 600000" },
			shell: { type: "boolean", description: "exec 时经 /bin/sh -c 执行" },
			env: { type: "object", description: "额外环境变量" },
			maxBytes: { type: "number", description: "exec 输出上限字节，默认 262144" },
			pid: { type: "number", description: "bgOutput/kill 用：目标进程" },
			lines: { type: "number", description: "bgOutput 回读尾部行数，默认 100" },
			force: { type: "boolean", description: "kill 时直接用 SIGKILL" },
		}),
	},
	{
		name: "nf_preview",
		description:
			"端口预览：把本机某个端口挂到 MCP 服务的 HTTP 入口下，外部客户端就能直接访问。" +
			"典型用法：会话起了 dev server（vite / 5173、spring / 8080），用 expose 拿到一个带随机前缀的 URL。" +
			"action=expose 暴露端口 | list 列出已暴露 | close 撤销（不传 prefix 则全部撤销）。" +
			"只有显式 expose 过的端口可访问，前缀随机且带 TTL。",
		inputSchema: S({
			action: { type: "string", description: "expose | list | close" },
			port: { type: "number", description: "expose 用：要暴露的本机端口" },
			label: { type: "string", description: "expose 用：便于辨认的说明" },
			ttlMs: { type: "number", description: "expose 用：存活毫秒，默认 2 小时" },
			prefix: { type: "string", description: "close 用：撤销哪一个；省略则全部撤销" },
		}),
	},
	{
		name: "nf_attachment",
		description:
			"附件管理：上传内容或登记本机文件，供后续引用与下载。" +
			"action=save 保存一段文本/二进制为附件 | adopt 把本机已有文件登记为附件 | " +
			"list 列出全部附件 | get 读附件内容（base64）| remove 删除 | clear 清空。" +
			"附件存在 MCP 配置目录下的 attachments/，不散落在用户路径里。",
		inputSchema: S({
			action: { type: "string", description: "save | adopt | list | get | remove | clear" },
			name: { type: "string", description: "save 用：附件名" },
			content: { type: "string", description: "save 用：文本内容" },
			path: { type: "string", description: "adopt 用：本机文件路径（须在主目录内）" },
			id: { type: "string", description: "get/remove 用：附件 id" },
		}),
	},
	{
		name: "nf_gui",
		description:
			"GUI 桌面：一个受管的虚拟显示（Xvfb），可用于截图、点击、键盘输入。" +
			"action=start 启动虚拟显示（默认 :99，与既有桌面隔离）| stop 停止 | status 查状态与依赖 | " +
			"screenshot 截图（返回路径，或 base64 直接可看）| click 点击坐标 | type 输入文本 | " +
			"key 发送按键（如 ctrl+c）| open 打开 http/https 链接 | windows 列出窗口与几何。" +
			"依赖 Xvfb / xdotool / imagemagick，缺依赖时会明确提示安装命令。",
		inputSchema: S({
			action: {
				type: "string",
				description: "start | stop | status | screenshot | click | type | key | open | windows",
			},
			display: { type: "string", description: "显示号，默认 :99" },
			width: { type: "number", description: "start 用：宽，默认 1280" },
			height: { type: "number", description: "start 用：高，默认 800" },
			path: { type: "string", description: "screenshot 用：保存路径；省略则自动命名" },
			base64: { type: "boolean", description: "screenshot 用：直接返回 base64 内容" },
			x: { type: "number", description: "click 用：横坐标" },
			y: { type: "number", description: "click 用：纵坐标" },
			button: { type: "number", description: "click 用：1 左 | 2 中 | 3 右" },
			text: { type: "string", description: "type 用：要输入的文本" },
			key: { type: "string", description: "key 用：按键组合，如 ctrl+c" },
			target: { type: "string", description: "open 用：http/https 链接" },
		}),
	},
	{
		name: "nf_inbox",
		description:
			"待处理事项汇总：一次看清我现在该做什么。" +
			"聚合三类来源：① 会话的提问与权限确认（human-attention）② 卡住的会话" +
			"（status=working 但 substatus 显示 turn_pause，即在等人而非真在跑）" +
			"③ 报错与中断的会话。可选 includeUnread 把未读产出也列进来。" +
			"结果按「阻塞优先、等待时长降序」排序，每项都带建议的下一步调用。" +
			"开工前或闲着时调一次，比分别查会话列表和 question 接口省事。",
		inputSchema: S({
			includeUnread: {
				type: "boolean",
				description: "是否把「有未读产出」也算进来。默认 false——那不是待处理",
			},
			stuckAfterMs: {
				type: "number",
				description: "暂停多久算卡死，默认 120000（2 分钟）。太短会把正常思考误判为卡住",
			},
			limit: { type: "number", description: "每类最多取多少条，默认 100" },
		}),
		annotations: { readOnlyHint: true },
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
			return await handleFs(optStr(args, "action") ?? "list", args, cfg);
		}
		case "nf_shell": {
			return await handleShell(optStr(args, "action") ?? "exec", args, cfg);
		}
		case "nf_preview": {
			return await handlePreview(optStr(args, "action") ?? "list", args, cfg);
		}
		case "nf_attachment": {
			return await handleAttachment(optStr(args, "action") ?? "list", args, cfg);
		}
		case "nf_gui": {
			return await handleGui(optStr(args, "action") ?? "status", args, cfg);
		}
		case "nf_inbox": {
			return ok(
				await collectInbox(cfg, {
					includeUnread: args["includeUnread"] === true,
					limit: optNum(args, "limit"),
					stuckAfterMs: optNum(args, "stuckAfterMs"),
				}),
			);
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
