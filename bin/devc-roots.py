#!/usr/bin/env python3
"""Trusted roots record parser for credential isolation v2.

The roots record (~/.config/devc/roots) is the single source of truth for
workspace identity and credential eligibility. This module is imported by
both bin/devc (bash, via subprocess) and bin/devc-docker-exec.py (direct
import). It runs only on the trusted host side — never inside a workspace.

Roots record format:
    # Comment lines start with #
    <absolute-path> <mode> <credentials>

    mode: canonical | alternate
    credentials: comma-separated key names (e.g. mistral,openrouter) or "none"

Security properties:
- Paths are canonicalized (symlinks resolved) before matching
- Duplicate paths are rejected (ambiguity = fail closed)
- Invalid modes or credential names are rejected
- Missing file = no trusted workspaces (fail closed)
"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

VALID_MODES = frozenset({"canonical", "alternate"})
VALID_CREDENTIAL_KEYS = frozenset({
    "mistral", "openrouter", "opencode", "none",
})
# Map short names to actual environment variable names.
CREDENTIAL_ENV_VARS = {
    "mistral": "MISTRAL_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "opencode": "OPENCODE_API_KEY",
}


class RootsError(Exception):
    """Raised when the roots record is invalid or a lookup fails."""


@dataclass(frozen=True)
class RootsEntry:
    path: str  # canonicalized absolute path
    mode: str  # "canonical" or "alternate"
    credentials: tuple[str, ...]  # approved credential short names

    @property
    def env_vars(self) -> tuple[str, ...]:
        """Map short credential names to environment variable names."""
        return tuple(
            CREDENTIAL_ENV_VARS[key]
            for key in self.credentials
            if key in CREDENTIAL_ENV_VARS
        )


def canonicalize_path(path: str) -> str:
    """Resolve symlinks and return the canonical absolute path.

    Raises RootsError if the path cannot be canonicalized.
    """
    if not path or not path.startswith("/"):
        raise RootsError(f"path must be absolute: {path!r}")
    try:
        resolved = os.path.realpath(path)
    except (OSError, ValueError) as exc:
        raise RootsError(f"cannot canonicalize path {path!r}: {exc}") from exc
    if not resolved.startswith("/"):
        raise RootsError(f"canonicalized path is not absolute: {resolved!r}")
    return resolved


def parse_roots_file(path: Path) -> dict[str, RootsEntry]:
    """Parse the roots record file into a path -> RootsEntry mapping.

    Raises RootsError on any format error, duplicate path, or invalid entry.
    Returns empty dict if the file does not exist (fail closed: no trust).
    """
    entries: dict[str, RootsEntry] = {}
    if not path.exists():
        return entries

    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise RootsError(f"cannot read roots file {path}: {exc}") from exc

    for line_num, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue

        parts = line.split()
        if len(parts) != 3:
            raise RootsError(
                f"roots file line {line_num}: expected 3 fields "
                f"(path mode credentials), got {len(parts)}: {raw_line!r}"
            )

        raw_path, mode, creds_str = parts

        # Canonicalize the path (resolves symlinks).
        try:
            canonical = canonicalize_path(raw_path)
        except RootsError as exc:
            raise RootsError(f"roots file line {line_num}: {exc}") from exc

        # Validate mode.
        if mode not in VALID_MODES:
            raise RootsError(
                f"roots file line {line_num}: invalid mode {mode!r}, "
                f"expected one of {sorted(VALID_MODES)}"
            )

        # Parse and validate credentials.
        if creds_str == "none":
            credentials: tuple[str, ...] = ()
        else:
            creds = tuple(c.strip() for c in creds_str.split(","))
            for cred in creds:
                if cred not in VALID_CREDENTIAL_KEYS or cred == "none":
                    raise RootsError(
                        f"roots file line {line_num}: invalid credential {cred!r}, "
                        f"expected one of {sorted(VALID_CREDENTIAL_KEYS - {'none'})} or 'none'"
                    )
            credentials = creds

        # Reject duplicate paths (ambiguity = fail closed).
        if canonical in entries:
            raise RootsError(
                f"roots file line {line_num}: duplicate path {canonical!r} "
                f"(first defined on an earlier line)"
            )

        entries[canonical] = RootsEntry(
            path=canonical,
            mode=mode,
            credentials=credentials,
        )

    return entries


def lookup_workspace(
    workspace: str,
    roots: dict[str, RootsEntry],
) -> RootsEntry | None:
    """Look up a workspace path in the roots record.

    The workspace path is canonicalized (symlinks resolved) before matching.
    Returns the RootsEntry if found, None if not found (untrusted).
    Raises RootsError if the path cannot be canonicalized.
    """
    canonical = canonicalize_path(workspace)
    return roots.get(canonical)


def derive_checkout_key(canonical_path: str) -> str:
    """Derive a stable checkout key from a canonical path.

    Uses SHA-256 of the path, truncated to 16 hex characters.
    Used for Compose project names, volume names, and tmux session names.
    """
    import hashlib

    digest = hashlib.sha256(canonical_path.encode("utf-8")).hexdigest()
    return digest[:16]


def derive_project_name(checkout_key: str, mode: str) -> str:
    """Derive a Compose project name from checkout key and mode."""
    prefix = "devc" if mode == "alternate" else "devc-canonical"
    return f"{prefix}-{checkout_key}"


def derive_volume_name(checkout_key: str, base: str) -> str:
    """Derive a volume name from checkout key and base name."""
    return f"{base}-{checkout_key}"


# --- CLI interface for bash integration ---

def _cli_main(argv: list[str]) -> int:
    """CLI interface for bin/devc (bash) to query the roots record.

    Usage:
        roots.py lookup <roots-file> <workspace>
            Output: <canonical-path> <mode> <cred1,cred2,...>
            Exit 0 if found, 1 if not found, 2 on error.

        roots.py derive <canonical-path> <mode>
            Output: <checkout-key> <project-name>
            Exit 0 on success, 2 on error.
    """
    if len(argv) < 2:
        print("usage: roots.py lookup <roots-file> <workspace>", file=sys.stderr)
        print("       roots.py derive <canonical-path> <mode>", file=sys.stderr)
        return 2

    command = argv[1]

    if command == "lookup":
        if len(argv) != 4:
            print("usage: roots.py lookup <roots-file> <workspace>", file=sys.stderr)
            return 2
        roots_file = Path(argv[2])
        workspace = argv[3]
        try:
            roots = parse_roots_file(roots_file)
            entry = lookup_workspace(workspace, roots)
        except RootsError as exc:
            print(f"roots error: {exc}", file=sys.stderr)
            return 2
        if entry is None:
            return 1
        creds = ",".join(entry.credentials) if entry.credentials else "none"
        print(f"{entry.path} {entry.mode} {creds}")
        return 0

    if command == "derive":
        if len(argv) != 4:
            print("usage: roots.py derive <canonical-path> <mode>", file=sys.stderr)
            return 2
        canonical_path = argv[2]
        mode = argv[3]
        if mode not in VALID_MODES:
            print(f"invalid mode: {mode}", file=sys.stderr)
            return 2
        try:
            canonical = canonicalize_path(canonical_path)
        except RootsError as exc:
            print(f"roots error: {exc}", file=sys.stderr)
            return 2
        key = derive_checkout_key(canonical)
        project = derive_project_name(key, mode)
        print(f"{key} {project}")
        return 0

    print(f"unknown command: {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_cli_main(sys.argv))
