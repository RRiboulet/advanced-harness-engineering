---
id: "sanitize-34"
status: blocked
blocked-by: ["sanitize-33"]
---

# 34: Bootstrap trust independently and activate hosted scanners

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R12**
**Blocked by:** sanitize-33
**Status:** blocked

## Scope
- Before reliance, an owner/organization independently reviews and lands the initial workflow, scanner assets, and pin manifest on each intended `dev`/`main` base through a trusted non-PR rollout. An owner-controlled external workflow must independently verify its trusted source/assets and activate both hosted generic public PR scanning and hosted trusted private regression scanning with externally supplied protected pins/config.
- Bind redacted evidence to the independent approval, exact base/head OIDs, hosted run/check IDs, event and head SHA, external workflow identity, trusted source revision/digest, pin identities, and before/after results. Ticket 35 will designate the required trusted check; this ticket does not configure protection.
- Tickets 13 and 14 supply independent local preparation/evidence only. Their local runners and synthetic tests are handed off as inputs, not treated as hosted activation; this ticket does not become a prerequisite for tickets 13 or 14.

## Exclusions
No self-bootstrapping PR, circular base-pin trust, PR-controlled required logic, local-workflow/runner or CODEOWNERS substitute, protected private input in public CI, unapproved bypass, permission grant, or exception. Missing initial base assets fail closed. This ticket supplies no production authorization.

## Acceptance criteria
- [ ] Independent owner/organization provenance proves the initial workflow, scanner assets, and pin manifest were landed on every intended `dev`/`main` base by a trusted non-PR rollout before reliance; the external workflow independently verifies trusted source/assets and externally supplied protected pins/config.
- [ ] Hosted records prove both generic public PR scanning and trusted private regression scanning ran successfully on the intended events and exact head SHAs, with trusted workflow source revision/digest and redacted before/after outcomes. Public logs/artifacts contain no protected data.
- [ ] **Negative tests/failure cases:** a self-bootstrapping PR, circular or PR-controlled trust, missing independent approval/base asset, wrong source/pin, absent or failed public/private hosted job, unapproved bypass, or protected-data exposure blocks activation. Evidence must explicitly show no PR-controlled execution and no unapproved bypass.

## Validation
Manually inspect trusted rollout provenance, external workflow/pin identities, and hosted run records for both scanner classes. In the separately authorized read-only hosted setting, commands such as the following supplement UI/manual review; replace variables only with approved non-sensitive identifiers and keep raw protected output private:

```bash
gh api --method GET "repos/$APPROVED_REPOSITORY/actions/runs/$HOSTED_RUN_ID"
gh api --method GET "repos/$APPROVED_REPOSITORY/commits/$APPROVED_HEAD_SHA/check-runs"
```

Correlate workflow path, event, head SHA, check-run ID, source revision/digest, and base OID. Inspect redacted public/private permissions and artifacts. In an owner-approved disposable setting, exercise missing-asset, wrong-source/pin, PR-controlled-source, absent/failed-job, and bypass cases; each must fail closed. Do not run disruptive negative tests against production without separate approval.

## Safety boundary
Local synthetic success is not hosted evidence. Hosted activation is separately approved work, grants no permission, and does not by itself prove branch enforcement, sanitization, merge approval, or release approval.
