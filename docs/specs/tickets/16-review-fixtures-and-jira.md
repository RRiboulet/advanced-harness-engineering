---
id: "sanitize-16"
status: blocked
blocked-by: ["sanitize-11"]
---

# 16: Review fixtures and Jira references in isolation

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R6**
**Blocked by:** sanitize-11
**Status:** blocked

## Scope
- Using ticket 11's protected inventory, review current and historical fixtures, docs, examples and logs for employee/customer PII and company Jira keys.
- Replace confirmed exposure with synthetic data only in an isolated candidate. Add every new/changed replacement to the protected inventory and scan it too; record redacted counts and dispositions, and retain placeholders and test IDs unless review finds actual exposure.

## Exclusions
Do not print matched values, collect real sensitive samples, publish protected mappings or leaked-content links, or make unrelated public attribution changes. Synthetic-looking baseline hits are not blanket clearance.

## Acceptance criteria
- [ ] Every protected hit context has a reviewed disposition, and each confirmed exposure has an isolated synthetic replacement with a protected mapping; all new/changed content is inventoried and scanned.
- [ ] Redacted before/after counts reconcile to the inventory, with unresolved contexts explicitly assigned for further review.
- [ ] **Failure case:** confirmed or unresolved real PII/keys, an unreconciled count, or any raw matched value in a ticket/log/evidence link blocks dependent rehearsal and clearance.

## Validation
Manually review protected hit contexts and isolated replacements, then run the relevant existing fixture/example tests in that candidate. Record counts and dispositions only; never copy raw matches into validation evidence.

## Safety boundary
Review and replacement occur only in protected, isolated copies. Independent review does not authorize production action.
