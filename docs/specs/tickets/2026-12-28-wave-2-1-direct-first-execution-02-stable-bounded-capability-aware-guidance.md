---
id: "wave21-02"
status: done
blocked-by: []
---

# wave21-02: Bound on-demand guidance with a stable prefix and capability awareness

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R2
**Blocked by:** None
**Status:** done
**Conflict group:** shared context/skill/delegation prompt files and tests (serialize conflicting edits with wave21-01; independent requirements)

## Scope
Build on [wave2-08](2026-12-28-wave-2-adaptive-execution-08-compact-cacheable-context.md) and [wave2-09](2026-12-28-wave-2-adaptive-execution-09-safe-skill-discovery-and-locks.md) without rewriting their historical evidence. Keep the static cacheable prefix byte-identical per config across turns, including with temporary state, and move optional delegation detail to bounded on-demand output. Preserve all required checks and role/tool/skill reachability. Make skill and delegation guidance capability-aware: do not advise parent reads of locked user-only skills (point to explicit `/skill:<name>` fallback instead), and do not advise read-only workers to run shell/test commands denied by their capabilities. Minimize duplicated discovery/report turns without suppressing necessary reproduction, test, review, or security verification. Exercise late appended sections and bounded output paths through existing context-delta interfaces rather than a parallel store.

## Exclusions
No rewriting the stable prefix for temporary state; no unbounded on-demand detail; no hiding or deleting required checks, roles, tools, skills, or gates; no guidance recommending denied actions; no weakening locks, worker restrictions, or capability checks; no removing verification to reduce turns; no competing context store or schema break; no live spend or default promotion.

## Acceptance criteria
- [x] Rendered static prefix hashes are byte-identical per config across turns, optional delegation detail is bounded and produced on demand, and required checks/role/tool/skill reachability remains intact and observable.
- [x] Capability-aware guidance no longer recommends parent reads of locked user-only skills (explicit `/skill:<name>` fallback retained) or denied read-only worker shell/test actions; duplicate discovery/report turns are reduced without suppressing reproduction, test, review, or security verification.

## Failure conditions
- Temporary state rewrites the stable prefix, or late appended sections are unstable.
- On-demand detail is unbounded, or a required capability, check, role, tool, skill, or gate is hidden or deleted.
- Guidance recommends denied actions, locks/worker restrictions are weakened, or verification is removed to reduce turns.
- Live spend or default promotion occurs.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts
```
Manual: compare rendered prefix hashes across turns and configs; inspect skill/capability guidance against the actual tool/skill capability matrix; verify locked-skill paths remain denied while `/skill:<name>` fallback is present; inspect bounded on-demand output sizes and late appended sections; confirm reproduction/test/review/security verification remains.

## Evidence

### Revision and changes

- **Tested revision:** `e738efaa29d98a9fed2ba53594f005a377e373c5` (`e738efa`) on `feature/wave2-adaptive` with uncommitted working-tree implementation; no branch switch, commit, push, live run, or gate was performed. Existing dirty tickets and untracked pilot evidence were preserved; concurrent tools/bench edits were not touched.
- **Code (`.pi/extensions/orchestrator/delegation.ts`):**
  - `formatCompactSkillsForPrompt` now says to read only the listed model-invoked skill file and explicitly keeps user-only skills hidden: never read their files; ask the user to run `/skill:<name>`. Locked skill names/paths remain excluded, preserving Pi's built-in exclusion and the explicit fallback.
  - `formatAdaptiveDelegationSection` is capability-aware: read-only roles list their read-only tools and state no shell test/build/mutation, routing tests/builds/fixes to `coder` or direct parent `bash`; locked user-only skills point to `/skill:<name>` and never file reads; guidance says include known files/findings and avoid duplicate discovery/report turns while retaining necessary reproduction, test, review, and security verification. Optional per-role descriptions/model/thinking detail moved out of this compact static section to the existing on-demand `/delegation` surface (`Details: /delegation` / `--json`). The section is bounded at `MAX_ADAPTIVE_DELEGATION_SECTION_CHARS = 2400` (default adaptive 2066 chars).
  - `formatDelegationStatus` is the bounded on-demand detail path (`MAX_DELEGATION_STATUS_CHARS = 4096`; role route/tools/description fields clamped at 160 chars; total clamped with a truncation marker), while `/delegation --json` keeps the full backward-compatible role snapshot. No prompt prefix mutation, new store, schema break, lock/worker weakening, or live authorization change was added.
- **Tests/docs:** `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` adds capability-aware/bounded-output assertions (locked-skill fallback/exclusion, read-only capability guidance, required verification retained, bounded status/adaptive section under huge custom config, stable section hash across temporary state). `.pi/extensions/subagent/test/orchestrator-context-deltas.test.ts` adds a runtime test through existing `context-delta` interfaces: rendered static prefix hash/sections remain byte-identical across six mode turns and a temporary `/mode review` state change plus discovery-state tool calls, no rebuild/avoidable-rebuild records, and every late appended delta stays within `MAX_CONTEXT_DELTA_MESSAGE_BYTES` with bounded capability-aware mode sections. `docs/harness/extensions.md` and `docs/harness/skills.md` were updated.

### Red/green and validation commands

- **Red (before implementation):** `node --test --test-name-pattern="wave21" .pi/extensions/subagent/test/orchestrator-delegation.test.ts` failed because the adaptive section lacked `/skill:<name>` and capability/bounded guidance; `node --test --test-name-pattern="wave21" .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts` failed on the compact skills section lacking `/skill:<name>` and explicit never-read guidance.
- **Green targeted:** wave21-pattern unit/runtime/context-delta tests passed after implementation (`wave21-02` unit, `wave21-02` context-delta runtime, plus reused `wave21-01` matrix).
- **Ticket 02 validation:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → exit `0`, **235 tests, 235 pass, 0 fail**, duration_ms `12170.567754` (host load before runs `1.00 0.68 0.51`).
- **Surrounding compatibility:** `node --test .pi/extensions/subagent/test/wave2-08-compact-context.test.ts .pi/extensions/subagent/test/extension-load.test.ts` → exit `0`, **52 pass, 0 fail**; default `formatDelegationSection` hash unchanged (`2dc8e7d3…`, 2347 chars), adaptive default section stays under the prior 2200-char test bound at 2066 chars.
- **Follow-up review fixes (disabled/huge config, bounded directive):** `formatAdaptiveDelegationSection` now bounds optional role/ext/config lists and numeric/custom fields individually (so a huge custom config remains under `MAX_ADAPTIVE_DELEGATION_SECTION_CHARS` without relying on the global truncation clamp), keeps disabled-role lists truthful, and distinguishes adaptive `enforce` (`Enforcement active`, no direct-first/escape wording) from `warn` (direct-first advisory). `formatTurnDirective` bounds a huge custom `directPrefix` in adaptive disabled-role notes and bypass suffixes, keeping late mode deltas bounded under oversized config. `orchestrator-delegation.test.ts` covers enabled/disabled/huge custom configs and late appended sections (`wave21 follow-up`).
- **Combined wave21 verification:** same 7-file command as ticket 01 (delegation, delegation-runtime, context-deltas, context-delta-delivery, policy, both uce-09 files) → exit `0`, **356 tests, 356 pass, 0 fail**. Targeted `wave21|wave2-06` run on delegation/runtime/context-delta → exit `0`, **7 tests, 7 pass, 0 fail**. Surrounding compatibility batch (same 7-file batch including `wave2-08-compact-context` and `extension-load`) → exit `0`, **93 pass, 0 fail**. `git diff --check` clean.

### Prefix hashes, capability guidance, and bounded outputs

- **Rendered static prefix:** within the context-delta runtime test, the SHA-256 of `systemPrompt` + static sections was identical across all 7 turns (six modes plus explicit `/mode review` temporary state), `renderedSections` set size `1`, `records(host, "rebuild")` length `0`, and no `avoidable-rebuild` suppression occurred. Static `sections.delegation` remained absent; delegation state arrived only as late context-delta messages.
- **Hashes/sizes:** adaptive `warn` section `0cdd39909ed4b538229808a92f2e72a7a7b674c3e3bae7c3f0074da9fc2b2ed7` (2066 chars, <= 2400); adaptive `warn` all-disabled `04b3eeec843803115827176558612c191e5d1b235a8040bae18623d9933911e3` (2186 chars); compact skills fixture `4b5266ede734d1f3c584e0afe56c4b06f7012e523a61ddf9a8c537b3aa0137cc` (331 chars); default bounded `/delegation` status `138167ea251bc66f77136106fe2c17ca4a3adc256b6ba7d3066afc06a7c0bfd9` (1181 chars, <= 4096). Huge custom config status/adaptive section are clamped with truncation and remain within their bounds.
- **Capability checks:** the locked fixture remains absent (`skills/implement` not present; no `locked` marker in compact skills output), `/skill:<name>` fallback is present in both compact skills and adaptive guidance, and the existing locked-skill denial/structured-remedy tests in `orchestrator-policy.test.ts` passed unchanged. Read-only worker guidance no longer recommends test/build shell execution; reproduction/test/review/security verification remains explicit.
- **Defaults/safety:** production defaults remain `mode: "warn"`, `adaptiveGuidance: false`; locks, worker restrictions, capability checks, and permissions are unchanged.

### Limitations

- No full test suite, quality gate, live model/provider/network call, credentials, or commit was run. The runtime test uses the in-process fake host and existing context-delta interfaces, not a live Pi session. Concurrent dirty/untracked files from other workers (including tools/bench and pilot evidence) remain untouched and are not part of this ticket's tested code.
