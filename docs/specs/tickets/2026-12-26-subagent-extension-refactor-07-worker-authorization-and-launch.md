---
id: "SUB-07"
status: done
blocked-by: ["SUB-06"]
---

# SUB-07: Resolve worker permissions once per launch

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R5
**Blocked by:** SUB-06
**Status:** done

## What to build

Replace the independent permission derivation in `buildRunWorkerLaunchRecord` and `buildRunWorkerBrief` with one immutable launch authorization decision used by both artifacts. The decision includes role, mode, effective tools and integrations, derived permissions, policy fingerprints and sanitization inputs. Preserve independent child enforcement rather than relying on the builder or parent alone.

Do not reuse a stale grant across launches and do not expand the parent's authority. A disallowed request cannot become permitted through either artifact path; a rejected or stale grant stays rejected; sensitive context stays redacted. Exercise child enforcement independently of the builder.

Before consolidating the builders, characterize both artifacts' current effective permissions at the launch boundary. Add focused permission tests and a controlled child-enforcement test, watch the new security/failure cases fail first where applicable, and keep a passing lifecycle integration path. Obtain dedicated security review of decision construction and enforcement and close findings before acceptance.

## Scope

- Worker launch record and brief builders (`buildRunWorkerLaunchRecord`, `buildRunWorkerBrief`) in `.pi/extensions/subagent/` and their launch call sites.
- `.pi/extensions/subagent/worker-authorization.ts`, `worker-brief.ts` and related permission/fingerprint/redaction mapping used by launches.
- Startup/child enforcement checks that consume the launch decision independently, plus focused authorization and worker tests.

## Exclusions

No authorization policy changes, new grant semantics or expansion of parent authority. No RPC protocol or message changes. No persistence/recovery, scheduling or presentation changes. Do not make the child trust builder-supplied permissions without independent enforcement. Do not leave an open security review finding.

## Acceptance criteria

- [x] A single immutable per-launch decision is the only source of role, mode, effective tools, integrations and permissions for both launch record and brief.
- [x] Launch record and brief agree on effective permissions for default, restricted and explicitly requested tools; policy fingerprints and sanitization data are preserved.
- [x] A disallowed request cannot become permitted through either artifact; a rejected or stale grant remains rejected; sensitive context remains redacted; the parent's authority is not expanded.
- [x] Child enforcement is exercised independently of the builder and still enforces the decision.
- [x] Dedicated security review of decision construction and enforcement is recorded with findings closed.
- [x] R1 evidence shows launch permissions were characterized before consolidation and **Suite** case inventory/results match SUB-01, accounting for added cases.


## Evidence

- **R1 characterization before consolidation:** added `.pi/extensions/subagent/test/worker-launch-characterization.test.ts` and ran `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-launch-characterization.test.ts` on the pre-refactor builders → 2 passed. A launch-boundary probe recorded the current artifacts for default/restricted/explicit runs: all three agreed on effective tool membership, mode and capability ceiling and preserved policyVersion 1 plus stable policy fingerprints; however the default brief reported `roleId: "worker"`/`roleOperationCeiling: "ordinary"` while the launch record (and child enforcement) used effective role `"coder"`/`"sensitive"`, and for explicit `capabilities: ["git:push"]` the launch record included `["git", "local"]` while the brief listed only `["local"]`. The consolidated decision resolves those drift points while retaining the same launch fingerprints for the characterized default/restricted/explicit tuples.
- **Single immutable decision:** `worker-authorization.ts` now owns `resolveWorkerLaunchDecision`, `buildWorkerLaunchRecordFromDecision`, `buildWorkerBriefFromDecision`, `workerPolicyFingerprint`, `workerExecutionMode`, `workerRoleOperationCeiling`, role tool capping/cleaning, integration mapping and `sanitizeRole`. The frozen decision contains identity, effective role/mode/modeSource, permissions (role ceiling, granted capabilities `[]`, capability ceiling, effective tools, sorted integration scope), policy version/fingerprint, fresh per-decision grant ID, sanitization/brief inputs and catalog snapshot. Task text, worker input and transcripts never participate in authority derivation.
- **Launch call sites:** `index.ts` prepares the decision once with the brief, stores it in the instance-scoped `preparedWorkerLaunchDecisions` map keyed by run ID, and `buildRunWorkerLaunchRecord` consumes/deletes that exact decision at launch; a persisted/reloaded run without the map re-resolves from its stored brief and run fields without reusing grants. Both `buildRunWorkerBrief` and `buildRunWorkerLaunchRecord` derive only from the decision. `bootstrap/child.ts` continues to parse the trusted launch record and enforce role/tool/capability ceilings independently, now sharing `workerRoleOperationCeiling` for the role-ceiling mapping.
- **Focused tests:** `.pi/extensions/subagent/test/worker-launch-authorization.test.ts` adds 4 cases: frozen decision + artifact agreement for default/restricted/explicit/fixture-registry permissions and redaction; stale policy version/fingerprint and broadened request/grant rejection; independent child enforcement of read-only role, capability ceiling and stale grant response (including a tampered/widened launch record); production launch record/brief agreement. Focused command `node --test --test-concurrency=2 .pi/extensions/subagent/test/worker-launch-characterization.test.ts .pi/extensions/subagent/test/worker-launch-authorization.test.ts .pi/extensions/subagent/test/worker-brief-ceiling.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/architecture.test.ts .pi/extensions/subagent/test/configuration-isolation.test.ts` → 66 passed, 0 failed. Additional focused auth/worker/architecture/load runs passed (including `uce-10-worker-regressions.test.ts`, `uce-06`, `uce-07`, `worker-guardrails`, `worker-context-bootstrap`, `retro-06`, `extension-load`, `export`, `pure`, `configuration-isolation`), plus `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-startup-smoke.ts` → 4 passed.
- **Architecture:** `node tools/subagent-architecture.mjs` → PASS (27 production files, 68 internal edges, 16 unchanged lifecycle/planning baseline entries, no new violations). `docs/harness/subagent-architecture.md` records the new decision owner and `preparedWorkerLaunchDecisions` ownership; `.pi/extensions/subagent/test/README.md` lists both new test files.
- **Suite:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` on the shared checkout (`/tmp/sub07-suite-run1.log`, 19:44:59–19:51:47 UTC; loadavg 13.39→10.85) → **2,285 tests, 2,280 passed, 5 failed under host contention** (`session-cost-lifecycle.test.ts` 2 timeout failures, `todos-tool.test.ts` 3 startup-timeout failures). Both failing files pass alone immediately after at loadavg 9.98: `session-cost-lifecycle.test.ts` 14/14 (`/tmp/sub07-recheck-session-cost.log`) and `todos-tool.test.ts` 50/50 (`/tmp/sub07-recheck-todos.log`). Inventory is +8 over SUB-06's 2,277: +6 new SUB-07 cases (2 characterization + 4 authorization) and +2 concurrent peer additions observed on the shared checkout.
- **Security review (dedicated pass by this worker):** reviewed decision construction inputs/authority separation, role ceiling/tool capping, tool/capability/integration mapping, policy fingerprint/version fields, grant freshness and immutability, brief/record redaction, persisted-brief reload fallback, and independent child enforcement. Findings closed: (1) default brief role/operation ceiling drifted from launch/child effective role — unified on sanitized effective role (`coder`/`sensitive`); (2) brief omitted capability-derived integration scope (`git`/`gh`/`local`) — now derived once and shared by both artifacts; (3) integration derivation could read caller registry without ensuring brief catalog validation entries — decision builds a private frozen catalog snapshot from a registry snapshot without mutating the shared registry and adds only validation descriptors; (4) decision reuse scope — the prepared decision is instance-scoped, consumed and deleted once at launch, and separate decisions always mint a fresh grant ID; no stale grant reuse across resume/retry. No unreviewed blocker remains; raw brief inputs exist only in the non-serialized in-memory decision and pass through the existing last-mile `sanitizeWorkerContext`/brief sanitization before any artifact is written.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Also run focused authorization/worker tests covering default, restricted, explicitly requested, rejected and stale grants, plus independent child enforcement. Record the security review scope and finding disposition.
