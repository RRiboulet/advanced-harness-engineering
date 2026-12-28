---
id: "wave1-02"
status: done
blocked-by: ["wave1-01"]
---

# wave1-02: Repair or prune stale worktree metadata and document remaining inventory

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R1
**Blocked by:** wave1-01
**Status:** done

## Scope

Using wave1-01's written classification and preservation record, identify stale Git worktree metadata and reconcile it without deleting recoverable work. Compare `git worktree list --porcelain` against the actual manual `.worktrees/` filesystem inventory; repair or prune only metadata whose target is provably stale and whose any recoverable work is already classified and preserved. Keep worktrees classified intentionally retained or ready to integrate usable, including `feature/onboarding`, until their owning ticket integrates them. Document the final remaining inventory (registered worktrees, unregistered manual folders, retained branches/worktrees, and what must remain until integration) and confirm no duplicate installation/setup path was introduced.

Read-only preflight is allowed before wave1-01 completes; no worktree metadata mutation may precede wave1-01's preservation record.

## Exclusions

No pruning or removal before wave1-01 classification/preservation is complete. No deleting directories, dirty files, branches, or recoverable commits. No mutation or removal of a worktree still classified ready to integrate or intentionally retained; no integration, merge, or rebase. No branch deletion, force reset, or duplicate setup/install path.

## Acceptance criteria

- [x] Every stale metadata entry is identified from wave1-01's inventory and reconciled only after confirming the target is absent or already preserved; no recoverable or dirty work is deleted.
- [x] `git worktree list --porcelain` and the manual `.worktrees/` inventory agree with the documented classification, or each remaining discrepancy is explicitly explained in the remaining-inventory record.
- [x] Remaining inventory documents path, registered vs unregistered status, branch/HEAD, workspace state, classification, and next owner/action, including directories that are not Git worktrees.
- [x] Worktrees needed by ready-to-integrate work (including `feature/onboarding`) remain present and usable for their integration ticket; no duplicate setup/install path is added.
- [x] Evidence records the before/after metadata, exact commands and outputs, revision, and preservation checks.

## Failure conditions

- Pruning or repair precedes classification and preservation, or deletes recoverable/dirty work.
- A retained/ready-to-integrate worktree or its branch is made unusable, or an unregistered manual folder is silently treated as a removable Git worktree.
- Remaining inventory is stale, incomplete, or introduces a duplicate installation/setup path.
- A preserved branch/commit cannot be located after reconciliation.

## Validation

Run and record before and after any mutation:

```sh
git worktree list --porcelain
git worktree prune --dry-run --verbose
find .worktrees -maxdepth 4 -mindepth 1 -printf '%y %p\n'
git status --short
git branch -vv
```

Run `git status --short` in each surviving registered workspace. Manual observation: compare the final metadata list and filesystem inventory against wave1-01's classification, verify preserved branches/commits remain reachable (`git branch -vv`, `git show --stat <preserved-ref>`), and verify no directory containing recoverable work was removed. Record commands, outputs, revision, and limitations in the ticket Evidence.

## Evidence

### Revision and reconciliation result

- Validation revision: `bf87f6804e8811f90db9dc5c81243dce9c59adfc` on local `feature/wave1-foundations` (branch created from `dev` `315be72` without reset; `dev` remains at `315be72df47e20c9c7ad589594ae4696b11d54c6`; two local commits before this evidence update: `40a5a7f` docs and `bf87f68` CONS-04). Host load at validation: `0.17 1.43 2.51 4/544 2256761`.
- Current-repository metadata reconciliation: **no stale registered worktree metadata exists**. `.git/worktrees/` contains 15 metadata directories matching the 15 linked worktrees in `git worktree list --porcelain` (16 registered worktrees including root); every `gitdir` target exists (`all_gitdir_targets_exist`). `git worktree prune --dry-run --verbose` produced no output and exited `0`. Therefore no repair or prune was needed or performed, no worktree metadata was mutated, no directory/file/branch/commit was deleted, and no other worktree was modified.
- Stale metadata outside the current repository: the five unregistered `.worktrees/fix/*` folders retain broken `.git` files pointing to absent `/workspace/.git/worktrees/<name>` (`/workspace/.git/worktrees` does not exist). Their recoverable deltas are already classified and preserved by wave1-01 in `snapshot/wave1-01-unregistered-*-8ae4e57`. Per the no-deletion/no-prune/no-other-worktree-mutation constraint, these broken manual entries were left unchanged and are explicitly retained below; they are not registered worktrees and have no reachable own HEAD.
- Before/after metadata: before the evidence edit the root workspace was clean at `bf87f68`; after the evidence edit only `docs/specs/tickets/2026-12-28-wave-1-foundations-02-reconcile-stale-worktree-metadata.md` is modified in the root status, while `git worktree list --porcelain`, `.git/worktrees/`, the `.worktrees/` filesystem inventory, and all linked workspace statuses are identical.

### Commands run and outputs

```sh
git rev-parse HEAD; git branch --show-current
# bf87f6804e8811f90db9dc5c81243dce9c59adfc
# feature/wave1-foundations

git worktree list --porcelain
# 16 entries: root + 15 linked worktrees (HEAD/branch recorded in table below)

git worktree prune --dry-run --verbose
# (no output), exit 0

git branch -vv
# dev 315be72; feature/wave1-foundations bf87f68; 8 snapshot/wave1-01-* refs present;
# retained branches present; no branch changed or removed by this ticket.

find .worktrees -maxdepth 4 -mindepth 1 -printf '%y %p\n'
# Top-level/group entries and manual entries match wave1-01 inventory and the tables below;
# no workspace directory was removed.

# git status --short in every registered workspace (line counts):
# root 0; harness-strategy 0; rtk-coverage 0; onboarding 0; checkpoint-restore-deletions 0;
# git-fetch-budgets 0; http-destination-authorization 0; pr51-port 0;
# security-review-hardening 1; integration-perf-verify 4; gate-tests 0; self-test 0;
# todo-tests 0; widget-waits 0; public-cleanup 0; sanitize-dev 0
```

- `git for-each-ref refs/heads/snapshot --format='%(refname) %(objectname)'` listed all 8 preserved refs; `git show --stat <ref>` succeeded for each: `snapshot/wave1-01-root-315be72` `b1419c0`, `snapshot/wave1-01-security-review-hardening-30440f0` `e629df0`, `snapshot/wave1-01-integration-perf-verify-d6ea6ca` `2fc04a5`, `snapshot/wave1-01-unregistered-devc-doctor-disk-isolation-8ae4e57` `38df263`, `snapshot/wave1-01-unregistered-lifecycle-test-isolation-8ae4e57` `282f520`, `snapshot/wave1-01-unregistered-lifecycle-widget-timing-8ae4e57` `265ed8a`, `snapshot/wave1-01-unregistered-process-cleanup-tests-8ae4e57` `7b5e918`, `snapshot/wave1-01-unregistered-review-gate-test-isolation-8ae4e57` `4633fd7`.
- Ready-to-integrate worktree check: `git -C .worktrees/feature/onboarding rev-parse HEAD` = `d385ca9710a0158a82458be3fa52314e6555308f`; branch `feature/onboarding`; status clean; `.pi/extensions/onboarding/index.ts` present. It remains usable for wave1-07. No installation/setup path was added or changed by this ticket.

### Remaining inventory: registered worktrees (16)

All entries below come from `git worktree list --porcelain`; HEAD is each worktree's recorded HEAD, separate from workspace state. No entry was removed or made unusable.

| Path | Registered / branch / HEAD | Workspace state | Classification | Next owner/action |
|---|---|---|---|---|
| `/home/ubuntu/advanced-harness-engineering` (root) | registered; `feature/wave1-foundations`; `bf87f68` (this evidence update adds one commit) | clean before evidence edit; ticket edit only afterward | intentionally retained (authoritative integration checkout) | wave1-03..wave1-10 verify/integrate; wave1-10 same-HEAD proof. `dev` preserved at `315be72`. |
| `.worktrees/docs/harness-strategy` | registered; `docs/harness-strategy`; `a344138` | clean | merged | retain until later cleanup; no unique dirty work. |
| `.worktrees/docs/rtk-coverage` | registered; `docs/rtk-coverage`; `7151eec` | clean | merged | retain until later cleanup. |
| `.worktrees/feature/onboarding` | registered; `feature/onboarding`; `d385ca9` | clean; onboarding extension present | ready to integrate | keep usable for wave1-07 integration. |
| `.worktrees/fix/checkpoint-restore-deletions` | registered; `fix/checkpoint-restore-deletions`; `b4507fa` | clean | merged | retain until later cleanup; do not treat as active. |
| `.worktrees/fix/git-fetch-budgets` | registered; `fix/git-fetch-budgets`; `3e4a896` | clean | merged | retain until later cleanup. |
| `.worktrees/fix/http-destination-authorization` | registered; `fix/http-destination-authorization`; `8616a62` | clean | merged | retain until later cleanup. |
| `.worktrees/fix/pr51-port` | registered; `fix/pr51-port`; `0c042f8` | clean | merged (tree identical to dev) | retain until later cleanup. |
| `.worktrees/fix/security-review-hardening` | registered; `fix/security-review-hardening`; `30440f0` | dirty: 1 modified test file | merged/superseded; dirty work preserved in `snapshot/wave1-01-security-review-hardening-30440f0` | retain; do not overwrite or treat as authoritative. |
| `.worktrees/integration-perf-verify` | registered; detached; `d6ea6ca` | dirty: 4 modified files | merged (HEAD ancestor of dev); dirty work preserved in `snapshot/wave1-01-integration-perf-verify-d6ea6ca` | retain dirty work; do not prune/overwrite. |
| `.worktrees/perf/gate-tests` | registered; `perf/gate-tests`; `c08fee9` | clean | merged | retain until later cleanup. |
| `.worktrees/perf/self-test` | registered; `perf/self-test`; `5533147` | clean | merged | retain until later cleanup. |
| `.worktrees/perf/todo-tests` | registered; `perf/todo-tests`; `0fb47e0` | clean | merged | retain until later cleanup. |
| `.worktrees/perf/widget-waits` | registered; `perf/widget-waits`; `40969d5` | clean | merged | retain until later cleanup. |
| `.worktrees/public-cleanup` | registered; `fix/public-cleanup`; `2b51596` | clean | intentionally retained (pre-sanitized history) | retain until owner decides archive/removal; no deletion by wave1-02. |
| `.worktrees/sanitize-dev` | registered; `fix/sanitize-dev`; `c3fdd28` | clean | intentionally retained (pre-sanitized history) | retain until owner decides; no deletion by wave1-02. |

### Remaining inventory: unregistered manual entries (7) and container directories (4)

None of these appear in `git worktree list --porcelain`; none has an independent Git HEAD. They were left untouched.

| Path | Registered / type / branch-HEAD | Workspace state | Classification | Next owner/action |
|---|---|---|---|---|
| `.worktrees/handoffs` | unregistered plain folder; no `.git`, no own HEAD/branch | contains `seenTaggedTodo-f7ff660.md`; `git -C` resolves parent repo | intentionally retained | retain untouched; non-Git handoff artifact. |
| `.worktrees/retro-installer-base` | unregistered plain copy; no `.git`, no own HEAD/branch | old repo copy with ignored caches/node_modules; no own Git state | intentionally retained | retain untouched; not a removable Git worktree. |
| `.worktrees/fix/devc-doctor-disk-isolation` | unregistered; broken `.git` -> absent `/workspace/.git/worktrees/devc-doctor-disk-isolation`; no reachable own HEAD | non-Git (rc 128); 1-file delta preserved in `snapshot/wave1-01-unregistered-devc-doctor-disk-isolation-8ae4e57` (parent inferred `8ae4e57`) | intentionally retained (unverifiable provenance) | retain broken entry unchanged; do not prune/delete. |
| `.worktrees/fix/lifecycle-test-isolation` | unregistered; broken `.git` -> absent `/workspace/.git/worktrees/lifecycle-test-isolation`; no reachable own HEAD | non-Git (rc 128); 5-file delta preserved in `snapshot/wave1-01-unregistered-lifecycle-test-isolation-8ae4e57` | intentionally retained (unverifiable provenance) | retain broken entry unchanged; do not prune/delete. |
| `.worktrees/fix/lifecycle-widget-timing` | unregistered; broken `.git` -> absent `/workspace/.git/worktrees/lifecycle-widget-timing`; no reachable own HEAD | non-Git (rc 128); 1-file delta preserved in `snapshot/wave1-01-unregistered-lifecycle-widget-timing-8ae4e57` | intentionally retained (unverifiable provenance) | retain broken entry unchanged; do not prune/delete. |
| `.worktrees/fix/process-cleanup-tests` | unregistered; broken `.git` -> absent `/workspace/.git/worktrees/process-cleanup-tests`; no reachable own HEAD | non-Git (rc 128); 2-file delta preserved in `snapshot/wave1-01-unregistered-process-cleanup-tests-8ae4e57` | intentionally retained (unverifiable provenance) | retain broken entry unchanged; do not prune/delete. |
| `.worktrees/fix/review-gate-test-isolation` | unregistered; broken `.git` -> absent `/workspace/.git/worktrees/review-gate-test-isolation`; no reachable own HEAD | non-Git (rc 128); 4-file delta preserved in `snapshot/wave1-01-unregistered-review-gate-test-isolation-8ae4e57` | intentionally retained (unverifiable provenance) | retain broken entry unchanged; do not prune/delete. |
| `.worktrees/docs`, `.worktrees/feature`, `.worktrees/fix`, `.worktrees/perf` | unregistered intermediate container directories; no `.git`, no own HEAD/branch | plain directories holding workspace folders | intentionally retained containers | retain; not Git worktrees. |

### Preservation and limitations

- All 8 wave1-01 preservation refs remain reachable and unchanged; no recoverable/dirty work was deleted. Dirty linked worktrees remain dirty (`security-review-hardening` 1 file, `integration-perf-verify` 4 files) and their snapshots remain intact.
- No `git worktree prune`, metadata repair, branch deletion, reset, cleanup, install-path change, fetch, or push was performed.
- The five unregistered `fix/*` folders expose stale absolute `.git` pointers into an absent `/workspace/.git/worktrees`; their historical HEADs cannot be recovered from current metadata, so their snapshots use the wave1-01 inferred parent `8ae4e57`. They are retained explicitly and must not be treated as removable registered worktrees.

