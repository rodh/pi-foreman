import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { GATES_FILE, GATE_TIMEOUT_MS, MAX_GATE_OUTPUT } from "./config.ts";

export interface GateResult {
	ran: boolean;
	passed: boolean;
	report: string; // human/LLM-readable per-gate output
}

/**
 * Runs deterministic checks defined in .pi/gates.json:
 *   [{ "name": "typecheck", "cmd": "npx tsc --noEmit" },
 *    { "name": "tests", "cmd": "pytest -x -q", "role": "test" }, ...]
 * Gates run in order; all run even if one fails (full picture for remediation).
 * When expectTestsFail is true, gates with role "test" must FAIL (red-test
 * confirmation for test-first dispatches); all other gates must still pass.
 */
export function runGates(cwd: string, expectTestsFail = false): GateResult {
	const gatesPath = path.join(cwd, GATES_FILE);
	if (!fs.existsSync(gatesPath)) return { ran: false, passed: true, report: `(no ${GATES_FILE} — gates skipped)` };
	let gates: Array<{ name: string; cmd: string; role?: string }>;
	try {
		gates = JSON.parse(fs.readFileSync(gatesPath, "utf8"));
	} catch (e) {
		return { ran: false, passed: true, report: `(${GATES_FILE} unparseable — gates skipped: ${e})` };
	}
	let passed = true;
	const lines: string[] = [];
	for (const gate of gates) {
		const invert = expectTestsFail && gate.role === "test";
		let cmdFailed = false;
		let out = "";
		try {
			execSync(gate.cmd, { cwd, encoding: "utf8", timeout: GATE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
		} catch (e: any) {
			cmdFailed = true;
			out = `${e.stdout || ""}\n${e.stderr || ""}`.trim().slice(0, MAX_GATE_OUTPUT);
		}
		const gatePassed = invert ? cmdFailed : !cmdFailed;
		if (gatePassed) {
			lines.push(invert ? `✓ ${gate.name} (red tests confirmed)` : `✓ ${gate.name}`);
		} else {
			passed = false;
			lines.push(
				invert
					? `✗ ${gate.name} — tests PASSED but were expected to fail. They assert nothing unimplemented (vacuous tests).`
					: `✗ ${gate.name} (${gate.cmd})\n${out}`,
			);
		}
	}
	return { ran: true, passed, report: lines.join("\n") };
}

