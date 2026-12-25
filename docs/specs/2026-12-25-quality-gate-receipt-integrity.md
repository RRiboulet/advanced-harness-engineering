# Keep quality-gate receipts from dropping evidence or ignoring the environment

## Objective

A passing quality-gate receipt must still be there after concurrent writers finish, and it must not count after the environment the check inherits has changed. Close GitHub issues #16 and #17. Do not change checkpoint restore, and do not add an outbound-network policy.

## Current behavior

Observed on 2026-12-25 in this checkout, before any fix. The runner is `tools/quality-gate.mjs`. Receipts live in `<gitDir>/quality-gate-receipts.json`, capped at 64. A hit requires the same `treeHash`, `checkName`, and `commandHash`. `commandHash` covers the shell string, timeout, working directory, and the `environment:` map from `.agent/quality.yaml` only (`computeCheckHash`). The child is spawned with `bash -lc` and `env` set to the full parent `process.env` plus that map (`executeShellCommand`). `recordReceipt` reads the file, drops the matching triple, appends one receipt, and renames a temp file over the destination. Nothing locks that sequence. `readReceipts` returns `[]` on any parse error. `getReceiptStatus` uses the same hash, and the orchestrator reports those passes as review evidence.

| ID | Observed | Why |
| --- | --- | --- |
| R1 | Sixteen concurrent `--check` runs, each `sleep 0.15` and exit 0, left 13 receipts. Missing names were `c10`, `c11`, and `c14`. Every process exited 0. | `recordReceipt` is an unlocked read-modify-write. The last rename wins. |
| R2 | A check that exits 2 when `QG_PROBE` is set passed once, wrote a receipt, then printed `[receipt HIT] probe (tree 9637953e0fcf) — skipped` and exited 0 after `QG_PROBE=1` on an unchanged tree. | The inherited variable is not part of `commandHash`. |
| R3 | A receipt file that cannot be parsed is treated as no history. The next successful check replaces it with a file that contains only the new receipt. | `readReceipts` swallows the error and `recordReceipt` writes that empty list. |

Receipt JSON stores hashes, stage, `passedAt`, and `durationMs`. It does not store environment values. A failed check does not write a receipt. `--no-cache` ignores hits. An unchanged tree still hits when the declared check is unchanged. Those parts are not the defect.

## Required behavior

1. **R1 — Concurrent distinct receipts all survive (high).** Distinct successful checks on the same tree, started together, must all remain in the receipt file when they finish. Re-read and merge under an exclusive lock, then atomically replace the file. The same check on the same tree and same command identity still replaces its own receipt. Different checks must not. The 64-receipt cap stays; eviction of the oldest entries beyond that cap is not a lost update. A failed check still writes nothing and must not delete a receipt another process stored for a different check.
2. **R2 — Inherited environment is part of receipt identity (high).** A receipt matches only when the tree, check name, and command identity match, and the command identity covers the effective environment the runner passes to the child: parent `process.env` merged with the check's declared `environment:`. Any change to that mapping is a miss. The check then runs. If it fails, the gate fails as it would with no receipt. An unchanged tree and an unchanged effective environment still hit, including through `--status` and `getReceiptStatus`. Declared `environment:`, timeout, working directory, and command text keep invalidating hits.
3. **R3 — Corrupt history is kept, not overwritten (high).** A missing receipt file is an empty history. A file that does not parse as JSON, or whose `receipts` field is not an array, is corrupt. Before replacing it, move it aside under the same lock and warn on stderr. Do not rename a new file over corrupt bytes that were not preserved. After a successful quarantine, this run has no usable receipts and executes the checks. Individual entries that lack `treeHash`, `checkName`, or `commandHash` may still be skipped. A well-formed file with an empty `receipts` array is not corrupt.
4. **R4 — Restart does not stay stuck, and a live holder is not bypassed (medium).** The lock is a file under the git dir containing the holder pid. If that pid is not running, the next writer takes the lock and can record a receipt. If the pid is running, wait up to 2 seconds. If it is still held, warn and do not write. Do not write without the lock. A skipped write does not change the check's pass or fail result. A dead holder's lock must not block a later successful check.

## Non-goals

No outbound-network policy, redirect re-validation, or change to Jira's operator-configured base URL (issue #20). No checkpoint restore change and no OS isolation (issues #11 and #21). Do not infer which variables a command reads. Do not hash or invalidate on login-shell profile or rc changes that `bash -lc` applies after spawn. Do not store environment names or values in receipts, warnings, quarantine names, or status output. Do not add `fsync`, sweep leftover temp files, migrate old receipts into hits, add a CLI flag, or change the receipt cap. No new dependency and no requirement on the `flock` binary.

## Constraints

- The runner stays a zero-dependency Node program. Receipts stay in `<gitDir>/quality-gate-receipts.json`, isolated per worktree.
- Existing callers keep their flags and exit behavior. `--no-cache` still forces a run and may write a receipt for the current environment. A receipt write failure still warns and does not fail a check that passed.
- Tests stay offline, in a temporary git repository. Do not print a real secret, and do not depend on this checkout's `.git/quality-gate-receipts.json`.
- One-time effect: receipts written before this identity change miss. That is a cache cold start, not a data migration.

## Interface and data decisions

- Fold the environment digest into the existing `commandHash` used by `runQualityGate` and `getReceiptStatus`. Do not add a second match field that an older reader could ignore.
- The digest is an HMAC-SHA256 of the effective environment, with keys sorted by name and values taken after the declared map overrides the parent. The HMAC key is 32 random bytes created once at `<gitDir>/quality-gate-env-key` with mode `0600`. Exclusive-create the key. Never rewrite it on a normal run, and never copy it into a receipt or log. If the key is missing or unreadable, create a new one when possible; existing receipts then miss.
- The lock file is `<gitDir>/quality-gate-receipts.lock`. Quarantine a corrupt receipt file to `<gitDir>/quality-gate-receipts.json.corrupt-<timestamp>` beside it. Quarantine and the following replace happen under that lock so two writers cannot destroy the only copy.
- Within one process, a hit may still use the receipts loaded at start. Cross-process correctness is the locked merge at write time. A sibling receipt that appears mid-run may cause a redundant rerun. It must not cause a false hit.

## Failure cases

- Two writers finish together after both read the same file. Without the lock, one check disappears. With the lock, both names remain.
- Sixteen distinct successes must not be explained away by the 64 cap. The test uses fewer than 64 checks.
- The same check started twice may leave one receipt. That is replacement, not loss of a different check.
- A pass racing a failure of a different check must not end with only the failure's absence and the pass gone.
- `QG_PROBE=1`, a changed `PATH`, or a changed declared `environment:` value on an unchanged tree must not print `[receipt HIT]` and must not make `--status` list that check as passed until a new passing run under that environment.
- Repeating the original environment after that miss must hit again.
- A parent variable whose value is a sentinel secret must not appear in the receipt file, the key file's neighboring logs, or stdout/stderr. The key file is not the receipt file.
- An empty or truncated receipt file is renamed aside, a warning is printed, and the next successful check does not destroy that copy.
- A lock file whose pid is dead does not prevent the next pass from recording a receipt. A lock file whose pid is still alive past 2 seconds produces a warning and leaves the previous receipt file unchanged.

## Acceptance criteria

- [ ] **R1:** In a temp repo, 16 concurrent CLI checks on one tree all exit 0 and the receipt file contains all 16 names. A second pair running the same check leaves one receipt for that name and does not remove a different check.
- [ ] **R2:** A required check that exits non-zero only when an inherited variable is set passes once, then misses and fails when that variable is set. `--status` / `getReceiptStatus` does not list it. Restoring the original environment hits and exits 0 without running the failing command. A declared `environment:` change and a timeout change still miss.
- [ ] **R3:** Replacing the receipt file with truncated JSON causes a warning, leaves a quarantine file whose bytes match the truncated file, and a following pass writes a new receipt file without deleting the quarantine.
- [ ] **R4:** A lock file containing a pid that is not running is stolen, and the check records a receipt. A lock file containing the pid of a process that stays alive longer than 2 seconds yields a warning, no receipt write, and an unchanged receipt file. The check's own exit code is unchanged.
- [ ] **Secrets and docs:** A sentinel value placed only in the parent environment does not appear in `quality-gate-receipts.json` or gate output. `docs/harness/testing.md` states that an unchanged tree hits only when the inherited environment is unchanged, and that `--no-cache` still forces a run.

## Verification

Add the regressions to `tools/quality-gate.test.mjs` and confirm they fail on the current runner for the reasons above before changing it. Then, from the repository root:

```sh
node --test tools/quality-gate.test.mjs
node tools/quality-gate.mjs --stage final_gate --keep-going
```

Record the focused result separately from the full gate. Do not attribute an unrelated harness failure to this change.

## Open risks

- `bash -lc` can still change `PATH` or inject variables from a profile after spawn. Those changes do not invalidate a receipt. Tracking them would mean spawning a login shell on every cache lookup.
- Hashing the full parent environment lowers the hit rate whenever any variable differs between runs, including harness-specific variables. That is the accepted cost of not maintaining an allowlist.
- A pid reused by an unrelated process during the 2-second wait could delay or skip one receipt write. Skipping the write is safe. Stealing a live holder is not allowed.
- Power loss can still leave a torn file because this change does not `fsync`. The next read must quarantine that file rather than overwrite it.
- Losing `quality-gate-env-key` invalidates every receipt for that git dir. It must not turn them into hits.
- Issue #20 remains open. This spec does not authorize a destination allowlist or a change to redirect behavior.
