import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { assertWritable, resolveUserPath } from "./localfs.ts";

/**
 * GUI 桌面：为本机提供一个受管的虚拟显示。
 *
 * ## 为什么用独立显示
 *
 * 这台机器上已经有一个 `:1`（TigerVNC + Openbox）在跑，那是用户自己的桌面。
 * 接管它意味着我们的截图/点击会干扰用户，反之亦然。所以这里自己起一个
 * **独立的 Xvfb 实例**（默认 `:99`），与既有桌面完全隔离。
 *
 * ## 依赖
 *
 * 需要 Xvfb / xdotool / import（ImageMagick）。缺任何一个都给出明确提示，
 * 而不是静默失败——"截图返回空"这类问题排查起来很浪费时间。
 *
 * ## 安全
 *
 * 唯一的风险面是 `open` 打开的 URL：如果允许 `file://` 就能读本机文件。
 * 因此只放行 http/https。
 */

const run = promisify(execFile);

/** 默认显示号。选 99 是因为它高于常见的 :0/:1，不容易与既有实例撞车 */
export const DEFAULT_DISPLAY = ":99";

/** 依赖检查结果 */
export interface GuiDeps {
	xvfb: string | null;
	xdotool: string | null;
	import: string | null;
	missing: string[];
}

/** 探测 GUI 依赖是否齐全 */
export async function checkGuiDeps(): Promise<GuiDeps> {
	const find = async (bin: string): Promise<string | null> => {
		try {
			const r = await run("which", [bin], { timeout: 3000 });
			const p = r.stdout.trim();
			return p || null;
		} catch {
			return null;
		}
	};
	const [xvfb, xdotool, imp] = await Promise.all([find("Xvfb"), find("xdotool"), find("import")]);
	const missing: string[] = [];
	if (!xvfb) missing.push("Xvfb");
	if (!xdotool) missing.push("xdotool");
	if (!imp) missing.push("import（ImageMagick）");
	return { xvfb, xdotool, import: imp, missing };
}

/** 运行中会话的句柄 */
interface GuiSession {
	display: string;
	pid: number;
	width: number;
	height: number;
	startedAt: number;
	/** 截图输出目录 */
	dir: string;
}

const sessions = new Map<string, GuiSession>();

/** 判断 pid 是否存活 */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * 启动一个 Xvfb 实例。
 *
 * 已经启动过就复用——重复 start 会让屏幕上出现两个显示、截图对不上。
 */
export async function startGui(
	options: { width?: number; height?: number; display?: string } = {},
): Promise<GuiSession> {
	const deps = await checkGuiDeps();
	if (deps.missing.length > 0) {
		throw new Error(
			`缺少 GUI 依赖：${deps.missing.join("、")}。` +
				`Debian/Ubuntu 上可执行：sudo apt install xvfb xdotool imagemagick`,
		);
	}

	const display = options.display ?? DEFAULT_DISPLAY;
	const existing = sessions.get(display);
	if (existing && isAlive(existing.pid)) return existing;

	// 显示号已被别人占用时 Xvfb 会失败，先探一下 lock 文件
	if (existsSync(`/tmp/.X${display.replace(":", "")}-lock`)) {
		// 锁文件在但没有被我们记录，说明是别的实例；换一个号
		const alt = `:${Number(display.replace(":", "")) + 1}`;
		if (!existsSync(`/tmp/.X${alt.replace(":", "")}-lock`)) {
			return startGui({ ...options, display: alt });
		}
		throw new Error(`显示 ${display} 与 ${alt} 都被占用，请显式指定 display 参数`);
	}

	const width = options.width ?? 1280;
	const height = options.height ?? 800;
	const dir = join(process.env.HOME ?? "/tmp", ".narrafork-mcp", "gui-shots");
	await mkdir(dir, { recursive: true });

	const child = execFile(
		"Xvfb",
		[display, "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp"],
		{
			timeout: 0,
		},
	);
	// Xvfb 正常不会退出；退出即异常，清掉记录
	child.on("exit", () => {
		sessions.delete(display);
	});

	const pid = child.pid ?? -1;
	if (pid <= 0) throw new Error("Xvfb 启动失败：没有拿到 pid");

	// 等 X server 真正就绪：直接探 socket，比 sleep 可靠
	const sock = `/tmp/.X11-unix/X${display.replace(":", "")}`;
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
		if (existsSync(sock)) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	if (!existsSync(sock)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* 已退出 */
		}
		throw new Error(`Xvfb 启动后 8 秒内仍未就绪（${display}）`);
	}

	const session: GuiSession = { display, pid, width, height, startedAt: Date.now(), dir };
	sessions.set(display, session);
	return session;
}

/** 列出正在运行的 GUI 会话 */
export function listGui(): GuiSession[] {
	for (const [d, s] of sessions) {
		if (!isAlive(s.pid)) sessions.delete(d);
	}
	return [...sessions.values()];
}

/** 停止 GUI 会话 */
export async function stopGui(display?: string): Promise<{ stopped: number }> {
	const targets = display ? [sessions.get(display)].filter(Boolean) : [...sessions.values()];
	let n = 0;
	for (const s of targets) {
		if (!s) continue;
		try {
			process.kill(s.pid, "SIGTERM");
			n++;
		} catch {
			/* 已退出 */
		}
		sessions.delete(s.display);
	}
	return { stopped: n };
}

/** 取一个必须存在的会话 */
function need(display?: string): GuiSession {
	const d = display ?? DEFAULT_DISPLAY;
	const s = sessions.get(d);
	if (!s || !isAlive(s.pid)) {
		throw new Error(`没有正在运行的 GUI 会话（${d}）。先调 nf_gui({action:"start"})`);
	}
	return s;
}

/** 截图，返回文件路径与大小 */
export async function screenshot(
	options: { display?: string; path?: string } = {},
): Promise<{ path: string; sizeBytes: number; display: string }> {
	const s = need(options.display);
	const target = options.path ? assertWritable(options.path) : join(s.dir, `shot-${Date.now()}.png`);

	await run("import", ["-display", s.display, "-window", "root", target], {
		timeout: 15000,
		env: { ...process.env, DISPLAY: s.display },
	});
	const { stat } = await import("node:fs/promises");
	const st = await stat(target);
	return { path: target, sizeBytes: st.size, display: s.display };
}

/** 鼠标点击 */
export async function click(options: {
	x: number;
	y: number;
	button?: 1 | 2 | 3;
	display?: string;
}): Promise<{ clicked: true; x: number; y: number }> {
	const s = need(options.display);
	const b = options.button ?? 1;
	await run("xdotool", ["mousemove", String(options.x), String(options.y), "click", String(b)], {
		timeout: 10000,
		env: { ...process.env, DISPLAY: s.display },
	});
	return { clicked: true, x: options.x, y: options.y };
}

/** 键盘输入 */
export async function typeText(options: {
	text: string;
	display?: string;
}): Promise<{ typed: number }> {
	const s = need(options.display);
	// --clearmodifiers 避免上一次按住的修饰键影响结果
	await run("xdotool", ["type", "--clearmodifiers", "--delay", "20", options.text], {
		timeout: 30000,
		env: { ...process.env, DISPLAY: s.display },
	});
	return { typed: options.text.length };
}

/** 发送按键组合，如 "ctrl+c"、"Return" */
export async function sendKey(options: {
	key: string;
	display?: string;
}): Promise<{ sent: string }> {
	const s = need(options.display);
	await run("xdotool", ["key", "--clearmodifiers", options.key], {
		timeout: 10000,
		env: { ...process.env, DISPLAY: s.display },
	});
	return { sent: options.key };
}

/**
 * 打开一个 URL 或程序。
 *
 * 只允许 http/https：`file://` 能读本机任意文件，等于绕过所有路径校验。
 */
export async function openTarget(options: {
	target: string;
	display?: string;
}): Promise<{ opened: string }> {
	const s = need(options.display);
	const t = options.target.trim();
	if (!/^https?:\/\//i.test(t)) {
		throw new Error(`只允许打开 http/https 链接。收到：${t}`);
	}
	await run("xdg-open", [t], {
		timeout: 15000,
		env: { ...process.env, DISPLAY: s.display },
	});
	return { opened: t };
}

/** 读屏幕文本：用 xdotool 取窗口列表与标题，作为无障碍树的轻量替代 */
export async function inspectWindows(options: { display?: string } = {}): Promise<{
	display: string;
	windows: { id: string; title: string; geometry: string }[];
}> {
	const s = need(options.display);
	const env = { ...process.env, DISPLAY: s.display };

	let ids: string[] = [];
	try {
		const r = await run("xdotool", ["search", "--onlyvisible", "--name", ".*"], {
			timeout: 8000,
			env,
		});
		ids = r.stdout.trim().split(/\s+/).filter(Boolean);
	} catch {
		// search 在没有匹配时返回非零，属正常
		ids = [];
	}

	const windows: { id: string; title: string; geometry: string }[] = [];
	for (const id of ids.slice(0, 30)) {
		let title = "";
		let geometry = "";
		try {
			title = (await run("xdotool", ["getwindowname", id], { timeout: 3000, env })).stdout.trim();
		} catch {
			/* 窗口可能在枚举期间消失 */
		}
		try {
			geometry = (
				await run("xdotool", ["getwindowgeometry", "--shell", id], { timeout: 3000, env })
			).stdout.trim();
		} catch {
			/* 同上 */
		}
		windows.push({ id, title, geometry });
	}
	return { display: s.display, windows };
}

/** 清理截图目录中过期的文件 */
export async function cleanupShots(maxAgeMs = 60 * 60 * 1000): Promise<{ removed: number }> {
	const dir = join(process.env.HOME ?? "/tmp", ".narrafork-mcp", "gui-shots");
	if (!existsSync(dir)) return { removed: 0 };
	const { readdir, stat } = await import("node:fs/promises");
	const names = await readdir(dir);
	const now = Date.now();
	let n = 0;
	for (const name of names) {
		const full = join(dir, name);
		try {
			const st = await stat(full);
			if (now - st.mtimeMs > maxAgeMs) {
				await rm(full, { force: true });
				n++;
			}
		} catch {
			/* skip */
		}
	}
	return { removed: n };
}

/** 读取截图返回 base64，供不支持文件系统的客户端直接看 */
export async function screenshotBase64(options: { display?: string } = {}): Promise<{
	display: string;
	mediaType: "image/png";
	base64: string;
	sizeBytes: number;
}> {
	const shot = await screenshot(options);
	const buf = await readFile(shot.path);
	return {
		display: shot.display,
		mediaType: "image/png",
		base64: buf.toString("base64"),
		sizeBytes: buf.length,
	};
}

/** 供 CLI 显示用 */
export function guiRoot(): string {
	return resolveUserPath(join(process.env.HOME ?? "~", ".narrafork-mcp", "gui-shots"));
}

/** 把一段文本写到文件（测试与调试用，避免直接碰 fs） */
export async function writeTextFile(path: string, content: string): Promise<void> {
	const target = assertWritable(path);
	await writeFile(target, content, "utf8");
}
