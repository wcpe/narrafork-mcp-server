import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	BUNDLED_SKILL_NAMES,
	bundledSkillAsNarraforkParts,
	CLIENT_SKILL_DIRS,
	installBundledToClient,
	listBundledSkills,
	readBundledSkill,
} from "../bundled.ts";
import {
	createGlobalSkill,
	deleteGlobalSkill,
	getGlobalSkill,
	importGlobalSkill,
	listGlobalSkills,
	parseFrontmatter,
	stripFrontmatter,
	toggleGlobalSkill,
	updateGlobalSkill,
} from "../skills.ts";
import type { Args, ToolCtx, ToolDef, ToolHandler, ToolResult } from "./types.ts";
import { fail, ok, optStr, S, str } from "./types.ts";

/**
 * nf_skill：读、写 NarraFork skill，并把随包内置的调度 skill 装进去。
 *
 * ## 三个概念不要混
 *
 *   NarraFork 全局 skill   ~/.narrafork/skills/<name>/SKILL.md   所有会话可见
 *   内置 skill             随 narrafork-mcp 版本走，构建时 inline
 *   客户端 skill 目录      ~/.claude/skills 等，是给宿主读的
 *
 * 「内置」这个 action 族就是把第二类装到第一或第三类去。
 */

export const defs: ToolDef[] = [
	{
		name: "nf_skill",
		description:
			"NarraFork skill 的读写与安装。skill 是给会话注入的行为说明书，内容是 SKILL.md（name + description + 正文）。\n" +
			"\n" +
			"自身能力（NarraFork 全局 skill，写 ~/.narrafork/skills）：\n" +
			"  list 列出全部 | get 取正文 | create 新建（重名会失败，不覆盖）| " +
			"update 改正文（不存在会 404，不误建）| delete 删 | toggle 启用/禁用 | import 从 URL 导入（需管理员）\n" +
			"\n" +
			"随包内置的调度 skill（narrafork-orchestrator / narrafork-mcp-cli / narrafork-discover）：\n" +
			"  bundled 列出内置的与当前 NarraFork 里已装的版本 | " +
			"bundledGet 读内置正文 | install 装进 NarraFork（覆盖旧版）| " +
			"installClient 装进 Claude Code / Cursor / Codex / VS Code 的 skill 目录\n" +
			"\n" +
			"典型用法：发现自己的 skill 说明过时 → bundledGet 读新版 → install 覆盖进去，不必等人手动跑命令。\n" +
			"\n" +
			"注意：update 传的 content 是正文，不含 --- frontmatter（服务端会自己拼）；" +
			"install 会自动剥掉内置文件的头部，两种输入都不会出现双层 frontmatter。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"list（默认）| get | create | update | delete | toggle | import | " +
					"bundled | bundledGet | install | installClient",
			},
			name: {
				type: "string",
				description: "skill 名。get/create/update/delete/toggle 用；bundledGet/install 用内置名",
			},
			description: {
				type: "string",
				description: "create/update 必填：一句话说明何时该用这个 skill",
			},
			content: {
				type: "string",
				description: "create/update 用：SKILL.md 正文，不含 frontmatter，上限 200000 字符",
			},
			enabled: { type: "boolean", description: "toggle 用：true 启用，false 禁用" },
			url: { type: "string", description: "import 用：skill 来源 URL（需管理员权限）" },
			renameTo: { type: "string", description: "update 用：同时改名" },
			client: {
				type: "string",
				description: `installClient 用：${Object.keys(CLIENT_SKILL_DIRS).join(" | ")}`,
			},
			dryRun: {
				type: "boolean",
				description:
					"install/installClient 用：true 则只比对差异不写盘。" +
					"覆盖不可逆，先 dryRun 看清会改什么再执行。",
			},
		}),
	},
];

/** 模块入口：认领 nf_skill，其余返回 null 交给下一个模块 */
export const handle: ToolHandler = async (name, args, ctx) => {
	if (name !== "nf_skill") return null;
	return await handleSkill(args, ctx);
};

/**
 * 计算安装前后的差异摘要。
 *
 * 不做逐行 diff——skill 正文动辄上万字，逐行差异噪音太大且看不出重点。
 * 这里回答调用方真正要判断的两件事：
 *   1. 会新增还是覆盖？覆盖的话改了多少？
 *   2. description 变了吗？（它决定 agent 何时会读到这个 skill）
 */
export function describeDiff(
	current: { description: string; content: string } | null,
	next: { description: string; content: string },
): {
	willCreate: boolean;
	descriptionChanged: boolean;
	bodyChanged: boolean;
	currentChars: number;
	nextChars: number;
	deltaChars: number;
	summary: string;
} {
	const curDesc = current?.description ?? "";
	const curBody = current?.content ?? "";
	const descriptionChanged = curDesc !== next.description;
	const bodyChanged = curBody.trim() !== next.content.trim();

	const parts: string[] = [];
	if (!current) {
		parts.push("将新建（NarraFork 里目前没有这个 skill）");
	} else {
		if (descriptionChanged) parts.push("description 会变化");
		if (bodyChanged) {
			const d = next.content.length - curBody.length;
			parts.push(
				`正文会变化（${curBody.length} → ${next.content.length} 字符，${d >= 0 ? "+" : ""}${d}）`,
			);
		}
		if (!descriptionChanged && !bodyChanged) parts.push("内容已是最新，无需改动");
	}

	return {
		willCreate: current === null,
		descriptionChanged,
		bodyChanged,
		currentChars: curBody.length,
		nextChars: next.content.length,
		deltaChars: next.content.length - curBody.length,
		summary: parts.join("；"),
	};
}

async function handleSkill(args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	const action = optStr(args, "action") ?? "list";

	switch (action) {
		// === NarraFork 全局 skill ===
		case "list": {
			const skills = await listGlobalSkills(cfg);
			return ok({
				count: skills.length,
				skills: skills.map((s) => ({
					name: s.name,
					description: s.description,
					disabled: s.disabled,
					location: s.location,
					files: s.files,
				})),
				note: "列表不含正文。要看正文用 get。",
			});
		}
		case "get": {
			const name = str(args, "name");
			const skill = await getGlobalSkill(cfg, name);
			return ok({
				name: skill.name,
				description: skill.description,
				content: skill.content,
				files: skill.files,
				disabled: skill.disabled,
				location: skill.location,
				note: "content 是正文，不含 frontmatter。改完用 update 写回时同样只传正文。",
			});
		}
		case "create": {
			const name = str(args, "name");
			const description = str(args, "description");
			const content = optStr(args, "content") ?? "";
			if (!description.trim()) return fail("create 需要 description（接口必填）");
			const skill = await createGlobalSkill(cfg, name, description, content);
			return ok({ created: true, name: skill.name, location: skill.location });
		}
		case "update": {
			const name = str(args, "name");
			const description = str(args, "description");
			if (!description.trim()) return fail("update 需要 description（接口必填）");
			const content = optStr(args, "content") ?? "";
			const skill = await updateGlobalSkill(cfg, name, description, content, optStr(args, "renameTo"));
			return ok({ updated: true, name: skill.name, location: skill.location });
		}
		case "delete": {
			const name = str(args, "name");
			await deleteGlobalSkill(cfg, name);
			return ok({ deleted: true, name, note: "已删除整个 skill 目录。" });
		}
		case "toggle": {
			const name = str(args, "name");
			if (typeof args.enabled !== "boolean") return fail("toggle 需要 enabled: true | false");
			const skill = await toggleGlobalSkill(cfg, name, args.enabled);
			return ok({
				name: skill.name,
				disabled: skill.disabled,
				note: skill.disabled
					? "已禁用：会话的 available_skills 里不再出现它。"
					: "已启用：会话可以再次看到它。",
			});
		}
		case "import": {
			const url = str(args, "url");
			try {
				const skill = await importGlobalSkill(cfg, url);
				return ok({ imported: true, name: skill.name, location: skill.location });
			} catch (err) {
				const msg = (err as Error).message ?? "";
				// 该接口要管理员权限，普通令牌会 403；与「URL 抓不到」区分开
				if (msg.includes("403") || /admin|forbidden/i.test(msg)) {
					return fail(
						`从 URL 导入需要管理员权限，当前令牌没有。改用 create：先用别的方式取到正文，再通过 create 写入。\n原始错误：${msg}`,
					);
				}
				return fail(msg);
			}
		}

		// === 随包内置 skill ===
		case "bundled": {
			const local = listBundledSkills();
			const installed = await listGlobalSkills(cfg);
			const byName = new Map(installed.map((s) => [s.name, s]));
			return ok({
				bundled: local.map((b) => ({
					name: b.name,
					bytes: b.bytes,
					installed: byName.has(b.name),
					...(byName.has(b.name) ? { disabled: byName.get(b.name)?.disabled } : {}),
				})),
				available: BUNDLED_SKILL_NAMES,
				note:
					"bundled 是随本包分发的版本，installed 表示 NarraFork 里是否已有同名 skill。" +
					"要更新用 install（会覆盖），要先看内容用 bundledGet。",
			});
		}
		case "bundledGet": {
			const name = str(args, "name");
			const text = readBundledSkill(name);
			if (!text) {
				return fail(
					`读不到内置 skill ${name}。可用：${BUNDLED_SKILL_NAMES.join(" | ")}。` +
						"若全部读不到，说明当前包不含 skills/，请用 npm 正式包安装。",
				);
			}
			return ok({
				name,
				bytes: Buffer.byteLength(text, "utf8"),
				content: text,
				note: "这是含 frontmatter 的完整 SKILL.md。装进 NarraFork 用 install 会自动剥头部。",
			});
		}
		case "install": {
			const name = str(args, "name");
			const nameOk = (BUNDLED_SKILL_NAMES as readonly string[]).includes(name);
			if (!nameOk) {
				return fail(
					`install 只能装内置 skill，可用：${BUNDLED_SKILL_NAMES.join(" | ")}。` +
						"装任意内容是 create/update 的活。",
				);
			}
			const parts = bundledSkillAsNarraforkParts(name, stripFrontmatter, parseFrontmatter);

			// dryRun：只比对不写盘。
			//
			// 覆盖是不可逆的，而 install 会覆盖 NarraFork 里同名 skill 的正文——
			// 如果那份被人手改过，直接覆盖就把它丢了。所以先让人看清差异。
			const dryRun = args.dryRun === true;
			let existing: Awaited<ReturnType<typeof getGlobalSkill>> | null = null;
			try {
				existing = await getGlobalSkill(cfg, parts.name);
			} catch (err) {
				const msg = (err as Error).message ?? "";
				if (!msg.includes("404") && !/not ?found/i.test(msg)) throw err;
				existing = null;
			}

			const diff = describeDiff(
				existing ? { description: existing.description, content: existing.content } : null,
				{ description: parts.description, content: parts.content },
			);

			if (dryRun) {
				return ok({
					dryRun: true,
					name: parts.name,
					...diff,
					...(existing ? { currentLocation: existing.location } : {}),
					nextDescription: parts.description,
					note: "未写入任何内容。确认差异后去掉 dryRun 再执行 install。",
				});
			}

			if (!existing) {
				const skill = await createGlobalSkill(cfg, parts.name, parts.description, parts.content);
				return ok({
					installed: true,
					mode: "created",
					name: skill.name,
					description: parts.description,
					location: skill.location,
					note: "NarraFork 里原本没有这个 skill，已新建。",
				});
			}

			// 内容相同就不写：避免无意义地改动 mtime、触发 skill 缓存失效
			if (!diff.descriptionChanged && !diff.bodyChanged) {
				return ok({
					installed: false,
					mode: "unchanged",
					name: parts.name,
					location: existing.location,
					note: "内容与内置版本一致，未改动。",
				});
			}

			await updateGlobalSkill(cfg, parts.name, parts.description, parts.content);
			return ok({
				installed: true,
				mode: "updated",
				name: parts.name,
				previousDescription: existing.description,
				description: parts.description,
				location: existing.location,
				...diff,
				note: "已用内置版本覆盖 NarraFork 里的同名 skill。",
			});
		}
		case "installClient": {
			const name = str(args, "name");
			const client = str(args, "client");
			const nameOk = (BUNDLED_SKILL_NAMES as readonly string[]).includes(name);
			if (!nameOk) {
				return fail(`installClient 只能装内置 skill，可用：${BUNDLED_SKILL_NAMES.join(" | ")}`);
			}
			if (!Object.hasOwn(CLIENT_SKILL_DIRS, client)) {
				return fail(`未知客户端 ${client}，可用：${Object.keys(CLIENT_SKILL_DIRS).join(" | ")}`);
			}
			const target = join(CLIENT_SKILL_DIRS[client]?.dir ?? "", name, "SKILL.md");
			const bundledText = readBundledSkill(name) ?? "";

			if (args.dryRun === true) {
				let current: string | null = null;
				try {
					if (existsSync(target)) current = readFileSync(target, "utf8");
				} catch {
					current = null;
				}
				return ok({
					dryRun: true,
					name,
					client,
					target,
					willCreate: current === null,
					changed: current === null || current !== bundledText,
					currentBytes: current === null ? 0 : Buffer.byteLength(current, "utf8"),
					nextBytes: Buffer.byteLength(bundledText, "utf8"),
					note: "未写入。这个 action 写的是客户端目录（整份文件），去 dryRun 后执行才落盘。",
				});
			}

			const file = installBundledToClient(name, client);
			return ok({
				installed: true,
				name,
				client,
				file,
				note:
					"已写入客户端 skill 目录（整份 SKILL.md，含 frontmatter）。" +
					"这与 install 不同：install 写的是 NarraFork 自己的 skill 源。",
			});
		}
		default:
			return fail(
				`未知 action: ${action}。可用：list | get | create | update | delete | toggle | import | ` +
					"bundled | bundledGet | install | installClient",
			);
	}
}
