---
id: "uce-02"
status: completed
blocked-by: ["uce-01", "uce-04"]
---

# uce-02: Classify sensitive, hostile, and unknown operations fail-closed

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q1, Q8, Q9, Q17; migration §7.1; failure cases for unknown classifiers, missing UI, and secrets.

## What to build
Add distributed operation classifiers while retaining the existing shell detectors as adapters. Preserve explicit treatment of `git:push`, `gh:write`, `env:deploy`, and `system:sudo`; classify credential-store access, Jira reads and every Jira write, other external mutations, and MCP operations. Keep hard-host protections non-overridable, default unknown external mutations to unknown, and honor read-only declarations only for user-trusted integrations.

## Scope
- Ordinary edit/test calls avoid capability prompts only when workflow, mode, role, and repo policy permit; sensitive parent/worker and direct/nested calls require explicit scoped approval before side effects.
- Unknown external calls stop before process launch, network I/O, or mutation; deny/once/session choices remain exact-scope and no approval can bypass explicit `review`/`plan` ceilings.
- Redact synthetic secrets from prompts, errors, logs, artifacts, worklog entries, deltas, and usage records. Missing UI/headless sensitive calls deny with a readable activation path, never ambient wildcard authority.

## Exclusions
No real credentials or external mutations, no claim to detect every obfuscated shell program, and no general sandbox. Section 8's proposed new capability IDs are optional; the four existing IDs and required behavior are not.

## Acceptance criteria
- [x] Each existing sensitive class, a fake credential read, and every mocked Jira write requires approval; no sensitive side effect precedes approval and ordinary permitted edit/test calls do not prompt.
- [x] A protected host command denies even with an allow rule and override present; no override path remains.
- [x] An unknown fixture call fires no spy before approval and returns a structured rejection/remedy; deny fires none, once fires exactly one scoped call before requiring new approval, and session reuse works only inside its approved scope.
- [x] In explicit `review` and `plan`, unknown calls with approval present still deny before the spy; untrusted and repo-trusted read-only claims require approval, user-trusted read-only handling remains subject to other policy, and `/permissions explain` identifies the trust source.
- [x] Synthetic sentinels are absent from every observable output, and headless sensitive calls fail closed with an activation remedy.

## Validation
Exercise the public classifier plus authorization/prompt-adapter seam using disposable MCP, Jira, credential-file, host-command, and side-effect-spy fixtures. Record a red run for each missing classification/ceiling before implementation and a green run afterward with `node --test <actual-new-test-path>`. Include direct/nested/worker paths, deny/once/session choices, untrusted read-only claims and trust-source explanation, approval-present mode ceilings, missing UI, artifact/output sentinel-leak negative cases; never use live services or secrets.


## Verification evidence (2026-12-23)

- Red before implementation: `node --test .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts` → 1 passed, 6 failed. The failures reproduced shell capability operations classified `unknown` instead of `sensitive` (descriptor trust floor), missing built-in hard-host classifiers, missing user-trusted integration wiring plus read-only trust explanation, Jira read trust not loaded from the global policy file, an initialization-order error in the explicit `review`/`plan` mode ceiling, and synthetic-secret leakage from run/plan artifacts, worklog storage, usage warnings, and credential-shaped plan step IDs.
- Green after implementation: `node --test .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts` → 7 passed, 0 failed. Coverage exercises built-in shell sensitive classes, credential-file/environment reads, every mocked Jira write, direct/nested/worker paths, deny/once/session choices, headless activation remedies, non-overridable host denies, repo trust ignored with warning, global user trust and `/permissions explain`, explicit review/plan mode ceilings with approval present, trusted read-only handling, and synthetic-sentinel absence from prompts/decisions/artifacts/streams/worklogs/deltas/usage/briefs. The direct-engine read-only fixture context now names its bound `fixture_read`/`fixture-read` tool and integration so the regression exercises binding rather than a mismatched context.
- Registry/companion checks: `node --input-type=module -e 'import { createCapabilityRegistry } from "./.pi/extensions/orchestrator/capability-registry.ts"; const r=createCapabilityRegistry(); console.log("registry", r.catalogVersion, "capabilities", r.snapshot().capabilities.length, "tools", r.snapshot().tools.length);'` → registry constructed (catalogVersion 383, 6 capabilities, 178 tools).
- Focused integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` → 111 passed, 0 failed. `node --test --test-concurrency=4 .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts` → 98 passed, 0 failed.
- Redaction and run/plan/store integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/worklog.test.ts .pi/extensions/subagent/test/worklog-lifecycle.test.ts .pi/extensions/subagent/test/plan.test.ts .pi/extensions/subagent/test/report.test.ts .pi/extensions/subagent/test/finalize-notify.test.ts .pi/extensions/subagent/test/lifecycle-result.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts` → 157 passed, 0 failed. `node --test --test-concurrency=4 .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 282 passed, 0 failed. `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-01-central-authorization.test.ts .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts` → 89 passed, 0 failed.
- `git diff --check` → exit 0. No full quality gate was run, per task scope; no live credentials, real Jira/external mutations, or real services were used.

## Security review remediation evidence (findings 1, 7, 8, 9; 2026-12-23)

- Assigned scope only: shell authorization on disconnected-worker/explicit-review paths, credential-file SDK aliases, plan-artifact path resolution, and exported `GH_REPO` repository scoping. Other security-review findings (2–6, 10) and the UCE-18/UCE-19 evidence gap remain outside this pass and unverified here. Status remains completed; no acceptance criteria were reopened.
- Red before implementation: `JITI_FS_CACHE=false node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts` → 0 passed, 4 failed. Failures reproduced explicit review and disconnected workers allowing `cd … > …`/`env` without invoking the central engine, headless `@.env`/`@auth.json` bypassing credential approval, plan-mode SDK path aliases (leading/trailing ASCII spaces and POSIX backslashes) authorized as the exact artifact, and `export GH_REPO=other/repo; gh …` reusing the local session grant.
- Green after implementation: `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 59 passed, 0 failed; `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 10 passed, 0 failed. The new distinct file drives production orchestrator/subagent `tool_call` hooks (unavailable worker policy channel, headless parent, explicit plan mode, interactive GH_REPO prompts) and proves the four findings fail closed with structured rejections before side effects. No real credentials, external mutations, or live services were used.
