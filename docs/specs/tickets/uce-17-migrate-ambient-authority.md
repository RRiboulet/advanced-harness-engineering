---
id: "uce-17"
status: ready
blocked-by: ["uce-09"]
---

# uce-17: Retire ambient authority with warnings and conversion paths

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q6, Q10, Q16, Q23; migration §7.3–§7.5. Physical cleanup is deferred to uce-19 after uce-18's release evidence.

## What to build
Make legacy ambient authority inert while providing a user-invoked migration report and reviewed conversion/reactivation paths. `PI_ALLOW_CAPABILITIES` (especially `*`) and `PI_SUBAGENT_CAPABILITIES`/`allowedCapabilities` must never be authorization inputs; model-facing worker capabilities may only request explicit Q10 approval. Remove `orchestrator_override` as authority over host, capability, skill, mode, repo, role, or worker decisions.

## Scope
- Ignore legacy parent entries with deprecation warnings until exact entries are reviewed into session/repo-scoped rules; never auto-convert `*`.
- Deliver explicit `WorkerGrant` records through a protected parent/RPC channel, checked against current parent/role/mode/repo policy and trusted worker/run/task binding. Disconnected workers pause capability execution; sensitive/unknown calls fail closed.
- Treat historical override/skill-unlock entries as evidence only. Any retained settlement escape requires explicit user activation, audit, and a soft-workflow-only scope.

## Exclusions
No interim legacy fallback, ambient wildcard, caller-supplied grant, auto-conversion, or dual authorization path. Do not physically delete legacy parsers/plumbing or perform §7.8 documentation cleanup before the migration-release gate; disabling their authority and warning users is this ticket's outcome.

## Acceptance criteria
- [ ] Legacy parent entries including `*` cannot allow anything; warnings and the user-invoked report list exact entries, and reviewed conversion produces only the approved exact scope.
- [ ] Caller-supplied worker capabilities alone prompt/deny rather than launch with authority; an explicit narrowed grant works only for its bound run/task, and disconnection fails closed until refresh.
- [ ] Override attempts and historical entries bypass no host/capability/skill/mode/repo/role/worker ceiling; any retained escape is explicit-user, audited, and unable to override authorization.
- [ ] Existing Q6 user workflows remain available and no old hook forms a second allow path.

## Validation
Add red→green regressions at the public legacy-config migration-report and parent/RPC authorization seams with fixture environment entries, override calls, historical unlocks, and worker launch records. Run `node --test <actual-new-test-path>` before/after implementation. Include `*`, exact-entry conversion, broader worker requests, cross-run/task replay, disconnect, every override ceiling, and fallback-path negative cases; inspect the dispatch diff for any remaining old allow hook and record actual commands/results.
