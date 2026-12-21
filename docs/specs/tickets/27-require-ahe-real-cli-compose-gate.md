---
id: "devc-27"
status: ready
blocked-by: []
---

# 27: Require AHE real CLI and Compose identity gates

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R5 — AHE required real Dev Containers CLI/Compose gate using the existing AHE identity tests**
**Blocked by:** None
**Status:** ready

## Scope
- Provision Dev Containers CLI `0.90.0` and a pinned Docker Compose plugin from checked-in version sources used consistently by CI and diagnostics. Missing, unexecutable, mismatched, or malfunctioning tools must fail the job; never silently substitute a mock or unpinned tool.
- Make the existing AHE test `devc: Compose selection isolates same-basename checkouts and preserves production identities` in `.pi/extensions/subagent/test/devc.test.ts` and the existing resolved-config test in `.pi/extensions/subagent/test/devcontainer-isolation.test.ts` mandatory. Remove their `t.skip`, diagnostic-only return, and successful zero-assertion paths; reuse these identity tests rather than creating a parallel false-green suite.
- Wire `.github/workflows/checks.yml` to provision the pinned tools and execute the real CLI with dummy Docker/Compose endpoints that stop before build/start, plus real Compose only for offline `config`. Require preserved canonical project identities and distinct same-basename alternate project/persistent-dependency-volume identities. Coordinate the shared test/workflow/version files with tickets 23, 24, 25, and 31; this independence does not duplicate ticket 25's analytics behavior or ticket 28's analytics workflow.

## Exclusions
No skipped or diagnostic-only required test, unavailable-tool success, zero-assertion success, unpinned/cross-version tool fallback, real daemon mutation, container/volume/tmux lifecycle operation, real credential, or ownership of the analytics resolved-config workflow assigned to ticket 28.

## Acceptance criteria
- [ ] CI and diagnostics resolve the same checked-in CLI `0.90.0` and Compose plugin versions; the real CLI derives preserved canonical and pairwise-distinct alternate project identities, and real offline Compose resolution verifies the corresponding distinct persistent dependency volumes.
- [ ] Both existing AHE identity tests execute their real-tool assertions with zero required-test skips and nonzero executed test/assertion counts. Dummy endpoints stop before mutation, and no unavailable-tool branch can return success.
- [ ] **Failure case:** missing/unexecutable CLI or Compose, version mismatch, malformed or failed `compose config`, unexpected project/volume identity, collision/share fallback, valid-alternate refusal where applicable, or a required test that skips/executes zero assertions produces nonzero status. A green job with no executed required test blocks completion.

## Validation
From the AHE root, establish a nonzero baseline and then run both required negative tool checks under `bash -euo pipefail`:

```bash
tap="$(mktemp)"
trap 'rm -f "$tap"' EXIT
node --test --test-reporter=tap --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts >"$tap"
cat "$tap"
grep -Eq '^# pass [1-9][0-9]*$' "$tap"
grep -qx '# fail 0' "$tap"
if DEVC_TEST_REAL_DEVCONTAINER=/nonexistent/devcontainer node --test --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts; then
  echo 'missing CLI unexpectedly passed' >&2
  exit 1
fi
if DEVC_TEST_REAL_DOCKER=/nonexistent/docker node --test --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts; then
  echo 'missing Compose unexpectedly passed' >&2
  exit 1
fi
```

Confirm the named baseline test itself is present and not `SKIP`; the nonzero baseline prevents the negative commands from passing merely because their pattern selected nothing. Inspect that negative failures are tool/identity assertions, not discovery errors. Run the existing `devcontainer-isolation.test.ts` resolved-config test with the same nonzero-count rule, and exercise wrong-version, unexecutable-tool, malformed-JSON, unexpected-identity, and valid-alternate-refusal fixtures as expected-failure cases. Inspect the workflow and its CI log for pinned provisioning, real test execution, nonzero counts, and zero required-test skips.

Finish with the applicable integrated gates and `git diff --check` listed in the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence).

## Safety boundary
Use synthetic workspaces, sentinels, dummy endpoints, and offline Compose resolution only. No real daemon, container, volume, tmux, credential, runtime assignment, publication, or commit is authorized.
