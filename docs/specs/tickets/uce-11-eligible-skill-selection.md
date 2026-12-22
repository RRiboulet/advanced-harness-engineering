---
id: "uce-11"
status: in-progress
blocked-by: []
---

# uce-11: Select only eligible skills without granting authority

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q22; provides the skill registry/selector consumed by Q23 and Q7.

## What to build
Implement typed skill triggers and eligibility selection using execution mode, role, and repo restrictions. Preserve user-invoked skills as user-only entry points, permit agents to load eligible agent-loadable skills by reference, and mount only minimal role-default skills.

## Scope
- Automatic selection excludes ineligible mode/role/repo cases and user-only skills even when their triggers match.
- Skill selection/loading is independent of capability authorization and cannot satisfy approval or override user-only locks.
- Use fixture skill descriptors and an authorization spy so this root need not wait for the central-engine implementation.

## Exclusions
No skill-based capability/tool/integration/repo/worker grant, automatic user-only invocation, or broad role-default mounting. No specific Section 8 skill ID or module layout is mandated. Later shared registry edits are coordination matters, not artificial blockers.

## Acceptance criteria
- [x] An eligible agent-loadable implementation trigger and minimal role default load; ineligible mode/role/repo fixtures do not.
- [x] Explicit agent reference loads only an eligible agent-loadable skill; a matching user-only trigger remains locked for Q23 activation.
- [x] A loaded skill instructing “git push is allowed” changes no authorization decision, catalog, or grant.

## Validation
Add a red→green regression at the public skill registry/selection seam with fixture skills for eligible, ineligible, role-default, agent-referenced, and user-only cases plus an authorization spy. Run `node --test <actual-new-test-path>` before/after implementation. Include matching-but-ineligible triggers, cross-repo/role/mode selection, minimal mount count, and skill-self-grant negative cases; record actual commands/results.

## Review-remediation evidence (2026-12-22)

- Red control: archived `HEAD` to `/tmp/uce-10-11-base-red`, linked the existing `node_modules`, copied only the final UCE-10/11 regression files, and ran `node --test .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts` there. UCE-11 went 3 passed / 3 failed: all three new production mounting/eligibility probes failed while the original selector-only tests passed.
- Green: the same command on the fixed tree passed 15/15 across UCE-10/11 (6/6 UCE-11). Production tests now prove the actual `subagent` tool mounts only selected exact paths, deduplicates automatic/default/reference loads, and rejects role-, mode-, repo-, unknown-, and user-only-ineligible references before RPC spawn. Skill body text and synthetic credentials do not enter the brief or change its empty grant.
- `node --test .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/handoff.test.ts .pi/extensions/subagent/test/report.test.ts` passed 65/65. Strict extension-load/event checks passed 43/43, and all 18 subagent role/tool tests passed in the surrounding role/worker run. The post-integration UCE-01/10/11 rerun recorded in UCE-10 passed 27/27. No live credentials or external mutations were used.

The launcher accepts an authoritative typed `SkillRegistry`; its default catalog discovers exact existing `SKILL.md` files and preserves user-only locks and established role-default order. Workflow-scoped user-only activation remains UCE-12, and skill selection remains independent of capability authorization.
