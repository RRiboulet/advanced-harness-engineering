---
id: "uce-02"
status: ready
blocked-by: ["uce-01", "uce-04"]
---

# uce-02: Classify sensitive, hostile, and unknown operations fail-closed

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q1, Q8, Q9, Q17; migration §7.1; failure cases for unknown classifiers, missing UI, and secrets.

## What to build
Add distributed operation classifiers while retaining the existing shell detectors as adapters. Preserve explicit treatment of `git:push`, `gh:write`, `env:deploy`, and `system:sudo`; classify credential-store access, Jira reads and every Jira write, other external mutations, and MCP operations. Keep hard-host protections non-overridable, default unknown external mutations to unknown, and honor read-only declarations only for user-trusted integrations.

## Scope
- Ordinary edit/test calls avoid capability prompts only when workflow, mode, role, and repo policy permit; sensitive parent/worker and direct/nested calls require explicit scoped approval before side effects.
- Unknown external calls stop before process launch, network I/O, or mutation; deny/once/session choices remain exact-scope and no approval can bypass explicit `review`/`plan` ceilings.
- Redact synthetic secrets from prompts, errors, logs, artifacts, worklog entries, deltas, and usage records. Missing UI/headless sensitive calls deny with a readable activation path, never ambient wildcard authority.

## Exclusions
No real credentials or external mutations, no claim to detect every obfuscated shell program, and no general sandbox. Section 8's proposed new capability IDs are optional; the four existing IDs and required behavior are not.

## Acceptance criteria
- [ ] Each existing sensitive class, a fake credential read, and every mocked Jira write requires approval; no sensitive side effect precedes approval and ordinary permitted edit/test calls do not prompt.
- [ ] A protected host command denies even with an allow rule and override present; no override path remains.
- [ ] An unknown fixture call fires no spy before approval and returns a structured rejection/remedy; deny fires none, once fires exactly one scoped call before requiring new approval, and session reuse works only inside its approved scope.
- [ ] In explicit `review` and `plan`, unknown calls with approval present still deny before the spy; untrusted and repo-trusted read-only claims require approval, user-trusted read-only handling remains subject to other policy, and `/permissions explain` identifies the trust source.
- [ ] Synthetic sentinels are absent from every observable output, and headless sensitive calls fail closed with an activation remedy.

## Validation
Exercise the public classifier plus authorization/prompt-adapter seam using disposable MCP, Jira, credential-file, host-command, and side-effect-spy fixtures. Record a red run for each missing classification/ceiling before implementation and a green run afterward with `node --test <actual-new-test-path>`. Include direct/nested/worker paths, deny/once/session choices, untrusted read-only claims and trust-source explanation, approval-present mode ceilings, missing UI, artifact/output sentinel-leak negative cases; never use live services or secrets.
