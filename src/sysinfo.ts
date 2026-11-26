import { execFile } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { arch, cpus, homedir, hostname, platform, release, totalmem, type } from "node:os";
import { promisify } from "node:util";

/**
 * 本机环境探测。
 *
 * 存在的理由：外部客户端（Devin / ChatGPT 之类）连上来时，除了 nf_projects
 * 给出的项目列表之外，对这台机器一无所知——不知道装没装 JDK、有没有 docker、
 * 磁盘还剩多少。于是它只能反复试探，或者干脆什么都不做。
 *
 * 这里刻意**在本进程内直接读**，而不是转嫁给 NarraFork 会话：后者要建会话、
 * 发消息、等回合结束，几十秒才能拿到同样的信息，且要消耗模型调用。这些数据
 * 本来就是本进程随手可得的。
 *
 * 安全边界：本模块只做读取，不写文件、不改配置、不执行任意命令。唯一的子进程
 * 调用是跑固定白名单里的 `--version`，参数由本文件写死，不接受外部输入。
 */

const run = promisify(execFile);

/** 一项运行时的探测结果 */
export interface RuntimeProbe {
	name: string;
	/** 是否在 PATH 里找到 */
	found: boolean;
	/** 版本字符串（取版本命令的第一行） */
	version?: string;
}

/**
 * 要探测的运行时。
 *
 * `args` 写死在这里，不从调用方传——否则这个工具就成了任意命令执行入口。
 * 版本命令的输出格式各家不同，统一取第一行非空内容即可：
 * 我们只需要让调用方知道"有没有、大概什么版本"，不需要精确解析。
 */
const RUNTIMES: { name: string; bin: string; args: string[] }[] = [
	{ name: "node", bin: "node", args: ["--version"] },
	{ name: "pnpm", bin: "pnpm", args: ["--version"] },
	{ name: "npm", bin: "npm", args: ["--version"] },
	{ name: "java", bin: "java", args: ["-version"] },
	{ name: "gradle", bin: "gradle", args: ["--version"] },
	{ name: "maven", bin: "mvn", args: ["--version"] },
	{ name: "python3", bin: "python3", args: ["--version"] },
	{ name: "go", bin: "go", args: ["version"] },
	{ name: "dotnet", bin: "dotnet", args: ["--version"] },
	{ name: "git", bin: "git", args: ["--version"] },
	{ name: "docker", bin: "docker", args: ["--version"] },
	{ name: "cloudflared", bin: "cloudflared", args: ["--version"] },
];

/**
 * 跑一次版本命令。
 *
 * 超时给得很短：某个命令卡住（比如 gradle 首次启动要下发行版）不能拖垮整个探测。
 * 失败一律归为"没找到"，因为对调用方而言"装了但跑不起来"和"没装"的处理方式相同。
 */
async function probeOne(r: { name: string; bin: string; args: string[] }): Promise<RuntimeProbe> {
	try {
		const { stdout, stderr } = await run(r.bin, r.args, {
			timeout: 4000,
			windowsHide: true,
			maxBuffer: 1024 * 256,
		});
		// java -version 往 stderr 写，其它多数往 stdout 写，两个都要看
		const text = `${stdout}\n${stderr}`.trim();
		const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
		return { name: r.name, found: true, version: line.trim().slice(0, 120) };
	} catch {
		return { name: r.name, found: false };
	}
}

/** 磁盘空间（字节） */
export interface DiskInfo {
	path: string;
	totalBytes: number;
	freeBytes: number;
}

/**
 * 取磁盘剩余空间。
 *
 * 用 statfs 而不是调 `df`：跨平台、无需解析文本、也不会因为 locale 不同而变形。
 * 拿不到就返回 null——磁盘信息缺失不该让整个探测失败。
 */
function diskOf(path: string): DiskInfo | null {
	try {
		if (!existsSync(path)) return null;
		const s = statfsSync(path);
		return {
			path,
			totalBytes: s.blocks * s.bsize,
			freeBytes: s.bavail * s.bsize,
		};
	} catch {
		return null;
	}
}

export interface SystemInfo {
	os: { platform: string; type: string; release: string; arch: string };
	host: { hostname: string };
	cpu: { cores: number; model: string };
	memory: { totalBytes: number; freeBytes: number };
	paths: { home: string; cwd: string; projectsRootGuess: string };
	disks: DiskInfo[];
	runtimes: RuntimeProbe[];
	/** 探测过程中值得提醒的事（例如磁盘吃紧） */
	notes: string[];
}

/**
 * 收集一次完整的环境快照。
 *
 * 并发探测所有运行时：串行的话 12 个子进程最坏要等近 50 秒。
 */
export async function collectSystemInfo(): Promise<SystemInfo> {
	const cwd = process.cwd();
	const home = homedir();

	const disks = [diskOf(cwd), diskOf(home)]
		.filter((d): d is DiskInfo => d !== null)
		// 同一个挂载点会出现两次（cwd 常在 home 下），按 path 去重没有意义，
		// 按 totalBytes+freeBytes 去重更实际：空间数字一样就是同一块盘。
		.filter(
			(d, i, all) =>
				all.findIndex((x) => x.totalBytes === d.totalBytes && x.freeBytes === d.freeBytes) === i,
		);

	const notes: string[] = [];
	for (const d of disks) {
		if (d.totalBytes <= 0) continue;
		const freeRatio = d.freeBytes / d.totalBytes;
		if (freeRatio < 0.05) {
			notes.push(
				`${d.path} 剩余空间不足 5%（约 ${(d.freeBytes / 1024 ** 3).toFixed(1)} GB），构建类操作可能失败`,
			);
		}
	}

	const cpuList = cpus();

	return {
		os: { platform: platform(), type: type(), release: release(), arch: arch() },
		host: { hostname: hostname() },
		cpu: { cores: cpuList.length, model: cpuList[0]?.model?.trim() ?? "unknown" },
		memory: { totalBytes: totalmem(), freeBytes: (await import("node:os")).freemem() },
		paths: {
			home,
			cwd,
			// 常见约定：项目放在 ~/projects。不确定时也给出这个猜测，
			// 调用方自己决定要不要去看。
			projectsRootGuess: existsSync(`${home}/projects`) ? `${home}/projects` : home,
		},
		disks,
		runtimes: await Promise.all(RUNTIMES.map(probeOne)),
		notes,
	};
}
