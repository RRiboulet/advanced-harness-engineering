---
id: "onb-01"
status: done
blocked-by: []
---

# onb-01: Inspect prerequisites without changing the host

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §1

## Scope
Reconcile the read-only probes in `scripts/bootstrap.sh` with the host matrix.

## Exclusions
Installation and live authentication.

## Acceptance criteria
- [x] Report OS, architecture, WSL/container, shell/PATH, package manager, Git, Node, npm, Pi, agent directory, registrations, provider readiness and optional gh, Docker and tmux.
- [x] Distinguish required failures, optional gaps, conflicts and unknowns. Unsupported hosts get safe guidance.
- [x] `--check` never prompts, installs, writes, contacts providers or prints seeded secrets.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` with fake commands and isolated homes. Compare empty and populated PATHs, process logs and before/after filesystems.

Result: `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` — 31/31 passing; `bash -n scripts/bootstrap.sh` clean.

Notes: `--check` now detects container context, validates non-empty `auth.json`, redacts URL credentials/query tokens in conflict output, and never invokes `gh auth status` (local env/config presence only). Coverage includes sparse PATH with before/after filesystem snapshot, unsupported-host guidance, container probe, privacy, malformed markers, and empty-auth readiness.

Limitations: probes run against fake executables/sandboxed homes only; native host smoke checks and real provider auth/network behavior are outside this ticket.
