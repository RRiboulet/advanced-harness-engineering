# GitHub Authentication and PR Mechanics

Agent and release operations run on the **host**. Authenticate the host's `gh` once with `gh auth login`; the host Pi and host Git credentials remain independent of the general development container.

## Host and container boundary

- The container retains `gh` as a general-purpose CLI, but no `GH_TOKEN`, `GH_CONFIG_DIR`, Git credential helper, agent auth store, or credential volume is configured.
- `devc` never sources `~/.config/devc/env` as shell. Its fixed final Docker exec adapter parses literal assignments only for the exact canonical `finDoc-rag` path (`MISTRAL_API_KEY`) and the R3-canonical analytics workspace (`OPENROUTER_API_KEY`, `OPENCODE_API_KEY`). GH, agent, inherited provider, and unrelated values are ignored. Build/up, probes, the Dev Containers CLI, and every alternate checkout receive none of these values.
- Credentials do not use `containerEnv`, `remoteEnv`, `${localEnv:...}`, Compose environment mapping, secret `--remote-env` arguments, or value-bearing Docker argv. After final-exec authorization, the adapter loads only approved names and adds bare Docker `exec -e NAME` arguments; Docker inherits the values from that adapter process.
- Authenticated GitHub and Pi operations should therefore run on the host, not inside this container.

## Exact credential roots

Credential authorization is based on canonical project paths, not basenames or parent directories. On this host, `~/.config/devc/roots` must contain these exact entries for the two credential-bearing apps:

```text
# devc-analytics-canonical: /home/ubuntu/analytics-agent
/home/ubuntu/finDoc-rag
/home/ubuntu/analytics-agent
```

The analytics comment is a required R3 trust record, not an optional credential flag: there must be exactly one marker, and its path must also occur exactly once as an explicit root. Guarded analytics fails closed before the CLI until that setup is present; `devc` deliberately does not infer analytics canonicality from `$HOME` or a basename. Existing markerless roots remain valid for AHE and other ordinary projects. The exact `/home/ubuntu/finDoc-rag` entry retains its narrow legacy credential compatibility without a marker; a same-basename alternate does not.

`/home/ubuntu` alone does **not** authorize either child, and a same-basename, relative, duplicate, or symlinked outsider receives no file or inherited provider keys. The AHE root may remain in the file for ordinary container access, but AHE receives none of these app keys. Roots and env locators must be the canonical regular files under the clean `${XDG_CONFIG_HOME:-$HOME/.config}/devc` directory. An arbitrary existing roots file, an alternate env path, or a Docker endpoint is not identity proof. `DEVC_ENV_FILE` is accepted only when it names that same fixed env file.

The literal env file is `${XDG_CONFIG_HOME:-$HOME/.config}/devc/env` (`/home/ubuntu/.config/devc/env` on this host). Keep it mode 600 and do not print it. Only the app/key pairs listed above are read, and only after final-exec authorization.

Interactive attachment uses a scrubbed client and the devc-private `devc` tmux socket. `XDG_CONFIG_HOME` is retained when set so the post-tmux wrapper re-derives the same trusted locators. The **final Docker exec adapter**, not the pane, tmux server, or Dev Containers CLI, reloads allowed **env-file** assignments after independently recomputing the workspace's R3 identity. Inherited provider values are deliberately not forwarded through tmux. Put credentials needed by a new interactive session in that env file. Session names include a hash of the canonical workspace path, so equal basenames do not share a session. The user's default tmux socket is not used or restarted.

For payload delivery, `devc` hex-encodes every argument before calling CLI 0.90.0 and the adapter decodes every argument at the final Docker boundary. This reversible, all-argument transport preserves empty strings, whitespace, option-like values, non-ASCII text, and numeric spellings such as `1e4`, `1.00`, `0x10`, and `-0`, which the CLI parser would otherwise coerce. CLI-selected user, working directory, TTY flags, streams, and exit status continue through the adapter.

## Container identity and stale-config migration

`devc` explicitly selects Compose projects instead of accepting the CLI's basename-only derivation. Existing production identities are retained:

| Canonical workspace | Compose project |
| --- | --- |
| `/home/ubuntu/advanced-harness-engineering` | `advanced-harness-engineering_devcontainer` |
| `/home/ubuntu/analytics-agent` | `analytics-agent_devcontainer` |

Other AHE checkouts, including linked worktrees and same-basename copies, use `devc-<basename>-<canonical-path-hash>`. Their Compose-scoped dependency volumes are therefore distinct.

Analytics uses the same validated six-field identity for Compose and credential eligibility. The marked canonical checkout retains `analytics-agent_devcontainer`, `analytics-postgres`, and loopback host port `8000`. Every explicitly configured alternate receives a stable full-path-derived project, an `analytics-postgres-<checkout-key>` persistent volume, alternate mode, and a loopback host-port request of `0`; it receives no canonical analytics keys. Offline resolution proves those requested identities, not actual runtime port assignment or volume persistence.

The config stamp is also keyed by canonical path. After upgrading, run `devc up <canonical-workspace>` once for each affected project and read the reconciliation notice. A missing or different stamp causes explicit `--remove-existing-container` recreation, including when the old container is **stopped**; ordinary `up` is never allowed to restart retired mounts and then write a fresh stamp. This can restart the project container, so schedule it accordingly. A failed recreation leaves the old stamp intact. No command in this migration removes volumes, and no database operation is required or performed.

To verify host authentication without printing a token:

```bash
gh auth status
```

## Squash merges and release notes

Feature branches use `gh pr create --base dev --fill` because the repository's default branch is `main` (which takes releases only). Check the generated title since `--fill` falls back to the branch name when it cannot read a single commit, and describe verification in the PR body.

Because feature PRs squash-merge into `dev`, individual branch commits no longer exist in `main`; release notes are compiled from PR titles and bodies rather than `git log`.
