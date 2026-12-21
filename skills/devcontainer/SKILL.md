---
name: devcontainer
description: "Build, run, and debug devcontainers."
disable-model-invocation: true
---

# Devcontainers

Operate devcontainers reliably across `@devcontainers/cli`, `docker` / `docker compose`, and optional wrapper scripts such as `devc` when installed.

## 1. Check where you are running

Determine whether the shell is already inside a container before invoking host-side container tools:

- **Inside-container signals:** `/.dockerenv`, `/run/.containerenv`, container cgroup markers, or lifecycle/container env vars (`DEVCONTAINER`, `REMOTE_CONTAINERS`, `CODESPACES`).
- **Already inside:** run project commands directly in the workspace, and read `.devcontainer/devcontainer.json` or compose files for service names and ports. Avoid calling `devcontainer up` unless Docker-in-Docker is explicitly configured.
- **On a headless host:** manage the container with `@devcontainers/cli` and `docker`. Check `command -v devc` if a project provides a `devc` wrapper.

## 2. Keep every tool call non-interactive

Run commands non-interactively so tool calls return instead of hanging on an interactive TTY or multiplexer:

- Use `devcontainer up --workspace-folder <dir>` and `devcontainer exec --workspace-folder <dir> <cmd...>` (or `docker compose exec -T ...` / `devc <name> -- <cmd...>` when `devc` is installed).
- Never invoke attaching commands from a tool call (`docker exec -it`, `docker attach`, `devc <name>` without `--`, or `tmux attach`). If the user asks for an interactive shell, print the command for them to run.

## 3. Standard commands

| Goal | Standard CLI (`@devcontainers/cli` / `docker`) | Optional `devc` wrapper |
|---|---|---|
| List running devcontainers | `docker ps --filter label=devcontainer.local_folder` | `devc ls` |
| Start or update if config changed | `devcontainer up --workspace-folder <dir>` | `devc up <name>` |
| Run one command inside | `devcontainer exec --workspace-folder <dir> bash -lc '<cmd>'` | `devc <name> -- <cmd...>` |
| Recreate after config change | `devcontainer up --workspace-folder <dir> --remove-existing-container` | `devc rebuild <name>` |
| Rebuild image without cache | `devcontainer up --workspace-folder <dir> --remove-existing-container --build-no-cache` | `devc rebuild <name> --no-cache` |
| Stop container (keep volumes) | `docker stop <id>` or `docker compose stop` | `devc stop <name>` |
| Preflight / diagnostics | `docker info`, `devcontainer --version` | `devc doctor [name]` |

## 4. Long builds and background services

- **Long builds:** First builds and `postCreateCommand` / `onCreateCommand` hooks often outlast a single tool timeout. Start them detached with log output and poll progress instead of guessing large timeouts:

  ```bash
  nohup devcontainer up --workspace-folder <dir> > /tmp/devcontainer-up.log 2>&1 &
  sleep 30; tail -n 20 /tmp/devcontainer-up.log
  ```

  Avoid running a second `up` or `rebuild` concurrently against the same workspace.
- **Background servers:** Detach servers inside the container with redirected logs (`nohup <cmd> > /tmp/server.log 2>&1 &`) and verify readiness with a health check or log tail; a foregrounded server blocks `exec`.

## 5. Protect volumes, UIDs, and ports

- **Preserve named volumes:** Stop or recreate containers with `docker compose down`, `docker stop`, or `--remove-existing-container`. Never run `docker compose down -v`, `docker system prune --volumes`, or `docker volume rm` unless the user explicitly asks to wipe persisted databases, caches, or credentials. Keep dependency volumes Compose-project-scoped (no fixed `name`) and use a distinct project for each direct-Compose checkout. Initialize a fresh dedicated dependency volume in a one-shot service that mounts that volume and, at most, a read-only ownership-reference file, with a non-recursive `chown` of only its mount point; derive numeric ownership from the checkout so UID remapping cannot leave the volume owned by the initializer image's different UID. The long-running service and direct `compose exec` must remain non-root. Never recursively chown a workspace or host bind mount.
- **Keep UID mapping intact:** Run `devcontainer` and `devc` as the normal host user, never under `sudo`, and keep `updateRemoteUserUID` enabled (never pass `--update-remote-user-uid-default never` or set `updateRemoteUserUID: false`). Running as root or skipping UID remap can leave bind-mounted workspace files owned by an unmatched UID. A root one-shot volume initializer does not justify `user: root` on the workspace service: dropping privileges only in its entrypoint leaves direct `docker compose exec` as root.
- **Bind loopback, not `0.0.0.0`:** In headless setups, `forwardPorts` in `devcontainer.json` is an editor/IDE feature and does not publish host ports on its own. Publish needed ports on `127.0.0.1:<port>:<port>` in compose/run config (and tunnel from remote machines with `ssh -L`) rather than exposing `0.0.0.0`.

## 6. Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| `docker: permission denied` | `id -nG`, `docker info` | Run via `sg docker -c '...'` or start a fresh login session after adding the user to `docker` |
| Config changed but container uses old env/mounts | Inspect running container mounts/env | Recreate with `--remove-existing-container` (or `devc rebuild <name>`); use `--build-no-cache` only for stale image layers |
| Bind-mounted files have wrong owner / permission errors | Compare `id -u` on host and inside container | Recreate with `updateRemoteUserUID` enabled; avoid `sudo` and fix ownership on affected files |
| `command not found` inside container | `devcontainer exec --workspace-folder <dir> bash -lc 'command -v <x>; echo "$PATH"'` | Install the tool in the image/feature or load the login profile |
| Compose service unreachable on `localhost` | Check `docker-compose.yml` service names and network | Connect via the compose service name (e.g., `postgres:5432`), testing with `exec 3<>/dev/tcp/<service>/<port>` |
| Missing truecolor / `COLORTERM` inside tmux in a container | `echo "COLORTERM=$COLORTERM"` inside the pane | `set -as terminal-features ",*:RGB"` tells tmux what the outer terminal renders and is not the fix for this (inner env is unchanged). Set `setenv -g COLORTERM truecolor` in `~/.tmux.conf`; a running tmux server does **not** re-read it and `setenv -g` reaches only new panes, so restart the tmux server (closing its sessions) or open fresh panes after reloading |
| Build fails on feature permissions or compose build | Inspect build output and `devcontainer.json` `features` | Declare features explicitly or verify BuildKit/daemon privileges in the build log |
