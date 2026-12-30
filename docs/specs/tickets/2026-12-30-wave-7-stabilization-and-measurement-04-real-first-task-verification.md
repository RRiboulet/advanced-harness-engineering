---
id: "wave7-04"
status: blocked
blocked-by: []
---

# wave7-04: Verify ONB-03 with a real first task and owning verification (W7-R4)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R4 (ONB-03)
**Blocked by:** None (wave7-02 investigation handoff recorded; external conditions below)
**Status:** blocked
**External conditions:** Consent pending: a consenting repository owner/newcomer, a suitable real repository and consent for one small real change are required and not yet recorded. The [wave7-02 investigation record](2026-12-30-wave-7-stabilization-and-measurement-02-bounded-takeover-investigation.md) is recorded and remains unresolved (not a fix); it no longer blocks this ticket.
**Conflict group:** `.pi/extensions/onboarding/first-task.ts`, onboarding flow/UI/dashboard and their fixtures, plus owning verification/readiness consumers are one-owner-at-a-time; serialize shared onboarding/test edits with wave7-05/06 and do not edit wave7-02 takeover files or wave2-13.

## Scope
Demonstrate [ONB-03](../../../ROADMAP.md#onb-03--introduce-guided-first-coding-task) for a newcomer. With recorded consent, a newcomer uses `/onboarding first-task` for a small real change in their own repository without naming skills or roles. Record the task's acceptance condition, actual changed revision or tree, the owning verification result for that same change, and what the user saw; the result must distinguish fresh execution from reuse. A prompt, example, unrelated command, stale result or zero executed tests where tests are required cannot prove completion. Missing verification must yield an honest next step, and strict readiness remains separate and explicitly opt-in. Use fake UI and isolated homes to cover cancellation, trust loss, refused consent and weak evidence. Keep task state session-only and make no silent writes, paid calls or network access.

## Exclusions
No acceptance from a prompt, example, unrelated command, stale result or zero executed tests where tests are required; no presenting strict readiness as completion or as an alternative; no silent writes, paid calls, network access or real-profile mutation; no task-state persistence, schema, route or default change; no requiring skill/role/delegation knowledge; no treating wave7-02's unresolved record as a fix; no promoting ONB-03 from fixtures or simulation.

## Acceptance criteria
- [x] Fake-UI/isolated-home checks cover cancellation, trust loss, refused consent and weak evidence; an owning verification result is distinguished from prompt/editor text and command exit alone, fresh execution is distinguished from reuse, and missing verification yields an honest next step.
- [ ] With recorded consent and a real repository, a newcomer completes a small real change through `/onboarding first-task` without naming skills or roles; evidence records the acceptance condition, actual changed revision/tree, owning verification result for that same change, fresh-versus-reuse distinction and what the user saw.
- [x] A prompt, example, unrelated command, stale result or zero executed tests where tests are required never proves completion; strict readiness remains separate and explicitly opt-in; task state stays session-only.
- [x] No silent writes, paid calls or network access occurs; if consent, a suitable repository or the owning verification is unavailable, record blocked/not run honestly rather than substituting a fixture or command exit 0.

## Failure conditions
Claiming ONB-03 from a prompt, example, unrelated command, stale result, zero-test run or command exit alone; hiding missing verification instead of giving an honest next step; conflating fresh execution with reuse or strict readiness with completion; persisting task state or changing schema/route/default; requiring skill/role knowledge; silent writes, paid/network calls or real-profile touches; or recording fixture/simulated evidence as the real first task.

## Validation
```sh
node --test .pi/extensions/subagent/test/{onboarding-first-task,onboarding-preference-guardrails}.test.ts
```
Manual: on a consenting real repository, capture the small task's acceptance condition, before/after revision or tree, the owning verification result for that exact change, what the user saw and whether execution was fresh or reused; verify no skill/role names were required and no silent writes, paid calls or network access occurred. If consent/repository is unavailable, record blocked without claiming a real run. Keep strict readiness a separate explicit opt-in check.

For any future integrated code change, run separately from this focused proof:
```sh
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
node --test tools/bench/supplemental/supplemental.test.mjs
```

## Evidence
Initial parent-spec context at `71a6ce6`: [first-task.ts](../../../.pi/extensions/onboarding/first-task.ts) can place a prompt in the editor and report a configured command outcome; exit zero alone leaves `verified` and `satisfiesOnb03` false, and existing fixtures/partial host observations do not establish the real-repository exit.

### Current offline checks (2026-12-30, revision `1d19893`)

- **Environment and scope:** HEAD `1d198933f0b52f2e7b2aae715bcf67506dae149c` on Linux arm64 (`Linux 7.0.0-1016-oracle`), Node `v24.22.2`. No real install, network, credentials, native user-repo mutation, docker, patch application or real-profile touch was performed.
- **Focused safe offline tests:** `node --test .pi/extensions/subagent/test/{onboarding-first-task,onboarding-preference-guardrails}.test.ts` -> exit 0, tests 20, pass 20, fail 0, cancelled 0, skipped 0, todo 0 (~5.4s). The fake-UI/isolated-home cases cover cancellation/declined handoff, trust loss/unconfigured verification, refused/rebound consent, stale outcomes cleared on edits/cancel/throw, weak/zero-test/failure outcomes reported as non-success, owning verification distinguished from prompt/editor text and exit alone, secret redaction, session-only state, and strict readiness as a separate opt-in formatter. The preference guardrail also confirms the active install route remains local-checkout and ONB-05 unrun hosts remain open; no network or paid calls occurred.
- **Blocker (unrun real journey):** No consenting repository owner/newcomer, suitable real repository or consent for one small real change is recorded at `1d19893`. Therefore the actual changed revision/tree, owning verification result for that exact change, fresh-versus-reuse observation and user-visible outcome were **not run** and cannot be claimed from the fixtures above. No fixture, example or command exit 0 is substituted for the real first task; `ONB-03` remains **Planned** in [ROADMAP](../../../ROADMAP.md#onb-03--introduce-guided-first-coding-task). The [wave7-02](2026-12-30-wave-7-stabilization-and-measurement-02-bounded-takeover-investigation.md) handoff is an unresolved investigation record, not a fix and not ONB-03 evidence.
- **Next action:** Record consent/repository details (redacted) first, then execute the manual real `/onboarding first-task` journey without requiring skill/role names and record the acceptance condition, before/after revision or tree, owning verification for that same change, fresh-versus-reuse distinction, what the user saw and redacted commands/exits; keep strict readiness a separate explicit opt-in check and keep task state session-only.
