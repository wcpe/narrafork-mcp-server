import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// 只扫 tests/，避免把 .tmp 备份或 node_modules 里的第三方测试卷进来
		include: ["tests/**/*.test.ts"],
		exclude: ["node_modules/**", ".tmp/**", "bin/**", "dist/**"],
		environment: "node",
		// 本机的测试文件不多，复用 worker 比每个文件起一个快得多
		isolate: false,
		reporters: ["default"],
	},
});
