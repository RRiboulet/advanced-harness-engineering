---
id: "wave2-07"
status: done
blocked-by: []
---

# wave2-07: Record the offline first-request context baseline

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R6
**Blocked by:** None
**Status:** done
**Conflict group:** offline context measurement and timing (serialize with wave2-08/15)

## Scope
Measure token-free total injected first-request context (system prompt, tool definitions, skills listing, instruction/context delta) against vanilla and the `1a88337` baseline using the preserved localhost stub protocol and clean fixture. Record revision, command, versions, host load, deterministic sizes/hashes, tools/skills inventory, and limitations, disclosing the `chars/4` heuristic limitation. Independent offline work with no live data.

## Exclusions
No live model/network/token spend/credentials/real profiles; no deleting/hiding capabilities, rules, skills, or tools; no stable-prefix rewrite or competing context store; no savings claim without before/after measurement; no `chars/4` as tokenizer/live cost; no directional 20% target as a commitment.

## Acceptance criteria
- [x] Baseline record includes the `1a88337` comparison, vanilla delta, system/tools/skills/context breakdown, versions, host load, deterministic hashes, and limitations; repeated runs confirm stable sizes/hashes.
- [x] Tools/skills inventory and first-request inspection are recorded without altering production defaults or claiming live efficiency.

## Failure conditions
- Live call/credentials, capability removed to shrink size, stable prefix rewritten for temporary state, competing context owner, unmeasured savings, `chars/4` claimed as live cost, or a threshold promoted to commitment.

## Validation
```sh
node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 --work-dir /tmp/w2-context-<rev> --out /tmp/w2-context-<rev>.json
```
Manual: compare deterministic sizes/hashes across runs; inventory tools/skills and inspect the first-request body; check no live provider call or credential use.

## Evidence

### Revision, command, and protocol

- Evidence recorded from the prior token-free offline run at revision `b50c9dab25a5c2facccbf56455c29d8e645c15fd` on local branch `feature/wave2-adaptive`, comparing `--ref 1a88337` (`1a883374ba53e8fc19d52aaef479f964a5a47747`). No production defaults, capabilities, rules, skills, or tools were changed.
- Command: `node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 --work-dir /tmp/w2-context-b50c9da --out /tmp/w2-context-b50c9da.json` -> exit `0`, `failures: []`; artifact `/tmp/w2-context-b50c9da.json` (`schema: pi-bench-offline-paired/1`). Recording only the prior result; no new benchmark or live call was made for this evidence edit.
- Versions: `pi 1.12.0`, `node v24.22.2`, `git version 2.43.0`, `Linux 7.0.0-1016-oracle arm64`, 2 vCPUs. Host load metadata before: `0.63 0.39 0.39 1/553 2631168`; after: `1.23 0.52 0.43 2/551 2631409`. Run load ranges: vanilla `0.63 0.39 0.39` before/after each run; harness run 1 before `0.63 0.39 0.39` / after `1.23 0.52 0.43`, run 2 `1.23 0.52 0.43` before/after.
- Token-free localhost-stub protocol: `127.0.0.1:33553/v1`, `openai-completions`, dummy literal key `offline-placeholder` (not a credential), isolated per arm/run `agent-dir`/`session-dir`/`HOME`/XDG directories, `PI_OFFLINE=1`, fixed prompt `Reply with only OK.` (19 chars, SHA-256 `97c0832775f8ea3aa1b557c6ae5aff5502772df664ff3ee1d73fc975d3b8c040`). Opts: `--mode json --offline --approve --no-session --thinking off`; vanilla adds `--no-extensions --no-skills --no-mcp`; harness adds none. No live provider/network/credential use.
- Clean fixture: `git archive 1a883374ba53e8fc19d52aaef479f964a5a47747 | tar -x` into `/tmp/w2-context-b50c9da/fixture`; 767 files, archive 10,629,120 B / SHA-256 `2a149588791285ae177adfc96151ff6d5ede112608a48634e193cf05888f1c5c`; exported and verified tree SHA-256 `d96413b0ad11027e5b546b542633bd4c23b05dd9ed19e1ca4aeb7f5cbbaacee5`; `fixtureClean: true` for metadata and all four runs.

### Deterministic first-request sizes and hashes

| Metric | Vanilla | Harness (`1a88337` + current extensions) | Delta |
|---|---:|---:|---:|
| Request body bytes | 13,069 | 28,659 | +15,590 (2.19x) |
| Request body JSON chars | 13,061 | 28,641 | +15,580 (2.19x) |
| `chars/4` heuristic (`ceil(chars/4)`) | 3,266 | 7,161 | +3,895 (2.19x) |
| System prompt chars / bytes | 9,826 / 9,834 | 15,890 / 15,898 | +6,064 (1.62x) |
| Tool definitions count | 4 | 9 | +5 (2.25x) |
| Tool definitions JSON chars / bytes | 2,841 / 2,841 | 9,197 / 9,199 | +6,356 (3.24x) |
| Injected context-delta messages / chars | 0 / 0 | 1 / 2,940 | +1 / +2,940 |
| User messages text chars (prompt itself) | 19 (19) | 2,959 (19) | +2,940 |
| System-section `chars/4` breakdown | 3,173 | 7,013 | +3,840 (2.21x) |

- Vanilla deterministic hashes: request body SHA-256 `a6e91cddb367436f61e01c66ca419efb856d9ec3bc9c19f9842396d9f05d81d3` (identical in both runs); system prompt `ac6b08b447679cf7e07cbe3afbc54dc83bda02e5834b72f0463f347e104cf3df`; tools JSON `98d02b1aa0893b1bcf902471a8652b6064923217c40272cee3f3f41f6aa79482`; prompt message `97c0832775f8ea3aa1b557c6ae5aff5502772df664ff3ee1d73fc975d3b8c040`.
- Harness deterministic hashes: system prompt `9ee13c40ae77d1fc1b33ca94454f4fd6c130b3f617f733724623b0ffa5a72169`; tools JSON `e3dfbe8f3dca562fb5be61bb78cd88dce67e84d57f9b484173e03a88ca2bbb79`; prompt message `97c0832775f8ea3aa1b557c6ae5aff5502772df664ff3ee1d73fc975d3b8c040`. Request body SHA-256 varies by design across runs (`9663f60670335cd46c292da187cb3aa3552fb2669b73bd7bc6011c994064e081` run 1, `e07d8d92954a9ea645dd9aa9d9368619aa46e8fafdab5aa88cb94dd92d88bca6` run 2) because the harness injects a fresh `<context-delta delta-id="ctxdl_…">`; size and all deterministic fields match. Context-delta message SHA-256: run 1 `baee5af91021cdd72ea6ee3e2253a263ab6c4764dd87af516df3aceb9bd4d4ae`, run 2 `853965a310a1fa55d8ed99413f01c0c87ea801b6e4df8c1b3cf377f6c95501b5`.
- Repeat stability (`repeatStability`): both arms `stable: true`, `runs: 2`, `mismatches: []` across `requestBodyBytes`, `requestBodyJsonChars`, `systemPromptChars`, `systemPromptBytes`, `systemPromptSha256`, `toolsCount`, `toolsJsonBytes`, `toolsJsonSha256`, `injectedContextDeltaChars`, and `promptMessagesSha256`. The repeat invocation matched all deterministic sizes/hashes.

### System/tools/skills/context breakdown and inventory

- Vanilla system sections: `tools` 274, `rules` 589, `docs` 1,212, `project_context` 7,464, `model` 105, `cwd` 44 chars. Tools (4): `read`, `bash`, `edit`, `write`; request has 2 messages (system + prompt).
- Harness system sections: `tools` 541, `rules` 892, `docs` 1,212, `project_context` 7,464, `skills` 5,075, `model` 105, `cwd` 44, `codemode` 415 chars. Tools (9): `read`, `bash`, `edit`, `write`, `codemode`, `subagent`, `todo`, `web_search`, `web_fetch`; request has 3 messages (system + one `<context-delta>` user message + prompt).
- First-request inspection: harness tools inventory is 9 tools and the system prompt includes the 5,075-char skills listing with 16 model-invoked skills listed; no strategy-document bodies are injected. Capabilities/rules/skills/tools were not removed or hidden.
- Context delta: harness injects one bounded `<context-delta>` message of 2,940 chars / 2,948 B (`kind="mode"` preview); vanilla injects none. Root project context (`AGENTS.md`, 7,292 B) is included verbatim in both system prompts.

### Limitations

- `chars/4` estimates are `ceil(chars/4)` heuristics, not tokenizer counts, live model usage, or monetary cost; the 20% direction is not a commitment.
- The localhost `openai-completions` request shape may differ from real providers; model/provider strings, `cwd`, and fixture path length are baked into request bytes.
- Only the initial request is measured: no tool-result turns, task acceptance, wall time, or cost per change. Timing (`launchToFirstRequestMs` vanilla 505.5/478.7 ms, harness 8,996.9/1,040.9 ms; `totalWallMs` vanilla 565.5/533.9 ms, harness 9,190.7/1,134.2 ms) is wall-clock under recorded host load and is not a fixed overhead guarantee; only request sizes and hashes are deterministic comparisons.
- Harness arm uses isolated default config: no host packages/settings, no MCP/Jira credentials, no orchestration config, and `rtk` is disabled (`[rtk] rtk binary not found in PATH — extension disabled` on stderr in both harness runs).
- This is a fixed-prompt baseline observation only; representative task acceptance and live model runs remain pending wave1-09 explicit live-spend authorization. No efficiency or acceptance claim is made from this artifact, and `BENCH-01` remains open/blocked without authorization.
