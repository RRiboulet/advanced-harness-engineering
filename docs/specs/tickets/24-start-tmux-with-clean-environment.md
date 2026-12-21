---
id: "devc-24"
status: ready
blocked-by: []
---

# 24: Start tmux with a clean allow-listed environment

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R2**
**Blocked by:** None
**Status:** ready

## Scope
- Start a fresh `devc` tmux server through `env -i` with the explicit initial allowlist `PATH`, `HOME`, `TERM`, `COLORTERM`, and `DEVC_SELF`, not a denylist or `DEVC_*` wildcard. Require a demonstrated need and regression test for any addition; pass a validated environment-file locator in wrapper-owned argv if needed rather than broadening the allowlist.
- Update `attach_shell` and `__exec` so approved application credentials are loaded only in the post-tmux exec wrapper, directly for the devcontainer process. Strip known, unknown, renamed/saved, and synthetic `DEVC_`-prefixed credential carriers from tmux client, server, global, pane, and wrapper environments and keep their values out of output.
- Test with fake tmux/CLI executables that record all those environments on a fresh synthetic server only. Document and carry into settlement evidence the existing-server limitation; coordinate shared launcher/tests and `skills/tmux/SKILL.md` with tickets 23, 25, and 31 without creating dependencies.

## Exclusions
No real tmux server or restart, container lifecycle operation, real credential, denylist-only fix, wildcard allowlist, new credential forwarding, or claim that a clean client scrubs an already-running server.

## Acceptance criteria
- [ ] Required terminal/launcher variables survive on a newly created synthetic server; approved application values appear only at the devcontainer boundary and in none of the recorded tmux client, server, global, pane, or wrapper environments or saved-variable channels.
- [ ] Both a known host credential and a previously unknown synthetic sentinel, including a `DEVC_`-prefixed sentinel, are absent from every recorded tmux environment and saved-variable channel; no sentinel value appears in logs or artifacts.
- [ ] Documentation and settlement evidence state that `new-session -A` may attach to an old server whose global environment or panes predate the fix, and that separately approved recreation of an old `devc` server is required before claiming remediation.
- [ ] **Failure case:** any unknown or renamed carrier survives, an allowlist addition lacks need/regression coverage, an approved value reaches tmux, a sentinel leaks, a fresh-server result is generalized to an old server, or the focused suite executes zero tests blocks completion.

## Validation
From the AHE root, run under `bash -euo pipefail`:

```bash
tap="$(mktemp)"
trap 'rm -f "$tap"' EXIT
node --test --test-reporter=tap --test-name-pattern='tmux|allowlist|unknown' .pi/extensions/subagent/test/devc.test.ts >"$tap"
cat "$tap"
grep -Eq '^# pass [1-9][0-9]*$' "$tap"
grep -qx '# fail 0' "$tap"
```

Manually inspect the fresh-server client/server/global/pane/wrapper recordings and every known, unknown, renamed/saved, and `DEVC_` sentinel negative. Verify the old-server caveat in `skills/tmux/SKILL.md` and in the evidence template; do not perform the caveat's separately approved recreation here. Missing/zero test counts or unexecuted sentinel cases fail validation. Finish with the applicable integrated gates and `git diff --check` pointed to by the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence).

## Safety boundary
All evidence is offline, mocked, and synthetic, and applies only to a freshly created server. No lifecycle operation or old-server remediation is authorized; runtime or persistence claims require separate approval.
