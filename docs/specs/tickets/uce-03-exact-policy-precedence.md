---
id: "uce-03"
status: ready
blocked-by: ["uce-01"]
---

# uce-03: Add exact versioned policy files and strictest-wins precedence

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q11, Q14, Q15; migration §7.2; malformed-file and invalid-repo-rule failure cases.

## What to build
Introduce readable, versioned global/session/repo permission files with atomic updates and reload. Trusted users may add exact typed rules; repository configuration may only restrict and cannot grant, confer trust, or widen role/mode/worker ceilings. Compose all applicable ceilings by intersection so every deny beats every allow.

## Scope
- Support exact capability, tool, integration, and repo IDs and combinations that narrow a grant; validate IDs against registry/repo identity.
- Reject regexes, globs, wildcards, and a new DSL with readable warnings and no effect.
- Protect policy files and decisions from agent-authored grants, deletion, or override. Malformed/unreadable files fail capability execution closed with a file/version remedy rather than silently dropping restrictions.

## Exclusions
Do not copy policy into `workflow-schema.md` or create a second decision engine. Section 8's concrete file paths and repo-identity default are proposals; use reviewed canonical identities and locations that satisfy the Q requirements.

## Acceptance criteria
- [ ] Exact capability/tool/integration/repo rules and narrowed combinations match only their named targets; `git:.*`, globs, and `*` warn and have no effect.
- [ ] A trusted-user exact rule loads; repo allow/trust constructs are ignored with visible warnings while a valid exact repo deny remains effective.
- [ ] Conflicting global/repo/session rules plus role, mode, hard-host, and worker ceilings all deny and report every applicable `matchedRuleIds` source.
- [ ] Agent write/override attempts cannot remove a deny or grant access; malformed/unreadable files fail closed and a valid live update recovers execution.

## Validation
Add red→green regressions at the public policy-file loader and central decision seam using temporary global/session/repo fixtures. Run `node --test <actual-new-test-path>` before and after implementation, covering every exact granularity, invalid patterns, repo amplification, agent writes, conflicting layers, malformed JSON, unreadable files, valid reload, and canonical repo identity across linked worktrees and non-git directories. Record actual commands; no existing suite is presumed to cover these cases.
