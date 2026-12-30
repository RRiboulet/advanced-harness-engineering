---
id: "wave7-06"
status: blocked
blocked-by: ["wave7-02"]
---

# wave7-06: Reconcile ONB-05 native host evidence (W7-R4)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R4 (ONB-05)
**Blocked by:** wave7-02
**Status:** blocked
**External conditions:** Available native Linux, macOS-or-WSL2 and devcontainer hosts, plus any required authorization for those isolated environments, are required and not yet available/recorded. Route approval is not a dependency; if the route changes, affected cells must be invalidated and re-verified. The wave7-02 dependency is the recorded investigation handoff, not a fix requirement.
**Conflict group:** ONB-05 host-evidence record (this ticket, reusing/linking `onb-15` and its matrix), isolated disposable environments and any onboarding diagnostic path are one-owner-at-a-time; do not edit historical [onb-15](onb-15-journeys.md), duplicate its host campaign, change route/install docs, or run timed benchmarks. Serialize shared onboarding test/doc edits with wave7-04/05.

## Scope
Reconcile ONB-05 native host evidence with the existing [onb-15 journey evidence](onb-15-journeys.md): record fresh install, rerun and actionable failure diagnostics in disposable environments on Linux, macOS **or** WSL2, and a devcontainer. Label every cell native, simulated, failed or unrun; only successful native runs satisfy the host matrix. Do not infer provider access from installation and do not duplicate the existing host campaign: reuse valid recorded progress by link/reference and fill only missing or invalid cells. There is no dependency on a route change; if the route changes, invalidate affected cells and re-verify them before any pass claim.

## Exclusions
No simulated, image-only, fixture or unrun cell reported as a native pass; no inferred provider access from installation; no duplicate host campaign or rerun of still-valid recorded cells; no real profiles, credentials, secrets or live provider/network spend; no dependency on route approval/change and no route edits; no claiming ONB-05 done with missing platforms; no new host harness/infrastructure.

## Acceptance criteria
- [ ] Reconciliation links and reuses `onb-15` progress without duplicating the host campaign; every current cell is labeled native, simulated, failed or unrun, with fresh, rerun and actionable failure diagnostics separated.
- [ ] Successful native evidence is recorded for Linux, macOS-or-WSL2 and a devcontainer in disposable environments; only successful native runs count toward the matrix, and provider access is not inferred from installation.
- [ ] A route change is not a dependency; if the route changes, affected cells are marked invalidated/stale and re-verified before any pass claim.
- [ ] Missing hosts or authorization yield explicit blocked/unrun gaps rather than substituted fixtures or simulation; evidence records platform, host, revision, command/observation and limitations.

## Failure conditions
Counting simulated/image-only/unrun/failed evidence as a native pass; inferring provider access from installation; duplicating the `onb-15` host campaign or re-running valid cells; requiring a route change or marking route approval as a dependency; claiming ONB-05 complete with open platforms; mutating real profiles/secrets; or omitting stale/invalidated cells after a route change.

## Validation
```sh
bash -n scripts/bootstrap.sh
env -i PATH="$PATH" HOME="<isolated-home>" PI_CODING_AGENT_DIR="<isolated-agent>" PI_OFFLINE=1 bash scripts/bootstrap.sh --check --json
```
Manual: inspect the `onb-15` matrix and reconcile each cell by link/reference; in disposable isolated homes/agent dirs on Linux, macOS-or-WSL2 and a devcontainer run the fresh, rerun and actionable failure-diagnostic checks, labeling each native/simulated/failed/unrun and keeping failed/unrun cells explicit. If a native host is unavailable, record it blocked/unrun. If a route change occurs, invalidate affected cells and re-run only those before claiming a pass. Do not infer provider access from installation.

## Evidence
Pending. Initial parent-spec context at `71a6ce6`: [onb-15](onb-15-journeys.md) records historical Linux PTY evidence and partial devcontainer image-only results, with macOS/WSL2, full devcontainer, provider-auth and live-service cells unrun; it is not a current all-host pass. Record platform matrix deltas, reused/linked evidence, native commands/observations, failed/unrun labels, affected-cell invalidation if the route changes, and limitations.
