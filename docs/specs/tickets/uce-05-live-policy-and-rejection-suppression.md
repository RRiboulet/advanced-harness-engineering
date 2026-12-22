---
id: "uce-05"
status: ready
blocked-by: ["uce-04"]
---

# uce-05: Propagate live policy and structure rejection suppression

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q16, Q18; stale-worker, disconnected-channel, and duplicate-attempt failure cases.

## What to build
Propagate permission, mode, role, skill, and catalog-restriction versions to the next parent and existing idle/busy RPC worker execution, including nested calls and compaction. Add structured rejections and workflow/repo/operation-scoped duplicate suppression without rerouting.

## Scope
- Never rewrite in-flight/completed action records. A worker that cannot obtain the new version pauses capability execution with a structured update remedy and recovers on a valid update.
- Every rejection records `source`, `decidedBy`, `retryable`, `remedy`, and a secret-free `equivalenceKey` excluding volatile call/run IDs.
- Suppress equivalent nonretryable rejections after the first visible rejection and record a suppression count. Changed operation classes are evaluated independently; only explicitly retryable failures may use Q5's bounded workflow.

## Exclusions
Suppression never retries a denial, hard-host block, or ambiguous mutation and never automatically selects another tool, shell, worker, or the parent. Stale/malformed authorization is not soft operational degradation.

## Acceptance criteria
- [ ] After a live repo deny, prior records remain unchanged and the parent's and existing worker's next direct/nested calls use the new policy version.
- [ ] An unreachable/stale worker fails closed with an update remedy rather than using stale approval; a valid update removes the pause.
- [ ] Equivalent direct and nested denials with different volatile IDs produce one visible structured rejection, a recorded suppression count, no spy side effects, and no reroute; a changed operation class is decided independently.

## Validation
Exercise the public policy-channel and decision/rejection-log seams with a controllable fixture RPC worker, busy/idle transitions, nested calls, compaction, and spies. Capture red before implementation and green afterward via `node --test <actual-new-test-path>`. Include stale version, disconnect/reconnect, duplicate direct/nested delivery, changed-class, secret-redaction, and forbidden-reroute/retry negative cases; identify any real-worker check as deferred to uce-18 rather than claiming it here.
