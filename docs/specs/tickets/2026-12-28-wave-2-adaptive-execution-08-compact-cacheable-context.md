---
id: "wave2-08"
status: ready
blocked-by: ["wave2-07", "wave2-06"]
---

# wave2-08: Compact cacheable context without losing capabilities

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R6
**Blocked by:** wave2-07, wave2-06
**Status:** ready
**Conflict group:** shared context/static prompt/tool/skill files and timed runs (serialize with wave2-06/07/15)

## Scope
Using wave2-07's baseline and wave2-06's guidance interface, reduce injected first-request context (system prompt, tool definitions, skills listing, instruction/context delta) against vanilla and `1a88337` while preserving safety/workflow guarantees and capability reachability. Keep static prefixes byte-identical per config across turns; keep dynamic state in append-only bounded deltas (UCE-13) with recorded rebuild reasons and measured-or-unknown cache reporting; never rewrite the stable prefix for temporary state. Keep all extension tools, model/user skills, delegation/review gates, and safety behaviors available (on-demand discovery where appropriate); route/link large strategy documents instead of injecting them. The proposed >=20% reduction remains directional, not a commitment.

## Exclusions
No savings by deleting/hiding capabilities/rules/skills/tools; no stable-prefix rewrite for temporary state; no competing context store/rebuild path; no large strategy-doc injection; no savings claim without before/after or from `chars/4`/live data alone; no replacing existing owners; no safety/workflow weakening; no live spend without R2 authorization.

## Acceptance criteria
- [ ] Before/after measurement under the same fixture/protocol shows reduced total context vs `1a88337` and vanilla with no capability or safety loss; any 20% figure is reported only as a proposal.
- [ ] Static prefixes remain cache-stable per config; dynamic state stays append-only bounded with recorded rebuild reasons and unknown cache accounting; tool/skill/gate inventory remains reachable and large strategy docs are not injected.

## Failure conditions
- Deleting/hiding a required capability/rule/skill/tool, rewriting the stable prefix for temporary state, adding a competing store, injecting large strategy docs, unmeasured savings, `chars/4`/live-only claims, weakening safety/workflow, or unauthorized live spend.

## Validation
```sh
node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 --work-dir /tmp/w2-context-<rev> --out /tmp/w2-context-<rev>.json
node --test .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/runtime/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts
```
Manual: inventory tools/skills before/after and inspect the first-request body for no large strategy-document injection; apply the >=20% check only as a proposal.

## Evidence
_Pending — record revision, commands, before/after results, inventory, and limitations._
