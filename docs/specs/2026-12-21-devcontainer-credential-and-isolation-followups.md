# Devcontainer credential and isolation follow-ups

## Objective

Close the seven confirmed credential-boundary, data-isolation, CI, lint, and documentation findings without weakening the agreed host-only agent model or changing the canonical analytics database and port. The selected R3 design gives every alternate analytics checkout its own isolated persistent PostgreSQL volume and a dynamically assigned loopback application host port. The follow-up must use offline, reproducible checks for resolved configuration, safe behavior, and rejection of unsafe variants; any actual runtime assignment or persistence claim requires the separate evidence boundary below. This spec authorizes no implementation, container/tmux lifecycle operation, publication, or commit.

The format follows the [nearby remediation spec](2026-12-20-brave-web-tool-fixes.md); publication handling remains subject to the [public-repository sanitization spec](2026-12-21-public-repository-sanitization.md).

## Decision status and agreed scope

- **Agreed — host-only agents / host `devc`:** coding agents run on the host and invoke application commands through `devc`. Agent CLIs, skills, configuration, sessions, authentication, and credential stores are not installed or mounted in either AHE or analytics devcontainers, including every public/private variant. General application development tools remain in the container.
- **Agreed — application-only credentials:** only explicitly mapped application credentials cross the devcontainer boundary, only for the exact canonical workspace. Analytics permits only `OPENROUTER_API_KEY` and `OPENCODE_API_KEY`; the canonical finDoc-rag workspace permits only `MISTRAL_API_KEY` (owner-approved 2026-12-21). Host agent, source-control, search, and unrelated credentials are excluded. AHE has no implicit credential forwarding; any future application credential needs an explicit owner-approved, workspace-specific mapping. Tests use synthetic sentinels, never real values.
- **Agreed — variant parity:** public and private variants enforce the same policy. A clean public checkout passes without private files; a local private checkout receives the complete variant policy and checksum checks. A partial private variant fails, and absence of the private variant never skips public checks.
- **Selected — R3 option A, alternate isolation:** the exact canonical checkout alone retains `analytics-agent_devcontainer`, `analytics-postgres`, and `127.0.0.1:8000:8000`. Every alternate checkout (meaning every other checkout, including public/private and same-basename variants) must support its own stable, persistent PostgreSQL volume and an OS-dynamically assigned loopback application host port. Refusing a valid alternate stack is not an accepted normal mode; fail-closed behavior is reserved for missing, ambiguous, forged, or otherwise unsafe identity or an attempted resource share.
- **Status of requirements:** R1–R7 are agreed requirements. Their identified test/file mechanics are proposals where noted. R3's product choice is resolved as **option A**; no open product choice remains in this spec.

## Current behavior

| ID | Severity | Confirmed behavior and evidence |
| --- | --- | --- |
| R1 | High | AHE `bin/devc:786-793` canonicalizes the authorized directory, loads its environment, and selects its Compose project, but then executes the original argv. An injected workspace option can therefore target a different checkout with the authorized workspace's credentials. |
| R2 | High | AHE `bin/devc:559-561` unsets only three provider variables before starting tmux. Other inherited credentials can reach the persistent server; `.pi/extensions/subagent/test/devc.test.ts:1141-1172` supplies a synthetic host credential without asserting its absence. |
| R3 | High | Analytics `.devcontainer/docker-compose.yml:18,37,51-53` pins the writable volume name and host port. Offline Compose resolution under distinct project names still returns `analytics-postgres` and `127.0.0.1:8000:8000`; direct Compose has the same collision. |
| R4 | Medium | Analytics `.devcontainer/check-devcontainer.py:163-202` validates `containerEnv` but not all other forwarding surfaces. A synthetic `remoteEnv` mutation passed. No current `remoteEnv` leak was found; this is a policy gap. |
| R5 | Medium | `.pi/extensions/subagent/test/devc.test.ts:1232-1256` skips when the real CLI is absent and merely diagnoses unavailable Compose. `.github/workflows/checks.yml` provisions neither required tool, so the isolation check can exit successfully with zero executed assertions. |
| R6 | Medium | AHE has no reproducible Ruff configuration/pin; `scripts/validate.py:182,192` has three pre-existing `FURB167` findings and also fails formatting. Analytics formatting depends on config: default invocation fails, while explicit `analytics-agent/pyproject.toml` passes. |
| R7 | Low | `skills/tmux/SKILL.md:158-159` still describes the default socket and unhashed `dev-<name>` sessions. The launcher uses `-L devc` and canonical-path-hashed names; `tmux-config.test.ts:44-50` checks only generic wording. |

## Interface and data constraints

- Preserve the public `devc <name> -- <command>` behavior. The private `__exec` wrapper and its tmux caller may change together, but wrapper-owned CLI options and the command payload must have an unambiguous separator. Use argv arrays and the existing literal environment parser; never `eval`, source credential files, or rebuild a shell command string.
- Trust only exact canonical configured project roots, not caller-controlled root variables, parent-directory inheritance, symlinks, or basename matches. Credential values stay out of argv, tmux global environments, logs, test output, and artifacts.
- Preserve the canonical analytics Compose project identity `analytics-agent_devcontainer`, writable volume `analytics-postgres`, loopback publication `127.0.0.1:8000:8000`, container port `8000`, internal PostgreSQL endpoint, database URLs, and application mounts. Every alternate checkout must be unable to reuse that volume or fixed host port, whether launched through `devc` **or direct Compose**.
- Use a complete, validated Compose identity tuple: a checkout key derived from the **full canonicalized absolute path of that checkout**, the Compose project name, the persistent volume name, and the canonical/alternate mode with its host-port request. The canonical tuple is reserved for the exact canonical workspace/config and expected project identity. Each alternate tuple must be stable for that path and distinct from the canonical tuple and every other alternate tuple; basename, working directory, `COMPOSE_PROJECT_NAME` alone, or caller-controlled root variables are not identity proof. Same-basename checkouts must therefore receive different project and volume identities.
- Both `devc` and direct Compose must require and validate the complete tuple. Direct Compose must not infer canonical/alternate mode from its basename or silently fall back to canonical defaults: it must receive explicit canonical or alternate identity inputs and reject missing, mismatched, ambiguous, forged, or colliding tuples before start. Caller-supplied values are accepted only after validation against the trusted canonicalized path/identity record; a caller-supplied flag alone is insufficient. No override may authorize canonical resource reuse or silent sharing between distinct checkouts. The same checkout must resolve to the same tuple through devc and direct Compose; different checkouts must not resolve to the same tuple.
- Alternate Compose isolation does not relax the canonical-only credential boundary in R1/R2: alternate resolution is uncredentialed and receives none of the canonical workspace's approved application credentials.
- The selected alternate design uses a persistent named volume (stable across container replacement), requests `127.0.0.1:0:8000`, binds only to loopback, retains container port `8000`, and provides a deterministic way to discover/report the assigned host port. Offline `compose config` proves the port-0 request and resolved volume identity only; it does not prove the actual assigned port or runtime persistence. Compose project name alone is not proof of storage isolation.
- Verification is static, mocked, or offline `compose config`; it uses no real credentials, private fixture content, daemon mutation, container start/stop/rebuild, volume operation, or tmux server restart. Any later disposable runtime observation requires separate approval and is outside this spec. Keep this document free of secret values, real private absolute paths, and sensitive examples.

## Required behavior and acceptance

### R1 — Bind private exec argv to the authorized canonical workspace

- **Status:** **Agreed.**
- **Test boundary:** Exercise `bin/devc` `__exec` through `.pi/extensions/subagent/test/devc.test.ts` with a fake Dev Containers CLI and synthetic temporary workspaces; no Docker or real tmux.
- **Required behavior:** Canonicalize the supplied directory and require exact equality with a trusted configured root before loading any environment. Rebuild wrapper-owned argv around that canonical directory, rejecting or synthesizing every workspace/config/Compose/authentication option that could retarget execution. Put an explicit separator before the command payload. Preserve every payload argument byte-for-byte as data—including empty strings, whitespace, quotes, shell metacharacters, non-ASCII text, and leading dashes—without evaluation or reparsing as wrapper options. **Proposed mechanics:** make the private wrapper accept a fixed exec operation plus `-- <command> [arg ...]` rather than arbitrary Dev Containers CLI options.
- **Positive acceptance:** The fake CLI receives exactly one workspace option containing the authorized canonical directory and the payload argv base64url-encoded for transport safety (each argument encoded as URL-safe base64 without padding, decoded by the final Docker exec adapter before container execution). The decoded payload must match the original ordered argv byte-for-byte. Only that workspace's approved application environment is present at the devcontainer boundary.
- **Negative acceptance:** An outsider, symlink escape, same-basename sibling, untrusted root, or pre-separator injected workspace/config option fails before environment loading or CLI execution. A payload argument resembling a workspace option remains data and cannot change the selected directory.
- **Verify:** From the AHE root, run `node --test --test-name-pattern='__exec|exec argv|credential' .pi/extensions/subagent/test/devc.test.ts`; inspect the fake CLI's argv-array assertions for both acceptance cases.

### R2 — Start tmux with a minimal allow-listed environment

- **Status:** **Agreed.**
- **Test boundary:** Test `attach_shell` and `__exec` with fake tmux/CLI executables that record client, server, global, pane, and wrapper environments. Use a fresh synthetic tmux server only.
- **Required behavior:** Start tmux through `env -i` with an explicit named allowlist, not a denylist or a `DEVC_*` wildcard. **Proposed exact initial allowlist:** `PATH`, `HOME`, `TERM`, `COLORTERM`, and `DEVC_SELF`; any addition needs a demonstrated need and regression test. If the wrapper needs an environment-file locator, pass a validated fixed locator in wrapper-owned argv rather than broadening this allowlist. Load approved application credentials only in the post-tmux exec wrapper, directly for the devcontainer process. Strip unknown and renamed/saved credential carriers as well as known names.
- **Positive acceptance:** Required terminal/launcher variables survive; approved application values appear only at the devcontainer boundary and nowhere in tmux client/server/global/pane environments.
- **Negative acceptance:** Both a known host credential and a previously unknown synthetic sentinel, including a synthetic `DEVC_`-prefixed sentinel, are absent from every tmux environment and saved-variable channel; no sentinel value appears in output.
- **Existing-server caveat:** These checks prove safety only for a newly created server. `new-session -A` can attach to an existing server whose global environment or panes predate the fix; a clean client cannot retroactively scrub it. Documentation and settlement evidence must state this limitation and require separately approved recreation of an old `devc` server before claiming remediation. This spec performs and prescribes no restart here.
- **Verify:** Run `node --test --test-name-pattern='tmux|allowlist|unknown' .pi/extensions/subagent/test/devc.test.ts`; manually inspect the fresh-server environment recordings and the existing-server caveat in `skills/tmux/SKILL.md`.

### R3 — Isolate every alternate analytics stack, including direct Compose

- **Status:** **Agreed — option A selected; no open product choice.**
- **Test boundary:** Resolve the canonical configuration and two synthetic alternate configurations offline with real `docker compose config`, through both devc's selected-project path and direct Compose. Give the alternates different full canonicalized absolute paths but the same basename, and resolve each alternate twice to check stable identity. Use dummy CLI/Docker endpoints that stop before build or start; never inspect or mutate a real volume.
- **Required behavior:** Canonical resolution retains `analytics-agent_devcontainer`, `analytics-postgres`, and `127.0.0.1:8000:8000`. Every valid alternate resolution must succeed with its own persistent named PostgreSQL volume, stable across container replacement, and a requested `127.0.0.1:0:8000` publication so the runtime assigns the loopback host port dynamically. No alternate may resolve to the canonical volume or fixed host port, and no override may authorize such reuse. Bind the canonical identity to the exact canonical workspace/config and expected project identity; a caller-supplied flag alone is insufficient. Direct Compose must satisfy the same complete identity-tuple validation as devc, including explicit canonical versus alternate inputs and full-path-derived alternate project/volume identities; missing or ambiguous identity fails closed rather than falling back to canonical resources. A valid alternate must not be refused merely for being alternate.
- **Positive acceptance:** Canonical JSON exactly preserves the required project/volume/port, and canonical devc/direct-Compose resolution uses that same reserved tuple. For each alternate, devc and direct Compose resolve successfully to the same path-bound project/persistent-volume tuple; across the two same-basename alternates, those tuples are pairwise distinct and different from canonical. Repeated resolution of the same alternate retains its volume identity. Every alternate JSON requests loopback host port `0` with container port `8000`, not fixed host port `8000`. These offline results prove distinct requested storage identities and dynamic-port requests, not distinct actual runtime port assignments.
- **Negative acceptance:** Any alternate result using the canonical volume `analytics-postgres` or fixed **host** port `8000`, any refusal of a valid alternate, any direct-Compose bypass, colliding same-basename identity, missing/mismatched/ambiguous required identity, forged canonical opt-in, caller-selected sharing, non-loopback publication, or silent fallback to canonical mode fails the test. Treating offline port `0` as proof of an assigned or distinct runtime port also fails the evidence review.
- **Verify:** From the analytics root, run `docker compose -f .devcontainer/docker-compose.yml config --format json` separately for the canonical checkout and each alternate, through both devc's selected-project path and direct Compose, supplying the complete validated identity inputs required above. Direct-Compose cases must use explicit identity inputs, never basename-derived defaults. Assert the canonical tuple, successful valid alternates, equal tuples across launch paths for the same checkout, pairwise project/volume inequality across distinct checkouts, stable repeated volume identity, and `127.0.0.1:0:8000` requests; separately assert that incomplete, forged, and colliding identity cases fail before start. The following unmodified commands reproduce the current unsafe baseline only and are **not** post-fix acceptance commands:
  ```sh
  docker compose -f .devcontainer/docker-compose.yml config --format json
  COMPOSE_PROJECT_NAME=devc-analytics-agent-deadbeef docker compose -f .devcontainer/docker-compose.yml config --format json
  COMPOSE_PROJECT_NAME=devc-analytics-agent-cafebabe docker compose -f .devcontainer/docker-compose.yml config --format json
  ```
- **Runtime evidence boundary:** If settlement evidence claims actual distinct assigned ports or runtime volume reuse, obtain it in a separately approved disposable observation that runs two distinct alternate stacks concurrently (covering devc and direct Compose), records their actual and reported loopback host ports and volume attachments, and verifies pairwise-distinct assignments, accurate port reporting, and persistent named-volume reuse. Offline `compose config` cannot substitute for that observation. This spec performs and authorizes no such runtime operation.

### R4 — Enforce one forwarding policy on every surface and variant

- **Status:** **Agreed.**
- **Test boundary:** Run analytics `.devcontainer/check-devcontainer.py` against temporary synthetic public, complete-private, and partially-private fixture trees. Mutate one surface at a time; never copy real private configuration or credential values.
- **Required behavior:** Replace key-specific/denylist-only checking with recursive allow-list policy coverage for devcontainer `containerEnv`, `remoteEnv`, feature options, initialize/lifecycle command hooks and other embedded `${localEnv:...}` expressions; Compose service `environment`, `env_file`/`env_files`, build args/secrets and interpolation; and any equivalent forwarding field introduced by a variant. Retain host-only mount/install checks. Only the two agreed analytics application keys may use their approved mappings; expected non-secret database/color settings remain unchanged.
- **Positive acceptance:** Complete public and private fixtures pass with identical credential policy and retained application wiring; a clean public-only checkout passes without private files and verifies all applicable public checksums.
- **Negative acceptance:** A synthetic unknown key or `${localEnv:...}` mapping in each enumerated surface fails in both variants. A partial private variant, unreviewed new config file, or attempt to make public CI depend on private files also fails.
- **Verify:** From the analytics root, run `sh .devcontainer/check-devcontainer.sh` and, after adding the required mutation suite, `python3 -m unittest discover -s .devcontainer -p 'check-devcontainer.test.py'`; manually confirm that every surface/variant negative case is represented.

### R5 — Require real CLI and Compose isolation tests in CI

- **Status:** **Agreed.**
- **Test boundary:** Run the real pinned Dev Containers CLI with dummy Docker/Compose endpoints that stop before mutation, and real Docker Compose only for offline `config`. Exercise the AHE test and workflow plus analytics Compose resolution CI.
- **Required behavior:** Provision Dev Containers CLI `0.90.0` and a pinned Compose plugin from checked-in version sources used consistently by CI and diagnostics. Required CLI/Compose assertions may not use `t.skip`, diagnostic-only returns, or successful zero-assertion paths. Missing, unexecutable, mismatched, or malfunctioning tools fail the job. Analytics CI must run the R3 resolved-config checks rather than relying only on static text checks.
- **Positive acceptance:** The real CLI derives the preserved canonical identity and distinct alternate project/persistent-volume identities with dynamic-port requests; real Compose verifies the canonical resources and each valid alternate's distinct volume plus `127.0.0.1:0:8000` request. Invalid identity cases fail closed, while valid alternates do not. CI logs show the tests executed with zero skips.
- **Negative acceptance:** Missing CLI, missing Compose, an unexpected failed/malformed `compose config`, an unexpected project/volume/port, a valid-alternate refusal, or an identity/share fallback produces nonzero status; no unavailable-tool branch can pass.
- **Verify:** From the AHE root, run the following. The first must pass; the next two are negative checks and **must fail** after the fix:
  ```sh
  node --test --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts
  DEVC_TEST_REAL_DEVCONTAINER=/nonexistent/devcontainer node --test --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts
  DEVC_TEST_REAL_DOCKER=/nonexistent/docker node --test --test-name-pattern='Compose selection isolates' .pi/extensions/subagent/test/devc.test.ts
  ```

### R6 — Make Ruff gates repo-specific, reproducible, and genuinely green

- **Status:** **Agreed requirements; proposed AHE mechanics.**
- **Test boundary:** Check changed Python files in each repository using temporary copies for negative fixtures. AHE should add an explicit `pyproject.toml` Ruff config and pin the discovery-verified Ruff `0.16.4` in its reproducible CI/tool setup; this config shape is proposed mechanics only and does not change the selected R3 behavior.
- **Required behavior:** Each repository owns its Ruff version and explicit configuration; CI must not use an unpinned tool or another repository's config implicitly. Fix AHE's three existing `FURB167` findings and formatting in `scripts/validate.py`, without `noqa`, rule suppression, exclusion, or a baseline that hides them. Analytics uses its locked uv environment and passes `analytics-agent/pyproject.toml` explicitly for both lint and format.
- **Positive acceptance:** Both repositories' check and format commands pass on every changed Python file with the stated version/config; the AHE baseline findings are absent because the source was fixed.
- **Negative acceptance:** A synthetic lint error and format difference in a temporary copy each fail; a missing tool, version mismatch, or missing/explicitly wrong config also fails. No suppression or cross-repo fallback makes the gate green.
- **Verify:** From the AHE root, after adding its proposed config/pin:
  ```sh
  uvx --from ruff==0.16.4 ruff check --config pyproject.toml scripts/validate.py
  uvx --from ruff==0.16.4 ruff format --check --config pyproject.toml scripts/validate.py
  ```
  From the analytics root:
  ```sh
  uv run --project analytics-agent --frozen ruff check --config analytics-agent/pyproject.toml .devcontainer/check-devcontainer.py
  uv run --project analytics-agent --frozen ruff format --check --config analytics-agent/pyproject.toml .devcontainer/check-devcontainer.py
  ```

### R7 — Document and test the actual tmux socket and hashed session name

- **Status:** **Agreed.**
- **Test boundary:** Combine static assertions in `.pi/extensions/subagent/test/tmux-config.test.ts` with fake-launcher argv/session assertions in `devc.test.ts`; do not contact a real tmux server.
- **Required behavior:** `skills/tmux/SKILL.md` must say that devc uses the private named socket selected by `-L devc`, not the default socket, and sessions named `dev-<workspace-key>` whose workspace key ends in a hyphen followed by exactly 16 lowercase hex digits derived from the canonical path. Explain that equal basenames therefore have distinct sessions and include R2's existing-server caveat.
- **Positive acceptance:** Documentation and launcher agree on the exact socket option and hashed session shape; two synthetic equal-basename canonical paths produce different names.
- **Negative acceptance:** Stale default-socket or unhashed `dev-<name>` wording fails the documentation test; equal hashed names for distinct canonical paths fail the launcher test.
- **Verify:** From the AHE root, run `node --test .pi/extensions/subagent/test/tmux-config.test.ts .pi/extensions/subagent/test/devc.test.ts` and manually inspect `skills/tmux/SKILL.md` for `-L devc`, the 16-hex-digit canonical-path suffix, and the existing-server caveat.

## Non-goals

- No movement of agent operation into containers, no new credential forwarding, and no reading or publishing real credential/private-variant content.
- No analytics schema/data migration, canonical volume rename, canonical port change, or broad Compose/application redesign.
- No container, volume, or tmux lifecycle operations; no operational restart procedure is approved by this spec. The disposable concurrent runtime observation described as possible later R3 evidence requires separate approval and is not performed here.
- No unrelated Ruff cleanup, lint suppression, public CLI redesign, tickets, implementation, publication, or commit.

## Risks and settlement evidence

- **Argv confusion or credential reintroduction:** require exact argv-array and unknown-sentinel negatives, not only happy-path integration tests.
- **False tmux assurance:** distinguish a fresh server from an already-running contaminated server; do not settle R2 with client-only evidence.
- **Canonical data loss, identity collision, or silent sharing:** compare canonical resolved config before/after and test two same-basename alternate checkouts through direct Compose as well as devc. Require the complete full-canonicalized-path-bound identity tuple, stable per-alternate persistent volume names, and explicit direct-Compose inputs; project name alone, basename matching, missing identity, and canonical fallback are insufficient.
- **False dynamic-port or persistence assurance:** offline resolution proves only the requested `127.0.0.1:0:8000` mapping and named-volume configuration, not the actual assigned ports, concurrent distinctness, or volume reuse. Any claim about those runtime properties requires the separately approved disposable concurrent observation in R3; do not present offline JSON as runtime evidence.
- **Public/private policy drift and false-green CI:** review both variant fixtures, missing-tool failures, executed assertion counts, and zero required-test skips.
- **Config-dependent lint and stale docs:** use each repo's explicit reproducible config and exact documentation/launcher assertions.

Settlement requires every R1–R7 positive and negative check above, followed by the applicable existing gates: from AHE, `node --test .pi/extensions/subagent/test/{devcontainer-isolation,tmux-config,checks-parity}.test.ts`, `python3 -B scripts/validate.py`, `node tools/skills-index.mjs --check`, `node skills/prevent-recurrence/scripts/rule-table.mjs check AGENTS.md`, and `node tools/quality-gate.mjs --stage final_gate`; from analytics, `sh .devcontainer/check-devcontainer.sh` and both explicit-config Ruff commands. Offline R3 checks settle only resolved identity and dynamic-port requests; a settlement claim about actual concurrent port assignments or runtime volume reuse additionally requires the separately approved disposable observation described in R3. Record focused, full-gate, and any separately approved runtime outcomes separately, and finish with `git diff --check` in each changed repository.

## Resolved product choice

R3 uses **option A: isolated persistent storage plus a dynamically assigned loopback host port for every alternate checkout**, while the canonical checkout retains its existing project, volume, and fixed loopback port. Fail-closed behavior applies only to invalid, missing, ambiguous, forged, or sharing identity/configuration; it is not a normal alternative for valid alternate checkouts. No open product choice remains in this spec.
