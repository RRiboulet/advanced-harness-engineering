---
id: "uce-11"
status: ready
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
- [ ] An eligible agent-loadable implementation trigger and minimal role default load; ineligible mode/role/repo fixtures do not.
- [ ] Explicit agent reference loads only an eligible agent-loadable skill; a matching user-only trigger remains locked for Q23 activation.
- [ ] A loaded skill instructing “git push is allowed” changes no authorization decision, catalog, or grant.

## Validation
Add a red→green regression at the public skill registry/selection seam with fixture skills for eligible, ineligible, role-default, agent-referenced, and user-only cases plus an authorization spy. Run `node --test <actual-new-test-path>` before/after implementation. Include matching-but-ineligible triggers, cross-repo/role/mode selection, minimal mount count, and skill-self-grant negative cases; record actual commands/results.
