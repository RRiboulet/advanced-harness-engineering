---
id: "09"
status: done
blocked-by: []
---

# 09: Complete CPython attribution and license retention

**Parent:** [Amended Brave web-tool specification](../2026-12-20-brave-web-tool-fixes.md)
**Blocked by:** None
**Status:** done

## Completed work
Covers **R9**, amendment item **9**. The root notice and complete license for the copied CPython HTML-entity data and helpers were completed and independently verified earlier.

## Scope
Add a root `NOTICE.md` row and `licenses/cpython-3.11.2.LICENSE`. Preserve the existing source URL, CPython version/file attribution, change summary, and inline PSF notice in `.pi/lib/html-entities.ts`; manually compare the copied-source rows with that inline header.

## Exclusions
This documents vendored data only. Add no Python runtime, package dependency, network setup step, or unrelated relicensing. A root pointer must supplement, not replace, the inline notice.

## Acceptance criteria
- [x] The root notice identifies CPython 3.11.2 `Lib/html/entities.py` (`html.entities.html5`) and `Lib/html/__init__.py` (`_invalid_charrefs`), includes the PSF copyright, and links to the complete PSF License Version 2 text at `licenses/cpython-3.11.2.LICENSE`.
- [x] The existing source URL, CPython version/file attribution, change summary, and inline PSF notice remain in `.pi/lib/html-entities.ts`; the license file is nonempty and complete.
- [x] **Verification:** `NOTICE.md` and the exact PSF license were independently checked; no provenance gap remained in the verified result.

## Validation
Independently verified earlier: `NOTICE.md` contains the required CPython/PSF attribution and the exact PSF license is retained at `licenses/cpython-3.11.2.LICENSE`. This spec-only update changes no notice or license implementation. Any future change to those files requires repeating the source-row, inline-notice, and exact-license comparison before relying on this record.
