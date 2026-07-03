import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_IMPL_TOKENS, MAX_IMPL_TURNS } from "./config.ts";

export interface PiRunResult {
	text: string;
	exitCode: number;
	stderr: string;
	turns: number;
	contextTokens: number;
	aborted: string | null; // reason, if budget-killed
}

export function runPi(
	prompt: string,
	opts: {
		tools: string;
		systemPrompt: string;
		model?: string;
		cwd: string;
		signal?: AbortSignal;
		onUpdate?: (text: string, turns: number) => void;
	},
): Promise<PiRunResult> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-"));
	const promptPath = path.join(tmpDir, "system.md");
	fs.writeFileSync(promptPath, opts.systemPrompt);

	const args = ["--mode", "json", "-p", "--no-session", "--tools", opts.tools, "--append-system-prompt", promptPath];
	if (opts.model) args.push("--model", opts.model);
	args.push(prompt);

	const result: PiRunResult = { text: "", exitCode: 0, stderr: "", turns: 0, contextTokens: 0, aborted: null };

	return new Promise((resolve) => {
		const proc = spawn("pi", args, { cwd: opts.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
		let buffer = "";

		const budgetKill = (reason: string) => {
			if (result.aborted) return;
			result.aborted = reason;
			proc.kill("SIGTERM");
			setTimeout(() => {
				if (!proc.killed) proc.kill("SIGKILL");
			}, 5000);
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type === "message_end" && event.message?.role === "assistant") {
				result.turns++;
				const usage = event.message.usage;
				if (usage?.totalTokens) result.contextTokens = usage.totalTokens;
				const textParts = (event.message.content || [])
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text);
				if (textParts.length) {
					result.text = textParts.join("\n"); // keep last assistant message
					opts.onUpdate?.(result.text, result.turns);
				}
				if (result.turns > MAX_IMPL_TURNS) {
					budgetKill(`turn budget exceeded (>${MAX_IMPL_TURNS} turns)`);
				} else if (result.contextTokens > MAX_IMPL_TOKENS) {
					budgetKill(`context budget exceeded (>${MAX_IMPL_TOKENS} tokens)`);
				}
			}
		};

		proc.stdout.on("data", (d) => {
			buffer += d.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) processLine(line);
		});
		proc.stderr.on("data", (d) => {
			result.stderr += d.toString();
		});
		proc.on("close", (code) => {
			if (buffer.trim()) processLine(buffer);
			result.exitCode = code ?? 0;
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {}
			resolve(result);
		});
		proc.on("error", (err) => {
			result.exitCode = 1;
			result.stderr += String(err);
			resolve(result);
		});

		if (opts.signal) {
			const kill = () => {
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!proc.killed) proc.kill("SIGKILL");
				}, 5000);
			};
			if (opts.signal.aborted) kill();
			else opts.signal.addEventListener("abort", kill, { once: true });
		}
	});
}

