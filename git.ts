import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_DIFF_CHARS } from "./config.ts";

export function git(cmd: string, cwd: string): string {
	try {
		return execSync(`git ${cmd}`, { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
	} catch {
		return "";
	}
}

/** Diff of everything that changed, including new untracked files. */
export function collectDiff(cwd: string, preUntracked: Set<string>): { full: string; stat: string } {
	let full = git("diff HEAD", cwd);
	let stat = git("diff HEAD --stat", cwd);

	// Flag pathological growth (repetition-loop signature: huge one-sided insertions).
	const warnings: string[] = [];
	for (const line of git("diff HEAD --numstat", cwd).split("\n")) {
		const [added, deleted, file] = line.split("\t");
		const a = parseInt(added, 10);
		const d = parseInt(deleted, 10);
		if (!Number.isNaN(a) && a > 500 && a > 10 * Math.max(d, 1)) {
			warnings.push(`⚠ ${file}: +${a}/-${d} — suspicious one-sided growth, inspect for duplicated content`);
		}
	}
	if (warnings.length) stat += `\n${warnings.join("\n")}`;
	const untrackedNow = git("ls-files --others --exclude-standard", cwd).split("\n").filter(Boolean);
	for (const f of untrackedNow) {
		if (preUntracked.has(f)) continue;
		try {
			const content = fs.readFileSync(path.join(cwd, f), "utf8");
			full += `\n--- /dev/null\n+++ b/${f} (new file)\n${content
				.split("\n")
				.map((l) => `+${l}`)
				.join("\n")}\n`;
			stat += `\n ${f} (new file)`;
		} catch {}
	}
	if (full.length > MAX_DIFF_CHARS) full = `${full.slice(0, MAX_DIFF_CHARS)}\n[diff truncated]`;
	return { full, stat: stat.trim() || "(no changes detected)" };
}

