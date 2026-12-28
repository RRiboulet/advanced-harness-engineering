---
id: "onb-02"
status: done
blocked-by: ["onb-01"]
---

# onb-02: Install approved dependencies and register the checkout once

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §2

## Scope
Use preflight results to offer individual actions and verify their postconditions.

## Exclusions
First-run invitation policy and automatic privilege escalation.

## Acceptance criteria
- [x] Declining an optional tool does not prevent setup. No unapproved installer runs.
- [x] Install by local checkout path, not a second Git registration. Explain conflicts, unsupported actions and Pi startup/authentication.
- [x] A failed command or missing registration reports failure. Retry neither duplicates registration nor repeats successful installs.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` with fake commands and isolated homes. Simulate refusal, nonzero exit, false success, existing registration and two successful runs.

Result: `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` — 31/31 passing; `bash -n scripts/bootstrap.sh` clean.

Notes: validated refusal/decline paths, `--no-prompt`, optional-tool decline, failed and unverified install rollback/retry, crash between `pi install` and marker creation, relative project registration, and no duplicate registration. Successful harness installs now print the `pi` startup and `/login` next steps.

Limitations: all installs run through fake `pi`/`npm`/`curl`/`brew` executables and isolated homes; no real network or privileged host installs were executed.
