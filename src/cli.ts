import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError, call } from "./api.ts";
import { login, logout, mfaVerify } from "./auth.ts";
import {
	CONFIG_PATH,
	type Config,
	clearToken,
	isOverriddenByEnv,
	loadConfig,
	reloadConfig,
	removeEnvLocalKey,
	resolveToken,
	saveConfig,
	saveToken,
	type TokenLifetime,
	takeMigrationReport,
	tokenAgeMs,
	tokenLifetime,
} from "./config.ts";
import { TOOL_DEFS } from "./tools.ts";
import { confirm, readHidden, readLine } from "./tty.ts";

/** 版本号与 package.json 保持一致 */
const VERSION = "0.2.0";

/**
 * skill 正文由构建脚本注入（见 scripts/build.mjs 的 define）。
 * 直接跑 src/cli.ts 时该常量不存在，因此用 typeof 保护，
 * 再退回读源码目录的 skills/。
 */
declare const __BUNDLED_SKILL__: string | undefined;

function bundledSkill(): string | null {
	return typeof __BUNDLED_SKILL__ === "string" && __BUNDLED_SKILL__.length > 0
		? __BUNDLED_SKILL__
		: null;
}

/**
 * narrafork-mcp 命令行。
 *
 * 分工明确：CLI 负责"人与本地凭证"，MCP server 只当令牌的消费者。
 * 因此登录只在这里发生，MCP 进程永远不需要密码。
 */

const cfg0 = loadConfig();

const USAGE = `narrafork-mcp —— 连接本地 NarraFork 的 MCP 客户端

用法：
  narrafork-mcp login              交互式登录（隐藏密码输入，支持两步验证）
  narrafork-mcp login --token <t>  直接用现成令牌登录
  narrafork-mcp logout             清除本地令牌并吊销服务端会话
  narrafork-mcp status             检查连通性与登录状态
  narrafork-mcp renew              检查令牌寿命，临近 30 天上限时重新登录
  narrafork-mcp config             显示配置位置与当前设置
  narrafork-mcp set <键> <值>      修改配置（baseUrl / allowWrite / locale / timeoutMs）
  narrafork-mcp install [客户端]   安装 skill 到该客户端（claude / cursor / codex / vscode）
  narrafork-mcp install <客户端> --mcp   同时写入 MCP 配置（会先备份原文件）
  narrafork-mcp install <客户端> --skill-only   只装 skill，不碰 MCP 配置
  narrafork-mcp install <客户端> --npx   配置里用 npx（需包已发布），默认用本地命令
  narrafork-mcp serve              以 MCP stdio 方式运行（供客户端调用）
  narrafork-mcp tools              列出全部工具
  narrafork-mcp version            显示版本
  narrafork-mcp help               显示本帮助
`;

function mask(token: string): string {
	if (!token) return "（无）";
	if (token.length <= 12) return "***";
	return `${token.slice(0, 6)}…${token.slice(-4)}（共 ${token.length} 字符）`;
}

/** 把剩余寿命说成人话。 */
function describeRemaining(life: TokenLifetime): string {
	if (life.remainingMs === null) return "未知（未记录首次登录时间）";
	if (life.remainingMs <= 0) return "已超过 30 天上限，必须重新登录";
	const days = life.remainingMs / 86_400_000;
	if (days >= 1) {
		const d = Math.floor(days);
		return `还剩约 ${d} 天（到首次登录后第 30 天为止）`;
	}
	const hours = Math.max(1, Math.floor(life.remainingMs / 3_600_000));
	return `还剩约 ${hours} 小时，尽快重新登录`;
}

function requireToken(cfg: Config): string {
	const token = resolveToken(cfg);
	if (!token) {
		console.error("还没有登录。先运行：narrafork-mcp login");
		process.exit(2);
	}
	return token;
}

async function doLogin(cfg: Config): Promise<number> {
	const tokenArg = flag("token");
	if (tokenArg) {
		saveToken(cfg, tokenArg);
		console.log(`令牌已保存到 ${cfg.tokenFile}`);
		return 0;
	}

	if (!process.stdin.isTTY) {
		console.error("当前不是交互式终端，无法隐藏密码输入。");
		console.error("请改用：narrafork-mcp login --token <令牌>");
		process.exit(2);
	}

	const baseUrl = cfg.baseUrl;
	console.log(`登录到 ${baseUrl}`);
	const urlOverride = await readLine(`服务地址 [${baseUrl}]：`);
	if (urlOverride && urlOverride !== baseUrl) {
		const clean = urlOverride.replace(/\/$/, "");
		if (isOverriddenByEnv("baseUrl") === "file") {
			removeEnvLocalKey("baseUrl");
			console.log("（已从 .env.local 移除旧的 baseUrl，否则它会覆盖本次修改）");
		}
		saveConfig({ baseUrl: clean });
		console.log(`地址已更新为 ${clean}`);
	}

	const username = await readLine("用户名：");
	if (!username) {
		console.error("用户名不能为空。");
		return 2;
	}
	const password = await readHidden("密码（输入时不显示）：");
	if (!password) {
		console.error("密码不能为空。");
		return 2;
	}

	const fresh = reloadConfig();
	const r = await login(fresh, username, password);
	if (r.ok) {
		console.log(`\n✓ ${r.message}`);
		const me = await safeMe();
		if (me) console.log(`  已登录为 ${me}`);
		console.log(`  令牌位置：${fresh.tokenFile}`);
		return 0;
	}

	if (r.mfaRequired && r.mfaToken) {
		console.log("\n该账号启用了两步验证。");
		const code = await readLine("请输入 6 位验证码（或备用码）：");
		if (!code) {
			console.error("验证码不能为空。");
			return 2;
		}
		const method = /^[0-9]{6}$/.test(code.trim()) ? "totp" : "backup_code";
		const v = await mfaVerify(fresh, r.mfaToken, code.trim(), method);
		if (!v.ok) {
			console.error(`\n✗ ${v.message}`);
			return 1;
		}
		console.log(`\n✓ ${v.message}`);
		return 0;
	}

	console.error(`\n✗ ${r.message}`);
	return 1;
}

/** 取当前账号标识，失败不抛（登录刚成功但 /me 挂掉不影响结论）。 */
async function safeMe(): Promise<string | null> {
	try {
		const me = (await call(reloadConfig(), { path: "/api/auth/me" })) as Record<string, unknown>;
		const name = me.username ?? me.name ?? me.displayName;
		return typeof name === "string" ? `${name}（${String(me.role ?? "user")}）` : null;
	} catch {
		return null;
	}
}

async function doLogout(cfg: Config): Promise<number> {
	if (!resolveToken(cfg)) {
		console.log("本来就没有登录。");
		return 0;
	}
	const r = await logout(cfg);
	clearToken(cfg);
	console.log(r.message);
	return 0;
}

/**
 * 续期检查与重新登录。
 *
 * 重要限制：会话令牌是不透明的，客户端既看不到它的真实过期时间，也**没有任何
 * 凭据可以自动换取新令牌**——服务端不接受刷新令牌，唯一获得新会话的方式是
 * 重新提交账号密码。而保存密码会带来比它解决的问题更大的风险（明文落在磁盘上，
 * 且 MFA 账号根本走不通）。
 *
 * 因此"自动续期"实现为：检测到临近 30 天上限时，主动提示并就地完成一次交互式登录。
 * 不需要你记住日期，但也不需要把密码留在机器上。
 */
async function doRenew(cfg: Config): Promise<number> {
	const token = resolveToken(cfg);
	if (!token) {
		console.log("还没有登录。直接运行 narrafork-mcp login 即可。");
		return 2;
	}

	const life = tokenLifetime(cfg);
	if (life.loggedInAt === null) {
		// 老配置没有记录首次登录时间：用令牌文件时间补记，仅是近似值
		const ageMs = tokenAgeMs(cfg);
		if (ageMs !== null) {
			saveConfig({ loggedInAt: Date.now() - ageMs });
			console.log(`已补记首次登录时间（依据令牌文件时间，为近似值）。`);
			const after = tokenLifetime(reloadConfig());
			console.log(`距上限：${describeRemaining(after)}`);
			return 0;
		}
		console.log("无法判断令牌寿命（缺少登录时间记录）。建议直接重新登录：narrafork-mcp login");
		return 2;
	}

	console.log(
		`首次登录：${new Date(life.loggedInAt).toLocaleString()}（${life.ageDays?.toFixed(1)} 天前）`,
	);
	console.log(`距上限：  ${describeRemaining(life)}`);

	if (life.expired) {
		console.log("\n已超过 30 天上限，必须重新登录。");
		return await doLogin(cfg);
	}
	if (!life.shouldRelogin) {
		console.log("\n暂时不需要续期。令牌在使用中会自动滑动续期，无需操作。");
		return 0;
	}

	console.log("\n即将到期，现在重新登录最稳妥。");
	if (!process.stdin.isTTY) {
		console.error("当前不是交互式终端，无法隐藏密码输入。");
		console.error("请在终端里运行：narrafork-mcp login");
		return 2;
	}
	const go = await confirm("现在重新登录？", true);
	if (!go) {
		console.log("已跳过。请记得在到期前运行 narrafork-mcp login。");
		return 0;
	}
	return await doLogin(cfg);
}

async function doStatus(cfg: Config): Promise<number> {
	console.log(`配置目录：${CONFIG_PATH.replace(/config\.json$/, "")}`);
	console.log(`服务地址：${cfg.baseUrl}`);
	console.log(
		`写操作：  ${cfg.allowWrite ? "已允许（可创建会话/发消息/停止/改模型）" : "被禁用（只读）"}`,
	);

	const token = resolveToken(cfg);
	if (!token) {
		console.log("登录状态：未登录");
		console.log("\n下一步：narrafork-mcp login");
		return 2;
	}
	console.log(`登录令牌：${mask(token)}`);
	const life = tokenLifetime(cfg);
	if (life.loggedInAt !== null) {
		console.log(
			`首次登录：${new Date(life.loggedInAt).toLocaleString()}（${life.ageDays?.toFixed(1)} 天前）`,
		);
		console.log(`距上限：  ${describeRemaining(life)}`);
	} else {
		// 老配置没有记录首次登录时间，无法估算；提示一次并补记
		console.log(
			`首次登录：未记录${tokenAgeMs(cfg) === null ? "" : "（可运行 narrafork-mcp renew 补记）"}`,
		);
	}

	// 真正打一次接口，确认令牌仍然有效
	try {
		const list = (await call(cfg, { path: "/api/narrators", query: { limit: 1 } })) as
			| unknown[]
			| { items?: unknown[] };
		const count = Array.isArray(list) ? list.length : (list.items?.length ?? 0);
		const me = (await call(cfg, { path: "/api/auth/me" })) as Record<string, unknown>;
		const who = me.username ?? me.name ?? "（未知）";
		console.log(`连通性：  ✓ 正常（账号 ${String(who)}，可见会话 ${count} 个）`);
		if (life.shouldRelogin) {
			console.log(`\n⚠ 令牌即将到期：${describeRemaining(life)}`);
			console.log(`  现在运行 narrafork-mcp login 重新登录，避免任务中途失败。`);
		} else {
			console.log(`\n说明：令牌在使用中会自动续期（剩余不足 3 天时），日常无需重新登录。`);
			console.log(`      但从首次登录起算满 30 天必须重新认证一次，任何续期都突破不了。`);
		}
		return 0;
	} catch (err) {
		const e = err as ApiError;
		if (e instanceof ApiError && (e.code === "TOKEN_EXPIRED" || e.code === "UNAUTHORIZED")) {
			console.log(`连通性：  ✗ 令牌已失效（${e.code}）`);
			console.log("\n重新登录：narrafork-mcp login");
			return 2;
		}
		console.log(`连通性：  ✗ 无法连接（${e.code ?? "错误"}）`);
		console.log(`  ${e.message}`);
		console.log("\n检查 NarraFork 是否在运行，以及地址是否正确：");
		console.log(`  narrafork-mcp set baseUrl http://127.0.0.1:3000`);
		return 1;
	}
}

function doConfig(cfg: Config): number {
	console.log(
		JSON.stringify(
			{
				configDir: CONFIG_PATH.replace(/config\.json$/, ""),
				configPath: CONFIG_PATH,
				configExists: existsSync(CONFIG_PATH),
				baseUrl: cfg.baseUrl,
				allowWrite: cfg.allowWrite,
				locale: cfg.locale,
				timeoutMs: cfg.timeoutMs,
				token: mask(resolveToken(cfg)),
				tokenFile: cfg.tokenFile,
			},
			null,
			2,
		),
	);
	return 0;
}

function doSet(key: string | undefined, value: string | undefined): number {
	if (!key || value === undefined) {
		console.error("用法：narrafork-mcp set <键> <值>");
		console.error("可设置的键：baseUrl, allowWrite, locale, timeoutMs");
		return 2;
	}

	/**
	 * 环境变量 / .env.local 的优先级高于 config.json。
	 * 如果不管它们，`set` 会写成功但完全不生效——用户以为改了，实际没改。
	 * 这里主动清除 .env.local 里的同名键；进程级环境变量无法改，只能提示。
	 */
	const override = isOverriddenByEnv(key);
	if (override === "process") {
		const envKey = `NARRAFORK_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
		console.error(`无法通过 set 修改 ${key}：环境变量 ${envKey} 正在覆盖它。`);
		console.error(`请先 unset ${envKey}，或直接修改启动 MCP 时传入的环境变量。`);
		return 2;
	}
	if (override === "file") {
		if (removeEnvLocalKey(key)) {
			console.log(`（已从 .env.local 移除 ${key} 的旧设置，否则它会覆盖本次修改）`);
		}
	}

	switch (key) {
		case "baseUrl": {
			const url = value.replace(/\/$/, "");
			if (!/^https?:\/\//.test(url)) {
				console.error("baseUrl 必须以 http:// 或 https:// 开头");
				return 2;
			}
			const next = saveConfig({ baseUrl: url });
			console.log(`服务地址已更新为 ${next.baseUrl}`);
			return 0;
		}
		case "allowWrite": {
			const on = ["1", "true", "yes", "on"].includes(value.toLowerCase());
			saveConfig({ allowWrite: on });
			console.log(on ? "写操作已允许。" : "写操作已禁用（只读）。");
			if (on) {
				console.log("注意：允许写意味着外部 AI 可以创建会话、发消息、执行终端与 git 操作。");
			}
			return 0;
		}
		case "locale": {
			if (value !== "en" && value !== "zh-CN") {
				console.error("locale 只能是 en 或 zh-CN");
				return 2;
			}
			saveConfig({ locale: value });
			console.log(`语言已设置为 ${value}`);
			return 0;
		}
		case "timeoutMs": {
			const n = Number(value);
			if (!Number.isFinite(n) || n <= 0) {
				console.error("timeoutMs 必须是正数（毫秒）");
				return 2;
			}
			saveConfig({ timeoutMs: Math.floor(n) });
			console.log(`超时已设置为 ${Math.floor(n)}ms`);
			return 0;
		}
		default:
			console.error(`不认识的键：${key}`);
			console.error("可设置的键：baseUrl, allowWrite, locale, timeoutMs");
			return 2;
	}
}

/**
 * 各 MCP 客户端的安装位置与配置形态。
 *
 * 路径按平台区分：Windows 用 APPDATA，macOS/Linux 用 XDG 或 ~ 下的隐藏目录。
 * 配置文件的键名也不统一（VS Code 用 mcp.servers，其余用 mcpServers），
 * 因此每个客户端都带着自己的"如何合并"策略。
 */
interface ClientSpec {
	/** skills 根目录（相对 home，或由 resolve 函数给出绝对路径） */
	skillsDir: () => string;
	/** MCP 配置文件绝对路径；vscode 走它自己的全局存储 */
	mcpConfigPath: () => string;
	/** 把 serverEntry 合并进已有配置对象 */
	merge: (existing: Record<string, unknown>, entry: unknown) => Record<string, unknown>;
	/** 给人看的名字 */
	label: string;
}

function homeDir(): string {
	return process.env.HOME ?? process.env.USERPROFILE ?? "";
}

function join2(...parts: string[]): string {
	return parts
		.filter(Boolean)
		.join(SEP)
		.replace(/[\\/]+/g, SEP);
}

const SEP = process.platform === "win32" ? "\\" : "/";

/** VS Code 全局存储位置：三平台各不相同 */
function vscodeConfigPath(): string {
	const home = homeDir();
	if (process.platform === "win32") {
		const appData = process.env.APPDATA ?? join2(home, "AppData", "Roaming");
		return join2(appData, "Code", "User", "mcp.json");
	}
	if (process.platform === "darwin") {
		return join2(home, "Library", "Application Support", "Code", "User", "mcp.json");
	}
	return join2(home, ".config", "Code", "User", "mcp.json");
}

const CLIENT_SPECS: Record<string, ClientSpec> = {
	claude: {
		label: "Claude Code",
		skillsDir: () => join2(homeDir(), ".claude", "skills"),
		mcpConfigPath: () => join2(homeDir(), ".claude.json"),
		merge: (existing, entry) => ({
			...existing,
			mcpServers: { ...((existing.mcpServers as object) ?? {}), narrafork: entry },
		}),
	},
	cursor: {
		label: "Cursor",
		skillsDir: () => join2(homeDir(), ".cursor", "skills"),
		mcpConfigPath: () => join2(homeDir(), ".cursor", "mcp.json"),
		merge: (existing, entry) => ({
			...existing,
			mcpServers: { ...((existing.mcpServers as object) ?? {}), narrafork: entry },
		}),
	},
	codex: {
		label: "Codex",
		skillsDir: () => join2(homeDir(), ".codex", "skills"),
		mcpConfigPath: () => join2(homeDir(), ".codex", "config.json"),
		merge: (existing, entry) => ({
			...existing,
			mcpServers: { ...((existing.mcpServers as object) ?? {}), narrafork: entry },
		}),
	},
	vscode: {
		label: "VS Code",
		skillsDir: () => join2(homeDir(), ".vscode", "skills"),
		mcpConfigPath: vscodeConfigPath,
		merge: (existing, entry) => {
			const mcp = (existing.mcp as Record<string, unknown>) ?? {};
			return {
				...existing,
				mcp: {
					...mcp,
					servers: {
						...((mcp.servers as object) ?? {}),
						narrafork: { type: "stdio", ...(entry as object) },
					},
				},
			};
		},
	},
};

/** 从包目录读 bundled skill 内容（构建时已 inline 进单文件） */
function readSkillSource(): string | null {
	const inlined = bundledSkill();
	if (inlined) return inlined;
	// 未经过构建直接跑源码时，回退到读仓库里的 skills/
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		const candidate = join(here, "..", "skills", "narrafork-orchestrator", "SKILL.md");
		if (existsSync(candidate)) return readFileSync(candidate, "utf8");
	} catch {
		/* 读不到就返回 null，由调用方提示 */
	}
	return null;
}

/**
 * 诊断 skills 根目录是否可写。
 *
 * 典型故障：`~/.claude/skills` 是指向别处（例如 ~/.mirasim/skills）的符号链接，
 * 而该目标已被删除。此时 mkdir 只会报 `ENOENT: mkdir '.../narrafork-orchestrator'`，
 * 错误信息里既不提符号链接、也不提真正缺失的路径，用户无从判断。
 * 返回 null 表示可以继续；返回字符串表示应展示给用户的错误说明。
 */
function diagnoseSkillsRoot(root: string): string | null {
	let stat: ReturnType<typeof lstatSync> | null = null;
	try {
		stat = lstatSync(root);
	} catch {
		// 不存在是正常情况：稍后 mkdir recursive 会连同父目录一起建
		return null;
	}
	if (!stat.isSymbolicLink()) {
		return stat.isDirectory() ? null : `${root} 已存在但不是目录，无法写入 skill。`;
	}
	// 是符号链接：确认目标真的存在，否则 mkdir 会以 ENOENT 失败
	let target: string;
	try {
		target = readlinkSync(root);
	} catch {
		return `${root} 是符号链接但无法读取目标。`;
	}
	const resolved = isAbsolute(target) ? target : join(dirname(root), target);
	if (!existsSync(resolved)) {
		return [
			`${root} 是一个符号链接，但它指向的目录不存在：`,
			`  -> ${resolved}`,
			"",
			"因此无法在其中创建 skill。三种解决办法：",
			`  1. 恢复该目标目录（mkdir "${resolved}"）`,
			`  2. 删除失效链接后重跑本命令（rm "${root}"）`,
			`  3. 直接把 skill 写到目标路径（若你本就想用那个位置）`,
		].join("\n");
	}
	if (!statSync(resolved).isDirectory()) {
		return `${root} 指向的 ${resolved} 不是目录。`;
	}
	return null;
}

/**
 * 安装 skill 与 MCP 配置到指定客户端。
 *
 * 默认只写 skill（不碰用户已有的 MCP 配置），加 --mcp 才合并配置。
 * 理由：改别人的全局配置文件风险高，且已有配置里可能有很多别的 server，
 * 解析失败一次就可能毁掉用户整套配置。
 *
 * 启动方式默认用本地命令，而不是 npx。因为 `npx -y pkg@latest` 会强制查
 * registry——包未发布时直接 404，已发布时则可能装到与本地不同的版本。
 * 本地命令（全局安装或 npm link）始终指向用户手上这一份。需要新机器上
 * 零安装运行时，再显式加 --npx。
 */
function doInstall(args: string[]): number {
	const target = args[1] ?? "claude";
	const writeMcp = args.includes("--mcp");
	const skillOnly = args.includes("--skill-only");
	// --local / --npx 互斥；都不给时用 local（最不容易坏）
	const useNpx = args.includes("--npx");
	const useLocal = args.includes("--local");
	const spec = CLIENT_SPECS[target];

	if (!spec) {
		console.error(`不认识的客户端：${target}`);
		console.error(`可选：${Object.keys(CLIENT_SPECS).join(", ")}`);
		return 2;
	}
	if (useNpx && useLocal) {
		console.error("--npx 与 --local 不能同时使用。");
		return 2;
	}

	const skillSrc = readSkillSource();
	if (!skillSrc) {
		console.error("找不到内置 skill 内容（打包时未包含 skills/）。请用 npm 安装正式包。");
		return 1;
	}

	// 建目录并写入 skill。
	// 注意：skills 目录可能是指向别处的符号链接，若链接目标不存在，
	// mkdir 会报 ENOENT 且信息完全不提符号链接，极难排查。这里先诊断再动手。
	const skillsRoot = spec.skillsDir();
	const dirError = diagnoseSkillsRoot(skillsRoot);
	if (dirError) {
		console.error(dirError);
		return 1;
	}
	const skillDir = join2(skillsRoot, "narrafork-orchestrator");
	const skillFile = join2(skillDir, "SKILL.md");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(skillFile, skillSrc, "utf8");
	console.log(`已安装 skill：${skillFile}`);

	if (skillOnly) {
		console.log("\n（--skill-only：未改动 MCP 配置）");
		return 0;
	}

	// 先展示配置，再按需写入
	const entry = useNpx
		? { command: "npx", args: ["-y", "narrafork-mcp@latest", "serve"] }
		: { command: "narrafork-mcp", args: ["serve"] };
	const configPath = spec.mcpConfigPath();

	if (!writeMcp) {
		console.log(`\n${spec.label} 还需要一行 MCP 配置。把下面这段合并进 ${configPath}：\n`);
		console.log(JSON.stringify({ mcpServers: { narrafork: entry } }, null, 2));
		if (useNpx) {
			console.log("\n注意：--npx 会从 registry 拉取，要求该包已发布到 npm。");
		} else {
			console.log("\n注意：这要求全局已安装（npm i -g narrafork-mcp）或已 npm link 到本仓。");
			console.log("      换机器且未全局安装时，改用加 --npx（需包已发布）。");
		}
		console.log("\n或者重跑并加 --mcp 让我直接写入：");
		console.log(`  narrafork-mcp install ${target} --mcp`);
		return 0;
	}

	// 写入前先备份，避免解析/合并出错毁掉用户已有配置
	let existing: Record<string, unknown> = {};
	if (existsSync(configPath)) {
		const raw = readFileSync(configPath, "utf8");
		try {
			existing = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
		} catch {
			console.error(`无法解析 ${configPath}（不是合法 JSON），已中止以免覆盖你的配置。`);
			return 1;
		}
		const backup = `${configPath}.bak-${Date.now()}`;
		writeFileSync(backup, raw, "utf8");
		console.log(`已备份原配置：${backup}`);
	}

	const merged = spec.merge(existing, entry);
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
	console.log(`已写入 MCP 配置：${configPath}`);

	console.log("\n下一步：");
	console.log("  1. 运行 narrafork-mcp login 完成登录");
	console.log("  2. 重启客户端让配置生效");
	return 0;
}

async function doServe(): Promise<number> {
	// 延迟到用时才导入，避免所有 CLI 子命令都拉起 stdio 协议层
	await import("./server.ts");
	return new Promise<number>(() => {
		/* server.ts 自己处理生命周期，此处不返回 */
	});
}

async function doPing(cfg: Config): Promise<number> {
	requireToken(cfg);
	const list = (await call(cfg, { path: "/api/narrators", query: { limit: 5 } })) as unknown;
	const items = Array.isArray(list) ? list : ((list as { items?: unknown[] }).items ?? []);
	console.log(`OK  ${cfg.baseUrl}  取到 ${items.length} 个会话`);
	return 0;
}

function doTools(): number {
	for (const t of TOOL_DEFS) console.log(`${t.name.padEnd(24)} ${t.description.slice(0, 70)}`);
	console.log(`\n共 ${TOOL_DEFS.length} 个工具`);
	return 0;
}

function flag(name: string): string | undefined {
	const argv = process.argv.slice(3);
	const hit = argv.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.slice(name.length + 3);
	const i = argv.indexOf(`--${name}`);
	const next = i >= 0 ? argv[i + 1] : undefined;
	if (next && !next.startsWith("--")) return next;
	return undefined;
}

async function main(): Promise<number> {
	const cmd = process.argv[2];

	for (const note of takeMigrationReport()) {
		console.log(`已从旧位置迁移配置：${note}`);
	}

	switch (cmd) {
		case "login":
			return await doLogin(cfg0);
		case "logout":
			return await doLogout(cfg0);
		case "status":
			return await doStatus(cfg0);
		case "renew":
			return await doRenew(cfg0);
		case "config":
			return doConfig(cfg0);
		case "set":
			return doSet(process.argv[3], process.argv[4]);
		case "install":
			return doInstall(process.argv.slice(2));
		case "serve":
			return await doServe();
		case "ping":
			return await doPing(cfg0);
		case "tools":
			return doTools();
		case "help":
		case "--help":
		case "-h":
			console.log(USAGE);
			return 0;
		case "version":
		case "--version":
		case "-v":
			console.log(VERSION);
			return 0;
		default:
			if (!cmd) {
				console.log(USAGE);
				return 0;
			}
			// 常见误用：把 help 写成 -help
			if (/^-{1,2}help$/.test(cmd)) {
				console.log(USAGE);
				return 0;
			}
			console.error(`不认识的命令：${cmd}\n`);
			console.log(USAGE);
			return 2;
	}
}

main()
	.then((code) => {
		// serve 分支不会返回；其它分支正常退出
		process.exit(code);
	})
	.catch((err) => {
		if ((err as Error).message === "已取消") {
			console.error("\n已取消。");
			process.exit(130);
		}
		console.error(`错误：${(err as Error).message}`);
		process.exit(1);
	});
