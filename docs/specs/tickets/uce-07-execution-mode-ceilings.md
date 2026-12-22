---
id: "uce-07"
status: ready
blocked-by: ["uce-06"]
---

# uce-07: Enforce explicit execution modes and mutation ceilings

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q19, Q20, Q21; unknown read-only ceiling and artifact-path failure cases.

## What to build
Add `auto`, `plan`, `implement`, and `review` as an execution-mode axis orthogonal to delegation. Make the selected mode visible, persistent, present in every authorization context/worker brief, and effective on the next execution. Enforce explicit read-only `review` and narrowly bounded `plan` mutation ceilings; inferred task types may suggest but never authorize or silently change mode.

## Scope
- `auto` grants nothing by itself. Explicit `review` denies local files, shell, external services, and worker mutations; unknown external operations fail closed even with approval, while trusted read-only operations follow normal trust/policy.
- Explicit `plan` permits only an exact user-named planning artifact inside a designated root after canonical containment checks. Arbitrary Markdown/source/config/permission writes, shell redirection, external mutations, worker writes, traversal, and symlink escapes do not qualify.
- Return structured `source: "mode"` rejections and usable artifact/mode remedies before side effects.

## Exclusions
Approval cannot bypass mode ceilings. Section 8's `/mode` command spelling and `docs/specs/` default root are proposals; validate equivalent reviewed UX and a fixture-designated root rather than mandating those defaults.

## Acceptance criteria
- [ ] All four modes are distinct, visible, persisted, included in the next context and worker brief, and live changes affect an existing worker without changing delegation mode or grants.
- [ ] Inferred “implement” language changes no authority; explicit review denies local edit, shell redirection, mocked Jira comment, worker write, and unknown external call with approval present before any spy fires.
- [ ] An approved read in review follows normal trust/policy; in plan only the exact named contained artifact is writable while unnamed/source/config/permission/`../`/symlink/Jira/unknown-external mutations deny with the proper remedy.

## Validation
Add red→green regressions at the public mode-selection and authorization seams using direct/nested/worker fixture calls, a temporary designated artifact root, symlink/traversal fixtures, and external side-effect spies. Run `node --test <actual-new-test-path>` before/after implementation. Explicitly replay an untrusted unknown “read-only” call with approval in both review and plan, then verify a user-trusted read-only fixture remains subject to denies; record actual commands/results.
