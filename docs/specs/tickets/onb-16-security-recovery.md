---
id: "onb-16"
status: done
blocked-by: ["onb-04","onb-10","onb-12"]
---

# onb-16: Verify consent, trust, redaction and recovery boundaries

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §2, §3, §4, §8, §9, §11, §13

## Scope
Review installation, first-run state, integration probes and scoped writes together. Add focused regressions for concrete defects.

## Exclusions
Broad permission redesign, live secrets or modification of real profiles.

## Acceptance criteria
- [x] Unapproved installs/probes, revoked trust and unsafe paths cause no unauthorized writes or execution.
- [x] Seeded secret values are absent from displays, logs, lifecycle state and previews; backup access is private.
- [x] Concurrent changes, interrupted registration and partial writes preserve recoverability and never fabricate successful completion.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-*.test.ts` with denial and fault fixtures. Record an independent security review with evidence for each boundary and unresolved findings.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Verification record (2026-12-27 UTC)

Revision: `aa7f60e` plus the uncommitted `feature/onboarding` worktree changes. No commits, real-profile changes, or live credentials/services were used.

### Independent review and disposition

Independent security review: `/home/ubuntu/.pi/agent-host/subagents/01a2b85a-2fe1-76db-9eb1-ce82fcae7a1c/cf789136-c547-426c-9bee-68c8a5c75656/report.md` (verdict BLOCK, revision `aa7f60e-dirty`) found nine issues (`ONB-SEC-01` through `ONB-SEC-09`). All nine were subsequently addressed in the worktree with the focused regressions below. The review was static because its read-only execution ceiling denied runtime probes; **no new independent review or independent re-approval was performed** for these fixes, and this record does not claim one.

| Finding | Boundary | Fix in worktree | Regression evidence |
|---|---|---|---|
| `ONB-SEC-01` P1 | Remote installer | `scripts/bootstrap.sh` no longer downloads or executes a remote shell installer; Pi install is only the approved non-privileged npm path, otherwise manual guidance. | `onboarding-bootstrap.test.ts`: "missing Pi never downloads or executes a remote shell installer". |
| `ONB-SEC-02` P1 | Project trust bypass via explicit global delegation target | `config.ts` validates explicit global delegation targets (and existing symlink real paths) against the project tree, project `.pi`, reserved profile files, and `onboarding-backups`. | `onboarding-config.test.ts`: "explicit global delegation targets refuse project-owned, project .pi, reserved profile, and backup destinations". |
| `ONB-SEC-03` P1 | Unsafe backup destination | `fs-safe.ts` validates every backup/directory component for containment and symlink refusal before `mkdir`/write, creates directories with `0700`, and writes backups with mode `0600`. | `onboarding-config.test.ts`: "backup creation refuses symlinked backup ancestors and writes nothing outside the profile". |
| `ONB-SEC-04` P1 | Clearing tools expands access | `config.ts` rejects an explicitly empty role tools list during planning instead of previewing `(none)` while the delegation reader restores defaults. | `onboarding-config.test.ts`: "empty role tools selections are refused instead of previewing (none) and restoring reader defaults". |
| `ONB-SEC-05` P1 | Plaintext Jira PAT transport | `integrations.ts` requires an `https://` base URL with no credentials/query/fragment before reading the token, refuses `http://`, and confirmation displays only the sanitized origin; guide/README updated. | `onboarding-adapters.test.ts`: "integrations: Jira requires HTTPS and confirmation identifies the sanitized origin before sending the PAT"; `onboarding-flow.test.ts`: "Jira verification through flow uses the adapter's sanitized-origin consent and never exposes the PAT". |
| `ONB-SEC-06` P1 | Secret-bearing diagnostics/progress | `fs-safe.ts` emits a fixed `Invalid JSON` category (no parser excerpts); `integrations.ts` maps diagnostics to fixed categories; `draft.ts` persists only fixed summaries plus structured evidence, never raw diagnostic/free text. | `onboarding-config.test.ts`: "JSON parser diagnostics use a fixed category and never include input excerpts or secrets"; `onboarding-adapters.test.ts`: "integrations: MCP config parse failures use fixed diagnostics without parser excerpts or secrets"; "draft: integration progress stores structured evidence and fixed diagnostics, never raw free text". |
| `ONB-SEC-07` P1 | Concurrent permission tightening reverted | Snapshots include file mode, stale checks compare content and mode, and atomic writes set the final mode on the temporary descriptor with `fchmod` before rename; post-write validation checks mode. | `onboarding-config.test.ts`: "concurrent permission tightening is part of stale checks and is never reverted by apply". |
| `ONB-SEC-08` P2 | Stale scope display | `flow.ts`/`ui.ts` reload effective scope baselines whenever the dashboard scope changes, including returning to global, without applying another scope's draft. | `onboarding-flow.test.ts`: "dashboard reloads effective scope baselines on scope switch including returning to global"; "scope switch applies only the newly selected scope's draft and never writes stale cross-scope choices". |
| `ONB-SEC-09` P2 | Conflicted install can issue marker | `scripts/bootstrap.sh` requires verified post-install state: valid settings, exact local registration count, `installed` state, and zero conflicts before creating the marker. | `onboarding-bootstrap.test.ts`: "post-install conflicts prevent verification and marker creation"; "a crash between install and marker creation never fabricates freshness on rerun". |

### Boundary verification

- **Consent and authorization:** bootstrap decline, `--no-prompt`, conflict, worktree, and devcontainer cases perform no unapproved installs; integrations perform no probe without explicit confirmation; revoked project trust is rechecked at write time and refuses project writes (`onboarding-config.test.ts`, `onboarding-flow.test.ts`, `onboarding-bootstrap.test.ts`).
- **Privacy and redaction:** fake seeded secret values are redacted from `--check`/JSON, integration UI/logs/summaries, Jira consent and token paths, previews, and persisted onboarding progress; backups are `0600` inside `0700` contained directories.
- **Recovery and atomicity:** malformed JSON/types, symlinks, concurrent content or mode edits, stale targets, stale registry selections, second-file/backup failures, and interrupted marker creation are covered by fault fixtures; failures report recovery state and never mark setup complete. Per-file atomic replacement is not a multi-file transaction.
- **Unresolved review findings:** none open in the nine original findings; independent re-review/re-approval remains unperformed.

### Commands run

- `node --test .pi/extensions/subagent/test/onboarding-*.test.ts` -> exit 0, **97/97 passed** (0 failed/skipped/cancelled). Per-file: bootstrap 32, config 14, flow 14, adapters 13, startup 19, health 5.
- `node --test .pi/extensions/subagent/test/onboarding-*.test.ts .pi/extensions/subagent/test/extension-load.test.ts` -> exit 0, **146/146 passed** (0 failed/skipped/cancelled), including strict-ESM load of the onboarding extension and modules.
- `git diff --check` -> exit 0, no whitespace errors.

### Residual limits

- Fixes were verified by the targeted regressions and code inspection, not by a new independent security review; the original reviewer's static findings were not re-run by an independent reviewer.
- Live network/provider/Jira behavior and native macOS/WSL2/devcontainer execution remain unverified as recorded in `onb-15`; tests use fake commands and stub services, never real credentials or profiles.
- Backup/recovery is per-file atomic with best-effort rollback and retry guidance, not a cross-file transaction; the guide documents this limitation.
