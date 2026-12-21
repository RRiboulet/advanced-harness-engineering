---
id: "devc-30"
status: ready
blocked-by: []
---

# 30: Pin the analytics Ruff gate to its locked environment

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R6 — analytics locked, explicit-config Ruff lint and formatting**
**Blocked by:** None
**Status:** ready

## Scope
- Use analytics' locked uv environment and pass `analytics-agent/pyproject.toml` explicitly for both Ruff lint and format. The analytics repository owns its locked Ruff version/config; CI must not use an unpinned tool, default config-dependent invocation, or AHE's config implicitly.
- Run both gates over every changed Python file, including `.devcontainer/check-devcontainer.py` and any new discoverable test modules, with `--frozen` and the explicit config. Require missing tools, lock/version mismatches, and missing/wrong config to fail. Coordinate shared policy, Compose, test, and workflow files with tickets 25, 26, and 28; coordination is not a dependency.

## Exclusions
No unrelated cleanup, `noqa`/rule suppression, exclusion or baseline, cross-repo config fallback, unlocked dependency resolution, implicit default Ruff config, real credential/private content, or container/tmux lifecycle operation.

## Acceptance criteria
- [ ] The frozen analytics uv environment supplies the repository's locked Ruff version, and both check and format commands pass on every changed Python file with `analytics-agent/pyproject.toml` explicitly selected.
- [ ] CI logs identify the locked version/config and a nonempty explicit changed-Python-file set; neither lint nor format depends on the caller's working directory or another repository's configuration.
- [ ] **Failure case:** a synthetic lint error or format difference in a temporary copy fails, as do a missing tool, lock/version mismatch, missing config, or explicitly wrong config. Any suppression, cross-repo fallback, unlocked resolution, empty file list, or unexecuted gate blocks completion.

## Validation
From the analytics root, run the required baseline commands:

```bash
uv run --project analytics-agent --frozen ruff check --config analytics-agent/pyproject.toml .devcontainer/check-devcontainer.py
uv run --project analytics-agent --frozen ruff format --check --config analytics-agent/pyproject.toml .devcontainer/check-devcontainer.py
```

Build an explicit Bash array of every changed Python file, require `${#files[@]}` to be greater than zero, and rerun both frozen commands with `"${files[@]}"` and `--config analytics-agent/pyproject.toml`. Record the locked Ruff version, config path, and every checked path. In temporary copies only, inject one synthetic lint error and one format difference and require each command to fail; separately verify missing-tool, lock/version-mismatch, missing-config, and wrong-config failures without suppressing or rewriting the real source.

Finish with the applicable integrated analytics/AHE gates and `git diff --check` in each changed repository as directed by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence).

## Safety boundary
Use the locked offline environment and temporary synthetic negative fixtures only. No real credential, private content, lifecycle action, publication, or commit is authorized.
