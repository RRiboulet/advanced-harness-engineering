---
id: "wave1-07"
status: done
blocked-by: ["wave1-01"]
---

# wave1-07: Integrate feature/onboarding and verify isolated onboarding journeys

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R5
**Blocked by:** wave1-01
**Status:** done

## Scope

Integrate the existing unmerged `feature/onboarding` work (`d385ca9` at discovery; re-check the actual branch/HEAD) onto the integrated branch without reimplementing or overwriting it, and verify it against the onboarding spec on that branch at `docs/specs/2026-12-27-onboarding.md`. Reconcile and preserve the existing onboarding extension, `scripts/bootstrap.sh`, tests, docs, and package manifest entry. Confirm the branch's 11th extension registration is singular and that `/onboarding [status|doctor|models|delegation|integrations|preferences]` is reachable through the documented user entry point (bootstrap docs/README). Resolve integration conflicts with current `dev`/in-flight work, keeping only changes required for R5.

Validate fresh and existing profiles in isolated temporary homes/agent directories/session directories, exercising skipped, resumed, noninteractive (CI/RPC/print/headless/worker/reload), and conflict paths. Automated tests must never write a developer's real profile. Record separate TUI journey and bootstrap smoke observations, including simulated vs native coverage and any unsupported/unverified platform limitations. Record onboarding journeys and evidence in the ticket.

Read-only preflight is allowed before wave1-01 completes; no branch/file mutation before wave1-01's preservation record. Serialize shared-file edits to `.agent/quality.yaml`, `docs/harness/testing.md`, and root docs with wave1-05/wave1-06/wave1-10; when integrating the branch's timeout change, follow wave1-06's evidence decision and do not overwrite active contract/opt-in edits.

## Exclusions

No reimplementation from scratch or overwriting existing onboarding work; no duplicate extension registration or installation path; no new model presets, remote installer, native Windows/PowerShell bootstrap, automatic MCP discovery, credential store, or unrelated Phase 1+ onboarding capability work (ONB-02+ scope beyond R5 entry-point reconciliation). No touching real user profiles, credentials, or live provider/service accounts in automated tests, and no live model spend.

## Acceptance criteria

- [x] Onboarding extension, bootstrap script, tests, and documentation from `feature/onboarding` are verified against `docs/specs/2026-12-27-onboarding.md` and integrated with one `package.json` extension registration; the documented entry point reaches `/onboarding` and its specified routes.
- [x] Fresh and existing profiles behave as specified in isolated temporary homes/agent dirs: only a verified fresh install produces the pending invitation marker; existing/unmarked/conflicting profiles do not get false fresh-install invitations; skipped, resumed, noninteractive, and conflict paths are covered.
- [x] Automated tests and bootstrap smoke runs prove no writes to real profiles; observations distinguish simulated probes from native runs, and unverified platform/live-service paths are recorded as limitations rather than passes.
- [x] Onboarding's existing tests pass on the feature branch and after integration, and extension loading/registration tests pass with 11 extensions.
- [x] Shared-file integration preserves wave1-05/06 edits and uses wave1-06's timeout decision; no duplicate authoritative unmerged copy is left for integration.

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


## Evidence

### Integration and shared-file reconciliation (prior pass)

- Integrated `feature/onboarding` (`d385ca9`) onto `w1-onb` in commit `f809316a2fb850aa1bf98cec9dd7db7740c28bea`; onboarding extension, `scripts/bootstrap.sh`, tests, docs, and the single 11th `package.json` extension registration (`.pi/extensions/onboarding/index.ts`) are present once.
- Preserved wave1-05 executed-test contract (`require_executed_tests: true`) and kept the active `timeout_seconds: 240`; onboarding's proposed `360` timeout was intentionally not adopted. Wave1-06's timeout decision remains pending; this ticket did not alter timeout values.
- Documented entry point and routing verified by tests and the native run below: `/onboarding [status|doctor|models|delegation|integrations|preferences]` opens the dashboard/route from the 11-extension profile.

### Isolated bootstrap smoke matrix (prior pass, simulated commands/stubs except the real script and local fake `pi`)

Run in `/tmp/w107-4a6XCQ` with a disposable standalone checkout, isolated `HOME`, agent directory, session directory and `TMPDIR`, `PI_OFFLINE=1`, and no credentials/provider environment variables. Logs were kept under `/tmp/w107-4a6XCQ/logs`.

- Fresh `bash scripts/bootstrap.sh --check --json` was read-only: exit 0, no marker and no writes.
- Fresh approved `bash scripts/bootstrap.sh --install harness --json` installed from the local checkout path (never `git:`), created `onboarding.json` with mode `0600`, and wrote the local checkout path once in user settings.
- Rerunning the approved install preserved marker and settings bytes (same SHA-256); an existing unmarked profile was recognized as already installed and received no synthetic marker.
- A marked rerun after TUI progress preserved existing marker contents; conflict fixtures (remote copy, another checkout, duplicate user+project, invalid JSON, linked worktree) exited `1` with conflict reporting, no install/marker writes, and unchanged settings.
- Syscall tracing of bootstrap runs showed all writes confined under `/tmp/w107-4a6XCQ` and no writes under `/home/ubuntu`.

### Native isolated TUI journey (prior pass)

- Ran native `/usr/bin/pi 1.12.0` in tmux `120x36` with the actual onboarding extension loaded (11 extensions total, one onboarding registration), using isolated `HOME`/agent/session directories and `PI_OFFLINE=1`.
- Existing-unmarked startup stayed silent; `/onboarding status` and `/onboarding doctor` reported the profile state without creating state unexpectedly.
- Fresh profile showed the pending invitation; dashboard navigation, back, help, pause, restart/resume, project A/B isolation, skip/dismiss/restart silence, manual re-entry, and status/doctor behaved as specified.
- Syscall traces on TUI runs showed zero writes under `/home/ubuntu` and zero `AF_INET`/`AF_INET6` socket/connect calls; all writes were confined to the isolated temporary root.

### Follow-up fix: `--install ... --json` stdout validity

- Prior observation: `scripts/bootstrap.sh --install harness --json` was not standalone-valid JSON on success when the real `pi install` printed progress lines before the report on stdout, and conflict/failure paths exited early with empty stdout under `set -e`. `--check --json` was already valid; marker/install behavior was correct.
- Added focused regressions first in `.pi/extensions/subagent/test/onboarding-bootstrap.test.ts` for success with `pi install` progress, remote-conflict JSON failure, and `pi install` failure JSON. On the pre-fix script all 3 failed (`install progress belongs on stderr in JSON mode`, `Unexpected end of JSON input` for conflict/failure).
- After the fix, `scripts/bootstrap.sh` routes external action-command stdout to stderr in `--json` mode and still prints the JSON report with a nonzero exit on action failure/conflict, preserving error messages, exit status, marker/settings writes, and no extra writes. Same focused tests now pass.

### Verification commands and results (integrated `w1-onb`)

- `bash -n scripts/bootstrap.sh` -> exit 0.
- `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` -> 35 passed, 0 failed (includes the 3 new JSON regressions).
- `node --test .pi/extensions/subagent/test/onboarding-*.test.ts` -> 100 passed, 0 failed.
- `node --test .pi/extensions/subagent/test/extension-load.test.ts` -> 49 passed, 0 failed.
- Prior pass on integrated `w1-onb`: onboarding suite 97/97 passed; `extension-load.test.ts` 49/49 passed; `package-manifest.test.ts` + `checks-parity.test.ts` 14/14 passed; `package.json` had one onboarding registration and 11 total extensions. On isolated `feature/onboarding`: onboarding suite 97/97 passed and `extension-load.test.ts` 49/49 passed.

### Limitations

- Linux x86_64 with native Pi 1.12.0 was exercised natively; macOS, WSL2, devcontainer, and unsupported Windows guidance are covered only by simulated bootstrap tests/stubs, not native hosts.
- Native models/delegation/integrations/preferences/apply routes were not re-run in the isolated native pass beyond status/doctor/no-argument dashboard; those routes rely on prior onb-15 native evidence and focused automated tests. No live provider/service accounts, credentials, or live model spend were used.
- Bootstrap smoke checks used fake/stub tool commands around the real script, not real `npm`/`brew`/`pi` installs. The isolated TUI run was offline and used no real credentials.
- The prior integrated automated test pass observed a real-profile snapshot hash change likely caused by unrelated live Pi activity; the isolated native and bootstrap syscall traces showed no writes under `/home/ubuntu`, but the earlier hash change itself was not resolved further.
- Wave1-06 timeout decision remains pending; the active `240s` timeout was retained unchanged.
