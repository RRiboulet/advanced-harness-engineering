---
id: "devc-23"
status: ready
blocked-by: []
---

# 23: Bind private exec argv to the authorized workspace

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R1**
**Blocked by:** None
**Status:** ready

## Scope
- Canonicalize the supplied directory and require exact equality with a trusted configured project root before loading any environment. Rebuild the private `__exec` wrapper around that canonical directory with a fixed exec operation and an explicit `--` separator, and update its tmux caller in the same change.
- Emit exactly one wrapper-owned workspace option containing the authorized canonical directory. Reject or synthesize every pre-separator workspace, config, Compose, or authentication option that could retarget execution; never reinterpret payload arguments as wrapper options.
- Preserve the public `devc <name> -- <command>` interface and every payload argument byte-for-byte as data, including empty strings, whitespace, quotes, shell metacharacters, non-ASCII text, and leading dashes. Use argv arrays and the existing literal environment parser, never `eval`, sourced credential files, or a rebuilt shell command string. Coordinate shared `bin/devc` and `devc.test.ts` edits with tickets 24, 25, 27, and 31; that coordination is not a dependency.

## Exclusions
No public CLI redesign, credential-value argv, credential logging, real credentials, Docker daemon use, real tmux server, container/tmux lifecycle operation, or implementation outside the R1 wrapper/caller and its offline tests.

## Acceptance criteria
- [ ] With a fake Dev Containers CLI and synthetic temporary workspaces, the CLI receives exactly one workspace option for the authorized canonical directory and the payload argv base64url-encoded for transport safety (decoded by the final adapter to match the original ordered argv byte-for-byte); the tmux caller supplies only the fixed private operation, validated locator if needed, canonical directory, separator, and base64url-encoded payload. Only that workspace's approved application environment reaches the devcontainer boundary.
- [ ] Empty, whitespace-containing, quoted, metacharacter, non-ASCII, empty-string, and leading-dash payload arguments survive byte-for-byte, including an argument resembling a workspace option after `--`; no argument is evaluated or reparsed.
- [ ] **Failure case:** an outsider, symlink escape, same-basename sibling, untrusted root, or pre-separator injected workspace/config/Compose/authentication option fails before environment loading or CLI execution. Any payload retargeting, argument loss/reordering, extra workspace option, credential in argv/output/artifacts, or zero-executed-test result blocks completion.

## Validation
From the AHE root, run the focused suite under `bash -euo pipefail` and capture actual TAP counts:

```bash
tap="$(mktemp)"
trap 'rm -f "$tap"' EXIT
node --test --test-reporter=tap --test-name-pattern='__exec|exec argv|credential|tmux caller' .pi/extensions/subagent/test/devc.test.ts >"$tap"
cat "$tap"
grep -Eq '^# pass [1-9][0-9]*$' "$tap"
grep -qx '# fail 0' "$tap"
```

Inspect the fake CLI's argv-array recordings for both acceptance and rejection cases, including the tmux caller, and confirm every negative case executes and stops before environment loading/CLI execution. A missing or zero pass count, an unselected negative case, or sentinel values in output is failed evidence. Then run the applicable integrated settlement gates and `git diff --check` listed in the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence), recording focused and full-gate outcomes separately.

## Safety boundary
Use only fake executables, argv/environment recordings, and synthetic sentinels in temporary directories. This ticket authorizes no real credential access, container or tmux lifecycle action, runtime claim, publication, or commit.
