import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type CommandPolicy,
	evaluatePolicy,
	loadNarraForkPolicy,
	tokenizeShellCommand,
} from "./cmdpolicy.ts";
import { assertWritable, resolveUserPath } from "./localfs.ts";

/**
 * 本机命令执行与进程管理。
 *
 * ## 为什么在这里而不是转发给 NarraFork
 *
 * NarraFork 的 `exec.start` 是设备侧 RPC，没有对外 REST 端点——外部 MCP 客户端
 * 调不到。而「跑个 git status 看看」「编译一下试试」这类轻量动作如果每次都要
 * 建会话、发消息、等回合结束，代价与收益完全不成比例。
 *
 * 所以这里在本进程直接跑。代价是绕过了 NarraFork 的执行策略引擎，因此必须
 * 自己补上防线。
 *
 * ## 安全边界（重要）
 *
 * 这是一个**命令执行入口**。它与文件读写的风险不是一个量级：文件写错可以回滚，
 * 命令执行可以 `rm -rf`。
 *
 *   - 工作目录限定在用户主目录内（与文件读写同一套根）
 *   - 默认不走 shell，避免 `;` `|` `$()` 之类的注入面；需要管道时显式开 shell
 *   - 有超时与输出上限，防止把进程挂死或把内存吃满
 *   - 由独立的 `allowShell` 开关控制，不与 allowWrite / allowFsWrite 合并
 */

const run = promisify(execFile);

/** 策略缓存：settings.json 不常改，每次执行都读文件没必要 */
let policyCache: { policy: CommandPolicy; at: number } | null = null;
const POLICY_TTL_MS = 30_000;

/** 取当前生效的命令策略（带 30 秒缓存） */
export function currentPolicy(settingsPath?: string): CommandPolicy {
	const now = Date.now();
	if (!settingsPath && policyCache && now - policyCache.at < POLICY_TTL_MS) {
		return policyCache.policy;
	}
	const policy = loadNarraForkPolicy(settingsPath);
	if (!settingsPath) policyCache = { policy, at: now };
	return policy;
}

/** 清缓存（配置改完后让新规则立即生效） */
export function invalidatePolicyCache(): void {
	policyCache = null;
}

/**
 * 在执行前做策略判定。
 *
 * 抛错而不是返回 false：调用方必须显式处理拒绝原因，不能默默当成"命令没输出"。
 */
function assertAllowed(command: string, args: string[], viaShell: boolean): void {
	const tokens = viaShell
		? tokenizeShellCommand(args.length > 0 ? `${command} ${args.join(" ")}` : command)
		: [command, ...args];
	const decision = evaluatePolicy(tokens, currentPolicy());

	if (decision.decision === "deny") {
		throw new Error(`命令被拒绝执行：${decision.reason}`);
	}
	if (decision.decision === "unmatched") {
		throw new Error(decision.reason);
	}
}

/** exec 结果 */
export interface ExecResult {
	command: string;
	exitCode: number;
	stdout: string;
	stderr: string;
	/** stdout 或 stderr 是否因为超上限被截断 */
	truncated: boolean;
	durationMs: number;
}

export interface ExecOptions {
	command: string;
	args?: string[];
	/** 工作目录；默认主目录 */
	cwd?: string;
	/** 超时毫秒，默认 60s，上限 10 分钟 */
	timeoutMs?: number;
	/** 通过 shell 执行（支持管道/重定向）。默认 false */
	shell?: boolean;
	/** 环境变量增量 */
	env?: Record<string, string>;
	/** stdout/stderr 各自的上限字节，默认 256KB */
	maxBytes?: number;
}

/**
 * 执行一条命令。
 *
 * 默认 `execFile` 直接跑，不经 shell——这是防注入的关键：`; rm -rf /` 在
 * 非 shell 模式下只是个普通参数。需要管道时调用方显式给 `shell:true`，
 * 那时风险由调用方承担，且我们仍限定 cwd。
 */
export async function execCommand(opts: ExecOptions): Promise<ExecResult> {
	const started = Date.now();
	// 策略检查必须在任何执行动作之前——包括解析 cwd 之前，
	// 因为即使是非法 cwd 也不该先暴露"这个命令能跑"的信息。
	assertAllowed(opts.command, opts.args ?? [], opts.shell === true);

	const cwd = opts.cwd ? assertWritable(opts.cwd) : resolveUserPath("~");
	const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 60_000, 1000), 600_000);
	const maxBytes = opts.maxBytes ?? 256 * 1024;

	const env = { ...process.env, ...(opts.env ?? {}) };

	if (opts.shell) {
		// 走 shell：整条命令作为一个字符串交给 /bin/sh -c
		const full = opts.args?.length ? `${opts.command} ${opts.args.join(" ")}` : opts.command;
		const r = await run("/bin/sh", ["-c", full], {
			cwd,
			timeout: timeoutMs,
			maxBuffer: maxBytes,
			env,
			windowsHide: true,
		}).catch((err: Error & { code?: number; stdout?: string; stderr?: string }) => {
			// execFile 在非零退出时抛错，但输出仍在 err 上——那是正常结果，不是失败
			if (typeof err.code === "number") {
				return { stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
			}
			throw err;
		});
		return finalize(
			opts,
			full,
			0,
			String(r.stdout ?? ""),
			String(r.stderr ?? ""),
			maxBytes,
			Date.now() - started,
		);
	}

	if (!opts.command.trim()) throw new Error("command 不能为空");
	const [bin, ...rest] = [opts.command, ...(opts.args ?? [])];
	try {
		const r = await run(bin as string, rest, {
			cwd,
			timeout: timeoutMs,
			maxBuffer: maxBytes,
			env,
			windowsHide: true,
		});
		return finalize(
			opts,
			[bin, ...rest].join(" "),
			0,
			r.stdout,
			r.stderr,
			maxBytes,
			Date.now() - started,
		);
	} catch (err) {
		const e = err as Error & {
			code?: number | string;
			stdout?: string;
			stderr?: string;
			killed?: boolean;
		};
		if (e.killed) {
			throw new Error(`命令超时（${timeoutMs}ms 后强制结束）：${opts.command}`);
		}
		if (typeof e.code === "number") {
			// 非零退出码是业务结果，照常返回
			return finalize(
				opts,
				[bin, ...rest].join(" "),
				e.code,
				e.stdout ?? "",
				e.stderr ?? "",
				maxBytes,
				Date.now() - started,
			);
		}
		// 找不到命令、权限不足等
		throw new Error(`无法执行 ${opts.command}：${e.message}`);
	}
}

function finalize(
	_opts: ExecOptions,
	command: string,
	exitCode: number,
	stdout: string,
	stderr: string,
	maxBytes: number,
	durationMs: number,
): ExecResult {
	let truncated = false;
	const cut = (s: string): string => {
		if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
		truncated = true;
		return `${s.slice(0, maxBytes)}\n…（已截断，原始输出超过 ${maxBytes} 字节）`;
	};
	return { command, exitCode, stdout: cut(stdout), stderr: cut(stderr), truncated, durationMs };
}

/**
 * 后台启动一个长驻进程。
 *
 * 与 exec 的区别：不等它结束，立刻返回 pid。日志写到一个临时文件，调用方
 * 用 `readProcessOutput` 回读——这就是「后台进程 + 读输出」的最小实现。
 */
export interface BackgroundProcess {
	pid: number;
	command: string;
	logFile: string;
	startedAt: number;
}

/** 进程表：只记本模块拉起的，不试图管理系统上已有的进程 */
const background = new Map<number, BackgroundProcess>();

export async function startBackground(
	command: string,
	args: string[] = [],
	cwd?: string,
): Promise<BackgroundProcess> {
	// 后台启动同样要过策略：否则 `bgStart({command:"rm",args:["-rf","/"]})` 就绕过了 exec 的检查
	assertAllowed(command, args, false);

	const { openSync } = await import("node:fs");
	const dir = await mkdtemp(join(tmpdir(), "nf-proc-"));
	const logFile = join(dir, "out.log");

	// 把子进程的 stdout/stderr 都重定向到日志文件——否则 readProcessOutput 读不到任何东西
	const fd = openSync(logFile, "a");
	const child = spawn(command, args, {
		cwd: cwd ? assertWritable(cwd) : resolveUserPath("~"),
		detached: true,
		stdio: ["ignore", fd, fd],
	});

	const rec: BackgroundProcess = {
		pid: child.pid ?? -1,
		command: [command, ...args].join(" "),
		logFile,
		startedAt: Date.now(),
	};
	// 父进程持有的是同一份 fd，可以关掉自己那份
	try {
		const { closeSync } = await import("node:fs");
		closeSync(fd);
	} catch {
		/* ignore */
	}
	child.unref();
	if (rec.pid > 0) background.set(rec.pid, rec);
	return rec;
}

/** 列出本模块拉起、且仍存活的进程 */
export function listBackground(): BackgroundProcess[] {
	const out: BackgroundProcess[] = [];
	for (const [pid, rec] of background) {
		if (!isAlive(pid)) {
			background.delete(pid);
			continue;
		}
		out.push(rec);
	}
	return out;
}

/** 判断 pid 是否存活 */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 结束进程；先 SIGTERM，超时再 SIGKILL */
export async function killProcess(
	pid: number,
	force = false,
): Promise<{ pid: number; killed: boolean }> {
	if (!isAlive(pid)) return { pid, killed: false };
	try {
		process.kill(pid, force ? "SIGKILL" : "SIGTERM");
	} catch {
		return { pid, killed: false };
	}
	// 给它一点时间退出；SIGTERM 可能被忽略
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		if (!isAlive(pid)) {
			background.delete(pid);
			return { pid, killed: true };
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	if (!force) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* 已退出 */
		}
	}
	background.delete(pid);
	return { pid, killed: !isAlive(pid) };
}

/** 回读后台进程的输出（尾部） */
export async function readProcessOutput(
	pid: number,
	lines = 100,
): Promise<{ pid: number; output: string; alive: boolean }> {
	const rec = background.get(pid);
	if (!rec) throw new Error(`没有记录 pid ${pid}。list 可看本服务拉起的全部后台进程。`);
	let text = "";
	if (existsSync(rec.logFile)) {
		const { readFile } = await import("node:fs/promises");
		try {
			text = await readFile(rec.logFile, "utf8");
		} catch {
			text = "";
		}
	}
	const all = text.trimEnd().split(/\r?\n/);
	return { pid, output: all.slice(-lines).join("\n"), alive: isAlive(pid) };
}

/** 清理后台进程的临时日志目录 */
export async function cleanupProcess(pid: number): Promise<void> {
	const rec = background.get(pid);
	if (!rec) return;
	background.delete(pid);
	try {
		await rm(join(rec.logFile, ".."), { recursive: true, force: true });
	} catch {
		/* 删不掉不影响主流程 */
	}
}
