---
id: "onb-14"
status: done
blocked-by: ["onb-06","onb-12","onb-13"]
---

# onb-14: Validate the setup and guide the first session

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §5, §12

## Scope
Connect reviewed settings and health results to the completion screen and lifecycle state.

## Exclusions
Changing provider credentials, adding mandatory integrations or installing tools.

## Acceptance criteria
- [x] Re-read effective settings. Unresolved required failures or partial writes prevent success; skipped optional services do not.
- [x] Display validation, reload steps, useful commands, an example workflow and how to revisit a section.
- [x] Successful completion persists across restart. Reopening one section does not repeat installation or reset completion.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Finish with one parent model, six inheriting roles and no optional services. Restart and inspect `/delegation --json`; repeat with a broken required setting and inspect state.

Reconciled and wired. After applying, the wizard calls `inspectHealth` using the isolated agentDir/env and only persists `status: completed` when no required issues remain; required failures (e.g. no available models) persist in-progress progress and show required issue/fix guidance instead of success. Optional integration gaps never block (health separates optional issues). Completion output includes re-read validation lines, `/reload` guidance, useful commands, an example workflow, and revisit instructions. Revisiting a completed profile preserves `status: completed`/`completedAt` when pausing/reopening; section commands do not reset completion.

Verification:
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts` -> 19/19 pass: healthy quick completion persists and restart stays silent; completion message asserts validation/reload/useful-commands/example-workflow/revisit; missing-model required failure does not set completed and shows fix guidance; stale registry after confirmation refuses write and completion; manual dashboard revisit preserves completed state/timestamp.
- `node --test .pi/extensions/subagent/test/onboarding-health.test.ts` -> 5/5 pass (required vs optional separation, offline read-only).
- Limitations: no live TUI restart/real Pi profile completion was run; flow completion is verified with fixture hosts and isolated temp profiles. Partial write failure guidance is tested in `onboarding-flow.test.ts`.
