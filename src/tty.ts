import { createInterface } from "node:readline";

/**
 * 终端交互输入工具。
 *
 * 密码必须走隐藏输入：命令行参数会进入 shell history 和 `ps`，
 * 明文密码落在那两处等于泄漏。这里用 raw mode 自己回显星号，
 * 因为 Node 没有内置的密码读取。
 */

const isTTY = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** 普通行输入（可见回显）。非 TTY 时退化为读一行，便于管道与测试。 */
export async function readLine(prompt: string, defaultValue = ""): Promise<string> {
	if (!isTTY()) {
		const rl = createInterface({ input: process.stdin });
		const answer = await new Promise<string>((resolve) => {
			rl.once("line", (line) => resolve(line));
			rl.once("close", () => resolve(""));
		});
		rl.close();
		const trimmed = answer.trim();
		return trimmed || defaultValue;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await new Promise<string>((resolve) => {
		rl.question(prompt, (value) => resolve(value));
	});
	rl.close();
	const trimmed = answer.trim();
	return trimmed || defaultValue;
}

/**
 * 隐藏输入。
 *
 * 关闭 readline 的回显后逐字符读原始输入：可退格、Ctrl+C 取消、回车结束。
 * 非 TTY（CI、管道）无法隐藏，只能按普通行读——此时会在调用处提示用户。
 */
export async function readHidden(prompt: string): Promise<string> {
	if (!isTTY()) {
		return readLine(prompt);
	}
	const stdin = process.stdin;
	const stdout = process.stdout;
	stdout.write(prompt);

	return await new Promise<string>((resolve, reject) => {
		let value = "";
		const wasRaw = stdin.isRaw;

		const cleanup = (): void => {
			stdin.removeListener("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			if (wasRaw) stdin.setRawMode(true);
		};

		const onData = (chunk: Buffer): void => {
			const text = chunk.toString("utf8");
			for (const char of text) {
				switch (char) {
					case "\r":
					case "\n":
						cleanup();
						stdout.write("\n");
						resolve(value);
						return;
					case "\u0003": // Ctrl+C
						cleanup();
						stdout.write("\n");
						reject(new Error("已取消"));
						return;
					case "\u007f": // Backspace
					case "\b":
						if (value.length > 0) {
							value = value.slice(0, -1);
							// 用「退格 + 空格 + 退格」擦掉一个字符
							stdout.write("\b \b");
						}
						continue;
					default:
						// 忽略不可打印控制字符
						if (char < " ") continue;
						value += char;
						stdout.write("*");
				}
			}
		};

		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
	});
}

/** 是/否确认。 */
export async function confirm(prompt: string, defaultValue = false): Promise<boolean> {
	const suffix = defaultValue ? "[Y/n]" : "[y/N]";
	const answer = (await readLine(`${prompt} ${suffix} `)).toLowerCase();
	if (!answer) return defaultValue;
	return answer === "y" || answer === "yes" || answer === "是";
}
