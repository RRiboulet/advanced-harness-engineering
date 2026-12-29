# Testing Benchmarks, Host Load, and Typechecking

## `--test-concurrency=8` benchmark

Node's `node --test` defaults file concurrency to `availableParallelism() - 1`, which is `1` on this 2-core host. Measured 2026-11-16 on the subagent suite:
- Default (concurrency 1): 184 s wall clock for 67 s CPU (36% utilization — wait-bound).
- `--test-concurrency=8`: 119–132 s wall clock.
- `--test-concurrency=16`: 132 s (no further gain).

`--test-concurrency=8` is fixed in `AGENTS.md` rather than derived from `nproc`. Two timing-sensitive tests exposed under concurrency were widened to assert behavior rather than machine speed: the `btw` viewer render wait (8 s -> 30 s) and the widget ticker window (120 ms -> 500 ms), matching `helpers.ts`'s poll-bound rule.

## Host-load rule

Before timing anything, check `cat /proc/loadavg` and `ps`, and record the load average beside any benchmark number. This host has 2 vCPUs shared across concurrent agent sessions; a parallel suite, benchmark grid, or `devc` run can push load from 0.4 to 33.

- Never compare two timings taken at different load averages; re-run the pair or treat them as non-comparable.
- When a suite fails under contention, re-run the failing file alone before diagnosing a product bug: past load-induced failures were wall-clock bounds rather than logic defects.

## Quality-gate runner (`tools/quality-gate.mjs`)

`tools/quality-gate.mjs` is a zero-dependency Node runner that executes the checks declared in `.agent/quality.yaml` (`reusable-coding-quality` v1 schema) and caches passing receipts per worktree.

- **Deterministic tree hashing:** hashes `HEAD` + staged/unstaged working tree changes + untracked files (using safe git flags) and stores receipts in `<gitDir>/quality-gate-receipts.json` (bounded to 64 entries, isolated per worktree). An unchanged tree reuses cached passing receipts only when the inherited environment is unchanged; `--no-cache` still forces a fresh run.
- **Stages and checks:**
  - `node tools/quality-gate.mjs --stage final_gate` (or `lint`, `full_test`) runs all checks in a stage.
  - `node tools/quality-gate.mjs --check syntax,validate-skills` runs specific named checks (comma-separated or repeated `--check`).
- **Inspection & control flags:**
  - `--list` lists stages and checks from `.agent/quality.yaml`.
  - `--status` prints passing checks and stages for the current tree hash.
  - `--keep-going` continues running remaining checks after a failure.
  - `--no-cache` ignores cached receipts and forces a fresh run.
  - `--cwd <dir>` / `--config <path>` target another working directory or `quality.yaml` file.
  - `--json` emits machine-readable JSON output.
- **Opt-in executed-test contract (`require_executed_tests: true`):**
  - Per-command opt-in boolean (default `false`); commands and count-less lint/shell checks without it keep prior exit-status behavior. The flag is part of the command hash, so changing it invalidates cached receipts.
  - With the flag enabled, a command passes only when it exits 0, the parsed summary has `countsStatus: complete` with all required counts present (missing counts are never defaulted to zero), `tests > 0`, `pass > 0`, `fail == 0`, `cancelled == 0`, and `executed = tests - skipped - todo - cancelled > 0`. Positive `fail` or `cancelled` counts fail even when the command exits 0.
  - Cached receipts are revalidated against the same contract: a compliant hit passes, while a legacy or incomplete cached receipt is treated as a miss and re-run. `--no-cache` also re-runs and re-enforces the contract. Contract failures are never written as passing receipts and report the check name, `countsStatus`, counts, and failed condition in diagnostics (plus `failedCondition` in JSON results).
  - Node's test reporter in this repo (Node 24) prints complete `tests/suites/pass/fail/cancelled/skipped/todo` summaries; shell suites printing `all N tests passed` also parse as complete. `.agent/quality.yaml` opts in only the Node test checks (`pi-subagent-tests`, `worker-startup-smoke`, `rule-table-tests`, `tools-tests`), leaving `self-test` and lint checks untouched until verified separately.
- **Tests:** `node --test tools/quality-gate.test.mjs`.

## Deliberate absence of typechecking

There is no `tsconfig.json` and no `tsc` step in this repository (decision recorded 2026-10-05, `TODO-914d99f8`). Node 24 executes `.ts` directly via type stripping without adding an npm compiler dependency (this repository consumes no npm packages).

- Historical note: `todos.ts` previously used TypeScript parameter properties rejected by Node's strip-only loader (accepted by pi's jiti loader), which blocked adding it to `extension-load.test.ts`; those parameter properties were later removed and `todos.ts` is now covered by strict-ESM loading.
- Bare-identifier and config-wiring bugs caught during P1/P2 audits are pinned by the unit and load tests.

## Tests

```bash
bash -n scripts/install.sh && bash -n scripts/bootstrap.sh && bash -n scripts/test.sh && for f in skills/*/scripts/*.sh; do bash -n "$f" || exit 1; done && python3 -m py_compile scripts/validate.py && for f in tools/*.mjs; do node --check "$f" || exit 1; done
python3 scripts/validate.py                               # skill portability, links, package manifest
bash scripts/test.sh                                      # installer + validator self-tests
bash .pi/extensions/subagent/test/setup-deps.sh              # once: link pi's packages
node tools/run-subagent-tests.mjs .pi/extensions/subagent/test/*.test.ts
node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-startup-smoke.ts  # isolated real Pi worker startup smoke
node --test skills/prevent-recurrence/scripts/test/*.test.mjs  # rule-table checker
node skills/prevent-recurrence/scripts/rule-table.mjs check AGENTS.md  # the rule table; must exit 0
node tools/skills-index.mjs --check                     # the README's skill index; must exit 0
node --test tools/bench/skills.test.mjs                  # bench skill-load telemetry tests
node --test tools/bench/run.test.mjs                     # bench runner tests
node --test tools/branch-base.test.mjs                   # branch-base check tests
node --test tools/quality-gate.test.mjs                  # quality-gate runner tests
node --test tools/run-subagent-tests.test.mjs            # subagent test launcher safety tests
node tools/branch-base.mjs                               # the branch-base rule; must exit 0
```

Run `setup-deps.sh` with `bash` (never `./setup-deps.sh`). Node executes `.ts` directly with no build or typecheck step (`tsconfig.json`/`tsc` intentionally absent). Subagent-specific tests live under `.pi/extensions/subagent/test/<domain>/` with top-level in-process discovery entries so the Suite glob still finds them; layout and harness paths are in `.pi/extensions/subagent/test/README.md`. The suite launcher (`node tools/run-subagent-tests.mjs <glob>`) batches only its explicit verified compatibility-wrapper allowlist: each allowlisted group shares one Node process/module graph, while unlisted/new files and stateful suites each run in their own process; it still invokes Node with `--test --test-concurrency=8`; keep `--test-concurrency=8` fixed; check `cat /proc/loadavg` and `ps` before timing anything, and re-run a failing file alone under host contention.
