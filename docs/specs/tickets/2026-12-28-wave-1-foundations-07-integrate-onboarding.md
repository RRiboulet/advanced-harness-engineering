---
id: "wave1-07"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-07: Integrate feature/onboarding and verify isolated onboarding journeys

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R5
**Blocked by:** wave1-01
**Status:** ready

## Scope

Integrate the existing unmerged `feature/onboarding` work (`d385ca9` at discovery; re-check the actual branch/HEAD) onto the integrated branch without reimplementing or overwriting it, and verify it against the onboarding spec on that branch at `docs/specs/2026-12-27-onboarding.md`. Reconcile and preserve the existing onboarding extension, `scripts/bootstrap.sh`, tests, docs, and package manifest entry. Confirm the branch's 11th extension registration is singular and that `/onboarding [status|doctor|models|delegation|integrations|preferences]` is reachable through the documented user entry point (bootstrap docs/README). Resolve integration conflicts with current `dev`/in-flight work, keeping only changes required for R5.

Validate fresh and existing profiles in isolated temporary homes/agent directories/session directories, exercising skipped, resumed, noninteractive (CI/RPC/print/headless/worker/reload), and conflict paths. Automated tests must never write a developer's real profile. Record separate TUI journey and bootstrap smoke observations, including simulated vs native coverage and any unsupported/unverified platform limitations. Record onboarding journeys and evidence in the ticket.

Read-only preflight is allowed before wave1-01 completes; no branch/file mutation before wave1-01's preservation record. Serialize shared-file edits to `.agent/quality.yaml`, `docs/harness/testing.md`, and root docs with wave1-05/wave1-06/wave1-10; when integrating the branch's timeout change, follow wave1-06's evidence decision and do not overwrite active contract/opt-in edits.

## Exclusions

No reimplementation from scratch or overwriting existing onboarding work; no duplicate extension registration or installation path; no new model presets, remote installer, native Windows/PowerShell bootstrap, automatic MCP discovery, credential store, or unrelated Phase 1+ onboarding capability work (ONB-02+ scope beyond R5 entry-point reconciliation). No touching real user profiles, credentials, or live provider/service accounts in automated tests, and no live model spend.

## Acceptance criteria

- [ ] Onboarding extension, bootstrap script, tests, and documentation from `feature/onboarding` are verified against `docs/specs/2026-12-27-onboarding.md` and integrated with one `package.json` extension registration; the documented entry point reaches `/onboarding` and its specified routes.
- [ ] Fresh and existing profiles behave as specified in isolated temporary homes/agent dirs: only a verified fresh install produces the pending invitation marker; existing/unmarked/conflicting profiles do not get false fresh-install invitations; skipped, resumed, noninteractive, and conflict paths are covered.
- [ ] Automated tests and bootstrap smoke runs prove no writes to real profiles; observations distinguish simulated probes from native runs, and unverified platform/live-service paths are recorded as limitations rather than passes.
- [ ] Onboarding's existing tests pass on the feature branch and after integration, and extension loading/registration tests pass with 11 extensions.
- [ ] Shared-file integration preserves wave1-05/06 edits and uses wave1-06's timeout decision; no duplicate authoritative unmerged copy is left for integration.

## Failure conditions

- False fresh-install invitations occur for existing, unmarked, or conflicting profiles.
- Tests or smoke runs touch real profiles, credentials, or live services; live spend occurs.
- Skipped, resumed, noninteractive, or conflict paths are uncovered, or `/onboarding` is unreachable from the documented entry point.
- Existing onboarding work is reimplemented/overwritten, duplicate extension registration appears, or shared-file edits clobber wave1-05/06 decisions.

## Validation

From the branch worktree, then again after integration on the integrated tree:

```sh
node --test .pi/extensions/subagent/test/onboarding-*.test.ts
node --test .pi/extensions/subagent/test/extension-load.test.ts
bash scripts/bootstrap.sh --check --json
```

Run bootstrap smoke checks (`--check` and approved install/fresh/existing/unmarked/conflict fixtures) in disposable isolated `HOME`, agent dir, and session dir; compare filesystem writes and marker bytes to prove no real profile was touched. Manual observation: perform the isolated TUI journey (`/onboarding`, change/navigate/back/skip/quit/resume/restart, direct routes, status/doctor, isolation between projects) and record commands/observations, revision, host load, and limitations. Confirm `package.json` lists `.pi/extensions/onboarding/index.ts` once and docs/README entry points match tested behavior.
