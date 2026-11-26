import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR, type Config } from "./config.ts";

/**
 * HTTP 常驻服务的进程账本。
 *
 * 为什么需要这个模块：`serve --http` 只是"跑起来的服务"，它不知道自己被人
 * 用 start 拉到了后台。要在之后再 stop / status，就必须有一处共同约定——
 * 这个约定就是配置目录下的一对文件：http.pid 与 http.log。
 */

export const PID_PATH = join(CONFIG_DIR, "http.pid");
export const LOG_PATH = join(CONFIG_DIR, "http.log");

/**
 * 判断一个 pid 是否真的还活着。
 *
 * `process.kill(pid, 0)` 不发送信号，只做存在性与权限检查：
 * 成功即进程存在；抛出 EPERM 说明存在但无权限（对本项目仍算"活着"）；
 * 抛出 ESRCH 才是真的不存在。
 */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 读 pidfile；不存在或内容非法返回 null */
export function readPid(): number | null {
	if (!existsSync(PID_PATH)) return null;
	try {
		const raw = readFileSync(PID_PATH, "utf8").trim();
		const pid = Number(raw);
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

/** 写 pidfile。由服务进程自己在监听成功后调用，见 plan 中"谁来写 pidfile" */
export function writePid(pid: number): void {
	writeFileSync(PID_PATH, `${pid}\n`, "utf8");
}

/** 删 pidfile（停止或清理残留时用） */
export function clearPid(): void {
	try {
		rmSync(PID_PATH, { force: true });
	} catch {
		/* 删不掉不影响后续操作 */
	}
}

/**
 * 探活：问 /healthz。
 *
 * 判活**只认这个**，不认 pid 存在性。原因是 pid 会被系统复用：
 * 上次的服务进程死了、pid 恰好被别的程序占用，光看 pid 会谎报"运行中"。
 * HTTP 200 才能证明端口上真的有个能响应的服务。
 */
export async function probeHealth(cfg: Config, timeoutMs = 2000): Promise<boolean> {
	const host = cfg.httpHost === "0.0.0.0" || cfg.httpHost === "::" ? "127.0.0.1" : cfg.httpHost;
	const url = `http://${host}:${cfg.httpPort}/healthz`;
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		return res.ok;
	} catch {
		/* 连不上、超时、DNS 失败都算没起来 */
		return false;
	}
}

/** 服务运行态判定结果 */
export interface ServeState {
	/** 端口上确实有健康服务 */
	running: boolean;
	/** pidfile 里的 pid（可能已死，仅用于 stop） */
	pid: number | null;
	/** pidfile 存在但对应进程已死 */
	stale: boolean;
}

/**
 * 汇总运行状态。
 *
 * 三种组合都要能表达清楚：
 *   - healthz ok + pid 存在        → 正常运行
 *   - healthz ok + 无 pidfile      → 别人手工跑的 serve，能查不能可靠 stop…… 仍按运行中处理
 *   - healthz 不通 + pid 已死      → 残留 pidfile，需要清理
 */
export async function inspect(cfg: Config): Promise<ServeState> {
	const pid = readPid();
	const alive = pid !== null && isProcessAlive(pid);
	const healthy = await probeHealth(cfg);
	return { running: healthy, pid, stale: pid !== null && !alive };
}

/**
 * 停止进程，返回是否真的停下了。
 *
 * 先 SIGTERM 给服务走优雅关闭（它会 close() 掉 server），
 * 超时再 SIGKILL。等服务真的退出（而不是发完信号就返回），
 * 否则紧接着 restart 会撞上"端口仍被占用"。
 */
export async function stopProcess(pid: number, waitMs = 10_000): Promise<boolean> {
	if (!isProcessAlive(pid)) return true;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return true;
	}

	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline) {
		if (!isProcessAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 100));
	}

	// 优雅关闭没生效，强杀
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* 已经退了 */
	}
	const after = Date.now() + 2000;
	while (Date.now() < after) {
		if (!isProcessAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 100));
	}
	return !isProcessAlive(pid);
}

/**
 * 读日志尾部，用于 start 失败时直接展示原因。
 *
 * 不引额外依赖：读整个文件再切尾部，日志由 logrotate 式的截断控制，
 * 不会无限增长到读不动的程度。真读失败就返回空串，不影响主流程报错。
 */
export async function tailLog(lines = 15): Promise<string> {
	if (!existsSync(LOG_PATH)) return "";
	try {
		const text = await readFile(LOG_PATH, "utf8");
		const all = text.trimEnd().split(/\r?\n/);
		return all.slice(-lines).join("\n");
	} catch {
		return "";
	}
}
