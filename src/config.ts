import { randomBytes } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 配置位置解析。
 *
 * 关键约束：本包通过 npm 安装后，代码位于 node_modules 内（只读、升级即被覆盖），
 * 所以配置与令牌绝不能按模块文件位置推算。这里统一放在用户主目录下的
 * .narrafork-mcp 目录，三个平台用同一套相对位置，便于文档与排查：
 *
 *   Windows : %USERPROFILE%\.narrafork-mcp\
 *   macOS/Linux : $HOME/.narrafork-mcp/
 *
 * 不再区分 XDG_CONFIG_HOME：路径只有一种，用户不必记平台差异。
 * 可用 NARRAFORK_CONFIG_DIR 覆盖（测试与多实例场景）。
 */

const CONFIG_DIR_ENV = "NARRAFORK_CONFIG_DIR";

/** 老版本把配置放在仓库目录下，用于一次性迁移 */
const LEGACY_ROOT = (() => {
	try {
		return resolve(dirname(fileURLToPath(import.meta.url)), "..");
	} catch {
		return "";
	}
})();

/**
 * 曾用过的其它配置位置，按时间倒序尝试迁移。
 *
 * 0.2.0 早期版本在 macOS/Linux 上遵循 XDG 约定放在 ~/.config/narrafork-mcp。
 * 统一到 ~/.narrafork-mcp 之后，这些位置的配置需要被搬过来，否则升级即"未登录"。
 */
function legacyConfigDirs(): string[] {
	const dirs: string[] = [];
	const xdg = process.env.XDG_CONFIG_HOME;
	if (xdg?.trim()) dirs.push(join(xdg.trim(), "narrafork-mcp"));
	dirs.push(join(homedir(), ".config", "narrafork-mcp"));
	return dirs.filter((d) => d !== CONFIG_DIR);
}

function defaultConfigDir(): string {
	const override = process.env[CONFIG_DIR_ENV];
	if (override?.trim()) return resolve(override.trim());
	// 三个平台统一：主目录下的隐藏目录，不再区分 XDG
	return join(process.env.USERPROFILE || homedir(), ".narrafork-mcp");
}

export const CONFIG_DIR = defaultConfigDir();
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const ENV_LOCAL_PATH = join(CONFIG_DIR, ".env.local");

/** 只把白名单的键从 .env 读进来，不做通用注入，避免污染 process.env */
const ENV_KEYS = [
	"NARRAFORK_BASE_URL",
	"NARRAFORK_TOKEN",
	"NARRAFORK_TOKEN_FILE",
	"NARRAFORK_ALLOW_WRITE",
	"NARRAFORK_LOCALE",
	"NARRAFORK_TIMEOUT_MS",
	"NARRAFORK_HTTP_PORT",
	"NARRAFORK_HTTP_HOST",
] as const;

export interface Config {
	baseUrl: string;
	token: string;
	tokenFile: string;
	allowWrite: boolean;
	/**
	 * 文件系统写开关，与 allowWrite 分开。
	 *
	 * 为什么不能并进 allowWrite：allowWrite 管的是「通过 NarraFork 的 REST 改
	 * NarraFork 自己的数据」，而这一项管的是「直接改这台机器上的文件」。
	 * 后者覆盖面更广、后果更直接——一旦放开，持有 HTTP 密钥的客户端可以改
	 * 任意源码、配置、凭证文件。两者的爆炸半径不是一个量级，不该共用一个开关。
	 */
	allowFsWrite: boolean;
	/**
	 * 命令执行开关，独立于 allowFsWrite。
	 *
	 * 理由：文件写错可以回滚，命令执行可以 `rm -rf`。两者风险不是一个量级，
	 * 不该共用一把闸。默认关闭。
	 */
	allowShell: boolean;
	timeoutMs: number;
	locale: "en" | "zh-CN";
	/**
	 * 首次登录时间（Unix 毫秒）。
	 *
	 * 会话令牌是不透明字符串，客户端无法从令牌本身得知过期时间。
	 * 而服务端有一条硬规则：从首次登录起算 30 天必须重新认证，
	 * 无论中间怎么自动续期都突破不了。记录这个起点，才能提前提醒。
	 */
	loggedInAt: number;
	/**
	 * HTTP 常驻服务的监听参数。
	 *
	 * 与其它字段一样在 DEFAULTS 里给出默认值，靠 merge() 补齐：
	 * 老配置文件里没有这些键也能正常加载，不需要写迁移逻辑。
	 */
	httpPort: number;
	httpHost: string;
	httpPath: string;
	/**
	 * 访问密钥文件路径。
	 *
	 * 密钥本身不落进 config.json——那里是普通配置文件，权限宽松且容易被
	 * 复制/备份/贴进 issue；单独文件才能收紧到 0600。
	 */
	httpKeyFile: string;
	/**
	 * 对外可访问的基地址，例如 https://your.domain.example。
	 *
	 * OAuth 元数据里的 URL 必须是绝对地址，客户端据此发现授权服务器。
	 * 留空时按请求头（host + x-forwarded-proto）推断，代理链复杂时可能推错，
	 * 因此挂在隧道/反代后面时应显式配置。
	 */
	httpIssuer: string;
}

const DEFAULTS: Config = {
	baseUrl: "http://127.0.0.1:3000",
	token: "",
	tokenFile: join(CONFIG_DIR, "token.txt"),
	allowWrite: false,
	allowFsWrite: false,
	allowShell: false,
	timeoutMs: 120_000,
	locale: "zh-CN",
	loggedInAt: 0,
	httpPort: 8787,
	httpHost: "127.0.0.1",
	httpPath: "/mcp",
	httpKeyFile: join(CONFIG_DIR, "http-key.txt"),
	httpIssuer: "",
};

/** 极简 .env 解析：KEY=VALUE，支持引号与 # 注释，不做变量展开。 */
function parseEnvFile(path: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(path)) return out;
	const text = readFileSync(path, "utf8");
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		out[key] = value;
	}
	return out;
}

/** 优先级：真实环境变量 > .env.local > config.json > 默认值 */
function readEnv(): Record<string, string> {
	const fromFile = parseEnvFile(ENV_LOCAL_PATH);
	const picked: Record<string, string> = {};
	for (const key of ENV_KEYS) {
		const fromProcess = process.env[key];
		const fromLocal = fromFile[key];
		const v = fromProcess !== undefined && fromProcess !== "" ? fromProcess : fromLocal;
		if (v !== undefined && v !== "") picked[key] = v;
	}
	return picked;
}

/**
 * 判断某个键是否被环境变量或 .env.local 接管。
 *
 * 用于 `set` 命令：如果用户在 config.json 里改了 baseUrl，但 .env.local 里还留着
 * 旧值，实际生效的仍是旧值——命令会"成功"但毫无效果。这里让 CLI 能检测并提示。
 */
export function isOverriddenByEnv(key: string): "process" | "file" | null {
	const envKey = `NARRAFORK_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
	if (process.env[envKey] !== undefined && process.env[envKey] !== "") return "process";
	const fromFile = parseEnvFile(ENV_LOCAL_PATH);
	if (fromFile[envKey] !== undefined && fromFile[envKey] !== "") return "file";
	return null;
}

/**
 * 从 .env.local 里移除指定键，返回是否真的改动了文件。
 *
 * 只删键，保留注释与其它内容，避免用户的文件被重写成另一种样子。
 */
export function removeEnvLocalKey(key: string): boolean {
	if (!existsSync(ENV_LOCAL_PATH)) return false;
	const envKey = `NARRAFORK_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
	let text: string;
	try {
		text = readFileSync(ENV_LOCAL_PATH, "utf8");
	} catch {
		return false;
	}
	const kept: string[] = [];
	let changed = false;
	for (const line of text.split(/\r?\n/)) {
		const eq = line.indexOf("=");
		const lineKey = eq > 0 ? line.slice(0, eq).trim() : "";
		if (lineKey === envKey) {
			changed = true;
			continue;
		}
		kept.push(line);
	}
	if (!changed) return false;
	try {
		writeFileSync(ENV_LOCAL_PATH, kept.join("\n"), "utf8");
	} catch {
		return false;
	}
	return true;
}

/**
 * 检查 .env.local 是否含明文字段密码之类的敏感键，返回命中的键名。
 *
 * 老版本允许把账号密码写在环境变量里做自动登录；现在已不支持自动登录，
 * 这些键不但无效，还是明文凭据落在磁盘上，必须在迁移时清掉。
 */
export function findStaleCredentialKeys(): string[] {
	if (!existsSync(ENV_LOCAL_PATH)) return [];
	const fromFile = parseEnvFile(ENV_LOCAL_PATH);
	const stale = ["NARRAFORK_USERNAME", "NARRAFORK_PASSWORD"].filter(
		(k) => fromFile[k] !== undefined && fromFile[k] !== "",
	);
	return stale;
}

/** 从 .env.local 删除遗留的明文凭据键，返回删除的键名。 */
export function purgeStaleCredentialKeys(): string[] {
	const stale = findStaleCredentialKeys();
	const removed: string[] = [];
	for (const key of stale) {
		if (removeEnvLocalKey(key.replace(/^NARRAFORK_/, "").toLowerCase())) {
			removed.push(key);
		}
	}
	if (removed.length > 0) cached = null;
	return removed;
}

function merge<T>(base: T, patch: unknown): T {
	if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
		return patch === undefined ? base : (patch as T);
	}
	const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
	for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
		if (v === undefined) continue;
		const cur = (base as Record<string, unknown>)[k];
		out[k] = cur !== null && typeof cur === "object" && !Array.isArray(cur) ? merge(cur, v) : v;
	}
	return out as T;
}

function toBool(v: string | undefined): boolean | undefined {
	if (v === undefined) return undefined;
	const s = v.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(s)) return true;
	if (["0", "false", "no", "off"].includes(s)) return false;
	return undefined;
}

/**
 * 标记文件路径：记录"旧位置迁移已完成"。
 *
 * 没有这个标记，每次进程启动都会重新从旧位置复制 token.txt——
 * 用户 logout 或换账号后，下一次启动又被旧令牌覆盖回来，
 * 表现为"登出无效""登录不生效"。这是必须避免的。
 */
const MIGRATION_MARKER = join(CONFIG_DIR, ".migrated");

function migrationDone(): boolean {
	return existsSync(MIGRATION_MARKER);
}

function markMigrationDone(): void {
	try {
		mkdirSync(CONFIG_DIR, { recursive: true });
		writeFileSync(
			MIGRATION_MARKER,
			`已从旧位置迁移完成于 ${new Date().toISOString()}\n删除本文件会让下次启动重新尝试迁移。\n`,
			"utf8",
		);
	} catch {
		/* 写不进去只影响重复迁移，不阻断 */
	}
}

/**
 * 一次性迁移老版本配置。
 *
 * 两个来源需要处理：
 *   1. 老版本把 config.json / token.txt 写在仓库目录（LEGACY_ROOT）。
 *   2. 0.2.0 早期版本在 macOS/Linux 上放在 ~/.config/narrafork-mcp（XDG）。
 *
 * 不迁移的话，用户升级后会发现突然"未登录"。这里只在目标不存在时复制，
 * 从不删除源文件。
 */
function migrateLegacyIfNeeded(): string[] {
	const migrated: string[] = [];
	// 只迁移一次：否则 logout / 换账号后会被旧令牌反复覆盖
	if (migrationDone()) return migrated;
	// 新目录已有配置说明用户已经在用新版本，不该再回灌旧数据
	if (existsSync(CONFIG_PATH)) {
		markMigrationDone();
		return migrated;
	}

	/**
	 * 收集候选来源，按"越像真实用户配置越优先"排序。
	 *
	 * 顺序很重要：每个来源的目标路径相同，先命中的会被采纳，后面的自动跳过。
	 * 旧的 XDG 目录是真实用户配置所在，必须排在仓库目录之前——仓库目录
	 * 通常只是开发时留下的临时残留，用它覆盖用户真实配置会导致"升级后配置变了"。
	 */
	const sources: string[] = [];
	for (const dir of legacyConfigDirs()) {
		if (existsSync(dir)) sources.push(dir);
	}
	if (LEGACY_ROOT && LEGACY_ROOT !== CONFIG_DIR) sources.push(LEGACY_ROOT);

	for (const source of sources) {
		const pairs: Array<[string, string]> = [
			[join(source, "config.json"), CONFIG_PATH],
			[join(source, "token.txt"), join(CONFIG_DIR, "token.txt")],
			// 仓库时代令牌在 data/ 子目录，XDG 时代直接位于配置目录
			[join(source, "data", "token.txt"), join(CONFIG_DIR, "token.txt")],
		];
		// .env.local 单独处理：它可能含明文账号密码，不能原样搬过来
		const legacyEnv = join(source, ".env.local");
		if (!existsSync(ENV_LOCAL_PATH) && existsSync(legacyEnv)) {
			try {
				const sl = parseEnvFile(legacyEnv);
				// 只保留仍然有效的非凭据键，凭据一律丢弃（现已不支持自动登录）
				const keep = [
					"NARRAFORK_BASE_URL",
					"NARRAFORK_LOCALE",
					"NARRAFORK_TIMEOUT_MS",
					"NARRAFORK_ALLOW_WRITE",
					"NARRAFORK_ALLOW_FS_WRITE",
					"NARRAFORK_ALLOW_SHELL",
					"NARRAFORK_TOKEN",
					"NARRAFORK_TOKEN_FILE",
				].filter((k) => sl[k] !== undefined && sl[k] !== "");
				if (keep.length > 0) {
					mkdirSync(dirname(ENV_LOCAL_PATH), { recursive: true });
					const body =
						"# 由 narrafork-mcp 从旧位置迁移。已丢弃明文账号密码（不再支持自动登录）。\n" +
						keep.map((k) => `${k}=${sl[k]}`).join("\n") +
						"\n";
					writeFileSync(ENV_LOCAL_PATH, body, "utf8");
					migrated.push(`${legacyEnv} → ${ENV_LOCAL_PATH}（已剔除明文凭据）`);
				}
			} catch {
				/* 迁移失败不阻断启动 */
			}
		}
		for (const [from, to] of pairs) {
			// 目标已存在就跳过：先命中的来源优先，不会互相覆盖
			if (existsSync(to) || !existsSync(from)) continue;
			try {
				mkdirSync(dirname(to), { recursive: true });
				copyFileSync(from, to);
				migrated.push(`${from} → ${to}`);
			} catch {
				/* 迁移失败不能阻断启动，用户可以手动 login */
			}
		}
	}
	// 无论是否真的复制了东西，都记为已完成，避免每次启动重复尝试
	markMigrationDone();
	return migrated;
}

/**
 * 修正指向旧机器的绝对路径配置。
 *
 * 真实踩到过：老 config.json 里 tokenFile 写成 `F:\Projects\...\data\token.txt`，
 * 包复制到别的机器后该盘符不存在，启动时 mkdir 直接 ENOENT 崩溃。
 * 判据很简单——路径的父目录不存在且无法创建，就退回默认位置。
 */
function sanitizePaths(cfg: Config): string[] {
	const fixes: string[] = [];
	const usable = (p: string): boolean => {
		try {
			mkdirSync(dirname(p), { recursive: true });
			return true;
		} catch {
			return false;
		}
	};
	if (!usable(cfg.tokenFile)) {
		const fallback = DEFAULTS.tokenFile;
		fixes.push(`tokenFile ${cfg.tokenFile} 不可用 → ${fallback}`);
		cfg.tokenFile = fallback;
	}
	return fixes;
}

let cached: Config | null = null;
let migrationReport: string[] | null = null;

/** 上一次 loadConfig 时执行的旧配置迁移记录（供 CLI 提示用）。 */
export function takeMigrationReport(): string[] {
	loadConfig();
	const out = migrationReport ?? [];
	migrationReport = null;
	return out;
}

export function loadConfig(): Config {
	if (cached) return cached;
	mkdirSync(CONFIG_DIR, { recursive: true });

	const migrated = migrateLegacyIfNeeded();
	if (migrated.length > 0) migrationReport = migrated;

	// 清掉遗留的明文账号密码：现在不支持自动登录，留着它们只有风险没有用处
	const purged = purgeStaleCredentialKeys();
	if (purged.length > 0) {
		migrationReport = [
			...(migrationReport ?? []),
			`已从 .env.local 删除明文凭据（不再支持自动登录）：${purged.join(", ")}`,
		];
	}

	let patch: unknown = {};
	if (existsSync(CONFIG_PATH)) {
		try {
			patch = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
		} catch (err) {
			throw new Error(`配置文件不是合法 JSON：${CONFIG_PATH}\n${(err as Error).message}`);
		}
	} else {
		writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, "\t") + "\n", "utf8");
	}
	const cfg = merge(DEFAULTS, patch);

	// 环境变量覆盖（含 .env.local）
	const env = readEnv();
	if (env.NARRAFORK_BASE_URL) cfg.baseUrl = env.NARRAFORK_BASE_URL;
	if (env.NARRAFORK_TOKEN) cfg.token = env.NARRAFORK_TOKEN;
	if (env.NARRAFORK_TOKEN_FILE) cfg.tokenFile = env.NARRAFORK_TOKEN_FILE;
	if (env.NARRAFORK_LOCALE === "en" || env.NARRAFORK_LOCALE === "zh-CN") {
		cfg.locale = env.NARRAFORK_LOCALE;
	}
	const allow = toBool(env.NARRAFORK_ALLOW_WRITE);
	if (allow !== undefined) cfg.allowWrite = allow;
	const allowFs = toBool(env.NARRAFORK_ALLOW_FS_WRITE);
	if (allowFs !== undefined) cfg.allowFsWrite = allowFs;
	const allowSh = toBool(env.NARRAFORK_ALLOW_SHELL);
	if (allowSh !== undefined) cfg.allowShell = allowSh;
	const timeout = Number(env.NARRAFORK_TIMEOUT_MS);
	if (Number.isFinite(timeout) && timeout > 0) cfg.timeoutMs = timeout;
	const httpPort = Number(env.NARRAFORK_HTTP_PORT);
	if (Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535) cfg.httpPort = httpPort;
	if (env.NARRAFORK_HTTP_HOST) cfg.httpHost = env.NARRAFORK_HTTP_HOST;

	const fixes = sanitizePaths(cfg);
	if (fixes.length > 0) {
		migrationReport = [...(migrationReport ?? []), ...fixes];
		// 修好的值要落盘，否则每次启动都会重新报一遍
		try {
			const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
			raw.tokenFile = cfg.tokenFile;
			writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, "\t") + "\n", "utf8");
		} catch {
			/* 写不进去也不影响本次运行 */
		}
	}

	mkdirSync(dirname(cfg.tokenFile), { recursive: true });
	cached = cfg;
	return cfg;
}

/** 丢弃缓存，供 CLI 改完配置后重新读取 */
export function reloadConfig(): Config {
	cached = null;
	return loadConfig();
}

/** 令牌优先级：环境变量/配置里的 token > tokenFile 内容 */
export function resolveToken(cfg: Config): string {
	if (cfg.token.trim()) return cfg.token.trim();
	if (existsSync(cfg.tokenFile)) {
		try {
			const t = readFileSync(cfg.tokenFile, "utf8").trim();
			if (t) return t;
		} catch {
			/* 读不到按无令牌处理 */
		}
	}
	return "";
}

/**
 * 写入令牌，并尽量收紧文件权限。
 *
 * Windows 的 NTFS ACL 不走 POSIX mode，chmod 基本无效但有总比没有好；
 * POSIX 上 0600 是真正生效的。
 */
export function saveToken(cfg: Config, token: string): void {
	mkdirSync(dirname(cfg.tokenFile), { recursive: true });
	writeFileSync(cfg.tokenFile, token.trim() + "\n", { encoding: "utf8", mode: 0o600 });
	try {
		// 已存在的文件不会被 writeFileSync 的 mode 改权限，这里显式再设一次
		chmodSync(cfg.tokenFile, 0o600);
	} catch {
		/* Windows 或只读挂载，忽略 */
	}
	// 记下首次登录时间：30 天绝对上限就是从这里算的
	try {
		saveConfig({ loggedInAt: Date.now() });
	} catch {
		/* 写不进配置不影响本次登录 */
	}
}

/**
 * 读取 HTTP 访问密钥。
 *
 * 只从文件读，刻意不支持环境变量：`start` 拉起的子进程若靠 env 拿密钥，
 * `/proc/<pid>/environ` 对同机进程可读，等于把密钥公开。文件有 0600 权限保护。
 */
export function resolveHttpKey(cfg: Config): string {
	if (!existsSync(cfg.httpKeyFile)) return "";
	try {
		return readFileSync(cfg.httpKeyFile, "utf8").trim();
	} catch {
		/* 读不到按未设置处理 */
	}
	return "";
}

/**
 * 写入 HTTP 访问密钥，并尽量收紧文件权限。
 *
 * 与 saveToken 同样的处理：已存在的文件不会被 writeFileSync 的 mode 改权限，
 * 所以显式再 chmod 一次。
 */
export function saveHttpKey(cfg: Config, key: string): void {
	const p = cfg.httpKeyFile;
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, key.trim() + "\n", { encoding: "utf8", mode: 0o600 });
	try {
		chmodSync(p, 0o600);
	} catch {
		/* Windows 或只读挂载，忽略 */
	}
}

/** 生成一个足够长的随机密钥（base64url，32 字节 → 43 字符） */
export function generateHttpKey(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * 构造一份用于测试的完整配置。
 *
 * 存在的理由：Config 是封闭结构，手写字面量会随字段增加而失效——
 * 每加一个字段，所有测试与冒烟脚本都要跟着改一遍。集中在这里，
 * 新增字段只影响这一处。
 */
export function testConfig(over: Partial<Config> = {}): Config {
	return { ...DEFAULTS, ...over };
}

/** 会话的硬性存活上限（与 NarraFork 的 ABSOLUTE_SESSION_MAX_SECONDS 一致） */
export const ABSOLUTE_SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/** 剩余多少寿命时该主动提醒/重新登录 */
export const SESSION_RENEW_BEFORE_MS = 2 * 24 * 60 * 60 * 1000;

export interface TokenLifetime {
	/** 首次登录时间；未知时为 null */
	loggedInAt: number | null;
	/** 距 30 天下限还剩多少毫秒；未知时为 null */
	remainingMs: number | null;
	/** 已用天数（含小数） */
	ageDays: number | null;
	/** 是否该重新登录了 */
	shouldRelogin: boolean;
	/** 已经完全过期 */
	expired: boolean;
}

/**
 * 依据记录的首次登录时间估算令牌寿命。
 *
 * 这是**本地估算**，不是服务端权威值：令牌本身不含过期信息，
 * 而服务端只保证"不会超过首次登录 +30 天"。所以这里的结论是
 * "最多还能用多久"，用于提前提醒，不作为安全判断依据。
 */
export function tokenLifetime(cfg: Config, now = Date.now()): TokenLifetime {
	const start = cfg.loggedInAt > 0 ? cfg.loggedInAt : null;
	if (start === null) {
		return {
			loggedInAt: null,
			remainingMs: null,
			ageDays: null,
			shouldRelogin: false,
			expired: false,
		};
	}
	const elapsed = now - start;
	const remainingMs = ABSOLUTE_SESSION_MAX_MS - elapsed;
	return {
		loggedInAt: start,
		remainingMs,
		ageDays: elapsed / 86_400_000,
		shouldRelogin: remainingMs <= SESSION_RENEW_BEFORE_MS,
		expired: remainingMs <= 0,
	};
}

export function clearToken(cfg: Config): boolean {
	if (existsSync(cfg.tokenFile)) {
		try {
			rmSync(cfg.tokenFile, { force: true });
		} catch {
			return false;
		}
	}
	if (!cfg.token.trim()) return true;
	// config.json 里内联的令牌也要清掉，否则 logout 名不副实
	try {
		const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
		if ("token" in raw) {
			raw.token = "";
			writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, "\t") + "\n", "utf8");
		}
		cached = null;
	} catch {
		/* 配置文件损坏时不管，login 会重建 */
	}
	return true;
}

/** 令牌文件里记录的登录时间，用于判断是否该提前续期 */
export function tokenAgeMs(cfg: Config): number | null {
	try {
		if (!existsSync(cfg.tokenFile)) return null;
		return Date.now() - statSync(cfg.tokenFile).mtimeMs;
	} catch {
		return null;
	}
}

/** 把配置写回 config.json（保留未知字段） */
export function saveConfig(patch: Partial<Config>): Config {
	let raw: Record<string, unknown> = {};
	if (existsSync(CONFIG_PATH)) {
		try {
			raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
		} catch {
			raw = {};
		}
	}
	const next = { ...raw, ...patch };
	writeFileSync(CONFIG_PATH, JSON.stringify(next, null, "\t") + "\n", "utf8");
	cached = null;
	return reloadConfig();
}
