---
id: "wave2-14"
status: done
blocked-by: ["wave2-02", "wave2-03", "wave2-04", "wave2-06"]
---

# wave2-14: Wire the offline three-arm benchmark and candidate arm

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** wave2-02, wave2-03, wave2-04, wave2-06
**Status:** done
**Conflict group:** shared tools/bench runner/tasks/results/summarize (serialize with wave2-02/03/04/16)

## Scope
Wire the adaptive candidate arm into the token-free benchmark alongside vanilla (`--arm vanilla`/`--vanilla`) and current `warn` arms using wave2-03's 12-category task set, wave2-04's paired scoring and failed-cell retention, wave2-02's offline gate, and wave2-06's candidate guidance interface. All three arms use an identical paired protocol (same model, clean snapshot, prompt, permissions, acceptance check, recorded host load), acceptance first then efficiency; candidate uses a recorded paired revision or explicit reversible configuration. Offline localhost stub/dry-run must not require a paid live run.

## Exclusions
No live model/provider/network/token spend, credentials, or live result cells; no paid-run requirement for offline work; no changing tasks/checks/models/prompts/permissions between arms; no hiding failures/timeouts or missing cells; no default promotion; no new benchmark platform/schema beyond `tools/bench`; no proposed thresholds as commitments.

## Acceptance criteria
- [x] Token-free `--list`/`--dry-run`/localhost-stub wiring covers all three arms and all 12 categories/tasks with arm/config/revision/snapshot/prompt/check/load recorded.
- [x] Summarize comparison reports no missing changed cells and retains failed/timeout/blocked cells; acceptance precedes efficiency; candidate remains opt-in/reversible with no live spend.

## Failure conditions
- Live call/spend, missing arm/category/cell, mismatched protocol, hidden failures/timeouts, efficiency before acceptance, default promotion, requiring a paid run for offline, or post-hoc task/check changes.

## Validation
```sh
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state <arm> --arm <harness|vanilla> --tasks <tasks> --models <offline-model> --dry-run
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
node tools/bench/summarize.mjs --compare <armA> <armB>
```
Manual: clean-clone dry-run each arm/task without spend; inspect committed task/protocol coverage for all 12 categories; confirm no live cells; absent live authorization, record blocked live state.

## Evidence

### Revision, arms, and reversible candidate config

- **Tested code revision:** `76556fe814b45a4dac6bb1e4be872d812cd42bcb` on local branch `feature/wave2-adaptive`; `node tools/branch-base.mjs` ran before the commit at `de89cb6` and reported `correct — feature/wave2-14 descends from origin/dev (315be72) and carries 36 commits of its own` (the code commit adds one commit; only the ticket evidence edit follows). No push, no full suite, no other ticket changed.
- **Three arms:** `run.mjs` supports `--arm <vanilla|harness|current-warn|candidate>` plus `--vanilla` and `--candidate` shorthands. `vanilla` isolates extensions/skills/MCP as before; `harness`/`current-warn` keep default `warn` guidance; `candidate` is the opt-in reversible configuration `PI_HARNESS_ADAPTIVE=1` delivered only to the candidate arms. Conflicting `--candidate`/`--vanilla`/`--arm` combinations and non-`1` candidate values fail cleanly, and ambient host `PI_HARNESS_ADAPTIVE` is stripped from cells unless explicitly selected. Every cell records `arm`, `protocol.arm`, `protocol.guidance`, `protocol.candidate`, harness `protocol.revision` (commit/tree/dirty), clean snapshot, prompt/check hashes, permissions, masked `protocol.config`/`envOverrides`, and host load. Dry-run prints `arm=`, `config=`, `snapshot=`, and `revision=`.
- **Localhost stub three-arm wiring:** `offline-paired.mjs --candidate` now runs `vanilla`, `current-warn` (with `harness` output alias), and `candidate` in one token-free localhost `127.0.0.1` OpenAI-completions run; candidate config is delivered only to the candidate arm, vanilla/current-warn remain unmodified, no host env/profile is inherited, and per-arm guidance/config/flags plus paired deltas are recorded.

### Offline commands and results

- **Test-first red:** focused wave2-14 tests before implementation failed on missing arm/guidance/revision metadata, missing `--list` arms/candidate info, missing dry-run arm/config output, and cross-arm comparison arm/permissions mismatches.
- **Bench tests:** `node --test tools/bench/run.test.mjs tools/bench/offline-paired.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs` → exit `0`; 102 tests, 102 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo (`duration_ms 16667.988998`). Covers stub-`pi` delivery of `PI_HARNESS_ADAPTIVE=1` to candidate only (absent for vanilla/harness/current-warn even with ambient host env), recorded arm/config/revision, clean conflict failures, all 12 category tasks via dry-run across all three arms, cross-arm matched comparison without missing cells/protocol mismatches, failed/timeout/blocked retention, and missing-cell failure.
- **`--list`:** `node tools/bench/run.mjs --list` → exit `0`; lists 26 tasks (14 legacy + 12 `BENCH-02` category tasks), plus `arms	vanilla, current-warn, candidate` and `candidate	PI_HARNESS_ADAPTIVE=1 (opt-in, reversible; harness arm only)`.
- **Dry-run all tasks, all arms:** `node tools/bench/run.mjs --state <vanilla|current-warn|candidate> --arm <arm> --tasks all --models offline-model --dry-run --out /tmp/w2-14-dry-<arm>` → exit `0` for all three; each resolved `26 cell(s)` with `arm=`, `config=` (`none` for vanilla/current-warn, `PI_HARNESS_ADAPTIVE=1` for candidate), `snapshot=`, and `revision=`. The 12 category task IDs and clean snapshot tree hashes were present for every arm; no model spawn or live call.
- **Localhost actual candidate distinction:** `node tools/bench/offline-paired.mjs --ref 76556fe814b45a4dac6bb1e4be872d812cd42bcb --runs 1 --candidate --work-dir /tmp/w2-14-offline-76556fe --out /tmp/w2-14-offline-76556fe.json` → exit `0`, `failures: []`, `fixtureClean: true`, repeat stability `true` for all three arms, host load `1.12 0.91 0.93` (2 vCPUs). First-request results stayed distinct: vanilla body `13,075 B` (guidance `none`, config `{}`), current-warn `28,716 B` (guidance `warn`, config `{}`), candidate `24,299 B` (guidance `adaptive`, config `{"PI_HARNESS_ADAPTIVE":"1"}` with distinct system prompt/tool hashes). Only loopback stub traffic and isolated dummy key/config were used.
- **Pairing/failed-cell retention:** `summarize.mjs --compare current-warn candidate` reports acceptance first, retains failed/timeout/blocked cells, matches cells with no missing cells, and treats the expected arm/config difference between distinct named arms as `armComparison` rather than a protocol mismatch while still requiring matching model/snapshot/prompt/check/non-arm permissions/host load. Missing cells still fail the comparison (covered by tests).
- **Results/state:** `find tools/bench/results -type f` remains only `tools/bench/results/README.md` and `tools/bench/results/offline/paired-first-request.json`; no synthetic, live, or acceptance result cells were committed. `git diff --check` clean.

### Limitations

- Offline fixtures, dry-run preflight, stub-`pi` tests, and the localhost first-request stub provide wiring/measurement only; they are not acceptance or efficiency evidence and claim no live result. `BENCH-01`/wave2-16 remain blocked absent explicit wave1-09 live-spend authorization.
- `offline-paired.mjs` measures only the fixed prompt first request (`Reply with only OK.`) with loopback OpenAI-completions request shape and `chars/4` heuristic limitations; it does not run the 12 category tasks against a model. Category coverage is exercised token-free by dry-run and stub tests.
- Proposed assessment thresholds remain directional, not commitments; candidate stays opt-in/reversible with no default promotion or approval invented. No full suite or timed profiling run was performed for this ticket.
