# wave2-13 install-route docs alignment — unpromoted candidate patch

This directory contains an **unpromoted, reversible candidate patch** for
[wave2-13](../../tickets/2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md).
It implements the candidate decision recorded in that ticket (global
`pi install git:github.com/RRiboulet/advanced-harness-engineering` followed by
manual `/onboarding`; project-local and local-checkout/contributor variants
explicit and never mixed). Nothing in the active working tree defaults or
docs is changed by this candidate, and no approval is claimed.

The patch was generated against the integrated `feature/wave2-adaptive` tree at
`f1e7c9417aa748dd3e30d9bcfe930a5ba0a4e40a` and touches only:

- `README.md` — leads with first five minutes and one recommended command,
  lists intentional variants, and keeps contributor/local-checkout details
  below.
- `docs/harness/onboarding.md` — documents the recommended global route and
  manual `/onboarding` first, keeping `scripts/bootstrap.sh` as the explicit
  local-checkout variant.
- `docs/harness/pi-local-setup.md` — points section 0 at the recommended route
  and reserves the bootstrap marker path for local-checkout installs.
- `scripts/bootstrap.sh` — help/comment wording only; behavior is unchanged
  (still installs only from the local checkout and rejects duplicate
  registrations).

## Apply / check / revert

```sh
git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
git apply docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
# ... verify or review, then revert:
git apply -R --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
git apply -R docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
```

This is a docs/help candidate only. No default route is promoted, no package
manifest or extension behavior changes, no bootstrap behavior changes, and no
owner approval is implied. Applying it still requires owner approval and the
normal `ONB-02`/`ONB-04` review/evidence path before it becomes active.

## Verification

Offline verification in disposable copies (no network, live `pi` install,
credentials, or writes to the active working tree):

- `git apply --check` / `git apply` / `git apply -R --check` / `git apply -R`
  and `git diff --check` on the patched tree.
- `bash -n scripts/bootstrap.sh`, `bash scripts/bootstrap.sh --help` (includes
  the local-checkout variant wording), and isolated-HOME
  `env -i HOME=<tmp> PATH="$PATH" LANG=C.UTF-8 bash scripts/bootstrap.sh --check --json`
  (exit 0, no writes, no stderr; in the linked worktree it reports the
  documented linked-worktree harness conflict, and in a plain archive copy it
  reports `harness: "not-installed"`).
- `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts`
  (35 passed, 0 failed) on the patched tree.

Limitations: did not run a live `pi install git:...` network install or any
macOS/WSL2/devcontainer check; verification is offline and local.
