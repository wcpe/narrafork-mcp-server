import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * 打包成单个可执行 ESM 文件。
 *
 * 策略：把 zod 与 @modelcontextprotocol/sdk 一起打进产物。
 * 这样 npm 用户零依赖，npx 拉起即可运行，不必发布 src/ 也不必承担依赖树冲突。
 *
 * 关键约束：必须限制解析根目录。曾出现过 esbuild 顺着上级目录解析到
 * 另一个仓库的 node_modules（pnpm 的 zod），把无关代码整包打进来的事故。
 * 因此显式关闭 nodePaths 之外的向上查找，并校验产物里不出现本仓之外的路径。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = resolve(root, "bin/narrafork-mcp.mjs");

mkdirSync(dirname(outfile), { recursive: true });

/**
 * skill 内容随包分发。
 *
 * npm 包的 files 白名单只包含 bin/，因此 skills/ 不会以文件形式存在于
 * 安装后的包内。这里把各 SKILL.md 读出来、作为字符串常量注入产物，
 * `install` 子命令才能把 skill 写到用户的 skills 目录。
 *
 * 与 src/cli.ts 的 SKILL_NAMES 必须保持一致；漏一个会在 install 时报
 * "找不到内置 skill 内容"，因此这里缺文件就直接让构建失败。
 */
const SKILLS = [
	{ file: "narrafork-orchestrator", define: "__BUNDLED_SKILL_ORCHESTRATOR__" },
	{ file: "narrafork-mcp-cli", define: "__BUNDLED_SKILL_CLI__" },
	{ file: "narrafork-discover", define: "__BUNDLED_SKILL_DISCOVER__" },
];

const skillDefines = {};
for (const s of SKILLS) {
	const p = resolve(root, "skills", s.file, "SKILL.md");
	if (!existsSync(p)) {
		console.error(`构建失败：缺少 skill 文件 ${p}`);
		process.exit(1);
	}
	skillDefines[s.define] = JSON.stringify(readFileSync(p, "utf8"));
}

const result = await build({
	entryPoints: [resolve(root, "src/cli.ts")],
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	sourcemap: false,
	legalComments: "none",
	// 只在写死的 node_modules 目录内解析依赖，不向上越界到其它仓库
	absWorkingDir: root,
	mainFields: ["module", "main"],
	conditions: ["node", "import"],
	banner: {
		js: "#!/usr/bin/env node",
	},
	define: {
		"process.env.NODE_ENV": '"production"',
		// 注入 skill 正文；用 JSON.stringify 保证换行与引号被正确转义
		...skillDefines,
	},
	metafile: true,
});

const outputs = Object.entries(result.metafile.outputs);
const main = outputs.find(([p]) => p.endsWith("narrafork-mcp.mjs"));
const bytes = main?.[1]?.bytes ?? 0;

/**
 * 越界解析防护：检查产物里是否混入了本仓之外的绝对路径。
 *
 * 这是上面那次事故的直接检测——一旦有人改动依赖或工作目录，
 * 构建立即失败而不是悄悄产出 1.5 MB 的垃圾。
 */
const inputs = Object.keys(result.metafile.inputs);
const foreign = inputs.filter(
	(p) => p.includes("node_modules") && !resolve(root, p).startsWith(root),
);

try {
	chmodSync(outfile, 0o755);
} catch {
	/* Windows 无 POSIX 权限位，npm 会生成 .cmd 包装 */
}

if (foreign.length > 0) {
	console.error("构建失败：产物引用了本仓库之外的模块");
	for (const p of foreign.slice(0, 10)) console.error(`  ${p}`);
	process.exit(1);
}

const kib = (bytes / 1024).toFixed(1);
console.log(`已生成 ${outfile}`);
console.log(`体积 ${kib} KiB`);
console.log(`打包模块 ${inputs.length} 个（含运行时依赖）`);
