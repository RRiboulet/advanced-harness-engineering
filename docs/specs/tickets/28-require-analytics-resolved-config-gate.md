---
id: "devc-28"
status: blocked
blocked-by: ["devc-25"]
---

# 28: Require analytics resolved-config CI gate

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R5 — analytics required real-Compose resolved-configuration CI gate**
**Blocked by:** devc-25
**Status:** blocked

## Scope
- After ticket 25 supplies the final path-bound identity interface and offline resolved-config suite, wire analytics `.github/workflows/devcontainer.yml` to execute that suite with the pinned real Docker Compose plugin; static text checks alone are insufficient. Use the checked-in Compose version source shared with CI/diagnostics and require missing, unexecutable, mismatched, or malfunctioning tools to fail.
- Run canonical and two same-basename synthetic alternate resolutions offline through direct Compose with complete explicit identity inputs, and consume ticket 25's cross-launch `devc` comparisons where supplied. Assert the reserved canonical project/volume/fixed loopback port, successful valid alternates, stable and pairwise-distinct path-bound project/persistent-volume tuples, equal tuples across launch paths, and alternate `127.0.0.1:0:8000` requests. Invalid identity/share cases must fail before start.
- Keep the gate required in clean public CI without private files, with zero required-test skips and nonzero executed test counts. Coordinate workflow, policy, and test-file edits with tickets 25, 26, 27, and 30; devc-25 is the sole dependency because its identity contract and suite are prerequisites.

## Exclusions
No reimplementation of ticket 25's identity design, static-only substitute, skipped/diagnostic-only/zero-test success, unpinned Compose fallback, public-CI private-file dependency, real credential/private content, daemon mutation, container/volume/tmux lifecycle operation, or claim of actual runtime port assignment/persistence from offline JSON.

## Acceptance criteria
- [ ] Analytics CI provisions the checked-in pinned Compose version and executes the real resolved-config suite in a clean public checkout; canonical resources and every valid alternate's distinct persistent volume plus `127.0.0.1:0:8000` request are asserted, with cross-launch tuple equality where ticket 25 supplies that path.
- [ ] CI logs identify the executed test module and show a nonzero test count and zero required-test skips; missing/invalid identity, forged canonical opt-in, collision/share fallback, valid-alternate refusal, and malformed config all produce nonzero status.
- [ ] **Failure case:** missing/unexecutable/mismatched Compose, failed or malformed `compose config`, unexpected project/volume/port, direct-Compose bypass, canonical reuse, fixed alternate host port `8000`, non-loopback publication, valid-alternate refusal, private-file dependence, or zero discovered/executed tests fails the job. Offline port `0` may not be reported as an assigned or pairwise-distinct runtime port.

## Validation
Once devc-25 is complete, run from the analytics root with dummy endpoints that stop before mutation:

```bash
DOCKER_HOST=tcp://127.0.0.1:1 python3 -m unittest discover -s .devcontainer -p 'test_compose_isolation.py' -v
sh .devcontainer/check-devcontainer.sh
```

Capture unittest output and require exit zero, `^Ran [1-9][0-9]* tests?`, and `OK`; `Ran 0 tests`, import/discovery errors, and missing counts fail. Inspect the real-Compose invocations and JSON assertions for canonical, both alternates, repeated resolution, explicit direct-Compose identity, cross-launch equality, and every invalid-identity negative. In a disposable copy of the CI tool environment, hide or mismatch Compose and inject malformed config and identity/share fixtures; each job/command must fail for the intended reason rather than skip or discover zero tests. Run the updated workflow in CI and inspect its log for the pinned version, nonzero executed count, and zero required-test skips.

After focused checks, run the applicable integrated gates and `git diff --check` in each changed repository as directed by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence). Record offline and any separately approved runtime outcomes separately.

## Safety boundary
This gate uses synthetic paths/sentinels and offline `compose config` only. It authorizes no private fixture content, real credential, lifecycle action, actual port/volume observation, publication, or commit; runtime claims need separate approval.
