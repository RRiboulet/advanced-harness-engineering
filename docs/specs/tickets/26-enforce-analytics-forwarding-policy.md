---
id: "devc-26"
status: ready
blocked-by: []
---

# 26: Enforce one analytics forwarding policy on every surface

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R4**
**Blocked by:** None
**Status:** ready

## Scope
- Replace key-specific/denylist-only checks in analytics `.devcontainer/check-devcontainer.py` with recursive allow-list policy coverage for devcontainer `containerEnv`, `remoteEnv`, feature options, initialize/lifecycle command hooks, and every other embedded `${localEnv:...}` expression; cover Compose service `environment`, `env_file`/`env_files`, build args/secrets and interpolation, plus equivalent fields introduced by any variant. Retain host-only agent mount/install checks.
- Permit only the approved analytics mappings for `OPENROUTER_API_KEY` and `OPENCODE_API_KEY`; preserve expected non-secret database/color settings and application wiring. Apply identical credential policy to public and private variants, require a clean public-only checkout to pass without private files, and verify every applicable public checksum. Reject partial private variants, unreviewed new config files, and any public-CI dependency on private files.
- Build temporary synthetic public, complete-private, and partially-private fixture trees and mutate one forwarding surface at a time. Add the mutation suite as `.devcontainer/test_check_devcontainer.py`, an importable/discoverable unittest module name. Coordinate shared policy/Compose/test files with tickets 25, 28, and 30; shared-file coordination is not a dependency.

## Exclusions
No real private configuration, credential values, secret-bearing fixtures, new forwarded credential, host-agent installation/mount, public/private policy drift, private-file requirement in public CI, container lifecycle action, or weakening of existing host-only checks.

## Acceptance criteria
- [ ] Complete synthetic public and private fixtures pass with identical credential policy and retained application wiring; a clean public-only checkout passes without private files and verifies all applicable public checksums.
- [ ] Recursive policy coverage includes every enumerated devcontainer, feature, hook, embedded-expression, Compose environment/env-file, build-arg/secret, interpolation, and variant-equivalent surface, not only `containerEnv` or known key names.
- [ ] **Failure case:** a synthetic unknown key or `${localEnv:...}` mapping in each enumerated surface fails in both variants; a partial private variant, unreviewed new config file, public-CI private dependency, missing applicable checksum, or retained agent mount/install path fails. A mutation suite that discovers zero tests, skips a surface/variant, or copies real private content blocks completion.

## Validation
From the analytics root, run:

```bash
sh .devcontainer/check-devcontainer.sh
python3 -m unittest discover -s .devcontainer -p 'test_check_devcontainer.py' -v
```

Capture the verbose unittest output and require exit zero, `^Ran [1-9][0-9]* tests?`, and `OK`; discovery/import errors, `Ran 0 tests`, or missing output fail. The underscore-based `test_check_devcontainer.py` module name is intentionally importable by unittest discovery. Manually reconcile a matrix showing every surface against public and complete-private variants, plus partial-private and unreviewed-file negatives; each cell must have an executed positive or expected-failure assertion and use only temporary synthetic fixtures.

Finish with the applicable integrated analytics/AHE gates and `git diff --check` in each changed repository as directed by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence), keeping focused and full-gate outcomes separate.

## Safety boundary
All fixtures and sentinels are synthetic and temporary; no real private variant content or credentials may be read or copied. This is offline static/mutation evidence only and authorizes no lifecycle operation, publication, or commit.
