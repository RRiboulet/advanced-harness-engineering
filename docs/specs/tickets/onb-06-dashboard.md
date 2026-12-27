---
id: "onb-06"
status: done
blocked-by: ["onb-05"]
---

# onb-06: Navigate, pause and resume the themed dashboard

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §5

## Scope
Implement keyboard navigation and scoped progress for manual `/onboarding`, with fast and advanced paths.

## Exclusions
Automatic invitations, model presets and writes to runtime settings.

## Acceptance criteria
- [x] Current step, progress, controls and completion are legible in a narrow terminal and respect theme changes.
- [x] Back, skip, revisit and quit preserve existing settings. Explain saved progress and choices requiring re-entry.
- [x] Restart returns to the correct step without exposing another project's draft. Store only safe progress, never raw credentials.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Drive a partial run, switch projects, return and resume. Repeat with a real narrow TUI and a theme change.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Verification record
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts`: 16/16 passed; includes width-32 narrow rendering (header/progress/title wrapped, all lines within width), `?`/`h` help explaining exit-saved progress, skip vs reset, re-entry/`/reload`, theme cache invalidation, and skip-preserving-draft.
- `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts`: 7/7 passed (dashboard role/preferences/revisit/skip/cancel and native commands).
- Shared-safe progress, interrupt/resume at the saved step, and trust isolation (untrusted project gets no project scope, saved project-scope draft refuses to open, no project `.pi` writes) passed in `onboarding-startup.test.ts`.
- Criterion 3 implemented: progress records canonical `projectRoot` and `progressByProject` entries; loading filters to the current project (ambiguous legacy project drafts are hidden), another project starts fresh, and returning to the original project resumes its saved step/draft. Persisted progress remains sanitized/whitelisted without raw secrets.
- New regression in `onboarding-startup.test.ts`: project A saved progress with a seeded `BRAVE_API_KEY` secret; project B sees Start + Welcome (no A draft); returning to A sees Resume at the saved thinking step; raw `onboarding.json` excludes the secret and both project entries remain isolated.
- Command: `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts` -> 19/19 pass.
- **Limitation:** verified with component fixtures at width 32 and a mock theme; a live narrow TUI smoke test and live theme switch were not run.
