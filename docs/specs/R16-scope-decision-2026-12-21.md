# R16 Historical Scope Decision

**Date:** 2026-12-21
**Owner:** RRiboulet (repository owner)
**Decision:** Full sanitization of every advertised ref and all reachable history.

## Scope Selected

**Full advertised-ref/reachable-history sanitization (the default).**

All advertised branches, tags, PR heads, and all objects reachable from them
— including commit messages, author/committer metadata, tree structures, blob
contents, and ref metadata — are in scope for sanitization.

## Rationale

- Internal hostnames, account identifiers, model names, and infrastructure
  details are present throughout the repository history, not just at tip.
- Tip-only cleaning is insufficient; historical exposure remains accessible
  through git history, provider caches, and forks.
- The repository is intended for public release; full historical
  sanitization is required before clearance.

## Residual Risk

- Provider-managed copies (GitHub PR refs, caches, artifacts, forks) may
  retain pre-sanitization objects. R5 dispositions these separately.
- Local clones and worktrees on developer machines may retain old objects.
  These are outside the repository boundary and tracked as residual risk.
- Sanitization does not guarantee erasure from uncontrolled copies.

## Review/Expiry

- **Review:** Before final R10 clearance signoff.
- **Expiry:** This decision is valid for the current sanitization effort.
  Any new refs or history introduced after this date require a new decision.

## Gate Disposition

All R1–R15 gates and final R9/R10 apply in full. No gate is waived or
dispositioned as not-applicable under this decision.

## Traceability

This decision satisfies ticket 32 (R16). Dependent tickets 33–37 may proceed
subject to their own acceptance criteria and separate owner approvals.
