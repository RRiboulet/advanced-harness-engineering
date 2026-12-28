---
id: "wave2-08"
status: done
blocked-by: ["wave2-07", "wave2-06"]
---

# wave2-08: Compact cacheable context without losing capabilities

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R6
**Blocked by:** wave2-07, wave2-06
**Status:** done
**Conflict group:** shared context/static prompt/tool/skill files and timed runs (serialize with wave2-06/07/15)

## Scope
Using wave2-07's baseline and wave2-06's guidance interface, reduce injected first-request context (system prompt, tool definitions, skills listing, instruction/context delta) against vanilla and `1a88337` while preserving safety/workflow guarantees and capability reachability. Keep static prefixes byte-identical per config across turns; keep dynamic state in append-only bounded deltas (UCE-13) with recorded rebuild reasons and measured-or-unknown cache reporting; never rewrite the stable prefix for temporary state. Keep all extension tools, model/user skills, delegation/review gates, and safety behaviors available (on-demand discovery where appropriate); route/link large strategy documents instead of injecting them. The proposed >=20% reduction remains directional, not a commitment.

## Exclusions
No savings by deleting/hiding capabilities/rules/skills/tools; no stable-prefix rewrite for temporary state; no competing context store/rebuild path; no large strategy-doc injection; no savings claim without before/after or from `chars/4`/live data alone; no replacing existing owners; no safety/workflow weakening; no live spend without R2 authorization.

## Acceptance criteria
- [x] Before/after measurement under the same fixture/protocol shows reduced total context vs `1a88337` and vanilla with no capability or safety loss; any 20% figure is reported only as a proposal.
- [x] Static prefixes remain cache-stable per config; dynamic state stays append-only bounded with recorded rebuild reasons and unknown cache accounting; tool/skill/gate inventory remains reachable and large strategy docs are not injected.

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

## Evidence

### Revision, opt-in interface, and protocol

- **Code revision:** `bef69397d3e867d9eed6f3213755c43be0fa1d39` (branch `feature/wave2-adaptive`; `node tools/branch-base.mjs` exit 0: descends from origin/dev, carries 35 commits). Evidence edit is docs-only after the tested code revision; no push, live spend, default promotion, or approval.
- **Opt-in details for wave2-14:** all compaction is gated on `PI_HARNESS_ADAPTIVE=1` (exactly `1`; unset/other unchanged). `tools/bench/offline-paired.mjs` now has explicit `--candidate`, which injects `PI_HARNESS_ADAPTIVE=1` only into the harness arm env (minimal isolated env; vanilla arm and default harness get no flag). `run.mjs` candidate wiring remains `--env PI_HARNESS_ADAPTIVE=1` on the harness arm; wave2-14 owns three-arm wiring and must not apply the env to vanilla/default.
- **Code changes:** adaptive candidate compacts the model-invocable skills listing into a cache-stable static `sections.skills` line list (names, full descriptions, resolvable common-root locations; locked `disableModelInvocation` skills stay excluded), compacts candidate delegation section/directives, keeps model-judged guidance/no deterministic router, compacts extension tool descriptions (`subagent`, `todo`, `web_search`, `web_fetch`), and exposes `web_search`/`web_fetch` on demand through active `codemode`/`tool_search` discovery. Default config/prompt/tools/safety/verification/review gates and all skills/tools stay unchanged/reachable; no tool/skill/gate removed.
- **Commands:** `node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 --work-dir /tmp/w2-context-1a88337 --out /tmp/w2-context-1a88337.json` and `node tools/bench/offline-paired.mjs --ref bef6939 --runs 2 --candidate --work-dir /tmp/w2-context-bef6939 --out /tmp/w2-context-bef6939.json` — both exit `0`, `failures: []`, `repeatStability` both arms `stable: true` with no mismatches. Host load recorded `1.48 1.02 0.99` baseline / `1.48 1.03 1.00` candidate (2 vCPUs), Pi `1.12.0`, Node `v24.22.2`, Linux `7.0.0-1016-oracle arm64`. Token-free localhost stub, clean fixtures (`fixtureClean: true`, 1a88337 tree `d96413b0…`, candidate tree `e17cb8db…`), no live provider/network/credential use.

### Before/after first-request breakdown (two runs, deterministic)

| Metric | Vanilla (both refs) | Harness 1a88337 default | Candidate bef6939 (`PI_HARNESS_ADAPTIVE=1`) | Candidate vs 1a88337 |
|---|---:|---:|---:|---:|
| Request body bytes | 13,069 | 28,659 | 24,287 | **-4,372 (-15.25%)** |
| System prompt chars | 9,826 | 15,890 | 13,488 | -2,402 (-15.12%) |
| Tool definitions | 4 tools / 2,841 B | 9 tools / 9,199 B | 7 tools / 7,420 B | -1,779 B (-19.34%) |
| Skills section chars | absent | 5,075 | 2,889 | -2,186 (-43.07%) |
| Context-delta message chars | 0 | 2,940 | 2,823 | -117 (-3.98%) |
| `chars/4` heuristic | 3,266 | 7,161 | 6,067 | -1,094 (-15.28%) |

- **Hashes:** candidate system prompt `52142bbccf47503de24ce519d6722c8726121b83001bc8a0e213412f1f287405` (stable both runs), tools `26f74397c50c9b6556778fcada1e596cb736fb2c2d63b9ae46f1cb937edd8f00`, delta message per run `d1b61cd9…`/`356c596c…` (fresh delta id), prompt message unchanged `97c08327…`; baseline system `fe3e4016…`, tools `e3dfbe8f…`. Candidate request body hashes `2df1fed1…`/`d740a9e4…` vary only by fresh context-delta id, while size and deterministic fields repeat exactly. Vanilla request body `6d734c11…` stable both runs.
- **Inventory/reachability:** candidate toolNames `read,bash,edit,write,codemode,subagent,todo` (web_search/web_fetch reachable through active codemode discovery); all 16 model-invoked skills retained in compact section with full descriptions and resolvable locations; locked skills excluded; delegation section retains all roles, role tools/thinking, delegation rules, verification/review/security gates, override/escape; no strategy-document bodies injected.

### Tests and limitations

- Focused validation: `node --test .pi/extensions/subagent/test/wave2-08-compact-context.test.ts tools/bench/offline-paired.test.mjs .pi/extensions/subagent/test/extension-load.test.ts` -> 54 pass, 0 fail; context-delta/compact-snapshot suite (4 files) -> 39 pass, 0 fail; focused orchestrator delegation tests (formatDelegationSection/wave2-06/Ticket 01–03) -> 44 pass, 0 fail; `web-search.test.ts` + `todos-tool.test.ts` -> 287 pass, 0 fail; `git diff --check` clean. No full suite or timed profiling run.
- **Actual delta vs aspiration:** the proposed >=20% reduction was an aspiration, not a commitment, and is **not reached**: actual request-body reduction is 15.25% (15.12% system prompt, 19.34% tools). No performance/approval claim is made.
- **Limitations:** only first request measured on localhost OpenAI-completions shape; `chars/4` is heuristic not tokenizer/cost; fixture paths/commit content lengths are baked into bytes; candidate uses paired pinned fixture at its own commit (same protocol/path length, clean export) while `1a88337` baseline uses its pinned fixture; no live acceptance/efficiency evidence (`BENCH-01` remains blocked), and default promotion/rollback approval remains pending wave2-15/16/17.
