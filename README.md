# Foreman

*A foreman for your coding agents — it directs the crew and inspects the work, but never picks up a tool itself.*

A [Pi](https://github.com/badlogic/pi-mono) extension that restructures multi-step coding work for small local models. The main agent can't write code — it plans with you and dispatches tasks to fresh, context-isolated subprocesses. Deterministic gates check every result; complex tasks get a read-only LLM validation pass against the actual git diff.

Built against Qwen3.6 (27B foreman, 35B implementing/validating) via oMLX on Apple Silicon, but nothing here is model- or platform-specific.

## Why

Small models handle focused tasks well and long sessions badly. Context accumulates, plans drift, scope creeps, and self-reports stop matching reality. This keeps every agent's context small and verifies work against ground truth instead of trusting the model.

## How it works

```
You ⇄ FOREMAN        (interactive, read-only + planning tools)
        │ dispatch_task — one at a time
        ▼
    IMPLEMENTER       (fresh subprocess, full tools, sees ONE prompt)
        ▼
    GATES             (shell checks + auto-fix loop, max 2 rounds)
        ▼
    VALIDATOR         (fresh subprocess, read-only, judges git diff)
        ▼
    Summary → foreman → next task
```

The foreman's role is enforced by toolset, not prompt: in foreman mode its only tools are `read`, `update_plan`, and `dispatch_task`. The plan lives in `PLAN.md` and is re-injected every turn, so it survives compaction and session restarts — resume anytime with `/foreman` + "continue the plan."

## Install

```bash
mkdir -p ~/.pi/agent/extensions/foreman
cp *.ts ~/.pi/agent/extensions/foreman/
```

`/reload` in a running Pi session, or restart Pi. Project must be a git repo (validation diffs against HEAD).

## Usage

1. `cd` into your project, start `pi`, run `/foreman`
2. Describe the work; agree on a plan
3. Watch dispatches run — gates and validation fire automatically
4. `/foreman` again to return to normal mode

Commit before starting, and after each completed task — diffs are judged against HEAD, and clean baselines make `git checkout .` your undo button.

## Configuration

Everything tunable is in `config.ts`:

- `FEATURES` — comment out a line to disable that subsystem (gates, repo map, validator, test-first)
- `IMPLEMENTER_MODEL` / `VALIDATOR_MODEL` — any model id from your Pi `models.json`; `""` inherits your default. The foreman runs whatever the session runs.
- `VALIDATION_THRESHOLD`, budgets, and size caps

## Gates

Create `.pi/gates.json` in each project — a list of shell commands run from the repo root after every dispatch:

```json
[
  { "name": "js-syntax", "cmd": "find . -name '*.js' -not -path './node_modules/*' -exec node --check {} +" },
  { "name": "html", "cmd": "tidy -qe index.html; test $? -lt 2" },
  { "name": "tests", "cmd": "npm test", "role": "test" }
]
```

Every command must work when you run it manually from the repo root — test each one before trusting it. Gates tagged `"role": "test"` invert during test-first dispatches (red tests must fail). No gates file = gates skipped.

`gates.example.json` is a template, not a working config: fix the paths and remove entries for tools your project doesn't have.

## Compatibility

Built against Pi as of July 2026. If the extension API has drifted, paste the error into Pi and have it fix its own extension.

MIT
