---
id: "cred-v2"
status: design
blocked-by: []
---

# Credential Isolation v2 — Design

## Problem Statement

The v1 implementation (PR #5, closed) had three critical architectural flaws:

1. **Workspace-controlled identity**: `compose-identity.py` ran inside the workspace and declared its own identity. An alternate workspace could modify this script to claim canonical status and receive credentials.
2. **No container/daemon binding**: The credential adapter didn't verify that the target container corresponded to the authorized workspace, or that the Docker daemon was the expected one.
3. **Path-based credential authority**: finDoc credentials were derived from `$HOME/finDoc-rag` path matching instead of a trusted roots record.

## Design Principles

1. **Workspace is untrusted**: The workspace never declares its own identity or credential eligibility. All trust decisions are made by host-side code.
2. **Roots record is the single source of truth**: `~/.config/devc/roots` maps canonical paths to credential eligibility.
3. **Defense in depth**: Multiple independent verification layers (path → roots record → container label → daemon endpoint).
4. **Fail closed**: Any ambiguity or mismatch blocks credential access.

## Roots Record Format

```
# ~/.config/devc/roots
# Format: <absolute-path> <mode> <credentials>
#   mode: canonical | alternate
#   credentials: comma-separated key names or "none"
# Lines starting with # are comments. Blank lines ignored.
# Paths are canonicalized (symlinks resolved) before matching.

/home/ubuntu/finDoc-rag canonical mistral
/home/ubuntu/analytics-agent canonical openrouter,opencode
/home/ubuntu/advanced-harness-engineering canonical none
/home/ubuntu/finDoc-rag-staging alternate mistral
/home/ubuntu/analytics-staging alternate openrouter,opencode
```

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      TRUSTED HOST SIDE                           │
│                                                                  │
│  ~/.config/devc/roots                                            │
│  └── Single source of truth for identity + credential eligibility│
│                                                                  │
│  bin/devc (bash, host-side)                                      │
│  ├── canonicalize_path(): resolve symlinks                       │
│  ├── lookup_roots(): match path against roots record             │
│  ├── derive_identity(): build tuple from roots entry             │
│  ├── Verified container label check before exec                  │
│  └── Pass identity + approved keys to adapter via env markers    │
│                                                                  │
│  bin/devc-docker-exec.py (python, host-side)                     │
│  ├── Verify DEVC_EXEC_WORKSPACE matches roots record             │
│  ├── Inspect container devcontainer.local_folder label           │
│  ├── Verify label matches authorized workspace (symlink-aware)   │
│  ├── Verify DOCKER_HOST/DAEMON endpoint                          │
│  ├── Load credentials ONLY for roots-approved keys               │
│  └── decode base64url payload, exec in verified container        │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    WORKSPACE (UNTRUSTED)                         │
│                                                                  │
│  .devcontainer/docker-compose.yml                                │
│  └── Declares resources only. NO identity logic.                 │
│                                                                  │
│  .devcontainer/compose-identity.py                               │
│  └── REMOVED — identity comes from host roots record             │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

## Credential Flow

1. User runs `devc <workspace> -- <command>`
2. `bin/devc` canonicalizes the workspace path (resolves symlinks)
3. `bin/devc` looks up the path in `~/.config/devc/roots`
4. If found: extract mode + approved credential keys
5. If not found: treat as untrusted, no credentials
6. `bin/devc` starts container, verifies container label matches workspace
7. `bin/devc` passes identity markers + approved key names to adapter
8. Adapter re-verifies workspace against roots record (defense in depth)
9. Adapter inspects container label, verifies match
10. Adapter loads ONLY the approved keys from env file
11. Adapter decodes payload, executes in verified container

## Alternate Credential Grants

Alternate workspaces can receive credentials via explicit roots record entries:

```
/home/ubuntu/finDoc-rag-staging alternate mistral
```

The `alternate` mode means:
- Different Compose project name (derived from path hash)
- Different volume names (derived from path hash)
- Dynamic port assignment (127.0.0.1:0)
- BUT: same credential eligibility as specified in roots record

## Container Verification

Before injecting credentials, the adapter:
1. Runs `docker inspect <container> --format '{{index .Config.Labels "devcontainer.local_folder"}}'`
2. Canonicalizes the label value (resolves symlinks)
3. Compares against the authorized workspace path (canonicalized)
4. If mismatch: fail closed, no credentials

## Daemon Verification

The adapter verifies `DOCKER_HOST` is either:
- Unset (local daemon)
- `unix:///var/run/docker.sock` (standard local)
- An explicitly approved endpoint in the roots record

## Migration from v1

- `compose-identity.py` removed from workspaces
- Roots record format changed (adds mode + credentials columns)
- Existing roots entries need migration (add `canonical none` defaults)
- CI fixes from v1 (commit 79be5e4) cherry-picked separately

## Analytics R3-R6 Scope

Included in this redesign:
- R3: Alternate Compose stack isolation (path-derived project/volume names)
- R4: Forwarding policy enforcement (roots-record-based allowlist)
- R5: Real CLI/Compose CI gates
- R6: Ruff gate (already fixed in v1 CI commits)

## Non-Goals

- No workspace-controlled identity code
- No implicit credential forwarding
- No path-based credential derivation (only roots-record-based)
- No credential values in argv, logs, or artifacts
