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
  - Node's test reporter in this repo (Node 24) prints complete `tests/suites/pass/fail/cancelled/skipped/todo` summaries; shell suites printing `all N tests passed` also parse as complete. `.agent/quality.yaml` opts in only the Node test checks (`pi-subagent-tests`, `worker-startup-smoke`, `rule-table-tests`, `tools-tests`, `bench-run-control-tests`), leaving `self-test` and lint checks untouched until verified separately.
- **Tests:** `node --test tools/quality-gate.test.mjs` (statically registers the Wave 4 `tools/shadow-*.test.mjs` suites, including `shadow-mutations.test.mjs`).

### Opt-in compile cache for constrained hosts (Wave 7)

On the shared 2-vCPU host, an uncached `final_gate` can approach or exceed the 240 s `pi-subagent-tests` cap because isolated test files start fresh Node processes. For an opt-in local run only, give Node a fresh private V8 source-compile cache so spawned children reuse compiled sources:

```bash
(
  set -euo pipefail
  cache=$(mktemp -d) || exit 1
  log=$(mktemp) || exit 1
  trap 'rm -rf -- "$cache"' EXIT   # remove only the cache directory created above
  printf 'gate log: %s\n' "$log"
  status=0
  NODE_COMPILE_CACHE="$cache" node tools/quality-gate.mjs --stage final_gate --no-cache >"$log" 2>&1 || status=$?
  # Inspect "$log", per-step counts and host load; trap removes "$cache" on exit.
  exit "$status"
)
```

The subshell preserves the gate's actual exit status (0 = pass; any nonzero failure is returned), cleans up only the temporary compile cache via the `EXIT` trap, and keeps the printed private log path for evidence.

- **Uncached gate vs compile cache:** `NODE_COMPILE_CACHE` caches Node's compiled source modules only; it does not cache test results, gate receipts or shadow reuse. `--no-cache` still ignores `<gitDir>/quality-gate-receipts.json` and forces every step to execute and satisfy `require_executed_tests`.
- **Measured opt-in run (2026-12-31):** 2 vCPUs, load `1.71 6.66 5.88` → `2.17 5.27 5.90`, Node `v24.22.2`, HEAD `61584bd` / tree hash `4a36b9c865cf633de4324f4350c4abdd9240e4e88366a9649b22ba8b83f69a01`. Exit 0: `ok=true complete=true steps=9 required=9 executed=9 cached=0 passed=9`, `tests=3393 pass=3393 fail=0 cancelled=0 skipped=0 todo=0`, `elapsed_ms=468347`; `pi-subagent-tests` `216502ms` (2785 tests), `tools-tests` `213150ms` (475 tests). The fresh cache held 14,070 files (~303 MB), so delete only the `mktemp -d` directory you created.
- **Scope and limits:** this is opt-in documentation for constrained hosts, not a default, config, coverage or timeout change. The same standalone command without `NODE_COMPILE_CACHE` remained over the 240 s cap in prior evidence (~272 s, 2785/2785 passing, 0 cancellations when allowed to complete); a green opt-in gate does not make the no-env invocation fast. Serialize gate runs with benchmarks and record load before/after.

## Opt-in shadow verification experiment (Wave 4)

`tools/shadow-verification.mjs` is an explicitly invoked local experiment, never a default path. It runs the uncached full gate in a write-free boundary (no candidate `<gitDir>` env-key, receipt, lock, or quarantine reads/writes) and prints a proposal-only report; the full gate alone sets verdict and exit status.

- **Usage:** `node tools/shadow-verification.mjs --stage <stage> [--cwd <dir>] [--check <name>] [--config <path>] [--keep-going] [--json]`. `--no-cache` on the normal gate is not write-free and is not a substitute for this CLI.
- **Report interpretation:** `[full]` is the authoritative outcome, exact executed order, and exit status. `[shadow]` is a deterministic proposed rank (documented risk, relevance, failure history with stable tie-breaks; `selection=enabled:false`, `reuse=false`). `[counts]` separates fresh, simulated proposed hits (never cached or fresh and never skipping execution), unknown, and cancelled. `[drift]` reports candidate drift and wall time.
- **Comparison limits:** compare wall times only when host load (`cat /proc/loadavg`) is recorded and comparable for both runs; record revision, commands, results, host load, and limitations. Simulated hits are proposals only and do not authorize reuse; real reuse remains blocked on W4-R5/W4-R6 security closure and separate explicit approval.
- **Fixture-only security inputs:** shadow tests use synthetic fixture environment/version/policy/isolation inputs only; they do not implement or claim sanitized isolation or reuse approval, and require no credentials, network, or live spend.
- **Rollback:** stop invoking the shadow CLI and ignore/delete only local receipt/env-key cache bytes without deleting evidence or changing defaults; the uncached full gate remains authoritative (clean fixture passes, seeded fault still fails).
- **Defaults and supplemental:** no default, gate, timeout, or `warn`/`adaptiveGuidance: false` behavior changes. `tools/bench/supplemental/supplemental.test.mjs` stays outside `final_gate` and is verified separately with `node --test tools/bench/supplemental/supplemental.test.mjs`; a green `final_gate` never covers it.
- **Tests:** focused mutations `node --test --test-name-pattern="wave4-R8|mutation|rollback|fallback" tools/quality-gate.test.mjs` or `node --test tools/shadow-mutations.test.mjs`.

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
node --test tools/bench/candidate-replay.test.mjs        # bench candidate-replay tests
node --test tools/bench/case-results.test.mjs            # bench case-results tests
node --test tools/bench/evidence-integration.test.mjs    # bench evidence-integration tests
node --test tools/bench/protected-storage.test.mjs       # bench protected-storage tests
node --test tools/bench/run-control.test.mjs             # bench run-control tests
node --test tools/bench/skills-only.test.mjs             # bench skills-only tests
node --test tools/bench/usage-report.test.mjs            # bench usage-report tests
node --test tools/bench/worker-lifecycle.test.mjs        # bench worker-lifecycle tests
node tools/branch-base.mjs                               # the branch-base rule; must exit 0
```

Run `setup-deps.sh` with `bash` (never `./setup-deps.sh`). Node executes `.ts` directly with no build or typecheck step (`tsconfig.json`/`tsc` intentionally absent). Subagent-specific tests live under `.pi/extensions/subagent/test/<domain>/` with top-level in-process discovery entries so the Suite glob still finds them; layout and harness paths are in `.pi/extensions/subagent/test/README.md`. The suite launcher (`node tools/run-subagent-tests.mjs <glob>`) batches only its explicit verified compatibility-wrapper allowlist: each allowlisted group shares one Node process/module graph, while unlisted/new files and stateful suites each run in their own process; it still invokes Node with `--test --test-concurrency=8`; keep `--test-concurrency=8` fixed; check `cat /proc/loadavg` and `ps` before timing anything, and re-run a failing file alone under host contention.
