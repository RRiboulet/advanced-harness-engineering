---
id: "devc-29"
status: ready
blocked-by: []
---

# 29: Pin and repair the AHE Ruff gate

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R6 — AHE repository-specific reproducible Ruff configuration, pin, lint, and formatting**
**Blocked by:** None
**Status:** ready

## Scope
- Add an explicit AHE `pyproject.toml` Ruff configuration and pin discovery-verified Ruff `0.16.4` in reproducible CI/tool setup. AHE owns its version and config; CI must not implicitly use another repository's config or an unpinned tool.
- Fix the three pre-existing `FURB167` findings and formatting in `scripts/validate.py` without `noqa`, rule suppression, exclusion, or a baseline that hides them. Run check and format over every changed Python file with the explicit AHE config and stated version, and make missing tools, version mismatches, and missing/wrong config fail. Coordinate any shared validation/workflow edits with tickets 23–28 and 31 without adding dependencies.

## Exclusions
No unrelated Ruff cleanup, lint/format suppression, exclusion or baseline, cross-repository config fallback, analytics config change, unpinned tool, credential/private content, or container/tmux lifecycle operation.

## Acceptance criteria
- [ ] AHE's checked-in config and reproducible tool setup select exactly Ruff `0.16.4`; lint and format pass on every changed Python file, including `scripts/validate.py`, and the three baseline `FURB167` findings are absent because the source was fixed.
- [ ] CI invokes the pinned tool with `--config pyproject.toml` and an explicit nonempty changed-Python-file set; it never discovers or inherits another repository's configuration implicitly.
- [ ] **Failure case:** a synthetic lint error or format difference in a temporary copy fails, as do a missing tool, version mismatch, missing config, or explicitly wrong config. Any suppression, exclusion, baseline, cross-repo fallback, empty file list, or unexecuted check blocks completion.

## Validation
From the AHE root, run the required baseline commands:

```bash
uvx --from ruff==0.16.4 ruff check --config pyproject.toml scripts/validate.py
uvx --from ruff==0.16.4 ruff format --check --config pyproject.toml scripts/validate.py
```

Then build an explicit Bash array of every changed Python file, require `${#files[@]}` to be greater than zero, and rerun both pinned commands with `"${files[@]}"` and `--config pyproject.toml`. Record the version and each checked path in the gate log. In temporary copies only, inject one synthetic lint error and one format difference and require each corresponding command to fail; separately verify missing-tool, wrong-version, missing-config, and wrong-config failures. Do not alter the real source to make a negative fixture pass.

Finish with the applicable integrated gates, including `python3 -B scripts/validate.py`, and `git diff --check` as directed by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence).

## Safety boundary
Use temporary synthetic negative fixtures and offline pinned tools only. No real credential, private content, lifecycle action, publication, or commit is authorized.
