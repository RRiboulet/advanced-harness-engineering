---
id: "wave6-07"
status: done
blocked-by: []
---

# wave6-07: Preference safety, active-route and host-evidence guardrails

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R6 (existing preference safety, active-route and host-evidence guardrails)
**Blocked by:** None; independent guardrail ticket after landed W3 `290a3a0`, W4 `f41b1a8`, W5 `3006b06`; no dependency on future approvals or on wave6-02–06/08
**Status:** done (new offline regression fixtures only; no behavior/route/promotion change; native host gaps stay open)
**Conflict group:** Onboarding preference/config/UI paths (`.pi/extensions/onboarding/{preferences,constants,draft,flow,ui,state,config}.ts`), onboarding tests, active README/bootstrap/install docs (`README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh`), and wave2-13 fixture docs are one-owner-at-a-time; 07 adds new regression checks only and must not alter behavior or apply/promote wave2-13. Dependency edges never grant file ownership; serialize onboarding/test/doc edits with wave6-08/09.

## Scope
Preserve existing preference safety and install/host-evidence guardrails without promotion (W6-R6), adding new regression checks only. Reuse the one inspectable registry (`PREFERENCE_DEFINITIONS`/`PREFERENCE_INFO_ITEMS` in `.pi/extensions/onboarding/constants.ts`, `preferences.ts`) and shared validation/preview/confirm/backup/atomic/reversal flow: informational items show tradeoffs/native controls; unsupported/ambiguous/secret input names the control or refuses with no write; no silent personalization/trust weakening; no write on skip/cancel/non-interactive; NL/adaptive preferences stay behind exact `PI_HARNESS_ADAPTIVE=1`; legacy interactive/config paths unchanged/reversible. Active route stays local-checkout README/bootstrap (README also documents `git:` global/project variants); wave2-13 [ticket](2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md) and staged [alignment.patch](../fixtures/wave2-13-install-route-candidate/alignment.patch)/[README](../fixtures/wave2-13-install-route-candidate/README.md) remain unapplied/unpromoted; ONB-02/ONB-04 remain Planned and require separate nonblocking owner approvals; no active README/docs/bootstrap route change, no marking `ONB-02`/`ONB-04` Done, and no claiming an auto-marker/invitation for global installs lacking one. For ONB-05, keep separate nonblocking host-evidence approval and exact Linux, macOS-or-WSL2, and devcontainer exits; record fresh/existing/rerun native evidence separately from simulation, leave macOS/WSL2/devcontainer/provider-auth/live-service gaps open rather than passed, keep `onb-15` historical mixed/unrun, and use isolated temp homes/agent dirs—never real profiles. This ticket does not promote, apply, simulate approval, or depend on future approvals.

## Exclusions
No preference/route/schema/default promotion or behavior change; no applying wave2-13 or changing README/bootstrap active route; no marking `ONB-02`/`ONB-04`/`ONB-05` Done or inventing approvals; no host-approval pretense or unrun/simulated host as native pass; no real-profile writes; no live network/provider/credentials; no new preference store/UI; no future-approval dependency; no weakening preferences or security.

## Acceptance criteria
- [x] Existing preference registry remains one inspectable source with shared validation/preview/confirm/backup/atomic/reversal; unsupported/ambiguous/secret input names the control or refuses with no write; no silent personalization/trust weakening; no write on skip/cancel/non-interactive; NL/adaptive preferences stay behind exact `PI_HARNESS_ADAPTIVE=1`; legacy paths unchanged/reversible.
- [x] Active install route remains local-checkout README/bootstrap (with documented `git:` variants); wave2-13 patch remains staged/unapplied; no route/default/schema promotion; `ONB-02`/`ONB-04` stay Planned absent separate exact owner approval; no contradictory install or auto-marker claims for global installs.
- [x] ONB-05 guardrail records only exact Linux, macOS-or-WSL2, and devcontainer exits; fresh/existing/rerun native evidence is separate from simulation; `onb-15` stays historical mixed/unrun; unrun macOS/WSL2/devcontainer/provider-auth/live-service gaps stay open/not passed; tests use isolated temp homes/agent dirs only.
- [x] Negative cases reject guessing unsupported/ambiguous requests, secret writes/leaks, silent preference change/bypassing preview/backup/reversal, applying/promoting wave2-13 without approval, marking `ONB-02`/`ONB-04`/`ONB-05` Done or claiming install route change, contradictory install/marker claims, mutating real profiles, unrun/simulated host as native pass, and dependency on future approvals.
- [x] New regression checks only; no behavior/promotion/schema/route change; existing preference/route/host evidence remains verifiable offline.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
bash scripts/bootstrap.sh --check
grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
git status --short && git diff --check
```
Planned W6 regression checks (add before claiming R6 guardrails done): preference refusal/no-write, active-route-unpromoted, and host-evidence-not-pass regression fixtures; no W6 guardrail checks exist at `3006b06`.

Manual: snapshot config bytes for skip/cancel/confirm/reversal and NL refusal/confirm; inspect `git apply --check` success for the unapplied wave2-13 candidate; confirm `scripts/bootstrap.sh --check` behavior and active README/bootstrap route; inspect `onb-15` historical mixed/unrun evidence and record per-platform evidence with unverified hosts explicit; confirm no real profile writes.

## Verification record (wave6-07)

**Revision:** branch `feat/wave-6-developer-experience` at `3006b06` plus the uncommitted new test file `.pi/extensions/subagent/test/onboarding-preference-guardrails.test.ts` and this ticket record; no owner, route, schema, default, or promotion file changed. Host: Linux arm64 with Bash; no real profile, network, provider credential, or native Pi PTY used by these checks.

**New fixtures (`onboarding-preference-guardrails.test.ts`, 5 tests):**
- Preference registry/info items: one inspectable `PREFERENCE_DEFINITIONS`/`PREFERENCE_INFO_ITEMS` source; every key has a real owner/path/values/native control/aliases; every info item states tradeoff/native control; security/trust item states onboarding never changes it; exact opt-in only for `PI_HARNESS_ADAPTIVE=1`.
- Proposal refusals: supported settings/delegation mappings; ambiguous notices/cache-warming naming candidates/controls; unsupported trust/skill/delegation-value/unmapped/no-match requests naming native controls; secret/token-shaped requests refused with no echo (`sk-live-secret-should-not-echo`, `token=super-secret-value-123456`).
- Flow no-write/backup/reversal (isolated temp agent dir): gated/non-interactive only preview/refuse with zero writes/prompts; ambiguous/unsupported/secret requests refuse before scope/confirm with no secret echo; cancel at scope/confirmation and info-only item leave settings/delegation bytes and backup dir unchanged; confirmed apply previews/confirms, preserves unrelated keys, creates mode-`0600` backup, and `restoreBackup` restores exact original bytes.
- Active route/wave2-13: README/bootstrap/onboarding docs keep local-checkout route and documented `git:` variants with no candidate/promotion wording or global auto-marker claim; `bash -n` and `--help` pass; isolated `scripts/bootstrap.sh --check --json` exits 0 with empty stderr, no agent dir/marker, and local-path harness action; candidate patch still touches only the four recorded files and `git apply --check` exits 0; fixture README/ticket record pending approval; ROADMAP keeps `ONB-01` Done and `ONB-02`/`ONB-03`/`ONB-04`/`ONB-05` Planned.
- Host evidence: `onb-15` remains `status: blocked`; matrix columns separate native fresh/existing/rerun from simulation; Linux is the only `Verified native` row; macOS/WSL2 `Not run natively`; full devcontainer not run; simulation-only completion explicitly not authenticated real-provider; unresolved macOS/WSL2/devcontainer and provider-auth/live-service gaps remain open.

**Commands and actual results:**
```sh
node --test .pi/extensions/subagent/test/onboarding-preference-guardrails.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
# exit 0: 108 tests, 108 pass, 0 fail, 0 cancelled, 0 skipped (~31.7s)

node --test .pi/extensions/subagent/test/onboarding-preference-guardrails.test.ts
# exit 0: 5 tests, 5 pass, 0 fail, 0 cancelled, 0 skipped (~2.8s)

git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
# exit 0 (candidate remains unapplied)

grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
# 310: mode: "warn", 311: adaptiveGuidance: false

env -i PATH="$PATH" HOME=<isolated> PI_CODING_AGENT_DIR=<isolated>/agent PI_OFFLINE=1 bash scripts/bootstrap.sh --check --json
# exit 0, empty stderr, agentDir.exists=false, onboarding marker absent/not created, harness state not-installed,
# harness action command `pi install /home/ubuntu/advanced-harness-engineering` (local checkout, no git:)
```

**Manual/observation notes:** config byte snapshots, NL refusal/confirm, info-item display, backup mode/exact bytes, restore, and isolated bootstrap check were observed through the focused tests/command above. No native PTY, real user profile, live model/provider call, or live service was used.

**Open/unverified host cells (not promoted to pass):** macOS native, WSL2 native, full devcontainer native, provider-authenticated model selection/completion, live integration/Jira service behavior; `onb-15` remains historical mixed/unrun and `ONB-02`/`ONB-04`/`ONB-05` remain Planned pending separate nonblocking owner approvals.
