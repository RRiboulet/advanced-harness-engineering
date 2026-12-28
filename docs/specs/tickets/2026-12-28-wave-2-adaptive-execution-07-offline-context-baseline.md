---
id: "wave2-07"
status: ready
blocked-by: []
---

# wave2-07: Record the offline first-request context baseline

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R6
**Blocked by:** None
**Status:** ready
**Conflict group:** offline context measurement and timing (serialize with wave2-08/15)

## Scope
Measure token-free total injected first-request context (system prompt, tool definitions, skills listing, instruction/context delta) against vanilla and the `1a88337` baseline using the preserved localhost stub protocol and clean fixture. Record revision, command, versions, host load, deterministic sizes/hashes, tools/skills inventory, and limitations, disclosing the `chars/4` heuristic limitation. Independent offline work with no live data.

## Exclusions
No live model/network/token spend/credentials/real profiles; no deleting/hiding capabilities, rules, skills, or tools; no stable-prefix rewrite or competing context store; no savings claim without before/after measurement; no `chars/4` as tokenizer/live cost; no directional 20% target as a commitment.

## Acceptance criteria
- [ ] Baseline record includes the `1a88337` comparison, vanilla delta, system/tools/skills/context breakdown, versions, host load, deterministic hashes, and limitations; repeated runs confirm stable sizes/hashes.
- [ ] Tools/skills inventory and first-request inspection are recorded without altering production defaults or claiming live efficiency.

## Failure conditions
- Live call/credentials, capability removed to shrink size, stable prefix rewritten for temporary state, competing context owner, unmeasured savings, `chars/4` claimed as live cost, or a threshold promoted to commitment.

## Validation
```sh
node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 --work-dir /tmp/w2-context-<rev> --out /tmp/w2-context-<rev>.json
```
Manual: compare deterministic sizes/hashes across runs; inventory tools/skills and inspect the first-request body; check no live provider call or credential use.

## Evidence
_Pending — record revision, commands, deterministic artifact/sizes/hashes, host load, and limitations._
