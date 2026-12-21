---
id: "devc-25"
status: ready
blocked-by: []
---

# 25: Isolate path-bound Compose stacks end to end

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R3 — selected option A: isolated persistent storage plus a dynamically assigned loopback host port for every valid alternate checkout**
**Blocked by:** None
**Status:** ready

## Scope
- Implement the complete validated identity tuple across AHE `bin/devc`'s selected-project path and analytics `.devcontainer/docker-compose.yml` plus every public/private devcontainer variant: a checkout key derived from the full canonicalized absolute checkout path, Compose project name, persistent volume name, and canonical/alternate mode with its host-port request. The same checkout must resolve to the same tuple through `devc` and direct Compose.
- Reserve `analytics-agent_devcontainer`, `analytics-postgres`, and `127.0.0.1:8000:8000` for the exact canonical analytics workspace/config and expected project identity. Preserve container port `8000`, internal PostgreSQL endpoints, database URLs, application mounts, and existing AHE canonical project/dependency identities. Every other checkout, including public/private and same-basename variants, must succeed with a stable path-derived project and a named PostgreSQL volume whose identity persists across container replacement, and must request `127.0.0.1:0:8000`.
- Require explicit canonical or alternate identity inputs for direct Compose and validate caller-supplied values against the trusted canonicalized path/identity record. Never infer mode from basename, working directory, `COMPOSE_PROJECT_NAME` alone, parent inheritance, symlinks, or caller-controlled roots; fail closed on missing, mismatched, ambiguous, forged, or colliding identity before start. Alternate resolution remains uncredentialed.
- Add a deterministic port-discovery/reporting path keyed by the validated tuple, service, and container port. Test its parsing and ambiguity rejection with synthetic inspection data; actual assigned-port reporting and persistent-volume reuse remain subject to a separately approved disposable concurrent runtime observation. Add offline resolved-config tests in AHE and analytics, using discoverable `.devcontainer/test_compose_isolation.py` for the analytics suite. Coordinate shared launcher, policy, and test files with tickets 23, 24, 26, 27, 28, 30, and 31; CI wiring belongs to 27/28 and is not a dependency of this ticket.

## Exclusions
No option-B behavior or refusal of a valid alternate, canonical volume/project/port rename, schema/data migration, broad Compose redesign, canonical credential forwarding to alternates, real private paths/content or credentials, daemon mutation, container start/stop/rebuild, volume operation, tmux operation, or runtime evidence drawn from offline JSON.

## Acceptance criteria
- [ ] Canonical `devc` and direct-Compose resolution use the same reserved tuple and exactly preserve `analytics-agent_devcontainer`, `analytics-postgres`, and `127.0.0.1:8000:8000`, with all required application wiring unchanged.
- [ ] Two synthetic alternates with different full canonicalized absolute paths but the same basename each resolve successfully twice through both launch paths. Repeated and cross-launch tuples for one path agree; project/volume tuples are pairwise distinct across alternates and canonical; every alternate has its own stable persistent named volume and requests loopback host port `0` with container port `8000`, never fixed host port `8000`.
- [ ] Direct Compose receives and validates the complete explicit tuple just as `devc` does. Basename, working directory, caller-controlled root variables, a flag alone, or `COMPOSE_PROJECT_NAME` alone cannot authorize canonical mode or sharing, and no alternate receives canonical approved application credentials.
- [ ] Deterministic port reporting has a tested, unambiguous interface for a later approved runtime observation; mocked inspection proves accurate synthetic reporting and rejection of missing/multiple/non-loopback results without claiming an actual assignment or volume reuse.
- [ ] **Failure case:** canonical resource reuse, fixed alternate host port `8000`, non-loopback publication, valid-alternate refusal, direct-Compose bypass, same-basename collision, unstable volume identity, missing/mismatched/ambiguous/forged identity, caller-selected sharing, silent canonical fallback, or start before validation fails. Treating offline port `0` as proof of distinct actual ports or persistence also fails evidence review; zero executed tests is not a pass.

## Validation
From the AHE root, run the offline fake-CLI/launch-path suite and capture TAP:

```bash
node --test --test-reporter=tap .pi/extensions/subagent/test/devc.test.ts
```

Require exit zero, `^# pass [1-9][0-9]*$`, and `# fail 0`; inspect the named canonical, two-alternate, repeated-resolution, cross-launch, and invalid-identity cases. From the analytics root, run the real-Compose offline suite with dummy endpoints that cannot mutate a daemon:

```bash
DOCKER_HOST=tcp://127.0.0.1:1 python3 -m unittest discover -s .devcontainer -p 'test_compose_isolation.py' -v
```

Require exit zero, output matching `^Ran [1-9][0-9]* tests?`, and `OK`. The suite must invoke real `docker compose -f .devcontainer/docker-compose.yml config --format json` with complete explicit identity inputs for canonical and both alternates through direct Compose and the `devc` selected-project path, then assert all tuple, port-request, stability, and fail-closed properties above. Include mocked deterministic-port reporter positives and negatives. Do not use the parent spec's unmodified unsafe-baseline commands as post-fix acceptance commands. Missing/zero counts, valid-alternate refusal, or any sharing/collision fails validation.

Record only resolved identity and dynamic-port requests as offline evidence. After focused checks, run the applicable integrated settlement gates and `git diff --check` in each changed repository as directed by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence). Any actual concurrent-port or volume-reuse claim requires a separate approved observation that runs two distinct alternates concurrently across `devc` and direct Compose, records actual and reported loopback ports and volume attachments, and verifies pairwise-distinct assignments, accurate reporting, and persistent named-volume reuse; that observation is not authorized here.

## Safety boundary
Use synthetic same-basename temporary paths, sentinels, dummy CLI/Docker endpoints, and offline `compose config` only. No lifecycle action or real volume inspection is authorized; offline evidence does not prove runtime port assignment, concurrent distinctness, or persistence.
