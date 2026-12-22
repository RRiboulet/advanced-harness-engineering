#!/usr/bin/env python3
"""Credential-isolated Docker exec adapter (v2).

Security model:
1. Identity comes from the trusted roots record (bin/devc-roots.py), NOT from
   workspace-controlled code.
2. Container label is verified against the authorized workspace before any
   credential is injected.
3. Credentials are loaded ONLY for keys approved in the roots record.
4. Payload is base64url-encoded for safe transport through the CLI boundary.

This adapter runs on the trusted host side. It never executes workspace code.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# Import the trusted roots parser (same directory).
sys.path.insert(0, str(Path(__file__).resolve().parent))
from devc_roots import (  # noqa: E402
    RootsError,
    canonicalize_path,
    lookup_workspace,
    parse_roots_file,
)

TRANSPORT = "devc-exec-v2"
PAYLOAD_PREFIX = TRANSPORT + "-"
MARKER_PREFIX = "DEVC_EXEC_"


class BoundaryError(Exception):
    """Raised when a security boundary check fails."""


def fail(message: str) -> None:
    print(f"devc-docker-exec: {message}", file=sys.stderr)
    sys.exit(126)


def get_env(name: str) -> str:
    """Get a required environment variable or fail."""
    value = os.environ.get(name, "")
    if not value:
        fail(f"missing required environment variable: {name}")
    return value


def verify_container_label(container: str, authorized_workspace: str) -> None:
    """Verify the container's devcontainer.local_folder label matches the
    authorized workspace (symlink-aware).

    This prevents credential injection into an unrelated container.
    """
    try:
        result = subprocess.run(
            [
                "docker", "inspect", container,
                "--format", '{{index .Config.Labels "devcontainer.local_folder"}}',
            ],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (subprocess.TimeoutExpired, FileNotFoundError) as exc:
        raise BoundaryError(f"cannot inspect container {container}: {exc}") from exc

    if result.returncode != 0:
        raise BoundaryError(
            f"docker inspect failed for container {container}: {result.stderr.strip()}"
        )

    label_path = result.stdout.strip()
    if not label_path:
        raise BoundaryError(
            f"container {container} has no devcontainer.local_folder label"
        )

    # Canonicalize both paths (resolve symlinks) before comparing.
    try:
        canonical_label = canonicalize_path(label_path)
        canonical_workspace = canonicalize_path(authorized_workspace)
    except RootsError as exc:
        raise BoundaryError(f"cannot canonicalize paths: {exc}") from exc

    if canonical_label != canonical_workspace:
        raise BoundaryError(
            f"container label mismatch: label={canonical_label!r} "
            f"authorized={canonical_workspace!r}"
        )


def verify_daemon_endpoint() -> None:
    """Verify the Docker daemon endpoint is trusted.

    Allows: unset (local default), unix:///var/run/docker.sock, or an
    explicitly approved endpoint passed via DEVC_EXEC_DOCKER_HOST.
    """
    docker_host = os.environ.get("DOCKER_HOST", "")
    approved_host = os.environ.get("DEVC_EXEC_DOCKER_HOST", "")

    if not docker_host:
        return  # Local default socket is trusted.

    if docker_host == "unix:///var/run/docker.sock":
        return  # Standard local socket is trusted.

    if approved_host and docker_host == approved_host:
        return  # Explicitly approved endpoint.

    raise BoundaryError(
        f"untrusted Docker daemon endpoint: {docker_host!r}. "
        f"Set DEVC_EXEC_DOCKER_HOST to approve."
    )


def decode_payload(payload: list[str]) -> list[str]:
    """Decode base64url-encoded payload arguments."""
    if not payload:
        raise BoundaryError("final exec has no payload")
    decoded = []
    for argument in payload:
        if not argument.startswith(PAYLOAD_PREFIX):
            raise BoundaryError("payload is not in the owned transport")
        encoded = argument[len(PAYLOAD_PREFIX):]
        if re.fullmatch(r"[A-Za-z0-9_-]*", encoded) is None:
            raise BoundaryError("payload transport is malformed")
        try:
            padding = (4 - len(encoded) % 4) % 4
            padded = encoded + "=" * padding
            decoded.append(os.fsdecode(base64.urlsafe_b64decode(padded)))
        except (ValueError, TypeError) as exc:
            raise BoundaryError("payload transport is malformed") from exc
    return decoded


def load_approved_credentials(
    roots_file: Path,
    workspace: str,
    env_file: Path,
) -> dict[str, str]:
    """Load ONLY the credentials approved for this workspace in the roots record.

    Returns a dict of environment variable name -> value.
    Raises BoundaryError if the workspace is not in the roots record or if
    the env file cannot be securely read.
    """
    try:
        roots = parse_roots_file(roots_file)
        entry = lookup_workspace(workspace, roots)
    except RootsError as exc:
        raise BoundaryError(f"roots record error: {exc}") from exc

    if entry is None:
        raise BoundaryError(
            f"workspace {workspace!r} is not in the trusted roots record"
        )

    if not entry.env_vars:
        return {}  # No credentials approved for this workspace.

    # Securely read the env file (owner-only, mode 600).
    try:
        stat = env_file.stat()
    except OSError as exc:
        raise BoundaryError(f"cannot stat env file {env_file}: {exc}") from exc

    if stat.st_uid != os.geteuid():
        raise BoundaryError(f"env file {env_file} is not owned by current user")
    if stat.st_mode & 0o077:
        raise BoundaryError(f"env file {env_file} has group/other permissions")

    approved: dict[str, str] = {}
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if key in entry.env_vars:
                approved[key] = value.strip()
    except (OSError, UnicodeError) as exc:
        raise BoundaryError(f"cannot read env file {env_file}: {exc}") from exc

    return approved


def main() -> int:
    """Main entry point for the Docker exec adapter.

    Expected environment:
      DEVC_EXEC_ROOTS       — path to trusted roots record
      DEVC_EXEC_WORKSPACE   — authorized workspace path
      DEVC_EXEC_ENV_FILE    — path to credentials env file
      DEVC_EXEC_DOCKER_HOST — (optional) approved Docker daemon endpoint

    Arguments:
      docker exec -i <marker-args...> <container> <encoded-payload...>
    """
    try:
        roots_file = Path(get_env("DEVC_EXEC_ROOTS"))
        workspace = get_env("DEVC_EXEC_WORKSPACE")
        env_file = Path(get_env("DEVC_EXEC_ENV_FILE"))

        # Step 1: Verify daemon endpoint.
        verify_daemon_endpoint()

        # Step 2: Parse arguments. Find the container name (first non-marker arg
        # after "exec" and "-i").
        args = sys.argv[1:]
        if not args or args[0] != "exec":
            fail("expected 'exec' as first argument")
        # Skip "exec" and any flags like "-i".
        idx = 1
        while idx < len(args) and args[idx].startswith("-"):
            idx += 1
        if idx >= len(args):
            fail("no container name found")
        container = args[idx]
        payload = args[idx + 1:]

        # Step 3: Verify container label matches authorized workspace.
        verify_container_label(container, workspace)

        # Step 4: Load approved credentials from roots record.
        credentials = load_approved_credentials(roots_file, workspace, env_file)

        # Step 5: Decode payload.
        decoded = decode_payload(payload)

        # Step 6: Build the docker exec command with approved credentials.
        cmd = ["docker", "exec", "-i"]
        for key, value in credentials.items():
            cmd.extend(["-e", f"{key}={value}"])
        cmd.append(container)
        cmd.extend(decoded)

        # Step 7: Execute.
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": os.environ.get("HOME", "/tmp"),
        }
        # Pass through DOCKER_HOST if set and approved.
        if os.environ.get("DOCKER_HOST"):
            env["DOCKER_HOST"] = os.environ["DOCKER_HOST"]

        result = subprocess.run(cmd, env=env)
        return result.returncode

    except BoundaryError as exc:
        fail(str(exc))
    except Exception as exc:
        fail(f"unexpected error: {exc}")
    return 126


if __name__ == "__main__":
    sys.exit(main())
