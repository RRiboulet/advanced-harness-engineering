---
id: "wave1-01"
status: done
blocked-by: []
---

# wave1-01: Inventory worktrees and preserve uncommitted work before mutations

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done

## Scope

Perform the read-only inventory and preservation step for CONS-01 before any worktree metadata, branch, or integration mutation. Enumerate every Git-registered worktree from `git worktree list --porcelain` (the root checkout plus every linked worktree) and every manual `.worktrees/` entry or directory, including unregistered non-Git folders such as `.worktrees/handoffs` and `.worktrees/retro-installer-base`. For each entry record:

- path, whether it is Git-registered or only a manual folder;
- branch name, detached state, and recorded HEAD, separate from `git status --short` workspace state;
- dirty/untracked/clean workspace state, including the root workspace's in-flight edits and untracked files;
- classification as **merged**, **intentionally retained**, or **ready to integrate**, with the evidence for that classification.

Before any prune, repair, removal, or integration step, preserve every recoverable uncommitted or untracked workspace change in a branch or commit separate from the worktree's recorded HEAD, without overwriting any dirty worktree. Record the preservation target (branch/commit or snapshot location) and how recoverability was checked. Publish the written classification record in this ticket's Evidence section as the input for wave1-02.

## Exclusions

No `git worktree prune`, worktree removal, branch deletion, merge/rebase/reset/clean, or integration. No new installation or setup path. No overwriting, discarding, or cleaning of existing dirty worktrees; preservation snapshots must not mutate the source workspace beyond the separately recorded preservation branch/commit required by the spec. No work on other R1-R7 tickets.

## Acceptance criteria

- [x] The written classification record covers every entry from `git worktree list --porcelain` (re-count at execution) and every manual `.worktrees/` folder, explicitly distinguishing Git-registered worktrees from unregistered non-Git folders and noting that unregistered folders have no own HEAD.
- [x] Each workspace's recorded HEAD is recorded separately from its `git status --short` workspace state; the root checkout's dirty and untracked state is captured before any mutation.
- [x] Every entry is classified as merged, intentionally retained, or ready to integrate, with observable evidence (branch containment/merge-base/status/worktree inspection) and an explicit intended next action.
- [x] Every recoverable uncommitted or untracked change is preserved in a branch/commit separately from its recorded HEAD and verified recoverable before any metadata mutation; preservation snapshots include dirty and untracked files.
- [x] The classification record and preservation evidence include revision, commands run, outputs, and limitations, and wave1-02 can reconcile stale metadata from it without re-inventorying blind.

## Failure conditions

- Any recoverable or dirty work is deleted, overwritten, or left unpreserved before mutation.
- Pruning, removal, or integration starts before classification and preservation are recorded.
- HEAD and workspace state are conflated, or an unregistered manual folder is reported as a Git worktree with its own HEAD.
- A duplicate installation/setup path is introduced, or an existing dirty worktree is reused/overwritten for preservation.

## Validation

Run and record from the repository root:

```sh
git worktree list --porcelain
git branch -vv
find .worktrees -maxdepth 4 -mindepth 1 -printf '%y %p\n'
git status --short
```

For each registered and manual workspace, run `git status --short` in that workspace and record whether it is a Git worktree or a plain folder. Manual observation: verify each classification against merge-base/branch/HEAD inspection, verify each preserved snapshot is reachable and contains the recorded dirty/untracked changes, and confirm every manual `.worktrees/` entry appears in the written record. Record commands, outputs, revision, and limitations in the ticket Evidence. Independent read-only preflight of later tickets is allowed; no mutation may precede this record.

## Evidence

### Revision, scope, and branch checks

- Executed at root revision `315be72df47e20c9c7ad589594ae4696b11d54c6` (`dev`, `origin/dev`). No fetch, push, checkout, reset, prune, deletion, merge, rebase, clean, installation change, or worktree mutation was performed. `git worktree prune --dry-run --verbose` produced no output and exited `0`.
- Local branch-base checks: `git merge-base --is-ancestor origin/dev HEAD` exited `0`; `git log --oneline origin/dev..HEAD` produced no output; `git diff --cached --quiet` exited `0` before/after preservation. `.git/index` SHA-256 remained `c7125b4174e9331b89ac1b85388f0729bf5b67ff14ee1f20ccf727cae051770c` (unchanged). `node tools/branch-base.mjs` was not run because it performs a fetch that can update the remote-tracking ref; the documented local manual checks were run against the existing `origin/dev` ref.

### Commands run and inventory outputs

- `git worktree list --porcelain` counted **16** entries (root plus 15 linked). The full output is reproduced in the registered-worktree table below.
- `git branch -vv`: showed `dev` at `315be72` (`[origin/dev]`), the 15 linked branches listed below, and the 8 new local `snapshot/wave1-01-*` branches; no existing branch was changed. Snapshot refs were created only with `git update-ref`.
- `find .worktrees -maxdepth 4 -mindepth 1 -printf '%y %p\n'`: output inspected; immediate workspace-level and manual entries are: `docs/harness-strategy`, `docs/rtk-coverage`, `feature/onboarding`, `fix/checkpoint-restore-deletions`, `fix/devc-doctor-disk-isolation`, `fix/git-fetch-budgets`, `fix/http-destination-authorization`, `fix/lifecycle-test-isolation`, `fix/lifecycle-widget-timing`, `fix/pr51-port`, `fix/process-cleanup-tests`, `fix/review-gate-test-isolation`, `fix/security-review-hardening`, `integration-perf-verify`, `perf/gate-tests`, `perf/self-test`, `perf/todo-tests`, `perf/widget-waits`, `public-cleanup`, `sanitize-dev`, plus plain folders `handoffs` and `retro-installer-base`. Intermediate group directories `.worktrees/docs`, `.worktrees/feature`, `.worktrees/fix`, and `.worktrees/perf` are containers with no `.git` and no own HEAD. The depth-4 output also contains normal workspace files and ignored `node_modules` symlinks; no other immediate workspace entry exists.
- Root `git status --short` (captured before any ticket edit and preserved in snapshot `snapshot/wave1-01-root-315be72`):

```text
 M .agent/quality.yaml
 M ROADMAP.md
 M docs/harness/testing.md
 M docs/strategy/vision.md
 M tools/quality-gate.mjs
 M tools/quality-gate.test.mjs
?? docs/specs/2026-12-28-wave-1-foundations.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-01-inventory-preserve-worktrees.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-02-reconcile-stale-worktree-metadata.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-03-verify-checkpoint-exit-evidence.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-04-verify-http-deadline-exit-evidence.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-05-reconcile-executed-test-contract.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-06-measure-quality-gate-timeout.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-07-integrate-onboarding.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-08-prepare-vanilla-bench-baseline.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md
?? docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md
?? docs/strategy/assessments/2026-12-28-everyday-engineering.md
?? docs/strategy/product-principles.md
```

- `git -C <workspace> status --short` for every registered worktree produced clean output (`''`) for all linked worktrees except `.worktrees/fix/security-review-hardening` and `.worktrees/integration-perf-verify`; root is dirty as listed above. Manual folders: `git -C .worktrees/handoffs` and `git -C .worktrees/retro-installer-base` resolve upward to the root repository (`HEAD 315be72...`, root dirty status) and are **not** their own Git worktrees; the five unregistered `.worktrees/fix/*` folders have `.git` files pointing to absent `/workspace/.git/worktrees/*` and `git -C` exits `128` (`fatal: not a git repository: /workspace/.git/worktrees/...`).

### Classification record: Git-registered worktrees (16)

Every entry below comes from `git worktree list --porcelain`; HEAD is the recorded worktree HEAD, separate from the workspace column.

| Path | Branch / detached | Recorded HEAD | Workspace state | Classification | Evidence and intended next action |
|---|---|---|---|---|---|
| `/home/ubuntu/advanced-harness-engineering` (root) | `dev` | `315be72df47e20c9c7ad589594ae4696b11d54c6` | dirty: 6 modified tracked + 13 untracked (listed above) | intentionally retained | Root authoritative `dev` checkout at `origin/dev`; `git merge-base --is-ancestor origin/dev HEAD` rc 0 and `git log --oneline origin/dev..HEAD` empty; dirty in-flight quality-gate/docs work preserved in `snapshot/wave1-01-root-315be72` (`b1419c0`). Next: wave1-02 must not prune/overwrite root; wave1-04/05/06 reconcile the preserved in-flight edits. |
| `.worktrees/docs/harness-strategy` | `docs/harness-strategy` | `a3441380355b2c8a37d62993a5aca1a53a43d162` | clean (`git status --short` empty) | merged | `git cherry -v dev docs/harness-strategy` reports `- a344138...`; patch-equivalent to dev `f928732` (`docs(strategy): establish the harness roadmap and assessment baseline (#54)`). Next: retain until cleanup; no unique dirty work. |
| `.worktrees/docs/rtk-coverage` | `docs/rtk-coverage` | `7151eec82bf3b94d3e524b876bd2874ea58021af` | clean | merged | `git cherry -v dev docs/rtk-coverage` reports `- 7151eec...`; patch-equivalent to dev `cec1594` (#53). Next: retain until cleanup. |
| `.worktrees/feature/onboarding` | `feature/onboarding` | `d385ca9710a0158a82458be3fa52314e6555308f` | clean | ready to integrate | `merge-base dev branch` = `84bfd87`; branch-only commits `98d8b91` and `7d301af` are not in dev (`git cherry -v dev` marks both `+`); owning ticket wave1-07 integrates onboarding. Next: keep worktree and branch usable. |
| `.worktrees/fix/checkpoint-restore-deletions` | `fix/checkpoint-restore-deletions` | `b4507fac76f733e428f31a14064e85e817ab1eb5` | clean | merged | Pre-sanitized unrelated history root `7e4afe3` (no merge-base with dev); tip fix subject `skip ENOTDIR when an omitted path is absent`; dev contains the equivalent handling at `.pi/extensions/git-checkpoint.ts:270-272` (`ENOTDIR` continue) and related tests. Next: retain until cleanup; do not treat as active. |
| `.worktrees/fix/git-fetch-budgets` | `fix/git-fetch-budgets` | `3e4a8960cd5041023a82c3e50fc05693417f2b49` | clean | merged | `git cherry -v dev` reports `- 3e4a896...`; patch-equivalent to dev `17b0675` (#56). Next: retain until cleanup. |
| `.worktrees/fix/http-destination-authorization` | `fix/http-destination-authorization` | `8616a623ab5d8cd90a2513421ec0a3f1b93fafbd` | clean | merged | Pre-sanitized unrelated history root `7e4afe3`; tip NAT64 denial is present in dev (`git grep` finds local-use NAT64 handling at `.pi/extensions/web-search.ts:119` and tests at `.pi/extensions/subagent/test/web-search.test.ts:2037+`). Next: retain until cleanup. |
| `.worktrees/fix/pr51-port` | `fix/pr51-port` | `0c042f80bcca28b941632f5d7db3c66e7d6d4e98` | clean | merged | `git diff --quiet dev 0c042f8` exited `0` (tree identical to dev `315be72`); alternative history of PR #51 port. Next: retain until cleanup; no unique tree change. |
| `.worktrees/fix/security-review-hardening` | `fix/security-review-hardening` | `30440f0cbb1a707f2eaf385b102d4a80d175f242` | dirty: ` M .pi/extensions/subagent/test/lifecycle-interrupt.test.ts` | merged (superseded PR #51 source) | Local branch commits `cdab1f1`/`30440f0` match PR #51 subjects; remote-tracking `origin/fix/security-review-hardening` points `0c042f8` whose tree equals dev and dev tip `315be72` contains PR #51. Dirty one-line `waitFor` change preserved separately in `snapshot/wave1-01-security-review-hardening-30440f0` (`e629df0`). Next: preserve/keep dirty work; do not overwrite or treat branch as authoritative. |
| `.worktrees/integration-perf-verify` | detached | `d6ea6ca106517fd7d0fabf7b7663773eef223ec6` | dirty: 4 modified files (`.pi/extensions/subagent/test/lifecycle-widget.test.ts`, `.pi/extensions/subagent/test/todos-tool.test.ts`, `scripts/install.sh`, `tools/quality-gate.test.mjs`) | merged (HEAD contained in dev) | `git merge-base --is-ancestor d6ea6ca dev` true; HEAD is the consolidated sanitized dev update ancestor. Dirty 4-file change preserved separately in `snapshot/wave1-01-integration-perf-verify-d6ea6ca` (`2fc04a5`). Next: retain dirty work; do not prune/overwrite. |
| `.worktrees/perf/gate-tests` | `perf/gate-tests` | `c08fee993e06d97555544d28010c0a71ed51347c` | clean | merged | `git cherry -v dev` reports `- c08fee9...`; patch-equivalent to dev `04a19f0` (#49). Next: retain until cleanup. |
| `.worktrees/perf/self-test` | `perf/self-test` | `553314763a7c959216ec94e6ad5286dadce26013` | clean | merged | `git cherry -v dev` reports `- 5533147...`; patch-equivalent to dev `3a1980e` (#47). Next: retain until cleanup. |
| `.worktrees/perf/todo-tests` | `perf/todo-tests` | `0fb47e0c04190defb56c60324bd995a07a64c8aa` | clean | merged | `git cherry -v dev` reports `- 0fb47e0...`; patch-equivalent to dev `3f65a8b` (#48). Next: retain until cleanup. |
| `.worktrees/perf/widget-waits` | `perf/widget-waits` | `40969d5623249e620f791c7ee3c31f36f36baf64` | clean | merged | `git cherry -v dev` reports `- 40969d5...`; patch-equivalent to dev `aa7f60e` (#50). Next: retain until cleanup. |
| `.worktrees/public-cleanup` | `fix/public-cleanup` | `2b51596fceac20cc1ee07967366e1cc0284b81e5` | clean | intentionally retained | Pre-sanitized unrelated history root `7e4afe3` (no merge-base with dev); contains older public-cleanup commits not integrated in current dev lineage. Next: retain branch/worktree until owner decides archive/removal; wave1-02 must not delete it. |
| `.worktrees/sanitize-dev` | `fix/sanitize-dev` | `c3fdd2896e6e2163cfb3b3411fa7b2c763900c17` | clean | intentionally retained | Pre-sanitized unrelated history root `7e4afe3`; `branch -vv` shows `[origin/dev: ahead 7, behind 11]`; no dirty work; older sanitize branch not integrated as ancestry. Next: retain until owner decides; wave1-02 must not delete it. |

### Classification record: unregistered manual `.worktrees/` entries (7)

These entries are **not** in `git worktree list --porcelain` and have **no own recorded HEAD**; Git cannot resolve an independent worktree for them. `handoffs` and `retro-installer-base` are plain folders without `.git`; the five `fix/*` entries contain stale `.git` files pointing outside this repository (`/workspace/.git/worktrees/...`).

| Path | Type / own HEAD | Evidence (contents / status) | Classification | Preservation and intended next action |
|---|---|---|---|---|
| `.worktrees/handoffs` | unregistered plain folder; no `.git`, no own HEAD | contains `seenTaggedTodo-f7ff660.md`; `git -C` resolves parent root and reports root HEAD/status rather than its own | intentionally retained | Handoff note is a non-Git workflow artifact; not snapshotted/committed to avoid committing personal files. Next: retain; wave1-02 must not prune or delete it. |
| `.worktrees/retro-installer-base` | unregistered plain folder; no `.git`, no own HEAD | full old repository copy with ignored artifacts (`node_modules` symlinks, `__pycache__`, `.ruff_cache`); no own Git state | intentionally retained | Manual baseline copy; no own HEAD and no Git-preservable delta. Next: retain untouched; do not treat as removable Git worktree or commit ignored artifacts. |
| `.worktrees/fix/devc-doctor-disk-isolation` | unregistered folder; `.git` file points to absent `/workspace/.git/worktrees/devc-doctor-disk-isolation`; no reachable own HEAD | `git -C` rc `128` not a git repository; 290 project files match base `8ae4e57` except `.pi/extensions/subagent/test/devc.test.ts` | intentionally retained (unverifiable provenance; diff preserved) | Snapshot `snapshot/wave1-01-unregistered-devc-doctor-disk-isolation-8ae4e57` (`38df263`, parent inferred `8ae4e57`, 1 modified file). Next: retain; owner/wave1-02 must not treat as a removable registered worktree. |
| `.worktrees/fix/lifecycle-test-isolation` | same broken-pointer unregistered folder; no reachable own HEAD | `git -C` rc `128`; differs from inferred base `8ae4e57` in 5 test files (interrupt/result/park/rpc-supervisor/worklog) | intentionally retained (unverifiable provenance; diff preserved) | Snapshot `snapshot/wave1-01-unregistered-lifecycle-test-isolation-8ae4e57` (`282f520`, parent inferred `8ae4e57`, 5 modified files). Next: retain; do not prune as Git worktree. |
| `.worktrees/fix/lifecycle-widget-timing` | same broken-pointer unregistered folder; no reachable own HEAD | `git -C` rc `128`; differs from inferred base `8ae4e57` in `.pi/extensions/subagent/test/lifecycle-widget.test.ts` | intentionally retained (unverifiable provenance; diff preserved) | Snapshot `snapshot/wave1-01-unregistered-lifecycle-widget-timing-8ae4e57` (`265ed8a`, parent inferred `8ae4e57`, 1 modified file). Next: retain; do not prune as Git worktree. |
| `.worktrees/fix/process-cleanup-tests` | same broken-pointer unregistered folder; no reachable own HEAD | `git -C` rc `128`; differs from inferred base `8ae4e57` in `.devcontainer/docker-compose.yml` and `.pi/extensions/subagent/test/devcontainer-agent-dir.test.ts` | intentionally retained (unverifiable provenance; diff preserved) | Snapshot `snapshot/wave1-01-unregistered-process-cleanup-tests-8ae4e57` (`7b5e918`, parent inferred `8ae4e57`, 2 modified files). Next: retain; do not prune as Git worktree. |
| `.worktrees/fix/review-gate-test-isolation` | same broken-pointer unregistered folder; no reachable own HEAD | `git -C` rc `128`; differs from inferred base `8ae4e57` in 4 files (review/rpc-supervisor-git-diff/worklog tests and `docs/harness/reviews.md`) | intentionally retained (unverifiable provenance; diff preserved) | Snapshot `snapshot/wave1-01-unregistered-review-gate-test-isolation-8ae4e57` (`4633fd7`, parent inferred `8ae4e57`, 4 modified files). Next: retain; do not prune as Git worktree. |

### Preservation record and recoverability verification

All snapshots were created with a temporary independent index (`git read-tree <base>`, `git add -A -- .` in the source worktree with `GIT_INDEX_FILE` pointing to a temp file, `git write-tree`, `git commit-tree <tree> -p <recorded HEAD>`, then `git update-ref refs/heads/<ref> <commit> 0000000000000000000000000000000000000000`). No existing branch, normal index, or worktree was modified; ignored files were excluded by Git ignore rules. Commit author/committer used a neutral snapshot identity.

| Source | Base (parent) | Snapshot branch ref | Commit / tree | Files preserved |
|---|---|---|---|---|
| root (dirty + untracked) | `315be72df47e20c9c7ad589594ae4696b11d54c6` | `refs/heads/snapshot/wave1-01-root-315be72` | `b1419c0784fcf966f2021b95d19fdca18c709e95` / `f0954255efff5e9d7c5e0ede24ff67e5fa6c2e7e` | 6 modified + 13 untracked = 19 files (`.agent/quality.yaml`, `ROADMAP.md`, `docs/harness/testing.md`, `docs/strategy/vision.md`, `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, the 10 wave-1 ticket/spec docs, assessment, product principles) |
| `.worktrees/fix/security-review-hardening` | `30440f0cbb1a707f2eaf385b102d4a80d175f242` | `refs/heads/snapshot/wave1-01-security-review-hardening-30440f0` | `e629df04a967e6d8ee063d63c8bbd81262040799` / `7e95b21bb26069df7f56d0099fc91dbbb00e7bc9` | `.pi/extensions/subagent/test/lifecycle-interrupt.test.ts` (1 insertion) |
| `.worktrees/integration-perf-verify` | `d6ea6ca106517fd7d0fabf7b7663773eef223ec6` | `refs/heads/snapshot/wave1-01-integration-perf-verify-d6ea6ca` | `2fc04a59b43ed970c0437f86d6ea4294977c8353` / `baa1007e6c934c9e16a29a3d00d3ced1b5c32308` | 4 modified files (206 insertions, 72 deletions) |
| `.worktrees/fix/devc-doctor-disk-isolation` | `8ae4e573890a8d4d536393ff5edae31aaa5ae369` (inferred) | `refs/heads/snapshot/wave1-01-unregistered-devc-doctor-disk-isolation-8ae4e57` | `38df263fcf541e2f661351f69420ab8b727b4e28` / `584e5f019976a3748f7a6e3b9cfd19e791ce0194` | 1 modified file (27 insertions, 2 deletions) |
| `.worktrees/fix/lifecycle-test-isolation` | `8ae4e57...` (inferred) | `refs/heads/snapshot/wave1-01-unregistered-lifecycle-test-isolation-8ae4e57` | `282f520fab870253b51dc5409d6583f82fca7eaf` / `39c041868ea9bd51680f4c327921e2c76936e078` | 5 modified files (28 insertions, 13 deletions) |
| `.worktrees/fix/lifecycle-widget-timing` | `8ae4e57...` (inferred) | `refs/heads/snapshot/wave1-01-unregistered-lifecycle-widget-timing-8ae4e57` | `265ed8aadf0152c2d2eb3a1589099b7d7904e2ea` / `4b95bed5bca0d499f863c68221f0be1e37570b51` | 1 modified file (14 insertions, 4 deletions) |
| `.worktrees/fix/process-cleanup-tests` | `8ae4e57...` (inferred) | `refs/heads/snapshot/wave1-01-unregistered-process-cleanup-tests-8ae4e57` | `7b5e918af584d1dd1280a68088e767f86bf7eeb1` / `da802dd7c243c64ef99c21a3a7e27cbe5a3717b8` | 2 modified files (9 insertions) |
| `.worktrees/fix/review-gate-test-isolation` | `8ae4e57...` (inferred) | `refs/heads/snapshot/wave1-01-unregistered-review-gate-test-isolation-8ae4e57` | `4633fd78d610acb76b3f677b6554d1068ba8c74b` / `aa3480d1941a9cf7113bd60668df995ba2a52905` | 4 modified files (22 insertions, 10 deletions) |

Recoverability checks performed for every snapshot: `git for-each-ref refs/heads/snapshot` listed all 8 refs; `git show --stat <ref>` succeeded for each; for every changed/added path reported by `git diff --name-status <base> <commit>`, `git rev-parse <commit>:<path>` was compared byte-for-byte against `git hash-object` of the source workspace file and matched; `git diff --cached --quiet` remained empty and `.git/index` SHA-256 was unchanged; source `git status --short` outputs matched the pre-snapshot states exactly (root still dirty with 6 modified + 13 untracked, security-review-hardening with 1 modified, integration-perf-verify with 4 modified, all other registered worktrees clean). No snapshot was created for `.worktrees/handoffs`, `.worktrees/retro-installer-base`, or the ignored artifacts inside them because they have no own Git metadata/HEAD and include personal handoff/ignored artifact content.

### Limitations and unsafe/blocked notes

- Branch classification used local refs only; no network fetch or `branch-base.mjs` fetch was run. Several retained branches have unrelated pre-sanitized histories (`7e4afe3` root or squash-rewritten dev), so ancestry checks are unavailable; `git cherry`, tree equality, and content grep were used and recorded as evidence. `origin/dev` was used as present locally (`315be72`).
- The five unregistered `.worktrees/fix/*` folders have broken absolute `.git` pointers to `/workspace/.git/worktrees/*`; their recorded HEAD cannot be recovered from current metadata. Their base `8ae4e57` is inferred from 289/290 matching files; snapshots preserve only the differing project files on that inferred parent and are not proof of an authoritative historical HEAD. They are unsafe to treat as removable registered worktrees; wave1-02 must not prune/delete them.
- `.worktrees/retro-installer-base` contains ignored caches/artifacts and is a plain copy with no own HEAD; it was classified intentionally retained and left untouched rather than committed. `.worktrees/handoffs` contains a personal handoff note and was likewise left uncommitted/untouched.
- The root snapshot preserves the pre-evidence ticket contents (all 13 untracked files as inventoried); the later Evidence/status edit to this ticket is a report update in the working tree and is not part of the existing dirty-work snapshot. No metadata mutation or deletion is blocked; all required inventory/preservation evidence is recorded for wave1-02.
