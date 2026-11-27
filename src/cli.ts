import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callAdmin, resolveAdminToken, type SessionInfo } from "./admin.ts";
import { ApiError, call } from "./api.ts";
import { login, logout, mfaVerify } from "./auth.ts";
import { BUNDLED_SKILL_NAMES, readBundledSkill } from "./bundled.ts";
import {
	CONFIG_DIR,
	CONFIG_PATH,
	type Config,
	clearToken,
	generateHttpKey,
	isOverriddenByEnv,
	loadConfig,
	reloadConfig,
	removeEnvLocalKey,
	resolveHttpKey,
	resolveToken,
	saveConfig,
	saveHttpKey,
	saveToken,
	type TokenLifetime,
	takeMigrationReport,
	tokenAgeMs,
	tokenLifetime,
} from "./config.ts";
import {
	clearPid,
	inspect,
	LOG_PATH,
	PID_PATH,
	readPid,
	stopProcess,
	tailLog,
	writePid,
} from "./daemon.ts";
import { TOOL_DEFS } from "./tools/index.ts";
import { confirm, readHidden, readLine } from "./tty.ts";

/** 版本号与 package.json 保持一致 */
const VERSION = "0.2.0";

/**
 * skill 正文由构建脚本注入（见 scripts/build.mjs 的 define）。
 * 直接跑 src/cli.ts 时该常量不存在，因此用 typeof 保护，
 * 再退回读源码目录的 skills/。
 *
 * 每个 skill 一个常量（__BUNDLED_SKILL___<名字>），而不是一个大 map：
 * map 字面量的键名要拼字符串，改错拼写只在运行时才炸；
 * 独立常量让 esbuild 侧和读取侧都靠同一个字符串常量名对应，改名字会立刻对不上。
 */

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
  narrafork-mcp serve              以 MCP stdio 方式运行（供本地客户端调用）
  narrafork-mcp serve --http       以 Streamable HTTP 方式运行（供 ChatGPT/Devin 等云上客户端）
  narrafork-mcp serve --http --port 8787 --api-key <密钥>
                                   指定端口与访问密钥（--api-key 也可用环境变量）

常驻 HTTP 服务（配置一次，以后只用 start）：
  narrafork-mcp start              后台启动 HTTP 服务并等待健康检查通过
  narrafork-mcp stop               停止后台 HTTP 服务
  narrafork-mcp restart            重启（配置改动后用）
  narrafork-mcp status             查看 HTTP 服务与登录状态
  narrafork-mcp key                打印访问密钥；key --rotate 轮换并立即生效（踢掉旧会话）
  narrafork-mcp sessions           列出当前连接的 MCP 会话
  narrafork-mcp kick <会话 id>     踢出指定会话
  narrafork-mcp allow              白名单管理：list / enable / disable / add / remove
  narrafork-mcp set httpPort 8787  改监听端口（还有 httpHost / httpPath / httpApiKey）
  narrafork-mcp tools              列出全部工具
  narrafork-mcp version            显示版本
  narrafork-mcp help               显示本帮助
  narrafork-mcp help <命令>        查看某个命令的详细说明（也可用 <命令> --help）

关于 --http 模式：
  必须提供访问密钥（--api-key 或 NARRAFORK_HTTP_API_KEY），否则拒绝启动。
  对外暴露需要 HTTPS，通常在前面挂 Cloudflare Tunnel / ngrok 之类的隧道。
  远程模式默认禁用 nf_login / nf_mfa_verify，令牌请用 NARRAFORK_TOKEN 预置。
  长任务工具在隧道下容易被中间层超时，建议改用 nf_status 轮询。
`;

/**
 * 子命令级帮助。
 *
 * `narrafork-mcp help <命令>` 与 `narrafork-mcp <命令> --help` 都会走到这里。
 * 之所以单独维护而不是从 USAGE 里切分：子命令需要讲清"为什么"和副作用，
 * 一行摘要塞不下，而把这些细节全塞进 USAGE 会让主帮助变得不可读。
 */
const COMMAND_HELP: Record<string, string> = {
	login: `narrafork-mcp login —— 登录 NarraFork

用法：
  narrafork-mcp login              交互式登录（密码隐藏输入，支持两步验证）
  narrafork-mcp login --token <t>  直接用现成令牌

交互式流程会依次问你：服务地址、用户名、密码。若账号开了两步验证，
会再要一次 6 位验证码（或备用码）。

为什么密码要交互式输入：命令行参数会进入 shell history 和 \`ps\` 输出，
明文密码落在那两处等于泄漏。因此 --token 只用于令牌，不接受密码。

令牌保存位置：配置目录下的 token.txt

注意：令牌有 30 天绝对上限，从首次登录起算，自动续期也突破不了。
`,

	logout: `narrafork-mcp logout —— 登出

清除本地令牌，并尝试吊销服务端会话。

用法：
  narrafork-mcp logout

如果服务端已经连不上（例如 NarraFork 没在运行），本地令牌仍会被清除，
只是吊销请求会失败——这种"本地清干净、服务端残留"的情况无实际风险，
因为令牌本来就会在 30 天内过期。
`,

	status: `narrafork-mcp status —— 检查状态

同时做四件事：显示配置、检查令牌寿命、验证连通性、报告 HTTP 服务状态。

用法：
  narrafork-mcp status

这是排障的起点。它会把下面这些一次说清：
  - 配置目录与 baseUrl
  - allowWrite 是否开启（默认关闭，只读）
  - 令牌是否存在、还有多久到达 30 天上限
  - NarraFork 是否在跑、能看到几个会话
  - 常驻 HTTP 服务是否在运行（与登录状态互相独立）

退出码：0 正常且 HTTP 服务在跑；3 HTTP 服务未运行；1 连接失败；2 未登录或令牌失效。
`,

	renew: `narrafork-mcp renew —— 续期检查

检查令牌寿命，临近 30 天上限时引导重新登录。

用法：
  narrafork-mcp renew

令牌在使用中会自动滑动续期（剩余不足 3 天时），日常无需操作。
但从首次登录起算满 30 天必须重新认证一次，任何续期都突破不了。

如果缺少首次登录时间的记录，本命令会尝试依据令牌文件的时间补记一个近似值。
`,

	config: `narrafork-mcp config —— 显示配置

用法：
  narrafork-mcp config

打印配置目录、config.json 路径、各项生效值，以及令牌的掩码形式。

注意这里显示的是**实际生效值**，已经合并了优先级：
真实环境变量 > .env.local > config.json > 默认值
因此如果某项和你写在 config.json 里的不一样，就是被上层覆盖了。
`,

	set: `narrafork-mcp set —— 修改配置

用法：
  narrafork-mcp set <键> <值>

可设置的键：
  baseUrl     NarraFork 服务地址，必须以 http:// 或 https:// 开头
  allowWrite  true/false，是否允许创建会话、发消息、停止、改模型
  allowFsWrite true/false，是否允许通过 nf_fs 改这台机器上的文件
  locale      en | zh-CN
  timeoutMs   单次请求超时（毫秒）

关于 allowWrite：默认是 false（只读）。开启后外部 AI 可以创建会话、
发消息、执行终端与 git 操作。这不是疏漏，是安全默认值。

关于 allowFsWrite：与 allowWrite 分开，因为覆盖面不同——那个管 NarraFork
自己的数据（会话、消息、git），这个管磁盘上的文件。写文件受会话 cwd 界定
但不是沙箱，一旦开启，持有 HTTP 密钥的一方就能改源码与配置。

如果某个键改不动，说明有环境变量在覆盖它——命令会明确告诉你是哪个。
`,

	install: `narrafork-mcp install —— 安装 skill 与 MCP 配置

用法：
  narrafork-mcp install [客户端]                 只装 skill，打印配置片段
  narrafork-mcp install <客户端> --mcp           同时写入 MCP 配置（自动备份）
  narrafork-mcp install <客户端> --skill-only    只装 skill，不碰 MCP 配置
  narrafork-mcp install <客户端> --npx           配置里用 npx（需包已发布）
  narrafork-mcp install <客户端> --local         配置里用本地命令（默认）

客户端：claude / cursor / codex / vscode（省略时默认 claude）

会安装两个 skill：
  narrafork-orchestrator  教 agent 怎么用 nf_* 工具派活与验收
  narrafork-mcp-cli       教 agent 怎么部署配置与排障

写入 MCP 配置前一定先备份原文件；如果原文件不是合法 JSON，
会中止而不覆盖，避免毁掉你已有的配置。

--npx 与 --local 互斥。
`,

	serve: `narrafork-mcp serve —— 运行 MCP 服务

两种形态，服务于两类不同的客户端：

  本地客户端（Claude Code / Cursor / Codex / VS Code）
    通过 stdio 通信，由客户端 fork 子进程拉起。
      narrafork-mcp serve

  云上客户端（ChatGPT / Devin 等）
    它们拿不到本机 127.0.0.1，也没法 fork 子进程，只能连 HTTPS 端点。
      narrafork-mcp serve --http --port 8787 --api-key <长随机串>

HTTP 模式参数：
  --port <n>           监听端口，默认 8787
  --host <addr>        监听地址，默认 127.0.0.1
  --path <p>           MCP 端点路径，默认 /mcp
  --api-key <k>        访问密钥，必填，可重复传多个
  --disable-tools <n>  额外禁用工具，可重复
  --cors <origin>      允许的来源，可重复；* 表示全部
  --issuer <base>      OAuth 用：对外基地址，例如 https://your.tunnel.work
                       （挂在隧道/反代后面时建议显式给，否则按请求头推断）
  --max-body <bytes>   请求体上限，默认 4MB
  --json-response      用 JSON 替代 SSE 返回

关于访问密钥（重要）：
  没有密钥时服务拒绝启动。这个服务能通过 NarraFork 触发代码执行
  （nf_git 的写操作、会话自身的工具调用），无鉴权暴露到公网等于把机器交出去。
  密钥也可以用环境变量 NARRAFORK_HTTP_API_KEY 提供（逗号分隔多个）。
  短于 16 字符同样拒绝。

生成一个密钥：
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

远程模式的三个自动行为：
  1. nf_login / nf_mfa_verify 被禁用
     多客户端共享进程时，让任何客户端在线登录等于允许它把服务端令牌
     覆盖成自己的账号。令牌应在部署时用 NARRAFORK_TOKEN 预置。
  2. instructions 提示改用轮询
     nf_wait_idle / nf_watch 同步等长任务，经隧道易被中间层超时切断。
  3. /healthz 免鉴权
     隧道存活探测通常不带令牌；MCP 端点本身始终需要密钥。

暴露到公网需要 HTTPS，通常在前面挂隧道：
  cloudflared tunnel --url http://127.0.0.1:8787
  客户端填 https://<域名>/mcp，请求头带 Authorization: Bearer <密钥>
`,

	tools: `narrafork-mcp tools —— 列出工具

用法：
  narrafork-mcp tools

打印全部 nf_* 工具的名称与描述摘要。

注意这里列的是 stdio 模式下的完整工具集（50 个）。HTTP 模式会少两个：
nf_login / nf_mfa_verify 在远程模式下被禁用，实际注册 48 个。
`,

	ping: `narrafork-mcp ping —— 快速探活
用法：
  narrafork-mcp ping

最小化验证：取一次会话列表，确认服务在跑、令牌有效。
比 status 更轻，适合脚本里当健康检查用。

退出码：0 正常；1 失败；2 未登录。
`,

	start: `narrafork-mcp start —— 后台启动 HTTP 服务

用法：
  narrafork-mcp start

读取配置里的端口/监听地址/路径，把 serve --http 拉到后台运行。
首次执行时若没有访问密钥，会自动生成一个并保存到 http-key.txt（0600）。

密钥不会出现在命令行参数里，也不会通过环境变量传给服务进程——
前者能被 ps 看到，后者能被 /proc/<pid>/environ 读到。服务自己从
权限 0600 的文件读。

启动后最多等 10 秒确认健康检查通过才报成功。失败时会把日志末尾
打印出来，而不是静默地"启动了但其实没有"。

退出码：0 成功（含"已在运行"）；1 启动失败。
`,

	stop: `narrafork-mcp stop —— 停止后台 HTTP 服务

用法：
  narrafork-mcp stop

先发 SIGTERM 让服务优雅关闭，10 秒内没退出才 SIGKILL。
等服务真的退出后才返回，因此紧接着 restart 不会撞上端口占用。

如果端口上有服务在响应但找不到 pidfile（通常是你手工在前台跑的
serve --http），本命令不会去猜该杀谁，会提示你回原终端 Ctrl+C。

退出码：0 已停止或本来就没运行；1 停止失败。
`,

	restart: `narrafork-mcp restart —— 重启后台 HTTP 服务

用法：
  narrafork-mcp restart

等价于 stop + start。改了端口、路径或轮换了密钥之后用它生效。
未在运行时等同于 start。
`,

	key: `narrafork-mcp key —— 查看或轮换访问密钥

用法：
  narrafork-mcp key            打印当前密钥（明文，便于复制到客户端配置）
  narrafork-mcp key --rotate   生成新密钥并保存，覆盖旧的

密钥保存在配置目录的 http-key.txt，权限 0600。

轮换只改文件，正在运行的进程仍持有旧密钥——命令会提示你 restart。
`,
};

/** 取子命令帮助；命令不存在时返回 null */
function commandHelp(cmd: string): string | null {
	return COMMAND_HELP[cmd] ?? null;
}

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
	console.log(`文件写：  ${cfg.allowFsWrite ? "已允许（nf_fs 可改磁盘文件）" : "被禁用"}`);

	const token = resolveToken(cfg);
	if (!token) {
		console.log("登录状态：未登录");
		// 登录与 HTTP 服务互不影响，这里仍要报告服务状态
		console.log("");
		await printHttpStatus(cfg);
		console.log("下一步：narrafork-mcp login");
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
		console.log("");
		return await printHttpStatus(cfg);
	} catch (err) {
		const e = err as ApiError;
		if (e instanceof ApiError && (e.code === "TOKEN_EXPIRED" || e.code === "UNAUTHORIZED")) {
			console.log(`连通性：  ✗ 令牌已失效（${e.code}）`);
			console.log("");
			await printHttpStatus(cfg);
			console.log("\n重新登录：narrafork-mcp login");
			return 2;
		}
		console.log(`连通性：  ✗ 无法连接（${e.code ?? "错误"}）`);
		console.log(`  ${e.message}`);
		console.log("");
		await printHttpStatus(cfg);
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
				allowFsWrite: cfg.allowFsWrite,
				allowShell: cfg.allowShell,
				locale: cfg.locale,
				timeoutMs: cfg.timeoutMs,
				token: mask(resolveToken(cfg)),
				tokenFile: cfg.tokenFile,
				httpPort: cfg.httpPort,
				httpHost: cfg.httpHost,
				httpPath: cfg.httpPath,
				httpKeyFile: cfg.httpKeyFile,
				httpKey: mask(resolveHttpKey(cfg)),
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
		console.error("可设置的键：baseUrl, allowWrite, allowFsWrite, allowShell, locale, timeoutMs");
		console.error("            httpPort, httpHost, httpPath, httpApiKey, httpIssuer");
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
		case "allowShell": {
			const on = ["1", "true", "yes", "on"].includes(value.toLowerCase());
			saveConfig({ allowShell: on });
			console.log(on ? "命令执行已允许。" : "命令执行已禁用。");
			if (on) {
				console.log("注意：允许在本机跑命令等于把 shell 交出去（受主目录限制，但不是沙箱）。");
				console.log("它独立于 allowWrite 与 allowFsWrite——文件写错可回滚，命令可以 rm -rf。");
			}
			return 0;
		}
		case "allowFsWrite": {
			const on = ["1", "true", "yes", "on"].includes(value.toLowerCase());
			saveConfig({ allowFsWrite: on });
			console.log(on ? "文件写操作已允许。" : "文件写操作已禁用。");
			if (on) {
				console.log("注意：允许文件写意味着外部 AI 可以改这台机器上的任意文件");
				console.log("（受会话 cwd 界定，但不是沙箱）。它独立于 allowWrite。");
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
		case "httpPort": {
			const n = Number(value);
			if (!Number.isInteger(n) || n <= 0 || n > 65535) {
				console.error("httpPort 必须是 1-65535 的整数");
				return 2;
			}
			saveConfig({ httpPort: n });
			console.log(`HTTP 端口已设置为 ${n}（重启服务后生效：narrafork-mcp restart）`);
			return 0;
		}
		case "httpHost": {
			const h = value.trim();
			if (!h) {
				console.error("httpHost 不能为空");
				return 2;
			}
			saveConfig({ httpHost: h });
			console.log(`HTTP 监听地址已设置为 ${h}（重启服务后生效）`);
			if (h !== "127.0.0.1" && h !== "localhost") {
				console.log("注意：监听非回环地址会把服务直接暴露到局域网，请确认已有 HTTPS 隧道与密钥保护。");
			}
			return 0;
		}
		case "httpPath": {
			const p = value.trim();
			if (!p.startsWith("/")) {
				console.error("httpPath 必须以 / 开头");
				return 2;
			}
			saveConfig({ httpPath: p });
			console.log(`HTTP 端点路径已设置为 ${p}（重启服务后生效）`);
			return 0;
		}
		case "httpIssuer": {
			const v = value.trim().replace(/\/$/, "");
			// 留空表示回到"按请求头推断"，允许用户清掉
			if (v && !/^https?:\/\/[^/]+/.test(v)) {
				console.error(
					"httpIssuer 必须是完整基地址，例如 https://your.domain.example（不带末尾斜杠与路径）",
				);
				return 2;
			}
			saveConfig({ httpIssuer: v });
			console.log(
				v
					? `OAuth 基地址已设为 ${v}（重启服务后生效）`
					: "已清空 httpIssuer，改回按请求头推断（代理复杂时可能推错）",
			);
			return 0;
		}
		case "httpApiKey": {
			const k = value.trim();
			if (k.length < 16) {
				console.error("访问密钥至少 16 个字符。短密钥可被暴力枚举，服务也会拒绝启动。");
				return 2;
			}
			// 写到独立文件而不是 config.json：后者权限宽松且常被复制/备份
			saveHttpKey(reloadConfig(), k);
			console.log(`访问密钥已保存（${mask(k)}）。`);
			console.log("重启服务后生效：narrafork-mcp restart");
			return 0;
		}
		default:
			console.error(`不认识的键：${key}`);
			console.error("可设置的键：baseUrl, allowWrite, allowFsWrite, allowShell, locale, timeoutMs");
			console.error("            httpPort, httpHost, httpPath, httpApiKey, httpIssuer");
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

/**
 * 随包分发的 skill 清单。
 *
 * 两个 skill 分工不同，缺一不可：
 *   narrafork-orchestrator 用 nf_* 工具干活（装到被 NarraFork 接管的 agent）
 *   narrafork-mcp-cli      部署、配置、排障（装到管这台机器的 agent）
 * 只装前者时，agent 会用工具但不知道 HTTP 模式怎么开、令牌为什么过期。
 */

/**
 * 读内置 skill 内容。
 *
 * 实现在 src/bundled.ts：工具层（nf_skill）也要读同一份内容，
 * 两边各写一遍会导致安装路径与 frontmatter 处理漂移。
 */
const readSkillSource = readBundledSkill;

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

	// 先读全部 skill 内容再动手写盘：任何一个缺失就整体中止，
	// 避免只装了一半、agent 拿到残缺的说明
	const sources = new Map<string, string>();
	for (const name of BUNDLED_SKILL_NAMES) {
		const src = readSkillSource(name);
		if (!src) {
			console.error(`找不到内置 skill 内容（${name}）。打包时未包含 skills/，请用 npm 安装正式包。`);
			return 1;
		}
		sources.set(name, src);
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
	for (const [name, src] of sources) {
		const skillDir = join2(skillsRoot, name);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join2(skillDir, "SKILL.md"), src, "utf8");
		console.log(`已安装 skill：${join2(skillDir, "SKILL.md")}`);
	}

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

/** 判断 serve 是否要跑 HTTP 模式 */
function wantsHttpMode(): boolean {
	const argv = process.argv.slice(3);
	return argv.includes("--http") || argv.includes("--http=true");
}

/** 取多个同名参数的值，如 --api-key a --api-key b */
function multiFlag(name: string): string[] {
	const argv = process.argv.slice(3);
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === undefined) continue;
		if (a === `--${name}`) {
			const next = argv[i + 1];
			if (next && !next.startsWith("--")) out.push(next);
		} else if (a.startsWith(`--${name}=`)) {
			out.push(a.slice(name.length + 3));
		}
	}
	return out.filter((v) => v.trim() !== "");
}

/**
 * HTTP 模式启动。
 *
 * 与 stdio 的关键差异：这里必须显式校验访问密钥——本服务能经 NarraFork
 * 触发代码执行（nf_git 写操作、会话自身的工具调用），裸奔到公网等于交出
 * 宿主机器，所以没有"无鉴权直接启动"这个选项。
 *
 * @param fromStart 由 `start` 子命令拉起。启用后会自己写 pidfile，
 *   让后台服务的停止/查状态有据可依；前台手工运行时保持原有行为。
 */
async function doServeHttp(fromStart = false): Promise<number> {
	// 延迟导入：stdio 用户不需要加载 http 相关代码
	const { startHttpServer } = await import("./http.ts");
	const { reloadConfig } = await import("./config.ts");

	const cfg = reloadConfig();
	// 参数优先级：命令行 > 配置文件 > 内置默认值。
	// 配置文件这一层就是 `set httpPort 8787` 生效的地方，start 不带参数也能起对端口。
	const port = Number(flag("port") ?? String(cfg.httpPort));
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		console.error(`端口不合法：${flag("port")}`);
		return 2;
	}

	const host = flag("host") ?? cfg.httpHost;
	const mcpPath = flag("path") ?? cfg.httpPath;
	if (!mcpPath.startsWith("/")) {
		console.error(`路径必须以 / 开头：${mcpPath}`);
		return 2;
	}

	// 密钥来源：命令行 > 环境变量 > 密钥文件。
	// 文件排在最后但最常用：start 刻意不通过 argv/env 传密钥，见 plan 中的说明。
	const fromArgs = multiFlag("api-key");
	const fromEnv = (process.env.NARRAFORK_HTTP_API_KEY ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const fromFile = resolveHttpKey(cfg);
	const apiKeys =
		fromArgs.length > 0 ? fromArgs : fromEnv.length > 0 ? fromEnv : fromFile ? [fromFile] : [];

	if (apiKeys.length === 0) {
		console.error("拒绝启动：HTTP 模式必须设置访问密钥。");
		console.error("");
		console.error("这个服务能通过 NarraFork 触发代码执行（nf_git 写操作、");
		console.error("会话自身的工具调用），无鉴权暴露到公网等于把机器交出去。");
		console.error("");
		console.error("两种设置方式：");
		console.error("  narrafork-mcp serve --http --api-key <长随机串>");
		console.error("  NARRAFORK_HTTP_API_KEY=<长随机串> narrafork-mcp serve --http");
		console.error("");
		console.error(
			`生成一个：node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
		);
		return 2;
	}
	if (apiKeys.some((k) => k.length < 16)) {
		console.error("拒绝启动：访问密钥太短（至少 16 个字符）。短密钥可被暴力枚举。");
		return 2;
	}

	const disabledTools = multiFlag("disable-tools");
	const corsOrigins = multiFlag("cors");
	const maxBodyBytes = Number(flag("max-body") ?? "0");
	const enableJsonResponse = process.argv.slice(3).includes("--json-response");
	// 默认 compact：8 个聚合工具，调用方一眼能扫完。full 保留全部精确工具。
	const profile = process.argv.slice(3).includes("--profile=full")
		? ("full" as const)
		: ("compact" as const);

	const { url, toolCount, close } = await startHttpServer({
		cfg,
		host,
		port,
		path: mcpPath,
		apiKeys,
		disabledTools,
		issuer: flag("issuer") ?? (cfg.httpIssuer || undefined),
		configDir: CONFIG_DIR,
		corsOrigins,
		maxBodyBytes: Number.isFinite(maxBodyBytes) ? maxBodyBytes : 0,
		enableJsonResponse,
		profile,
		log: (...parts: unknown[]) => {
			console.error(`[narrafork-mcp] ${parts.map((p) => String(p)).join(" ")}`);
		},
	});

	/*
	 * pidfile 在这里写，不在父进程写。
	 *
	 * 父进程只知道 fork 出来的 pid，而本进程可能因端口占用等原因马上退出——
	 * 那时父进程写的 pidfile 会指向一个已死的进程。放在 startHttpServer 成功
	 * 返回之后，才能保证「pidfile 存在 ⇔ 服务真的监听上了」。
	 */
	if (fromStart) {
		try {
			writePid(process.pid);
		} catch {
			/* 写不进去不影响服务本身，只是 stop/status 会退化 */
		}
	}

	const token = resolveToken(cfg);
	console.log(`MCP Streamable HTTP 已启动`);
	console.log(`  监听      ${host}:${port}`);
	console.log(`  端点      ${url}`);
	console.log(`  健康检查  http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/healthz`);
	console.log(`  baseUrl   ${cfg.baseUrl}`);
	console.log(`  工具      ${toolCount} 个`);
	console.log(`  写操作    ${cfg.allowWrite ? "已允许" : "已禁用（只读）"}`);
	console.log(`  令牌      ${token ? mask(token) : "缺失（任何调用都会返回 NO_TOKEN）"}`);
	console.log(`  访问密钥  ${apiKeys.length} 个`);
	if (disabledTools.length > 0) console.log(`  已禁用    ${disabledTools.join(", ")}`);
	if (!token) {
		console.log("");
		console.log("警告：没有登录令牌。设置 NARRAFORK_TOKEN 环境变量或先运行 narrafork-mcp login。");
	}
	console.log("");
	console.log("远程客户端配置：URL 填上面那个端点，请求头带 Authorization: Bearer <访问密钥>。");
	console.log("暴露到公网需要 HTTPS，前面挂 Cloudflare Tunnel / ngrok 之类的隧道。");
	console.log("");
	console.log("按 Ctrl+C 停止。");

	const shutdown = async () => {
		console.log("\n正在停止…");
		// 先清 pidfile 再关连接：留下一个指向已死进程的 pidfile，
		// 下次 status 就得靠"陈旧判活"兜底，不如直接收拾干净。
		if (fromStart) clearPid();
		await close().catch(() => {});
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	return new Promise<number>(() => {
		/* 常驻，直到收到信号 */
	});
}

async function doServe(): Promise<number> {
	// --daemon 由 start 内部传入，表示"我是被后台拉起的"
	if (wantsHttpMode()) return await doServeHttp(process.argv.slice(3).includes("--daemon"));

	// 延迟到用时才导入，避免所有 CLI 子命令都拉起 stdio 协议层
	await import("./server.ts");
	return new Promise<number>(() => {
		/* server.ts 自己处理生命周期，此处不返回 */
	});
}

/** 把毫秒差转成人話：「2 小时 13 分」 */
function describeUptime(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const d = Math.floor(s / 86400);
	const h = Math.floor((s % 86400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (d > 0) return `${d} 天 ${h} 小时`;
	if (h > 0) return `${h} 小时 ${m} 分`;
	if (m > 0) return `${m} 分`;
	return `${s} 秒`;
}

/** 当前进程自身的真实入口，用于把服务重新拉起来 */
function selfEntry(): string {
	return fileURLToPath(import.meta.url);
}

/**
 * 后台启动 HTTP 服务。
 *
 * 几个刻意的选择：
 *  - 用 process.execPath + 本模块路径，而不是 argv[1]。argv[1] 在 npm link / npx
 *    场景下是软链接或加载器，重新执行会失败。
 *  - 密钥不通过 argv 也不通过 env 传给子进程：前者能被 ps 看到，后者能被
 *    /proc/<pid>/environ 读到。子进程自己从 http-key.txt（0600）读。
 *  - 起完不能立刻报成功。端口被占用时子进程会秒退，必须等 /healthz 真的通。
 */
async function doStart(cfg: Config): Promise<number> {
	const state = await inspect(cfg);

	if (state.running) {
		console.log(
			`HTTP 服务已在运行：http://${cfg.httpHost}:${cfg.httpPort}${cfg.httpPath}（pid ${state.pid ?? "未知"}）`,
		);
		console.log("需要重启请用：narrafork-mcp restart");
		return 0;
	}
	if (state.stale) {
		console.log(`清理残留 pidfile（pid ${state.pid} 已不存在）`);
		clearPid();
	}

	// 没有密钥就当场生成：否则首次 start 会被"必须设置密钥"挡住，
	// 而用户此时根本不知道该填什么。
	let key = resolveHttpKey(cfg);
	if (!key) {
		key = generateHttpKey();
		saveHttpKey(cfg, key);
		console.log(`已生成访问密钥并保存到 ${cfg.httpKeyFile}`);
	}

	// 日志追加写；子进程的输出全在这里，start 失败时用它解释原因
	const logFd = openSync(LOG_PATH, "a");
	const args = [selfEntry(), "serve", "--http", "--daemon"];

	const child = spawn(process.execPath, args, {
		detached: true,
		stdio: ["ignore", logFd, logFd],
		// 显式剔除：父进程环境里若残留同名变量，会盖过子进程读到的文件密钥
		env: { ...process.env, NARRAFORK_HTTP_API_KEY: undefined },
	});
	child.unref();

	// 等 healthz 通，最多 10 秒
	const deadline = Date.now() + 10_000;
	let ok = false;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		if (await inspect(cfg).then((s) => s.running)) {
			ok = true;
			break;
		}
		// 子进程已经退出就不用再等了
		if (child.exitCode !== null) break;
	}

	if (!ok) {
		console.error("启动失败：服务未能正常监听。");
		const tail = await tailLog();
		if (tail) {
			console.error(`\n${LOG_PATH} 末尾：`);
			console.error(tail);
		} else {
			console.error("（日志为空，可能是端口被占用或配置不合法）");
		}
		clearPid();
		return 1;
	}

	const pid = readPid();
	console.log("HTTP 服务已启动");
	console.log(`  端点      http://${cfg.httpHost}:${cfg.httpPort}${cfg.httpPath}`);
	console.log(`  健康检查  http://${cfg.httpHost}:${cfg.httpPort}/healthz`);
	console.log(`  进程      ${pid ?? "未知"}`);
	console.log(`  访问密钥  ${mask(key)}`);
	console.log(`  写操作    ${cfg.allowWrite ? "已允许" : "已禁用（只读）"}`);
	console.log(`  日志      ${LOG_PATH}`);
	console.log("");
	console.log("查看状态：narrafork-mcp status");
	console.log("停止服务：narrafork-mcp stop");
	return 0;
}

/** 停止后台服务 */
async function doStop(cfg: Config): Promise<number> {
	const pid = readPid();
	const healthy = await inspect(cfg).then((s) => s.running);

	if (pid === null) {
		// 没有 pidfile：可能是手工前台跑的 serve --http
		if (healthy) {
			console.error("端口上确有服务在响应，但没有 pidfile，无法安全停止。");
			console.error("那个进程大概是你手工运行的 narrafork-mcp serve --http，请在它的终端里 Ctrl+C。");
			return 1;
		}
		console.log("HTTP 服务未在运行。");
		return 0;
	}

	if (!(await stopProcess(pid))) {
		console.error(`停止失败：进程 ${pid} 仍在运行。`);
		return 1;
	}
	clearPid();
	console.log(`HTTP 服务已停止（pid ${pid}）。`);
	return 0;
}

/** 重启：先停再起，端口沿用配置 */
async function doRestart(cfg: Config): Promise<number> {
	const pid = readPid();
	if (pid !== null) {
		await stopProcess(pid);
		clearPid();
	}
	return await doStart(cfg);
}

/**
 * 打印 HTTP 服务状态并返回退出码。
 *
 * 抽成独立函数是因为 `status` 要同时报告"登录状态"和"服务状态"——
 * 两者独立：没登录也能起服务（调用时会返回 NO_TOKEN），服务没起也不影响登录。
 * 退出码只反映服务本身：0 运行中，3 未运行。
 */
async function printHttpStatus(cfg: Config): Promise<number> {
	const state = await inspect(cfg);
	const base = `http://${cfg.httpHost}:${cfg.httpPort}${cfg.httpPath}`;

	if (!state.running) {
		console.log("HTTP 服务：未运行");
		if (state.stale) {
			console.log(`  （残留 pidfile 指向已退出的进程 ${state.pid}，下次 start 会清理）`);
		}
		console.log(`  配置      端口 ${cfg.httpPort}，监听 ${cfg.httpHost}，路径 ${cfg.httpPath}`);
		console.log("  启动      narrafork-mcp start");
		return 3;
	}

	const pidText = state.pid ?? "未知（非 start 拉起）";
	console.log(`HTTP 服务：运行中（pid ${pidText}）`);
	console.log(`  端点      ${base}`);
	console.log("  健康检查  ✓ ok");
	const age = tokenAgeMsForPidfile();
	if (age !== null) console.log(`  运行时长  ${describeUptime(age)}`);
	const key = resolveHttpKey(cfg);
	console.log(`  访问密钥  ${key ? mask(key) : "缺失"}`);
	console.log(`  日志      ${LOG_PATH}`);
	return 0;
}

/**
 * pidfile 的年龄（= 服务启动至今）。
 *
 * 不用 ps 查进程启动时间：各平台输出格式不一致，解析脆弱。
 * pidfile 是 start 时写的，mtime 天然就是启动时刻。
 */
function tokenAgeMsForPidfile(): number | null {
	try {
		return Date.now() - statSync(PID_PATH).mtimeMs;
	} catch {
		return null;
	}
}

/** 打印或轮换访问密钥 */
async function doKey(cfg: Config, rotate: boolean): Promise<number> {
	const existing = resolveHttpKey(cfg);
	if (!rotate) {
		if (!existing) {
			console.error("尚未设置访问密钥。");
			console.error("执行 narrafork-mcp key --rotate 生成一个，或直接 narrafork-mcp start 自动生成。");
			return 2;
		}
		// 明文输出是刻意的：这条命令就是为了把密钥复制到客户端配置里
		console.log(existing);
		return 0;
	}

	/*
	 * 优先走管理通道：服务在跑时，热轮换才能真正生效。
	 *
	 * 只改文件是不够的——apiKeys 是服务进程内存里的状态，改文件后
	 * 旧密钥仍然可用，直到重启。这正是之前的行为，也是本次要修的问题。
	 */
	const admin = await callAdmin<{ key: string }>(
		CONFIG_DIR,
		resolveAdminToken(CONFIG_DIR),
		"POST",
		"/key/rotate",
	);

	if (admin.ok && admin.data?.key) {
		console.log("访问密钥已轮换（运行中的服务已同步，无需重启）：");
		console.log(`  ${admin.data.key}`);
		console.log(`  保存于 ${cfg.httpKeyFile}（权限 0600）`);
		console.log("");
		console.log("旧密钥已立即失效，已建立的 MCP 会话已全部断开。");
		console.log("请在所有客户端更新密钥后重连。");
		return 0;
	}

	// 服务没在跑：只落盘，下次启动时生效
	const next = generateHttpKey();
	saveHttpKey(cfg, next);
	console.log("访问密钥已轮换：");
	console.log(`  ${next}`);
	console.log(`  保存于 ${cfg.httpKeyFile}（权限 0600）`);
	if (readPid() !== null) {
		console.log("");
		console.log(`⚠ 服务在运行但管理通道不可用：${admin.error ?? "未知原因"}`);
		console.log("  密钥只在下次启动时生效。可用 narrafork-mcp restart 立即应用。");
	} else {
		console.log("");
		console.log("服务当前未运行，密钥将在下次启动时生效。");
	}
	return 0;
}

/** 列出当前连接的 MCP 会话 */
async function doSessions(): Promise<number> {
	const r = await callAdmin<{ sessions: SessionInfo[] }>(
		CONFIG_DIR,
		resolveAdminToken(CONFIG_DIR),
		"GET",
		"/sessions",
	);
	if (!r.ok) {
		console.error(`无法获取会话列表：${r.error}`);
		return 1;
	}
	const list = r.data?.sessions ?? [];
	if (list.length === 0) {
		console.log("当前没有已连接的 MCP 会话。");
		return 0;
	}
	const now = Date.now();
	const fmtAge = (ms: number): string => {
		const s = Math.floor(ms / 1000);
		if (s < 60) return `${s}秒`;
		if (s < 3600) return `${Math.floor(s / 60)}分`;
		if (s < 86400) return `${Math.floor(s / 3600)}小时`;
		return `${Math.floor(s / 86400)}天`;
	};
	console.log(`${list.length} 个已连接的 MCP 会话：\n`);
	for (const s of list) {
		const name = s.clientName || "(未报名字)";
		const ver = s.clientVersion ? ` v${s.clientVersion}` : "";
		console.log(`  ${name}${ver}`);
		console.log(`    会话    ${s.sessionId}`);
		console.log(`    来源    ${s.remoteAddress}${s.allowlisted ? "" : "  [不在白名单]"}`);
		console.log(
			`    已连    ${fmtAge(now - s.createdAt)}    最近活动 ${fmtAge(now - s.lastSeen)}前    工具调用 ${s.toolCalls} 次`,
		);
	}
	console.log("\n踢出某个会话：narrafork-mcp kick <会话 id>");
	return 0;
}

/** 踢出指定会话 */
async function doKick(sessionId: string): Promise<number> {
	if (!sessionId) {
		console.error("用法：narrafork-mcp kick <会话 id>");
		console.error("会话 id 可用 narrafork-mcp sessions 查看。");
		return 2;
	}
	const r = await callAdmin<{ kicked: boolean }>(
		CONFIG_DIR,
		resolveAdminToken(CONFIG_DIR),
		"POST",
		"/kick",
		{ sessionId },
	);
	if (!r.ok) {
		console.error(`踢出失败：${r.error}`);
		return 1;
	}
	console.log(`已踢出会话 ${sessionId}。客户端下次请求会收到 404，需要重新 initialize。`);
	return 0;
}

/** 白名单管理 */
async function doAllow(rest: string[]): Promise<number> {
	const token = resolveAdminToken(CONFIG_DIR);
	const sub = rest[0] ?? "list";

	if (sub === "list" || rest.length === 0) {
		const r = await callAdmin<{ enabled: boolean; entries: string[] }>(
			CONFIG_DIR,
			token,
			"GET",
			"/allowlist",
		);
		if (!r.ok) {
			console.error(`无法读取白名单：${r.error}`);
			return 1;
		}
		const { enabled, entries } = r.data ?? { enabled: false, entries: [] };
		console.log(`白名单：${enabled ? "已启用（仅列表内客户端可连接）" : "未启用（全部放行）"}`);
		if (entries.length === 0) {
			console.log("  （空）");
		} else {
			for (const e of entries) console.log(`  ${e}`);
		}
		if (!enabled) {
			console.log("\n启用后，只有列表内的客户端名或来源 IP 才能建立会话：");
			console.log("  narrafork-mcp allow enable");
		}
		return 0;
	}

	if (sub === "enable" || sub === "disable") {
		const r = await callAdmin(CONFIG_DIR, token, "POST", "/allowlist/enabled", {
			enabled: sub === "enable",
		});
		if (!r.ok) {
			console.error(`操作失败：${r.error}`);
			return 1;
		}
		console.log(
			sub === "enable"
				? "白名单已启用：只有列表内的客户端能建立新会话。已建立的会话不受影响。"
				: "白名单已关闭：所有持有有效密钥的客户端都可连接。",
		);
		return 0;
	}

	if (sub === "add" || sub === "remove") {
		const entry = rest[1];
		if (!entry) {
			console.error(`用法：narrafork-mcp allow ${sub} <客户端名或来源 IP>`);
			console.error("客户端名取自 initialize 的 clientInfo.name，可用 narrafork-mcp sessions 查看。");
			return 2;
		}
		const r = await callAdmin<{ enabled: boolean; entries: string[] }>(
			CONFIG_DIR,
			token,
			"POST",
			sub === "add" ? "/allowlist/add" : "/allowlist/remove",
			{ entry },
		);
		if (!r.ok) {
			console.error(`操作失败：${r.error}`);
			return 1;
		}
		console.log(`已${sub === "add" ? "加入" : "移出"}白名单：${entry}`);
		const { enabled, entries } = r.data ?? { enabled: false, entries: [] };
		if (!enabled) {
			console.log("\n注意：白名单当前未启用，此条目暂不生效。执行 narrafork-mcp allow enable 开启。");
		}
		console.log(`当前条目（${entries.length}）：${entries.join(", ") || "（空）"}`);
		return 0;
	}

	console.error(`不认识的 allow 子命令：${sub}`);
	console.error("可用：list | enable | disable | add <名字> | remove <名字>");
	return 2;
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

	/*
	 * 子命令级帮助必须在任何实际动作之前拦下。
	 *
	 * 尤其是 `serve --help`：如果放过去，它会真的启动 stdio 服务并挂住等 stdin，
	 * 用户只会看到一个"卡住不动"的进程。因此这里先判断再分发。
	 */
	if (cmd && (process.argv[3] === "--help" || process.argv[3] === "-h")) {
		const page = commandHelp(cmd);
		if (page) {
			console.log(page);
			return 0;
		}
	}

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
		case "start":
			return await doStart(cfg0);
		case "stop":
			return await doStop(cfg0);
		case "restart":
			return await doRestart(cfg0);
		case "key":
			return await doKey(cfg0, process.argv.slice(3).includes("--rotate"));
		case "sessions":
			return await doSessions();
		case "kick":
			return await doKick(process.argv[3] ?? "");
		case "allow":
			return await doAllow(process.argv.slice(3));
		case "ping":
			return await doPing(cfg0);
		case "tools":
			return doTools();
		case "help":
		case "--help":
		case "-h": {
			// `help <命令>` 显示该命令详情；不带参数则显示总览
			const topic = process.argv[3];
			if (topic) {
				const page = commandHelp(topic);
				if (page) {
					console.log(page);
					return 0;
				}
				console.error(`没有 \`${topic}\` 这个命令的帮助。`);
				console.error(`可用：${Object.keys(COMMAND_HELP).join(", ")}`);
				return 2;
			}
			console.log(USAGE);
			return 0;
		}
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
