#!/usr/bin/env node
/**
 * 提交门禁。
 *
 * 目标：把「格式与风格不一致」这类问题挡在提交之前，而不是等 review 或 CI。
 * 之前发生过两次：tools.ts 拆分后没跑 biome，导致 `pnpm run lint` 整体失败，
 * 而失败信息混在几个警告里，很容易被当成"本来就有的红"而忽略。
 *
 * 这个脚本与 `pnpm run lint` 的区别：
 *   - lint 把警告也打印出来，退出码为 0 时容易以为"没问题"
 *   - 这里**只允许 0 error 且 0 warning**，任何一条都失败
 *
 * 用法：
 *   node scripts/check-style.mjs          只检查
 *   node scripts/check-style.mjs --write  能自动修的修掉，剩下仍失败
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const write = process.argv.includes("--write");

/** 找 biome 可执行文件：优先本地 node_modules，其次 PATH */
function biomeBin() {
	const local = resolve(root, "node_modules", ".bin", "biome");
	if (existsSync(local)) return local;
	return "biome";
}

const args = ["check", "--error-on-warnings"];
if (write) args.push("--write");

const r = spawnSync(biomeBin(), args, {
	cwd: root,
	stdio: "inherit",
	shell: process.platform === "win32",
});

if (r.error) {
	console.error("无法运行 biome：", r.error.message);
	console.error("先执行 `pnpm install` 安装依赖。");
	process.exit(1);
}

if (r.status !== 0) {
	console.error("");
	console.error("✗ 格式/风格检查未通过。");
	if (!write) {
		console.error("  很多问题可以自动修复：node scripts/check-style.mjs --write");
	}
	process.exit(1);
}

console.log("✓ 格式与风格检查通过（0 error，0 warning）");
