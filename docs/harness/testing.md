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

- **Deterministic tree hashing:** hashes `HEAD` + staged/unstaged working tree changes + untracked files (using safe git flags) and stores receipts in `<gitDir>/quality-gate-receipts.json` (bounded to 64 entries, isolated per worktree). Unchanged trees reuse cached passing receipts unless `--no-cache` is passed. A check with `cache: false` always runs and is omitted from receipt status, including stage status; use this when inputs such as `RUFF_BASE_SHA` are external to the tree hash.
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
- **Tests:** `node --test tools/quality-gate.test.mjs`.

## Deliberate absence of typechecking

There is no `tsconfig.json` and no `tsc` step in this repository (decision recorded 2026-10-05, `TODO-914d99f8`). Node 24 executes `.ts` directly via type stripping without adding an npm compiler dependency (runtime remains a pi package; test-only npm devDependencies are pinned by package-lock.json).

- Historical note: `todos.ts` previously used TypeScript parameter properties rejected by Node's strip-only loader (accepted by pi's jiti loader), which blocked adding it to `extension-load.test.ts`; those parameter properties were later removed and `todos.ts` is now covered by strict-ESM loading.
- Bare-identifier and config-wiring bugs caught during P1/P2 audits are pinned by the unit and load tests.

## Tests

```bash
bash scripts/check-ruff-ci.sh "${RUFF_BASE_SHA-$(git rev-parse HEAD^)}"  # pinned Ruff lint + format (SIGPIPE-safe CI wrapper)
bash -n scripts/install.sh && bash -n scripts/test.sh && for f in skills/*/scripts/*.sh; do bash -n "$f" || exit 1; done && python3 -m py_compile scripts/validate.py && for f in tools/*.mjs; do node --check "$f" || exit 1; done
python3 scripts/validate.py                               # skill portability, links, package manifest
bash scripts/test.sh                                      # installer + validator self-tests
bash .pi/extensions/subagent/test/setup-deps.sh              # once: locked, project-local test deps
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node --test skills/prevent-recurrence/scripts/test/*.test.mjs  # rule-table checker
node skills/prevent-recurrence/scripts/rule-table.mjs check AGENTS.md  # the rule table; must exit 0
node tools/skills-index.mjs --check                     # the README's skill index; must exit 0
node --test tools/bench/skills.test.mjs                  # bench skill-load telemetry tests
node --test tools/bench/run.test.mjs                     # bench runner tests
node --test tools/branch-base.test.mjs                   # branch-base check tests
node --test tools/quality-gate.test.mjs                  # quality-gate runner tests
node tools/branch-base.mjs                               # the branch-base rule; must exit 0
```

The shared Ruff CI wrapper uses `RUFF_BASE_SHA` when it is set and otherwise resolves
`HEAD^` to a full commit SHA. CI sets the variable to the pull-request base or push
`before` SHA and fetches that exact commit first. The wrapper detects changed Python
files via a temporary file (never a SIGPIPE-prone `grep -q` pipe) and skips the gate
explicitly when none changed. The underlying `check-ruff.sh --changed` fails closed
on an empty Python file set (ticket 29). Missing, malformed, and unavailable bases
still fail closed, as does an empty explicit file set. To check a specific file
directly, run `bash scripts/check-ruff.sh scripts/validate.py`.

Run `setup-deps.sh` with `bash` (never `./setup-deps.sh`). It uses `npm ci --ignore-scripts --no-audit --no-fund` and refuses host symlinks or unmarked non-empty `node_modules`; do not force it over existing host work. Node executes `.ts` directly with no build or typecheck step (`tsconfig.json`/`tsc` intentionally absent). Keep `--test-concurrency=8` fixed; check `cat /proc/loadavg` and `ps` before timing anything, and re-run a failing file alone under host contention (`.pi/extensions/subagent/test/README.md`).

## Devcontainer rebuild and in-container tests (separate stage)

The agent workflow is host-only. After the configuration changes are accepted,
recreate the general development container from the host (not run as part of
static/host verification):

```bash
devc rebuild advanced-harness-engineering
```

Then run these commands **inside** the container at `/workspace`. Compose scopes
the separate `test-deps` volume to the project, so distinct workspace projects
do not share dependencies, and mounts it with `nocopy` so host Node symlinks are
neither used nor copied. The one-shot `test-deps-init` service attaches that
volume at `/test-deps` plus a read-only package-lock bind used solely as its
numeric ownership reference, matching devcontainer UID remapping. It changes
only the volume mount point's owner; it never recursively chowns the volume or
the host checkout. The long-running service and
direct `docker compose exec` both default to `vscode`, not root. No manual
ownership step is needed. Concurrent setup invocations in one checkout serialize
on its package lockfile before checking the marker or running `npm ci`:

```bash
cd /workspace
bash .pi/extensions/subagent/test/setup-deps.sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

No global pi, agent session, provider auth, GH token, or post-create hook is
needed. On a host checkout with existing dependency symlinks, use the container
or a clean disposable copy instead of running `npm ci` over those links. When
using Compose directly, give each checkout a distinct `--project-name`; reusing
a project name intentionally shares its containers and named volumes.
