---
id: "uce-06"
status: ready
blocked-by: ["uce-02", "uce-05"]
---

# uce-06: Unify parent/worker authorization and cap role profiles

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q3; composes Q1 and Q15 across every call path.

## What to build
Use the same versioned authorization engine and decision contract in parents and workers for direct, nested codemode, MCP, extension, and delegated calls. Treat role profiles as ceilings and intersect user grants, role, execution mode, repo restrictions, and explicit worker grants.

## Scope
- Bind authorization to trusted execution/launch context, including parent tool-call identity where applicable; worker-controlled environment, parameters, tools, and capabilities cannot widen it.
- Apply the same intersection to nested delegation and existing/new workers without allowing transcript content or role briefs to grant authority.
- Keep `orchestrator/events.ts` as a cross-extension import path, not a second engine.

## Exclusions
No path-specific authorization, classifier-as-allow, role-as-grant, or worker self-amplification. Shared policy/RPC/handoff files with uce-02, uce-05, and uce-10 require hunk coordination and focused reruns, not extra ticket blockers.

## Acceptance criteria
- [ ] The same fixture operation through parent, worker, nested codemode, MCP, and nested delegation returns the same central decision, versions, and matched sources for identical scopes.
- [ ] A parent capability omitted from a worker or read-only role denies on every direct/nested path.
- [ ] Worker requests to widen tools/capabilities or alter environment/parameters change no decision; nested delegation cannot amplify access.

## Validation
Add a red→green regression at the public parent/worker dispatch seam, invoking one instrumented fixture operation through every required path with identical and deliberately different scopes. Run `node --test <actual-new-test-path>` before/after implementation. Include worker-controlled widening, nested delegation, role/mode/repo intersections, and decision-contract comparison as negative cases; do not represent direct-only coverage as nested proof.
