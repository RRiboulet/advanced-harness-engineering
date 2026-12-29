---
id: "wave2-13"
status: ready
blocked-by: []
---

# wave2-13: Decide the canonical install route before docs changes, candidate only

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** None
**Status:** ready (candidate decision recorded; unpromoted candidate docs patch tested and reversible; active docs alignment pending approval)
**Conflict group:** shared README/onboarding/pi-local-setup/bootstrap docs (serialize with wave2-11/12/15; decision first)

## Scope
Record a candidate canonical install-route decision for `ONB-02`/`ONB-04` before editing docs: one clearly recommended install command and first-five-minutes flow, project-local/checkout paths documented as intentional variants, a `/onboarding` route, and resolution of README-versus-`scripts/bootstrap.sh`/onboarding checkout contradictions. After recording the decision, align `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` to it as a candidate; do not promote a default route or add a competing path.

## Exclusions
No README/docs/bootstrap edits before the decision is recorded; no default promotion; no contradictory package-vs-checkout instructions; no advanced setup leading README; no duplicate canonical path; no bootstrap behavior change that contradicts tested commands; no new privileges or secrets.

## Acceptance criteria
- [x] Candidate decision is recorded before any docs edit, naming the one recommended route, intentional variants, `/onboarding` entry, and owned files.
- [ ] README leads with first five minutes and one recommended command; variants are explicit; docs and `scripts/bootstrap.sh` agree and documented commands match tested behavior; no default route promotion.

## Failure conditions
- Docs changed before the decision, contradictory/duplicate canonical routes, README leading with advanced setup, docs disagreeing with bootstrap or tested behavior, default promotion, or secret leakage.

## Validation
```sh
bash scripts/bootstrap.sh --check --json
```
Manual: inspect the decision record, README, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` in an isolated temporary HOME for one canonical route, no writes, and no secrets; verify no promotion.

## Evidence

### Reconciliation inspected before any docs edit

- Validation revision: `b50c9dab25a5c2facccbf56455c29d8e645c15fd` on `feature/wave2-adaptive`. Inspected `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh`, `package.json`, `.pi/extensions/onboarding/index.ts`, `ROADMAP.md` (`ONB-02`/`ONB-04`), and the [2026-12-27 assessment](../../strategy/assessments/2026-12-27-harness-assessment.md) (recommendation: make the canonical install route lead explicitly to `/onboarding`). No README, onboarding/pi-local-setup docs, bootstrap script, extension behavior, roadmap, or changelog was changed in this ticket; no default route was promoted and no approval was invented.
- Current contradiction: README lines 13–50 lead with global/project-local `git:` installs plus a checkout path; `docs/harness/onboarding.md` and `scripts/bootstrap.sh` install the harness only from a local checkout (`pi install <this-checkout>`) and reject a remote `git:` copy of the same harness as a duplicate-registration conflict. `scripts/bootstrap.sh` creates `<agent-dir>/onboarding.json` only after a verified fresh local-checkout harness install; a `git:` install does not create that marker, so global consumers must open `/onboarding` explicitly. Pi 1.12.0 `pi install --help` confirms `pi install <source> [-l]` with `git:github.com/user/repo` as a supported source; `package.json` is `private: true`, has `pi-package` keyword, 11 `pi.extensions`, 31 `pi.skills`, and `git remote -v` resolves to `https://github.com/RRiboulet/advanced-harness-engineering.git`. Thus the global `git:` command is a real consumer install path, while bootstrap/local checkout is the contributor/local variant.

### Candidate decision (pending approval; not promoted)

- **Recommended consumer route:** global `pi install git:github.com/RRiboulet/advanced-harness-engineering`, then start `pi` in the user's repository and run `/onboarding` (with `/onboarding doctor` as the read-only check). This is consistent with the actual git-installable package manifest and Pi CLI syntax; because it does not create the bootstrap marker, the first-five-minutes flow must explicitly name manual `/onboarding` rather than imply an automatic invitation. Automatic invitation on a global install would require a future approved provenance change and is not assumed.
- **Intentional variants (explicit, never mixed):** (1) project-local install in one trusted repository: `pi install -l git:github.com/RRiboulet/advanced-harness-engineering`; (2) local checkout/contributor variant: clone, `pi install "$PWD"`, and optionally `bash scripts/bootstrap.sh --check` / `bash scripts/bootstrap.sh` from the checkout (automatic fresh-install onboarding marker applies only here); linked worktrees use `bin/pi-agent-dir`. A working checkout must never be combined with a `git:` install of this package.
- **`/onboarding` entry:** `/onboarding` opens the guided dashboard and is reachable manually even without a marker; `/onboarding status|doctor|models|delegation|integrations|preferences` remain the targeted routes. Bootstrap's verified fresh-install marker remains the only automatic-invitation path.
- **Owned files for the later docs alignment (not edited here):** `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh`. `scripts/bootstrap.sh` behavior must not be changed to contradict its tested local-checkout conflict protection.
- **Decision status:** pending approval. Candidate staged example only; no default promotion, docs edits, or approval recorded. Follow-up alignment (and any decision about automatic `/onboarding` invitation for git installs) requires the owner's approval.

### Staged candidate README excerpt (not applied)

````markdown
## Start here: first five minutes

Prerequisite: a working `pi` command (`pi --version`).

Install the harness once for all repositories (recommended):

```bash
pi install git:github.com/RRiboulet/advanced-harness-engineering
```

Then start Pi in the repository you want to work in:

```bash
cd /path/to/your/repository
pi
```

Inside Pi, open the guided setup:

```text
/onboarding
/onboarding doctor
```

`/onboarding` opens the guided dashboard for model, thinking, delegation, preferences, and integrations; `/onboarding doctor` is the read-only check. The recommended global install does not create an automatic invitation marker, so open `/onboarding` manually. If you installed with `scripts/bootstrap.sh` from a local checkout, a verified fresh install creates the marker and may offer the invitation on first TUI startup.

### Intentional variants (choose one, never mix)

- **One trusted repository only (project-local):** inside that repository run
  `pi install -l git:github.com/RRiboulet/advanced-harness-engineering`.
  Do not also install globally or from a checkout.
- **Contributor / local checkout:** clone the repository, run
  `pi install "$PWD"`, and for assisted setup run `bash scripts/bootstrap.sh --check`
  then `bash scripts/bootstrap.sh` from the checkout. Never add a `git:` install
  alongside a working checkout; Pi would load duplicate extensions. Linked
  worktrees use `bin/pi-agent-dir`.

Advanced setup, role routing, and contributor commands:
[onboarding](docs/harness/onboarding.md), [local Pi setup](docs/harness/pi-local-setup.md),
[testing](docs/harness/testing.md).
````

### Verification commands and results

- `env -i HOME=<disposable-tmp> PATH="$PATH" LANG=C.UTF-8 bash scripts/bootstrap.sh --check --json` -> exit `0`, stderr empty, isolated temp HOME had 0 entries after the run (no writes), temp removed. JSON: `schemaVersion: 1`, platform `linux`, `harness.state: "not-installed"`, `freshCandidate: true`, `conflicts: []`, `onboarding.exists: false`, `onboarding.createdThisRun: false`; readiness warnings named missing harness install, no credentials, missing trust, onboarding marker absent (created only after a confirmed fresh harness install), and unconfigured optional `gh`. No secrets or writes. This verifies the local-checkout bootstrap variant remains read-only and unchanged.
- `pi --version` / `pi install --help` -> `1.12.0`; help confirmed `pi install <source> [-l]` and `git:github.com/user/repo` syntax. `node -e` on `package.json` confirmed 11 extensions / 31 skills / `pi-package`; `git remote -v` confirmed the matching GitHub URL. No network install or live provider call was run (global `git:` installation was verified statically against Pi help and manifest, not exercised live).
- `git status --short` confirmed only this ticket, wave2-02, and wave2-07 evidence were changed; `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` were not edited.
- Limitations: no live macOS/WSL2/devcontainer or actual remote `pi install git:...` network run; global route syntax/manifest verified from local Pi 1.12.0 help and repository manifest. The candidate remains staged only pending approval; acceptance criterion 2 (README/docs/bootstrap alignment) is intentionally open.

### Unpromoted candidate docs alignment patch (tested, reversible; not applied)

- **Patch:** [`docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch`](../../../docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch) with [`README.md`](../../../docs/specs/fixtures/wave2-13-install-route-candidate/README.md), committed at `3f0a52565dd841184d8cba23404ad287424890dc` against integrated `feature/wave2-adaptive` tree `f1e7c9417aa748dd3e30d9bcfe930a5ba0a4e40a` (after the recorded decision at `acdefa5`). It touches only `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` help/comments: README leads with first five minutes and the single recommended `pi install git:github.com/RRiboulet/advanced-harness-engineering` command, lists project-local and local-checkout/contributor variants as intentional alternatives, and points to `/onboarding`; onboarding/pi-local-setup put the global route and manual `/onboarding` first and keep `scripts/bootstrap.sh` as the explicit local-checkout variant; bootstrap help says the same without changing install behavior or conflict protection.
- **Apply/revert check and offline verification in disposable checkouts:**
  - Fresh detached worktree at `3f0a525`: `git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch` -> exit 0; `git apply ...` -> exit 0; `git diff --check` -> exit 0; `bash -n scripts/bootstrap.sh` -> exit 0; `bash scripts/bootstrap.sh --help` showed the local-checkout variant wording; isolated-HOME `env -i HOME=<tmp> PATH="$PATH" LANG=C.UTF-8 bash scripts/bootstrap.sh --check --json` -> exit 0, stderr empty, tmp HOME 0 entries before/after (no writes; linked worktree reports documented `harness.state: "conflict"`). Plain archive copy of `3f0a525` with the patch applied: same isolated `--check --json` -> exit 0, stderr empty, 0 entries, `harness.state: "not-installed"`, `conflicts: []`, no secrets. Patched worktree: `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` -> 35 passed, 0 failed (~19.3s). `git apply -R --check` and `git apply -R` in the reusable worktree -> exit 0 and clean status.
- **Active-tree safety:** active `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh`, package manifest, extension behavior, and defaults are unchanged; no approval or default promotion is claimed, and acceptance criterion 2 remains open pending owner approval and intentional application/review.
- **Limitations:** offline local verification only; no live `pi install git:...` network install, real TUI `/onboarding` observation, or macOS/WSL2/devcontainer run. Disposable plain-copy directories under ignored `.worktrees/` remain because their cleanup was policy-blocked; they are not tracked.
