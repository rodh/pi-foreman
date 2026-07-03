/**
 * Foreman — a foreman for your coding agents (Pi extension)
 *
 * /foreman toggles a mode where the main agent cannot write code.
 * It plans with the user, maintains PLAN.md, and delegates implementation
 * via dispatch_task to fresh, context-isolated pi subprocesses. Deterministic
 * gates + auto-remediation run after each implementer; complex tasks get a
 * read-only LLM validation pass against the actual git diff.
 *
 * Tune everything in config.ts — including FEATURES, where commenting out
 * a line disables that feature.
 *
 * Install: copy this folder to ~/.pi/agent/extensions/foreman/
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	FEATURES,
	IMPLEMENTER_MODEL,
	IMPLEMENTER_TOOLS,
	MAX_REMEDIATION,
	MAX_RESULT_CHARS,
	FOREMAN_TOOLS,
	PLAN_FILE,
	VALIDATION_THRESHOLD,
	VALIDATOR_MODEL,
	VALIDATOR_TOOLS,
} from "./config.ts";
import { runGates } from "./gates.ts";
import { collectDiff, git } from "./git.ts";
import { buildRepoMap } from "./repomap.ts";
import { runPi } from "./runPi.ts";

// ---------------------------------------------------------------- prompts

const FOREMAN_PROMPT = `
# FOREMAN MODE (active)

You are the foreman. You do not write code. You cannot edit files.

Your job:
1. Work with the user to produce an implementation plan. Save it with update_plan.
   Structure the plan as numbered task blocks. Each block must be small enough
   to complete in one focused session with limited context.
2. Dispatch ONE task at a time with dispatch_task. Wait for the result before
   dispatching the next.
3. Each task prompt must be fully self-contained: what to build, which files to
   touch, relevant interfaces/signatures, and acceptance criteria. The implementer
   sees NOTHING except your prompt — no plan, no conversation history.
4. Score complexity honestly (1=trivial edit, 5=multi-file logic change).
   Include the relevant plan excerpt for any task scoring 3+.
5. Review each result. If validation fails or the summary shows deviation,
   dispatch a focused remediation task. Do not re-dispatch the whole task.
6. Update PLAN.md task status via update_plan as you go. PLAN.md is the ONLY
   state that survives session restarts — record all decisions, constraints,
   and scope changes in it, not just checkmarks.${
	FEATURES.testFirst
		? `
7. TEST-FIRST: for behavioral tasks of complexity 3+, split into two dispatches:
   first a test-writing task with expect="tests_fail" (prompt: write tests from
   the acceptance criteria; they MUST fail since the feature doesn't exist),
   then the implementation task with expect="gates_pass" whose prompt names the
   test file and forbids modifying it. Skip test-first for UI appearance work,
   trivial edits, and refactors with existing coverage.`
		: ""
}

Never attempt to edit files yourself. Never batch multiple tasks into one dispatch.
`.trim();

const IMPLEMENTER_PROMPT = `
You are a focused implementation agent. Complete exactly the task given — do not
expand scope, refactor unrelated code, or add features not requested.

When finished, end your final message with a JSON block:
\`\`\`json
{"files_changed": ["..."], "decisions": ["..."], "deviations": ["..."], "status": "complete|blocked"}
\`\`\`
"deviations" lists anything you did differently from the task instructions, and why.
If blocked, say exactly what's missing.
`.trim();

const VALIDATOR_PROMPT = `
You are a validation agent. You will receive a task specification, a plan excerpt,
the implementer's summary, and the actual git diff. Judge the DIFF, not the summary.

Check: does the diff accomplish the task? Does it follow the plan? Any scope creep,
missed requirements, or obvious defects? You may read files for surrounding context.

Respond with ONLY a JSON block:
\`\`\`json
{"verdict": "pass|fail", "issues": ["..."], "notes": "one sentence"}
\`\`\`
`.trim();

// ---------------------------------------------------------------- helpers

function extractJson(text: string): any | null {
	const fenced = text.match(/```json\s*([\s\S]*?)```/g);
	const candidate = fenced ? fenced[fenced.length - 1].replace(/```json|```/g, "") : null;
	for (const c of [candidate, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
		if (!c) continue;
		try {
			return JSON.parse(c);
		} catch {}
	}
	return null;
}

function planPath(): string {
	return path.join(process.cwd(), PLAN_FILE);
}

// ---------------------------------------------------------------- extension

export default function (pi: ExtensionAPI) {
	const state = { enabled: false, savedTools: [] as string[] };

	// --- tools --------------------------------------------------------------

	pi.registerTool({
		name: "update_plan",
		label: "Update Plan",
		description: `Write the implementation plan to ${PLAN_FILE}. Overwrites the whole file. Use numbered task blocks with status markers ([ ] pending, [x] done, [!] failed).`,
		parameters: Type.Object({
			content: Type.String({ description: "Full markdown content of the plan" }),
		}),
		async execute(_id, params) {
			fs.writeFileSync(planPath(), params.content);
			const lines = params.content.split("\n").length;
			return { content: [{ type: "text", text: `Plan saved to ${PLAN_FILE} (${lines} lines).` }], details: {} };
		},
	});

	pi.registerTool({
		name: "dispatch_task",
		label: "Dispatch Task",
		description:
			"Delegate ONE implementation task to a fresh coding agent with an isolated context. The agent sees only your task_prompt. Complexity 1-5; tasks scoring 3+ are automatically reviewed by a validation agent against the git diff.",
		promptGuidelines: [
			"Use dispatch_task for all code changes; never edit files directly in foreman mode.",
			"dispatch_task prompts must be self-contained: files, interfaces, acceptance criteria.",
		],
		parameters: Type.Object({
			task_id: Type.String({ description: "Task identifier from the plan, e.g. '3'" }),
			task_prompt: Type.String({
				description: "Complete, self-contained instructions for the implementer",
			}),
			complexity: Type.Integer({
				minimum: 1,
				maximum: 5,
				description: "1=trivial edit, 2=single-file change, 3=multi-file or logic change, 4=cross-cutting, 5=architectural",
			}),
			plan_excerpt: Type.Optional(
				Type.String({ description: "Relevant plan section for the validator. Required when complexity >= 3." }),
			),
			expect: Type.Optional(
				StringEnum(["gates_pass", "tests_fail"], {
					description:
						"gates_pass (default): all gates must pass. tests_fail: for test-writing dispatches — test gates must fail (red tests), other gates must pass.",
				}),
			),
		}),
		async execute(_id, params, ...rest) {
			// Defensive: arg order after params varies across Pi versions.
			const emit = (rest.find((a) => typeof a === "function") as ((u: any) => void) | undefined) ?? (() => {});
			const signal = rest.find((a) => a instanceof AbortSignal) as AbortSignal | undefined;
			const cwd = process.cwd();
			const preUntracked = new Set(git("ls-files --others --exclude-standard", cwd).split("\n").filter(Boolean));

			emit({ content: [{ type: "text", text: `[task ${params.task_id}] implementer running...` }], details: {} });

			const repoMap = FEATURES.repoMap ? buildRepoMap(cwd) : "";
			const implPrompt = repoMap
				? `${params.task_prompt}\n\n## Repo map (tracked files + exported signatures — for orientation; read files for detail)\n${repoMap}`
				: params.task_prompt;

			const impl = await runPi(implPrompt, {
				tools: IMPLEMENTER_TOOLS,
				systemPrompt: IMPLEMENTER_PROMPT,
				model: IMPLEMENTER_MODEL || undefined,
				cwd,
				signal,
				onUpdate: (t, turns) =>
					emit({
						content: [{ type: "text", text: `[task ${params.task_id} · turn ${turns}] ${t.slice(-500)}` }],
						details: {},
					}),
			});

			const summary = extractJson(impl.text);
			const summaryText = summary
				? JSON.stringify(summary, null, 2)
				: impl.text.slice(-MAX_RESULT_CHARS) || "(implementer produced no output)";

			// --- deterministic gates + auto-remediation loop ---
			const expectTestsFail = !!FEATURES.testFirst && params.expect === "tests_fail";
			let gates = FEATURES.gates
				? runGates(cwd, expectTestsFail)
				: { ran: false, passed: true, report: "(gates disabled in config)" };
			let remediations = 0;
			while (gates.ran && !gates.passed && remediations < MAX_REMEDIATION) {
				remediations++;
				emit({
					content: [{ type: "text", text: `[task ${params.task_id}] gates failed — remediation ${remediations}/${MAX_REMEDIATION}` }],
					details: {},
				});
				const fixInstruction = expectTestsFail
					? "Fix ONLY these issues. If tests passed when they should fail: your tests are vacuous — rewrite them to assert the specified behavior, which is NOT implemented yet. Do not implement the feature."
					: "Fix ONLY these failures. Do not expand scope.";
				await runPi(
					`Automated checks failed after your changes for this task:\n\n## Original task\n${params.task_prompt}\n\n## Gate failures\n${gates.report}\n\n${fixInstruction}`,
					{
						tools: IMPLEMENTER_TOOLS,
						systemPrompt: IMPLEMENTER_PROMPT,
						model: IMPLEMENTER_MODEL || undefined,
						cwd,
						signal,
					},
				);
				gates = runGates(cwd, expectTestsFail);
			}
			const gatesBlock = gates.ran
				? `\nGates: ${gates.passed ? "PASS" : "FAIL (after " + remediations + " remediation attempts)"}${remediations ? ` — ${remediations} auto-fix round(s)` : ""}\n${gates.passed ? "" : gates.report}`
				: `\nGates: ${gates.report}`;

			const { full: diff, stat } = collectDiff(cwd, preUntracked);

			let verdictBlock = "";
			let verdict: any = null;
			if (FEATURES.validator && gates.passed && params.complexity >= VALIDATION_THRESHOLD) {
				emit({ content: [{ type: "text", text: `[task ${params.task_id}] validating...` }], details: {} });
				const val = await runPi(
					[
						`## Task specification\n${params.task_prompt}`,
						`## Plan excerpt\n${params.plan_excerpt || "(none provided)"}`,
						`## Implementer summary\n${summaryText}`,
						`## Git diff\n\`\`\`diff\n${diff}\n\`\`\``,
					].join("\n\n"),
					{
						tools: VALIDATOR_TOOLS,
						systemPrompt: VALIDATOR_PROMPT,
						model: VALIDATOR_MODEL || undefined,
						cwd,
						signal,
					},
				);
				verdict = extractJson(val.text);
				verdictBlock = verdict
					? `\n\nVALIDATION: ${verdict.verdict?.toUpperCase()}\n${(verdict.issues || []).map((i: string) => `- ${i}`).join("\n")}\n${verdict.notes || ""}`
					: `\n\nVALIDATION: UNPARSEABLE (treat as fail)\n${val.text.slice(-800)}`;
			}

			const failed =
				impl.exitCode !== 0 || !!impl.aborted || summary?.status === "blocked" || verdict?.verdict === "fail" || (gates.ran && !gates.passed);
			const text = [
				`Task ${params.task_id}: ${failed ? "NEEDS ATTENTION" : "complete"}${impl.aborted ? ` — ABORTED: ${impl.aborted}` : ""} (implementer: ${impl.turns} turns, ${impl.contextTokens} ctx tokens)`,
				`\nImplementer summary:\n${summaryText}`,
				gatesBlock,
				`\nDiff stat:\n${stat}`,
				verdictBlock,
				impl.stderr ? `\nstderr: ${impl.stderr.slice(-500)}` : "",
			].join("\n");

			return {
				content: [{ type: "text", text }],
				details: { taskId: params.task_id, complexity: params.complexity, gates: gates.ran ? gates.passed : null, remediations, validated: !!verdict, verdict },
			};
		},
	});

	// --- mode toggle ----------------------------------------------------------

	pi.registerCommand("foreman", {
		description: "Toggle foreman mode (plan + dispatch, no direct coding)",
		handler: async (_args, ctx) => {
			state.enabled = !state.enabled;
			if (state.enabled) {
				state.savedTools = pi.getActiveTools();
				pi.setActiveTools(FOREMAN_TOOLS);
				ctx.ui.notify(`Foreman mode ON — tools: ${FOREMAN_TOOLS.join(", ")}`, "info");
			} else {
				pi.setActiveTools(state.savedTools);
				ctx.ui.notify("Foreman mode OFF — full toolset restored", "info");
			}
		},
	});

	// --- per-turn plan anchoring ----------------------------------------------

	pi.on("before_agent_start", async (event) => {
		if (!state.enabled) return;
		let plan = "";
		try {
			plan = fs.readFileSync(planPath(), "utf8");
		} catch {}
		return {
			systemPrompt:
				event.systemPrompt +
				"\n\n" +
				FOREMAN_PROMPT +
				(plan ? `\n\n# CURRENT PLAN (${PLAN_FILE})\n${plan}` : `\n\n(No ${PLAN_FILE} yet — create one with update_plan before dispatching.)`),
		};
	});
}
