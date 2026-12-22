# Known Security Issues — `bin/devc` Credential Handling

**Date:** 2026-12-22
**Status:** Documented for incremental addressing
**Source:** 8-reviewer audit of PR #5 (closed) and 4-reviewer audit of PR #7 (closed)

## Overview

The existing `bin/devc` credential handling has known security weaknesses.
Two redesign attempts (PR #5 full implementation, PR #7 scoped-down modules)
were closed because they couldn't be properly integrated without disrupting
the production system. These issues are documented here for incremental
fixing.

## Critical Issues

### 1. Workspace-Controlled Identity (`compose-identity.py`)

**Issue:** The workspace runs `.devcontainer/compose-identity.py` to declare
its own identity. An alternate workspace can modify this script to claim
canonical status and receive credentials intended for the canonical workspace.

**Location:** `bin/devc` calls workspace-provided `compose-identity.py`;
`bin/devc-docker-exec.py` trusts its output.

**Impact:** Credential boundary bypass — alternate workspace receives
canonical workspace's credentials.

**Incremental fix approach:** Add host-side verification of the identity
helper's output against the trusted roots record, without removing the
existing helper mechanism.

### 2. No Container/Daemon Binding

**Issue:** The credential adapter (`bin/devc-docker-exec.py`) doesn't verify
that the target container corresponds to the authorized workspace, or that
the Docker daemon is the expected one.

**Location:** `bin/devc-docker-exec.py` — parses container name but never
inspects it or compares labels.

**Impact:** Credentials can be sent to an unrelated container or malicious
Docker daemon.

**Incremental fix approach:** Add container label inspection before credential
injection. Verify `devcontainer.local_folder` label matches authorized workspace.

### 3. Path-Based Credential Authority

**Issue:** finDoc credentials are derived from `$HOME/finDoc-rag` path
matching instead of a trusted roots record entry.

**Location:** `bin/devc-docker-exec.py` — derives credential authority from
`HOME` environment variable and path construction.

**Impact:** A different `$HOME/finDoc-rag` path also receives the key.

**Incremental fix approach:** Add roots-record lookup for credential
eligibility, keeping existing path-based logic as fallback during transition.

## High Issues

### 4. Credentials in Docker Exec Argv

**Issue:** Credential values are passed as `docker exec -e KEY=value`
arguments, exposing them in process listings and audit logs.

**Incremental fix approach:** Use Docker secrets or env-file mounting instead
of command-line environment variables.

### 5. CI SIGPIPE False-Green (FIXED in closed PR #5, commit 79be5e4)

**Issue:** CI workflow used `git ... | grep -q` which could skip thousands of
changed files due to SIGPIPE.

**Status:** Fix exists in commit `79be5e4` on the closed PR #5 branch.
Can be cherry-picked independently.

### 6. Base64url Transport Size Limit

**Issue:** Base64url encoding adds ~33% overhead, causing E2BIG for
arguments near the OS limit (~100KB original → ~133KB encoded).

**Incremental fix approach:** Document the limit, or implement file-based
payload transport for large arguments.

## Medium Issues

### 7. Empty XDG_CONFIG_HOME Handling

**Issue:** Shell treats empty `XDG_CONFIG_HOME` as unset; Python adapter
treats it as an empty string and rejects it.

**Status:** Fixed in closed PR #5. Can be cherry-picked.

### 8. Shell/Python Parser Mismatch

**Issue:** Shell and Python disagree on `x-devc-identity:` marker parsing
(YAML trailing comments).

**Status:** Fixed in closed PR #5. Can be cherry-picked.

### 9. Ruff Gate False-Green

**Issue:** `check-ruff.sh --changed` exited 0 on empty Python file sets.

**Status:** Fixed in closed PR #5 (fail-closed + CI wrapper). Can be
cherry-picked.

### 10. Existing Tmux Server Contamination

**Issue:** `new-session -A` can attach to a pre-existing tmux server whose
environment predates security fixes. Clean clients can't retroactively scrub
it.

**Incremental fix approach:** Document the limitation; require manual server
recreation after security updates.

## Recommended Incremental Plan

1. **Phase 1** (low risk): Cherry-pick CI fixes from commit `79be5e4`
   - SIGPIPE-safe Ruff wrapper
   - CI parity test fix
   - Broken spec link fix
   - Ruff test updates

2. **Phase 2** (medium risk): Add container label verification
   - Inspect `devcontainer.local_folder` before credential injection
   - Fail closed on mismatch
   - Add tests with fake Docker CLI

3. **Phase 3** (higher risk): Add roots-record credential lookup
   - Parse `~/.config/devc/roots` for credential eligibility
   - Keep path-based logic as fallback during transition
   - Add tests for roots-based authorization

4. **Phase 4** (highest risk): Address workspace-controlled identity
   - Add host-side verification of identity helper output
   - Requires careful compatibility testing

## References

- PR #5 (closed): Full v1 implementation with CI fixes
- PR #7 (closed): Scoped-down v2 modules (not integrated)
- Design doc: `docs/specs/2026-12-21-credential-isolation-v2-design.md`
  (on deleted branch `feat/credential-isolation-v2`, recoverable from
  commit `f9e98da`)
