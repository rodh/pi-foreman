/**
 * Foreman config — the only file you should need to touch.
 *
 * FEATURES: comment a line out to disable that feature.
 * A missing key = off. No other edits required.
 */

export const FEATURES: { gates?: boolean; repoMap?: boolean; validator?: boolean; testFirst?: boolean } = {
	gates: true, // deterministic checks (.pi/gates.json) + auto-remediation
	repoMap: true, // inject file tree + signatures into implementer prompts
	validator: true, // LLM validation pass for complexity >= VALIDATION_THRESHOLD
	testFirst: true, // expect="tests_fail" red-test dispatches + foreman guidance
};

// --- models ---------------------------------------------------------------
export const IMPLEMENTER_MODEL = ""; // "" = inherit pi's default; or any model id from your models.json
export const VALIDATOR_MODEL = ""; // "" = inherit; a smaller model works here

// --- thresholds & limits ----------------------------------------------------
export const VALIDATION_THRESHOLD = 3; // complexity >= this triggers validator
export const MAX_REMEDIATION = 2; // auto-fix attempts on gate failure before escalating
export const GATE_TIMEOUT_MS = 120_000;
export const MAX_DIFF_CHARS = 40_000; // cap on diff fed to validator
export const MAX_RESULT_CHARS = 4_000; // cap on summary returned to foreman
export const MAX_GATE_OUTPUT = 6_000; // cap on gate output fed to remediation prompt
export const MAX_MAP_CHARS = 12_000; // ~3k tokens of repo map per dispatch

// --- toolsets ---------------------------------------------------------------
export const IMPLEMENTER_TOOLS = "read,bash,edit,write";
export const VALIDATOR_TOOLS = "read"; // read-only on purpose
export const FOREMAN_TOOLS = ["read", "update_plan", "dispatch_task"];

// --- files ------------------------------------------------------------------
export const PLAN_FILE = "PLAN.md";
export const GATES_FILE = ".pi/gates.json"; // missing = gates skipped
export const REPO_MAP_CACHE = ".pi/repomap.cache.json"; // add to .gitignore
export const MAP_EXTENSIONS = [".py", ".ts", ".tsx", ".js", ".jsx"];

// --- dispatch budgets ---------------------------------------------------------
export const MAX_IMPL_TURNS = 30; // kill a dispatch subprocess beyond this many turns
export const MAX_IMPL_TOKENS = 40_000; // or beyond this context size
