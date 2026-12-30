---
id: "wave4-11"
status: done
blocked-by: []
---

# wave4-11: Preserve dependency edges after comment-like text

**Parent:** [Wave 4 review findings](../2026-12-29-wave-4-incremental-verification.md#review-findings--regression-requirements-for-w4-r3-and-w4-r5)
**Requirements:** W4-F1, W4-R3, W4-R4
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/shadow-impact.mjs`, `tools/shadow-impact.test.mjs` (serialize edits with wave4-12; no dependency on landing order)

## Scope
Extend wave4-02’s old/new graph analysis through `computeShadowImpact` to group decisions. Reproduce the false hit with `const marker = "a//b";` followed on the same line by a local import, then change only its dependency.

## Exclusions
No process-wrapper policy or storage changes. No skips, reuse, shadow writes, default changes or compatibility-wrapper test logic.

## Acceptance criteria
- [x] Compare same-line and separate-line static imports, re-exports and literal `require` after strings containing `//` or `/*` in temporary Git repos. Assert correct base/candidate edge provenance, including a removed old edge, and `miss` for the affected group on a resolved dependency change.
- [x] Real comments containing imports create no edges. An unrelated README edit with proven closure still permits a simulated hit.
- [x] Unanalyzable syntax yields `unknown` and full fallback with a reason, never an unaffected hit.

## Failure conditions
A missed input produces an unexplained simulated hit, or shadow planning changes actual execution.

## Validation
```sh
node --test tools/shadow-impact.test.mjs tools/shadow-closure.test.mjs tools/shadow-groups.test.mjs
```
Record failing and corrected fixture outcomes with candidate identity for wave4-10. Keep verification offline.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100 including `wave4-f1` static import/re-export/literal `require` edge preservation after comment-like strings, removed old edges, real comments ignored, README simulated hits, division after keyword-named properties, unanalyzable-source full fallback, and the follow-up brace-regex fail-closed case. Targeted slash probes exited 0 with `failures: []`: same-line `//`/`/*` imports, `//` re-export, and `/*` literal `require` preserved old and new `app -> shared` graph edges; affected `group:compat-0` was `miss`, only the isolated group was a simulated hit, and `reuseAuthorized: false`.
- **Review/limitations:** Reviewer `25368b4d-833a-473d-8b52-c336a7b0a33a` recorded both slash regressions closed on candidate `3fd18931b556`; security disposition `c9d2fd2c-e727-4640-829a-411c36f3cb09` is shadow-only and not reuse approval. Slash after `}` fails closed as `unparseable-source` rather than guessing division; no process-wrapper or storage policy change, no reuse/cache write.
