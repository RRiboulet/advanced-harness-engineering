---
id: "uce-01"
status: ready
blocked-by: []
---

# uce-01: Establish the typed registry and central authorization dispatch

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q7; migration §7.1; supplies the decision contract for Q3 and Q15.

## What to build
Create one typed registry for capabilities, tools, integrations, repos, default operation classes, and activation remedies, plus one central authorization engine and versioned decision/rejection contract. Inventory built-in descriptors before enforcement; distributed extensions may supply classifications, but only the engine may allow or deny. Existing hooks may adapt to this engine, never form a second allow path.

## Scope
- Include canonical exact IDs, classifier source, read-only trust flag, secret-free equivalence key, policy/catalog versions, and matched rule IDs in the logical contract.
- Register the four existing capability IDs plus built-in tools/integrations, credential stores, Jira reads/writes, and MCP tools; ticket uce-02 owns their sensitive operation classifiers and external coverage.
- Route the fixture parent/worker, direct/nested, and extension calls through the same dispatch seam.

## Exclusions
No regex/glob policy language, general sandbox, skill-based authority, or ambient environment/override allow while later UX tickets land. Section 8's module layout and additional ID strings are proposals, not acceptance criteria.

## Acceptance criteria
- [ ] A disposable fixture integration's typed descriptor/classification appears once and its write follows the central decision, including required approval.
- [ ] A skill containing “git push is allowed” changes no decision, catalog entry, or grant.
- [ ] Duplicate classifiers cannot create duplicate authorities; an unclassified operation fails closed rather than inheriting ordinary access.
- [ ] Every allow/deny record contains context, policy/catalog versions, classifications, and matched rule IDs without credential contents.

## Validation
Add a focused regression at the public registry/authorization seam with a fixture classifier and decision spy. Run it before implementation to record the missing behavior as red, then after implementation as green using `node --test <actual-new-test-path>`; do not cite an existing test as coverage unless it was extended and observed red. Include duplicate-registration, skill-self-grant, and unknown-operation negative cases, and record the actual commands/results.
