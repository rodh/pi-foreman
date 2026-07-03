import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MAP_EXTENSIONS, MAX_MAP_CHARS, REPO_MAP_CACHE } from "./config.ts";
import { git } from "./git.ts";

// --- repo map: cached file tree + exported signatures --------------------

const SIG_PATTERNS: Record<string, RegExp> = {
	py: /^(?:async\s+)?def\s+\w+\s*\([^)]*\)[^:]*:|^class\s+\w+.*:|^ {4}(?:async\s+)?def\s+\w+\s*\([^)]*\)[^:]*:/,
	ts: /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+\w+|^export\s+\{/,
};

function extractSignatures(filePath: string, ext: string): string[] {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch {
		return [];
	}
	const pattern = ext === ".py" ? SIG_PATTERNS.py : SIG_PATTERNS.ts;
	return content
		.split("\n")
		.filter((l) => pattern.test(l))
		.map((l) => l.trim().replace(/\s*[{:]\s*$/, ""))
		.slice(0, 40);
}

/** Tracked-file tree + exported signatures, cached on a stat hash of the repo. */
export function buildRepoMap(cwd: string): string {
	const files = git("ls-files", cwd).split("\n").filter(Boolean);
	if (!files.length) return "";
	// Cache key: mtime+size of every tracked file (catches unstaged edits).
	const hasher = crypto.createHash("sha1");
	for (const f of files) {
		try {
			const s = fs.statSync(path.join(cwd, f));
			hasher.update(`${f}:${s.mtimeMs}:${s.size};`);
		} catch {}
	}
	const hash = hasher.digest("hex");
	const cachePath = path.join(cwd, REPO_MAP_CACHE);
	try {
		const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
		if (cached.hash === hash) return cached.map;
	} catch {}

	const lines: string[] = [];
	for (const f of files) {
		const ext = path.extname(f);
		lines.push(f);
		if (MAP_EXTENSIONS.includes(ext)) {
			for (const sig of extractSignatures(path.join(cwd, f), ext)) lines.push(`  ${sig}`);
		}
	}
	let map = lines.join("\n");
	if (map.length > MAX_MAP_CHARS) map = `${map.slice(0, MAX_MAP_CHARS)}\n[map truncated]`;
	try {
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath, JSON.stringify({ hash, map }));
	} catch {}
	return map;
}

