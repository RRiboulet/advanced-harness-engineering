---
id: "wave1-02"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-02: Repair or prune stale worktree metadata and document remaining inventory

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R1
**Blocked by:** wave1-01
**Status:** ready

## Scope

Using wave1-01's written classification and preservation record, identify stale Git worktree metadata and reconcile it without deleting recoverable work. Compare `git worktree list --porcelain` against the actual manual `.worktrees/` filesystem inventory; repair or prune only metadata whose target is provably stale and whose any recoverable work is already classified and preserved. Keep worktrees classified intentionally retained or ready to integrate usable, including `feature/onboarding`, until their owning ticket integrates them. Document the final remaining inventory (registered worktrees, unregistered manual folders, retained branches/worktrees, and what must remain until integration) and confirm no duplicate installation/setup path was introduced.

Read-only preflight is allowed before wave1-01 completes; no worktree metadata mutation may precede wave1-01's preservation record.

## Exclusions

No pruning or removal before wave1-01 classification/preservation is complete. No deleting directories, dirty files, branches, or recoverable commits. No mutation or removal of a worktree still classified ready to integrate or intentionally retained; no integration, merge, or rebase. No branch deletion, force reset, or duplicate setup/install path.

## Acceptance criteria

- [ ] Every stale metadata entry is identified from wave1-01's inventory and reconciled only after confirming the target is absent or already preserved; no recoverable or dirty work is deleted.
- [ ] `git worktree list --porcelain` and the manual `.worktrees/` inventory agree with the documented classification, or each remaining discrepancy is explicitly explained in the remaining-inventory record.
- [ ] Remaining inventory documents path, registered vs unregistered status, branch/HEAD, workspace state, classification, and next owner/action, including directories that are not Git worktrees.
- [ ] Worktrees needed by ready-to-integrate work (including `feature/onboarding`) remain present and usable for their integration ticket; no duplicate setup/install path is added.
- [ ] Evidence records the before/after metadata, exact commands and outputs, revision, and preservation checks.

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
