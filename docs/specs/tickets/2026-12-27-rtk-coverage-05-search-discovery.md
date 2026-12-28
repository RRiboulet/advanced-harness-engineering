---
id: "rtk-05"
status: ready
blocked-by: ["rtk-03"]
---

# rtk-05: Support bounded search and file discovery

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R2, R4
**Blocked by:** rtk-03
**Status:** ready

## Scope

Add the table’s `rg`, `grep` and `find` forms with single alphanumeric terms or names and simple repository-relative paths.

## Exclusions

No regex extensions, shell expressions, arbitrary actions or script execution.

## Acceptance criteria

- [ ] Reject malformed operands, traversal, leading dashes, quotes, expansion, `rg --pre`, `find -exec`, `find -delete`, pipelines, redirects and substitutions before probing.
- [ ] Preserve match, no-match and error exit codes and diagnostics. All suppressed matches must be signaled; do not activate unfaithful variants.

## Validation

Extend `node --test .pi/extensions/subagent/test/rtk.test.ts` with allowed and rejected cases. Compare disabled, wrapped and raw fixtures with 150 known matches, multiple files, long lines, no matches and missing paths. Check visible notices after truncation.
