---
id: "onb-10"
status: done
blocked-by: []
---

# onb-10: Set up and check optional integrations independently

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §9

## Scope
Provide a skippable `/onboarding integrations` checklist for GitHub CLI, Jira, Brave Search, MCP servers, Docker and devcontainers.

## Exclusions
Automatic discovery of new servers, storing credentials or requiring optional services.

## Acceptance criteria
- [x] Distinguish local presence, configuration, authentication and actual verification. Guide supported setup and authentication per service.
  - local results now carry `evidence` (presence/configuration/authentication/verification) and state "local configuration only" until a probe succeeds; setup guides remain per service.
  - `runIntegrationFlow` updates evidence to `verified`/`failed`/`skipped` and adds a consent-gated Jira probe (`GET <baseUrl>/rest/api/3/myself`).
- [x] Only approved probes run. Refusal, missing credentials, timeout or auth failure leaves other items usable with actionable next steps.
  - Confirmation is required before gh/Brave/Jira/MCP/Docker/devcontainer probes; missing Brave/Jira credentials stop before prompting or requesting.
  - Every probe is timeout-bounded even if the stub/handler never settles; failures return to the checklist loop with guidance.
- [x] No secrets reach the UI, state or logs. Never claim connectivity based on a binary or environment variable.
  - `collectSecretValues`/`redactSecrets` scrub env secrets, Jira PATs, Bearer values and token-shaped strings from result text and notifications; command output/response bodies are never echoed.
  - Local checks remain `unverified`; Docker/devcontainer CLI success explicitly says daemon/runtime connectivity is not verified.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts`.
- Result: 17/17 tests pass (adapter tests + existing flow tests; all onboarding tests 73/73 pass).
- Coverage: fake/stub commands and endpoints for each integration; refused consent, missing credentials, HTTP 401/403, nonzero exit, thrown errors, never-settling timeout; sentinel secret redaction in results/notifications; continued navigation after failure.
- Flow/UI follow-up completed: `/onboarding integrations` now prints evidence (presence/configuration/authentication/verification) plus per-integration detail after the checklist, dashboard integration rows include verification evidence, and flow/integration prompts require `ctx.mode === "tui"` directly so direct RPC callers cannot open consent prompts. New regression in `onboarding-flow.test.ts` covers consent-gated Brave verification through the command, `verification=verified` evidence/detail, and secret redaction.
- Re-verification: `node --test .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts` -> all pass; full onboarding + extension-load run 134/134 pass.
- Limitations: live Jira/GitHub/Brave/MCP service calls were not exercised (isolated mocks only).
