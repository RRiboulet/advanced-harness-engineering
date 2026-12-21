---
id: "devc-31"
status: ready
blocked-by: []
---

# 31: Document and test tmux socket and hashed session names

**Parent:** [Devcontainer credential and isolation follow-ups](../2026-12-21-devcontainer-credential-and-isolation-followups.md)
**Covers:** **R7**
**Blocked by:** None
**Status:** ready

## Scope
- Update `skills/tmux/SKILL.md` to state that `devc` uses the private named socket selected by `-L devc`, not the default socket, and sessions named `dev-<workspace-key>` whose workspace key ends in a hyphen followed by exactly 16 lowercase hexadecimal digits derived from the canonical path. Explain that equal basenames therefore produce distinct sessions.
- Include R2's existing-server caveat: `new-session -A` can attach to an old server whose global environment or panes predate the clean-environment fix, and separately approved recreation is required before claiming R2 remediation. Coordinate documentation and launcher/test edits with tickets 23, 24, 25, and 27 without creating dependencies.
- Add static documentation assertions to `.pi/extensions/subagent/test/tmux-config.test.ts` and fake-launcher argv/session assertions to `.pi/extensions/subagent/test/devc.test.ts`. Assert the exact socket option and hashed session shape, and use two synthetic equal-basename canonical paths to prove distinct names without contacting a real tmux server.

## Exclusions
No default-socket or unhashed-name wording, real tmux contact, server/session restart or other lifecycle operation, public CLI redesign, real credential/private path, or claim that documentation alone remediates an old server.

## Acceptance criteria
- [ ] Documentation and launcher agree on `-L devc`, the `dev-<workspace-key>` shape, and the final hyphen plus exactly 16 lowercase hex digits derived from the full canonical path; two synthetic equal-basename paths produce different session names.
- [ ] The documentation explicitly says the socket is private/named rather than default, explains equal-basename separation, and carries the old-server clean-environment limitation and separately approved recreation requirement.
- [ ] **Failure case:** stale default-socket or unhashed `dev-<name>` wording, a missing/long/short/non-lowercase/non-hex suffix, a socket/launcher mismatch, equal hashed names for distinct canonical paths, omission of the old-server caveat, or zero executed documentation/launcher tests blocks completion.

## Validation
From the AHE root, run under `bash -euo pipefail` and capture actual counts:

```bash
tap="$(mktemp)"
trap 'rm -f "$tap"' EXIT
node --test --test-reporter=tap .pi/extensions/subagent/test/tmux-config.test.ts .pi/extensions/subagent/test/devc.test.ts >"$tap"
cat "$tap"
grep -Eq '^# pass [1-9][0-9]*$' "$tap"
grep -qx '# fail 0' "$tap"
```

Manually inspect `skills/tmux/SKILL.md` for `-L devc`, the canonical-path-derived 16-lowercase-hex suffix, equal-basename behavior, and the existing-server caveat. Inspect fake launcher argv for the exact socket option and two distinct synthetic session names; confirm stale-wording and hash-collision negative tests execute. Missing/zero pass counts or unexecuted negatives fail validation. Finish with the applicable integrated gates and `git diff --check` listed in the parent spec's [Risks and settlement evidence](../2026-12-21-devcontainer-credential-and-isolation-followups.md#risks-and-settlement-evidence).

## Safety boundary
Use static documentation checks and fake launchers only. No real tmux server, restart, session recreation, container lifecycle action, runtime remediation claim, publication, or commit is authorized.
