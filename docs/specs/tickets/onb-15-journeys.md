---
id: "onb-15"
status: blocked
blocked-by: ["onb-04","onb-08","onb-09","onb-10","onb-11","onb-14"]
---

# onb-15: Verify fresh and existing users across supported hosts

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §1, §2, §3, §4, §5, §6, §7, §8, §9, §10, §11, §12, §13

## Scope
Exercise the integrated install-to-first-session path on Linux, macOS, WSL2 and devcontainers. Record revisions and evidence.

## Exclusions
Treating simulated probes as native runs or using personal credentials.

## Acceptance criteria
- [x] For each platform record fresh and unmarked existing profiles, rerun behavior and any blocked native checks separately from simulations.
- [ ] A real TUI session covers invitation, interruption, resume, manual model choice, optional failure, approval, restart and direct re-entry. Remaining: authenticated model choice, approval and successful completion across restart.
- [x] Record failing steps and missing evidence explicitly; no unverified platform is reported as passed.

## Validation
Use isolated profiles. Run `bash scripts/bootstrap.sh --check`, then assisted setup and Pi. Run `node --test .pi/extensions/subagent/test/onboarding-*.test.ts` and attach the platform matrix.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Verification record (2026-12-27 UTC)

Revision: `aa7f60e` plus the uncommitted `feature/onboarding` worktree changes. No commits or changes to the real developer profile were made. Native checks ran on Linux arm64 (kernel 7.0.0-1016-oracle), Bash, Node `v24.22.2`, Pi `1.12.0`, Python `3.12.3`. Isolated fixtures lived under `/tmp/onb15-pty` with per-scenario `PI_CODING_AGENT_DIR`, isolated `HOME`, `PI_OFFLINE=1`, `--offline --no-mcp --no-session --tui-mode regular`, and no provider environment variables or credentials. The real Pi TUI was driven through a Python `pty.openpty` harness (100x30) with ANSI-stripped screen assertions.

### Platform matrix

| Platform | Native status | Fresh profile | Unmarked existing profile | Rerun / restart | Simulated evidence | Blocker / missing evidence |
|---|---|---|---|---|---|---|
| Linux (arm64) | **Verified native** (`bootstrap --check` + real Pi PTY) | Local-path `pi install` into isolated agent dir; pending marker fixture consumed by real startup handler | Silent startup, no marker created, `/onboarding status` + `doctor` read-only | Skip/dismiss silences restart; pause -> Resume prompt; completed welcome resumes at scope step 2/6 | Focused onboarding tests 97/97 pass | Bootstrap fresh-install marker issuance from this checkout itself blocked by linked-worktree conflict guard (see below) |
| macOS | **Not run natively** | Not run | Not run | Not run | Platform detection/guidance exercised only by fake-host tests in `onboarding-bootstrap.test.ts` | No macOS host available here; unverified |
| WSL2 | **Not run natively** | Not run | Not run | Not run | WSL2 detection/guidance exercised only by fake-host tests in `onboarding-bootstrap.test.ts` | No WSL2 host available here; unverified |
| Devcontainer | **Image-only smoke run; full devcontainer not run** | Image-only `--check --json` passed read-only; no marker (image lacks `pi`) | Not run in image-only smoke | Repeat `--check` byte-identical, no writes; `--install harness` rerun exit 1, no marker | Fake-host bootstrap tests only; not full devcontainer | Full compose/`postCreate.sh`/mounts excluded; locally present image lacks `pi`, so offline harness install/marker/Pi TUI blocked |

### Linux bootstrap checks

- `bash -n scripts/bootstrap.sh` -> exit 0, `syntax-ok`.
- `env -i PATH=/tmp/onb15/minbin HOME=/tmp/onb15-pty/home PI_CODING_AGENT_DIR=/tmp/onb15-pty/min-agent SHELL=/bin/bash LC_ALL=C TZ=UTC bash scripts/bootstrap.sh --check` -> exit 0, empty stderr, agent dir absent (no writes), missing Git/Node/npm/Pi/optional tools reported with manual guidance including `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`, no remote shell installer offered.
- Current populated-profile check against `/tmp/onb15-pty/final-existing`: exit 0, empty stderr, reported `Harness installation: conflict` (linked git worktree duplicate guard) with no writes.
- Prior smoke report commands also passed: minimal and populated isolated `--check`, real local-path `pi install` into isolated `PI_CODING_AGENT_DIR` with `PI_OFFLINE=1`, and isolated `pi --version`.

### Isolated Linux TUI journeys (real Pi PTY)

- **Fresh invitation + skip:** pending marker shows native prompt `Pi onboarding` with Start onboarding / Remind me later / Skip onboarding; choosing Skip showed `Onboarding skipped...` and persisted `status: "dismissed"`; restart showed no invitation.
- **Remind me later + cooldown:** choosing Remind persisted `lastPromptedAt`/`promptCount: 1` with `status: "pending"`; restart within cooldown showed no invitation; restart with `PI_ONBOARDING_REMIND_COOLDOWN_MS=0` offered the invitation again.
- **Interruption + resume + restart:** Start opened the themed dashboard (`Welcome to Pi onboarding`, Quick defaults/Advanced setup), `?` opened help and Esc returned; `q` showed `Onboarding paused...` and persisted `status: "in_progress"` with whitelisted progress. Restart offered `Resume onboarding`; Resume reopened the dashboard; completing Welcome then pausing persisted `lastCompletedStep: "welcome"`, and the next restart resumed at `Configuration scope` (step 2/6).
- **Existing unmarked profile:** no invitation, no `onboarding.json` created; `/onboarding status` reported `status: no state file` and `/onboarding doctor` printed `Pi onboarding doctor` with actionable health lines.
- **Manual model section:** `/onboarding models` loaded real native prompts for scope, main model, thinking and all six roles. With **zero authenticated providers** (offline constraint), keeping current default/thinking reported `No configuration changes to apply.` and wrote no marker. Provider-backed model selection/apply is **blocked/unverified** in this environment because it requires authenticated provider credentials or network.
- **Optional integration failure:** `/onboarding integrations` listed missing/unverified optional integrations with evidence (`presence=...; configuration=...; authentication=...; verification=...`) without blocking. With `JIRA_BASE_URL=http://jira.example.test`, the Jira local check refused plaintext HTTP with HTTPS-required guidance and made no request. Live service success/timeout/auth failures remain **blocked/unverified** (offline requirement; covered by stub tests only).
- **Approval and cancel:** `/onboarding delegation` showed scope/mode/role prompts and an apply preview (`delegation mode (add): (unset) -> enforce`). Esc at confirmation showed `Onboarding apply cancelled; nothing was written.` and no config file was written; approving Yes showed `Onboarding changes applied:` and wrote isolated `orchestrator-delegation.json` with `{"mode":"enforce"}`. No real existing file needed backup in this isolated first write.
- **Direct re-entry:** after dismissal, startup stayed silent while `/onboarding` opened the dashboard (`Welcome to Pi onboarding`); targeted section commands also worked directly. Health/profile completion with a real provider model was **blocked/unverified** offline; fixture coverage lives in `onboarding-startup.test.ts`/`onboarding-flow.test.ts`.

### Focused tests run

`node --test .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts` -> exit 0, **97/97 passed** (0 failed/skipped/cancelled). This includes new review-fix regressions for Jira HTTPS/sanitized origin, stale permission detection, empty-tool refusal, safe backup containment, fixed diagnostics, and scope baselines.

### Explicit blockers / limitations

- This worktree is a linked git worktree, so `scripts/bootstrap.sh --install harness` correctly refused installation as a conflict. The Linux fresh-profile invitation used a real local-path `pi install` plus a fixture pending marker matching bootstrap's schema/mode; bootstrap's own fresh-install marker issuance from a main checkout remains unverified natively here.
- No macOS, WSL2 or devcontainer host was available; those platforms are not reported as passed and rely on simulated bootstrap tests only.
- No provider credentials or network were used by design: provider-authenticated model selection/stale-registry behavior, live optional integration probes, full completion/restart with a working model, and live Jira HTTPS responses remain unverified natively.
- No full test suite or quality gate was run from this assigned task.

## Release-readiness validation (standalone copy, isolated env, 2026-12-27 UTC)

Revision: `aa7f60e` plus the uncommitted `feature/onboarding` worktree changes. Disposable standalone copy at `/tmp/onb15-release.gFdMzn/checkout` was created by copying `git ls-files --cached --others --exclude-standard` (467 files; no `.git` worktree metadata, no ignored files, no `node_modules`, no secrets), then `git init -q` only; **no commit** and no remote/git service was used. All runs used `env -i` with isolated `HOME=/tmp/onb15-release.gFdMzn/home` and per-scenario `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, no provider environment variables/credentials. Real Pi CLI was `/usr/bin/pi 1.12.0` (Node `v24.22.2`, Linux arm64). No real profile files were modified. Focused tests and quality gate were not run in this assigned task.

### Bootstrap (real script in standalone copy)

- `bash scripts/bootstrap.sh --check --json`: exit 0, empty stderr, agent dir absent (no writes), `platform=linux`, `platformSupported=true`, `harness.state=not-installed`, `worktree=false`, `conflicts=[]`, `onboarding.exists=false`, `harness.action.status=supported`.
- `bash scripts/bootstrap.sh --install harness --json` (explicit approval): exit 0; ran real local-path `pi install /tmp/onb15-release.gFdMzn/checkout`; settings declared exact checkout once (`../checkout`); `harness.state=installed`, `activeExactEntries=1`, `conflicts=[]`; `actionResults=[harness installed verified]`; marker created exclusively with mode `0600` and exact fresh schema/status `pending`/`lastCompletedStep=null`.
- Rerun `bash scripts/bootstrap.sh --install harness --json`: exit 0, `harness.state=installed`, `activeExactEntries=1`, no duplicate package entry, marker and settings byte-for-byte preserved; action result `already`.
- Rerun after real Pi TUI progress: exit 0, marker (`in_progress`, `lastCompletedStep=welcome`) and settings byte-for-byte preserved; no duplicate registration.
- Existing unmarked profile (separate isolated agent dir installed directly via real `env -i ... pi install <checkout>`, no marker): `--install harness --json` exited 0 with `already`, no `onboarding.json` created, settings unchanged.

### Real Pi TUI from outside checkout (isolated PTY)

- Fresh pending marker from bootstrap: startup invitation showed `Pi onboarding` with `Start onboarding` / `Remind me later` / `Skip onboarding`; selecting Start opened `Welcome to Pi onboarding`; `q` showed `Onboarding paused. Run /onboarding to resume later.` and persisted `status=in_progress`, `lastCompletedStep=null`, whitelisted progress only (no secrets).
- Restart on same profile: startup offered `Resume onboarding` (no `Start onboarding`); Resume reopened Welcome; choosing Quick defaults advanced to `Configuration scope`, step 2/6; `q` paused with `status=in_progress`, `lastCompletedStep=welcome`, progress `lastCompletedStep=welcome`; bootstrap rerun preserved marker bytes.
- Unmarked existing user: startup stayed silent (no `Pi onboarding` invitation after readiness + 2.5s), no marker created; `/onboarding status` via real TUI printed `status: no state file (silent on startup; bootstrap creates it for a fresh install only)`; marker still absent.
- **Simulation-only completion fixture (not a provider or credential):** isolated agent dir had `models.json` declaring `sim-offline-fixture` at `http://127.0.0.1:9/v1` with model `sim-offline-model` and literal dummy `apiKey: "simulation-only-dummy-not-a-real-credential"`. No network request or real credential was used. Real TUI flow: invitation -> Start -> Welcome/Quick defaults -> Global scope -> selected simulation-only model -> keep thinking -> keep delegation -> Review showed exactly `default model (add): (unset) -> {"provider":"sim-offline-fixture","model":"sim-offline-model"}` -> Apply changes -> native confirmation Yes -> `Onboarding changes applied:` with backup, health `status: working`, `blocked: no`, 0 required issues. Marker persisted `status=completed`, `lastCompletedStep=review`, `completedAt`; settings got only the fixture default provider/model; marker contained no dummy key. Restart was silent and marker bytes unchanged. This is simulation-only evidence, **not** an authenticated real-provider completion.

### Docker / devcontainer check

- `docker version` and `docker info` succeeded: Docker client/server `29.9.2`, Linux arm64; `devcontainer --version` reported `0.90.0`; Docker daemon healthy. Local image `advanced-harness-engineering_devcontainer-devcontainer:latest` exists.
- Clean **full** devcontainer smoke was **not** run. The repository's `.devcontainer/devcontainer.json` / `docker-compose.yml` is unsafe under this task's no-user-mounts/no-secrets/no-privileged-changes constraints: it bind-mounts `..:/workspace`, uses the fixed shared named volume `advanced-harness-engineering-pi-config`, interpolates `GH_TOKEN` from local env, builds from network sources, and `postCreate.sh` runs `sudo chown -R` on `/workspace` and installs system files under `/usr/local/bin`. A clean isolated **image-only** smoke was run without any of those mechanisms and is recorded below; full devcontainer platform behavior remains unverified natively and relies on fake-host bootstrap tests only.

### Isolated devcontainer image-only smoke (2026-12-27 UTC)

This used only the locally present image `advanced-harness-engineering_devcontainer-devcontainer:latest` (`sha256:f8c8f600f3b1c025b7a179cfcba15b16e7dafc573423120240342c5ba646e4be`, created 2026-12-21 UTC). No compose file, bind mounts, named volumes, `postCreate.sh`, network, tokens/secrets, root, sudo or new images were used. The container ran with `--pull=never --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges --user 1000:1000 --entrypoint /bin/bash` (`vscode` uid/gid 1000 from `/etc/passwd`). Source was streamed via `git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf -` into `/tmp/onb15-smoke/src`: 467 files, no `.git`, no ignored files, no secrets, `scripts/bootstrap.sh` mode 755. Every command below ran under `env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/tmp/onb15-smoke/home SHELL=/bin/bash LC_ALL=C TZ=UTC PI_OFFLINE=1 PI_CODING_AGENT_DIR=/tmp/onb15-smoke/agent-fresh`. No host profile was modified.

#### Image-only vs full devcontainer

- The image-only container has no devcontainer env (`DEVCONTAINER`/`REMOTE_CONTAINERS`/`CODESPACES`) and no repo at `/workspace/.devcontainer`, so bootstrap reports `environment.platform=linux`, `environment.container=docker`, `harness.state=not-installed`, `freshCandidate=true`. This is distinct from the full devcontainer (repo mounted at `/workspace`, env/package-free agent dir, `postCreate.sh`), which was **not** run by constraint.
- Image history shows no `@earendil-works/pi-coding-agent` install layer or binary, while the current `.devcontainer/Dockerfile` includes `npm install -g ... @earendil-works/pi-coding-agent@latest`. The locally present image is therefore stale/incomplete for Pi; this is an image-only finding, not a full devcontainer verdict.

#### Tool checks

- Present and exit 0: `bash 5.2.15`, `node v26.15.1`, `npm 11.21.3`, `git 2.56.1`, `gh 2.108.0`, `tmux 3.3a`, `jq 1.6`, `python3 3.11.2`. `docker` client is not in the image. `bash -n scripts/bootstrap.sh` -> exit 0.
- Missing: `pi` (`command -v pi` missing; `pi --version` exit 127, `env: ‘pi’: No such file or directory`).

#### Bootstrap and Pi results

- `bash scripts/bootstrap.sh --check --json`: exit 0, empty stderr, agent dir absent before and after (no writes), `harness.conflicts=[]`, `onboarding.exists=false`, `tools.pi.present=false`, `actions.harness.status=needs-pi`; warnings report missing Pi, missing harness, missing credentials/trust/marker. Rerun was exit 0, empty stderr, byte-identical stdout, agent dir still absent.
- `bash scripts/bootstrap.sh --install harness --json` (offline): exit 1, stderr `Harness: Pi is not installed — Install the Pi coding agent from https://pi.dev (with Node.js >= 22.19: npm install -g --ignore-scripts @earendil-works/pi-coding-agent)`; stdout 0 bytes, agent dir/marker absent. No network or install was attempted.
- Rerun `--install harness --json`: exit 1, same empty stdout, stderr 170 bytes, no `onboarding.json`.
- `bash scripts/bootstrap.sh --install pi --json` offline safety probe: exit 1, stderr `Pi: cannot install automatically — Install the Pi coding agent ...`; no npm install/network attempted, agent dir/marker absent.
- Pi offline smoke (`env -i ... pi --version` and `env -i ... pi --offline --no-mcp --no-session --help`): both exit 127, `env: ‘pi’: No such file or directory`.
- Fresh-marker creation and rerun-after-verified-install were **not feasible**: the marker requires a verified `pi install`, and the image has no `pi` and no cached package; network is disabled. No marker was created.

### Updated blockers for this task

- macOS, WSL2 and full devcontainer native fresh/existing/rerun journeys remain **not run**; do not report them as passed.
- Devcontainer image-only smoke ran read-only `--check` and tool checks, but the locally present image lacks `pi` (no install layer/binary). Offline `--install harness`, fresh marker creation, rerun-after-install and Pi launch all failed/blocked (exit 1 / 127); full devcontainer compose/`postCreate.sh` remains unrun by constraint.
- Real provider-authenticated model choice, stale-registry behavior, live integration success/timeout/auth failures, and live Jira HTTPS checks remain **unverified** offline.
- The prior linked-worktree bootstrap blocker is resolved for this validation by the disposable standalone copy: real bootstrap `--install harness`, registration verification, fresh pending marker, rerun preservation and no-duplicate checks all passed.

## Full devcontainer lifecycle validation (2026-12-27 UTC)

Revision: `aa7f60e` plus the uncommitted `feature/onboarding` worktree changes. Host was not inside a container (no `/.dockerenv`), Linux arm64, uid/gid `1001:1001`, Docker `29.9.2`, `devcontainer` `0.90.0`. No host credentials or auth were used; no live login was attempted. Original checkout was not modified except this ticket; no commits were made.

### Isolation preflight and unchanged existing sessions

- Before changes the existing project container `advanced-harness-engineering_devcontainer-devcontainer-1` was running with ID `0d9e73845afe774ff5d31b4cad47fa53e0e6af6ff97d9045d0882fe58261aca0` (project `advanced-harness-engineering_devcontainer`, bind mount `/home/ubuntu/advanced-harness-engineering -> /workspace` plus existing test-deps volume). Other running sessions (`analytics-agent_devcontainer-devcontainer-1`, `findoc-rag` services, etc.) were also recorded. All were left untouched; the existing target container kept the same ID and remained running after every step.
- Disposable standalone copy `onb15-dc-8bghxb4e` was created at `/tmp/onb15-dc-8bghxb4e` from `git ls-files -z --cached --others --exclude-standard` (467 files): no `.git`, `node_modules`, ignored files or secret-like files; onboarding extension and untracked ticket/docs were included. Only temporary-copy changes: volume name `advanced-harness-engineering-pi-config` -> `onb15-dc-8bghxb4e-pi-config` in `.devcontainer/docker-compose.yml`, and `GH_TOKEN: ${localEnv:GH_TOKEN}` removed from `.devcontainer/devcontainer.json` containerEnv. No host user dirs or published ports were added.
- Preflight collisions for `onb15-dc-8bghxb4e` containers/projects/volume: none. Compose resolved bind `/tmp/onb15-dc-8bghxb4e -> /workspace:cached`, volume `onb15-dc-8bghxb4e-pi-config -> /home/vscode/.pi`, no ports; devcontainer CLI used unique compose project `onb15-dc-8bghxb4e_devcontainer`. Container inspection after up showed the exact two mounts only, `ports={}`, no `GH_TOKEN` in container env, and `vscode` uid/gid `1001:1001` (host UID remap retained via `--update-remote-user-uid-default on`).

### Real build and postCreate (no registry fallback needed)

- Noninteractive `env -u GH_TOKEN devcontainer up --workspace-folder /tmp/onb15-dc-8bghxb4e --update-remote-user-uid-default on` exited 0; image `onb15-dc-8bghxb4e_devcontainer-devcontainer:latest` built and `postCreateCommand` ran (gh reported unauthenticated, pi ready). The first build reused a cached Pi layer (`pi` 1.10.0), so a forced `--remove-existing-container --build-no-cache` re-up was run; it also exited 0 and actually executed `npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent@latest` (121 packages, `pi --version` = `1.12.0`) and postCreate again. Registry was reachable; no local-image/Pi-copy fallback or simulated lifecycle was needed.

### Inside-container checks (all project commands via `devcontainer exec` in `/workspace`)

- Final container (ID `71e6b1e1c85939d96c754cafc6898abc1795a5cb1bfeb49be3c252c3d1bb9030`): `pwd=/workspace`, `pi --version` -> `1.12.0`, `node v26.15.1`/`npm 11.21.3`.
- Project agent dir `/home/vscode/.pi/agent-advanced-harness-engineering`: `settings.json` contained only safe template keys (`defaultThinkingLevel`, `defaultTools`, `codemode`, `notices`, later Pi-added `lastChangelogVersion`), no `packages` key; `trust.json` = `{"/workspace": true}`; `auth.json`/`models-store.json` = `{}` mode `600`; `pi list` -> `No packages installed.`; project extension present at `/workspace/.pi/extensions/onboarding/index.ts` (`pi` loaded it for TUI commands).
- `bash scripts/bootstrap.sh --check --json` inside `/workspace`: exit 0, empty stderr, no marker written; `environment.platform=devcontainer`, `platformSupported=true`, `tools.pi.version=1.12.0`, `harness.state=checkout`, `active=true`, `freshCandidate=false`, `worktree=false`, `conflicts=[]`, onboarding marker absent/`valid=missing`.
- Real Pi TUI driven by Python `pty` spawning `devcontainer exec --workspace-folder /tmp/onb15-dc-8bghxb4e` with `PI_OFFLINE=1`, `--offline --no-mcp --no-session --tui-mode regular`, isolated profiles in the private volume, no credentials:
  - Project agent dir (no marker): `/onboarding status` rendered `status: no state file (silent on startup; bootstrap creates it for a fresh install only)` plus health; `/onboarding doctor` rendered `Pi onboarding doctor`, `agentDir: /home/vscode/.pi/agent-advanced-harness-engineering`, `cwd: /workspace`, `projectTrusted: yes`, `status: blocked`, `blocked: yes`, `summary: 1 required issue(s), 5 optional issue(s), 0 unknown, 1 skipped`, settings/delegation valid, required issue `no available models were detected` (expected with no live auth); no marker was created.
  - Isolated volume profile `/home/vscode/.pi/agent-onb15-tui` used a fixture pending marker (`schemaVersion:1`, `status:pending`, mode `600`) plus `trust.json` `{"/workspace": true}` (no secrets; bootstrap `--install` was not run, so this fixture is clearly distinguished from a real fresh install). Startup showed `Pi onboarding` with `Start onboarding`; Start opened `Welcome to Pi onboarding`; Quick defaults advanced to `Configuration scope` step 2/6; `q` showed `Onboarding paused` and persisted `status: in_progress`, `lastCompletedStep: welcome`, mode `600`, whitelisted progress only (marker sha256 `92c5ad3184870a6b4e301862655951ee01365754011dc5bf6378bf2faa9ee0c2`).
  - Isolated restart/re-up: after checking running sessions, `devcontainer up --remove-existing-container` recreated only the temporary container (`bd59...` -> `3eaf...`), reran postCreate, preserved the named volume and retained the marker byte-for-byte (`92c5...`); the forced no-cache rebuild later recreated it again (`3eaf...` -> `71e6...`) and preserved the volume state/settings/trust. Restart startup offered only `Resume onboarding` (not `Start onboarding`); Resume reopened `Configuration scope` at `step 2/6`; `q` paused again. Final profile state remained `in_progress/welcome` mode `600`.

### Cleanup and remaining resources

- Only the temporary container(s) for project `onb15-dc-8bghxb4e_devcontainer` were stopped/removed after tests; no named volumes were removed. Existing containers (including target `0d9e...` and analytics `dade...`) remained unchanged and running.
- Remaining resources intentionally preserved for audit: temp source `/tmp/onb15-dc-8bghxb4e` (with temporary-only compose/devcontainer edits), private named volume `onb15-dc-8bghxb4e-pi-config`, image `onb15-dc-8bghxb4e_devcontainer-devcontainer:latest` (`a7b6455602e5`), UID-remapped image `vsc-onb15-dc-8bghxb4e-bdc54417af2c58551d866bec11fe01b00bcb7edcd59828ae80287441655f125e-uid:latest` (`666bbcba23ae`), and host-side logs/scripts under `/tmp/onb15*`.
- Devcontainer blockers/limits: no live provider auth, so model selection/apply and successful completion with a real model remain unverified by design; the isolated onboarding profile used a fixture pending marker because `bootstrap --install` was outside this task's `bootstrap --check` scope. `/onboarding status`/`doctor` were captured on the first built image with cached Pi 1.10.0; the final no-cache Pi 1.12.0 image re-verified build, bootstrap `--check`, package-free settings/trust, and Resume/pause persistence.
