#!/usr/bin/python3
"""Fixed Docker boundary for devc's pinned Dev Containers CLI exec.

The CLI coercions in its positional parser are reversed with an all-argument
hex transport. Nonsecret wrapper markers authorize only the final marked exec;
approved literal environment assignments are loaded here, never in the CLI or
tmux. Docker receives bare ``-e NAME`` arguments and inherits values from this
process. Every other Docker call is delegated with a scrubbed environment.
"""

from __future__ import annotations

import base64
import os
from pathlib import Path
import re
import subprocess
import sys

PROVIDERS = ("MISTRAL_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY")
ANALYTICS_PROVIDERS = ("OPENROUTER_API_KEY", "OPENCODE_API_KEY")
TRANSPORT = "devc-exec-v2"
PAYLOAD_PREFIX = TRANSPORT + "-"
MARKER_PREFIX = "DEVC_EXEC_"
MARKER_FIELDS = {
    "DEVC_EXEC_WORKSPACE": "workspace",
    "DEVC_EXEC_CHECKOUT_KEY": "checkout_key",
    "DEVC_EXEC_PROJECT": "project",
    "DEVC_EXEC_VOLUME": "volume",
    "DEVC_EXEC_MODE": "mode",
    "DEVC_EXEC_HOST_PORT": "host_port",
}
BASE_ENVIRONMENT = frozenset(
    {
        "PATH",
        "HOME",
        "TERM",
        "COLORTERM",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "DOCKER_HOST",
        "DOCKER_CONFIG",
        "DOCKER_CONTEXT",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
        "COMPOSE_PROJECT_NAME",
        "COMPOSE_DISABLE_ENV_FILE",
        "DEVC_REAL_DOCKER",
        "DEVC_ANALYTICS_WORKSPACE",
        "DEVC_ANALYTICS_CHECKOUT_KEY",
        "DEVC_ANALYTICS_PROJECT",
        "DEVC_ANALYTICS_VOLUME",
        "DEVC_ANALYTICS_MODE",
        "DEVC_ANALYTICS_HOST_PORT",
    }
)
ASSIGNMENT = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")


class BoundaryError(Exception):
    """A safe, non-secret diagnostic for a failed boundary check."""


def canonical_path(
    value: str, label: str, *, directory: bool, missing_ok: bool = False
) -> Path:
    if (
        not value
        or not value.startswith("/")
        or value.startswith("//")
        or any(char in value for char in "\0\r\n")
        or os.path.normpath(value) != value
    ):
        raise BoundaryError(f"{label} must be one absolute canonical path")
    absolute = Path(value)
    try:
        resolved = absolute.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        if missing_ok and not absolute.exists() and not absolute.is_symlink():
            parent = absolute.parent.resolve(strict=True)
            if parent != absolute.parent or not parent.is_dir():
                raise BoundaryError(f"{label} has an untrusted parent") from error
            return absolute
        raise BoundaryError(f"{label} does not exist or cannot be resolved") from error
    if absolute != resolved:
        raise BoundaryError(f"{label} must not traverse a symlink")
    if directory and not resolved.is_dir():
        raise BoundaryError(f"{label} must be a directory")
    if not directory and not resolved.is_file():
        raise BoundaryError(f"{label} must be a regular file")
    return resolved


def trusted_locators() -> tuple[Path, Path, Path]:
    home_value = os.environ.get("HOME", "")
    home = canonical_path(home_value, "home", directory=True)
    config_value = os.environ.get("XDG_CONFIG_HOME") or str(home / ".config")
    config_home = canonical_path(config_value, "XDG config home", directory=True)
    config_dir = canonical_path(
        str(config_home / "devc"), "devc config directory", directory=True
    )
    roots_value = str(config_dir / "roots")
    env_value = str(config_dir / "env")
    roots = canonical_path(roots_value, "roots file", directory=False)
    env = canonical_path(
        env_value, "environment file", directory=False, missing_ok=True
    )
    return home, roots, env


def read_roots(roots: Path) -> list[str]:
    try:
        lines = roots.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as error:
        raise BoundaryError("roots file cannot be read") from error
    entries = []
    for line in lines:
        entry = line.split("#", 1)[0].rstrip()
        if entry:
            entries.append(entry)
    if len(entries) != len(set(entries)):
        raise BoundaryError("configured root entries must be unambiguous")
    return entries


def parse_exec(
    arguments: list[str],
) -> tuple[list[str], str, list[str], list[tuple[int, str, str]]]:
    if not arguments or arguments[0] != "exec":
        raise BoundaryError("not a Docker exec call")
    prefix = [arguments[0]]
    environment: list[tuple[int, str, str]] = []
    index = 1
    no_value = {"-i", "--interactive", "-t", "--tty", "-d", "--detach", "--privileged"}
    with_value = {"-u", "--user", "-w", "--workdir", "-e", "--env", "--detach-keys"}
    while index < len(arguments):
        argument = arguments[index]
        if argument == "--":
            prefix.append(argument)
            index += 1
            break
        if argument in no_value:
            prefix.append(argument)
            index += 1
            continue
        if argument in with_value:
            if index + 1 >= len(arguments):
                raise BoundaryError("Docker exec option is missing its value")
            value = arguments[index + 1]
            if argument in ("-e", "--env"):
                name, separator, env_value = value.partition("=")
                environment.append((index, name, env_value if separator else ""))
            prefix.extend((argument, value))
            index += 2
            continue
        matched = False
        for option in ("--user", "--workdir", "--env", "--detach-keys"):
            if argument.startswith(option + "="):
                value = argument.split("=", 1)[1]
                if option == "--env":
                    name, separator, env_value = value.partition("=")
                    environment.append((index, name, env_value if separator else ""))
                prefix.append(argument)
                index += 1
                matched = True
                break
        if matched:
            continue
        if argument.startswith("--env-file"):
            raise BoundaryError("Docker exec env-files are not approved")
        if argument.startswith("-"):
            raise BoundaryError("unexpected Docker exec option")
        break
    if index >= len(arguments):
        raise BoundaryError("Docker exec has no container ID")
    container = arguments[index]
    payload = arguments[index + 1 :]
    return prefix, container, payload, environment


def without_environment(
    prefix: list[str], environment: list[tuple[int, str, str]], names: set[str]
) -> list[str]:
    removed = {index for index, name, _ in environment if name in names}
    result = []
    index = 0
    while index < len(prefix):
        if index in removed:
            argument = prefix[index]
            index += 1 if argument.startswith("--") and "=" in argument else 2
            continue
        result.append(prefix[index])
        index += 1
    return result


def markers_from(environment: list[tuple[int, str, str]]) -> dict[str, str]:
    markers: dict[str, str] = {}
    for _, name, value in environment:
        if not name.startswith(MARKER_PREFIX):
            continue
        if name in markers:
            raise BoundaryError("duplicate final-exec marker")
        markers[name] = value
    return markers


def guarded_analytics(workspace: Path) -> bool:
    config = workspace / ".devcontainer/devcontainer.json"
    if not config.is_file():
        config = workspace / ".devcontainer.json"
    compose = workspace / ".devcontainer/docker-compose.yml"
    try:
        config_text = config.read_text(encoding="utf-8") if config.is_file() else ""
        compose_text = compose.read_text(encoding="utf-8") if compose.is_file() else ""
    except (OSError, UnicodeError) as error:
        raise BoundaryError(
            "workspace identity configuration cannot be read"
        ) from error
    return (
        '"dockerComposeFile"' in config_text
        and re.search(r"^x-devc-identity:", compose_text, re.MULTILINE) is not None
    )


def resolve_analytics(workspace: Path, roots: Path) -> dict[str, str]:
    helper = canonical_path(
        str(workspace / ".devcontainer/compose-identity.py"),
        "analytics identity helper",
        directory=False,
    )
    environment = {
        name: value for name, value in os.environ.items() if name in BASE_ENVIRONMENT
    }
    try:
        result = subprocess.run(
            [
                "/usr/bin/python3",
                str(helper),
                "resolve",
                "--roots-file",
                str(roots),
                "--workspace",
                str(workspace),
                "--format",
                "lines",
            ],
            env=environment,
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise BoundaryError(
            "analytics identity resolution could not execute"
        ) from error
    if result.returncode != 0:
        raise BoundaryError("analytics identity resolution failed")
    fields = result.stdout.splitlines()
    if len(fields) != 6:
        raise BoundaryError("analytics identity response is ambiguous")
    keys = ("workspace", "checkout_key", "project", "volume", "mode", "host_port")
    identity = dict(zip(keys, fields, strict=True))
    if identity["workspace"] != str(workspace) or identity["mode"] not in (
        "canonical",
        "alternate",
    ):
        raise BoundaryError("analytics identity response mismatch")
    return identity


def decode_payload(payload: list[str]) -> list[str]:
    if not payload:
        raise BoundaryError("final exec has no payload")
    decoded = []
    for argument in payload:
        if not argument.startswith(PAYLOAD_PREFIX):
            raise BoundaryError("final exec payload is not in the owned transport")
        encoded = argument[len(PAYLOAD_PREFIX) :]
        if re.fullmatch(r"[A-Za-z0-9_-]*", encoded) is None:
            raise BoundaryError("final exec payload transport is malformed")
        try:
            # Restore base64 padding removed during encoding.
            padding = (4 - len(encoded) % 4) % 4
            padded = encoded + "=" * padding
            decoded.append(os.fsdecode(base64.urlsafe_b64decode(padded)))
        except (ValueError, TypeError) as error:
            raise BoundaryError("final exec payload transport is malformed") from error
    return decoded


def load_approved(env_file: Path, allowed: tuple[str, ...]) -> dict[str, str]:
    if not allowed or not env_file.exists():
        return {}
    try:
        lines = env_file.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as error:
        raise BoundaryError("approved environment file cannot be read") from error
    values: dict[str, str] = {}
    for line in lines:
        match = ASSIGNMENT.match(line)
        if match is None or match.group(1) not in allowed:
            continue
        value = match.group(2).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if "\0" in value:
            raise BoundaryError("approved environment value is invalid")
        values[match.group(1)] = value
    return values


def authorized_providers(
    markers: dict[str, str], home: Path, roots: Path
) -> tuple[str, ...]:
    required = {"DEVC_EXEC_ROOTS", "DEVC_EXEC_TRANSPORT", *MARKER_FIELDS}
    if set(markers) != required or markers["DEVC_EXEC_TRANSPORT"] != TRANSPORT:
        raise BoundaryError("final-exec markers are incomplete or ambiguous")
    if markers["DEVC_EXEC_ROOTS"] != str(roots):
        raise BoundaryError("final-exec roots locator is not trusted")
    workspace = canonical_path(
        markers["DEVC_EXEC_WORKSPACE"], "workspace", directory=True
    )
    entries = read_roots(roots)
    if entries.count(str(workspace)) != 1:
        raise BoundaryError("workspace is not exactly one configured root")

    allowed: tuple[str, ...] = ()
    if guarded_analytics(workspace):
        identity = resolve_analytics(workspace, roots)
        for marker, field in MARKER_FIELDS.items():
            if markers[marker] != identity[field]:
                raise BoundaryError(
                    "final-exec identity does not match the trusted R3 tuple"
                )
        if identity["mode"] == "canonical":
            allowed = ANALYTICS_PROVIDERS
    else:
        identity_markers = set(MARKER_FIELDS) - {
            "DEVC_EXEC_WORKSPACE",
            "DEVC_EXEC_MODE",
        }
        if (
            any(markers[marker] for marker in identity_markers)
            or markers["DEVC_EXEC_MODE"] != "standard"
        ):
            raise BoundaryError("standard workspace has an ambiguous identity marker")
        # Compatibility for the existing finDoc checkout is deliberately narrow:
        # exact canonical HOME path, exact explicit root, and no symlink. Analytics
        # never uses this fallback; its R3 marker/helper remains mandatory.
        if workspace == home / "finDoc-rag":
            allowed = ("MISTRAL_API_KEY",)
    return allowed


def clean_environment() -> dict[str, str]:
    return {
        name: value
        for name, value in os.environ.items()
        if name in BASE_ENVIRONMENT and name not in PROVIDERS
    }


def real_docker() -> str:
    value = os.environ.get("DEVC_REAL_DOCKER", "")
    path = canonical_path(value, "real Docker executable", directory=False)
    if not os.access(path, os.X_OK):
        raise BoundaryError("real Docker executable is not executable")
    return str(path)


def main(arguments: list[str]) -> None:
    # Remove known and renamed/saved carriers before any helper or Docker call.
    for name in list(os.environ):
        if (
            name not in BASE_ENVIRONMENT
            or name in PROVIDERS
            or name.startswith(MARKER_PREFIX)
        ):
            os.environ.pop(name, None)
    docker = real_docker()
    environment = clean_environment()
    if not arguments or arguments[0] != "exec":
        os.execve(docker, [docker, *arguments], environment)

    # The pinned CLI emits only the accepted grammar. Fail closed for exec rather
    # than risking a credential-bearing or retargeted invocation.
    prefix, container, payload, exec_environment = parse_exec(arguments)
    markers = markers_from(exec_environment)
    internal_names = {
        name for _, name, _ in exec_environment if name.startswith(MARKER_PREFIX)
    }
    if not markers:
        prefix = without_environment(
            prefix, exec_environment, set(PROVIDERS) | internal_names
        )
        os.execve(docker, [docker, *prefix, container, *payload], environment)

    home, roots, env_file = trusted_locators()
    allowed = authorized_providers(markers, home, roots)
    decoded = decode_payload(payload)
    approved = load_approved(env_file, allowed)
    prefix = without_environment(
        prefix, exec_environment, set(PROVIDERS) | set(markers)
    )
    environment.update(approved)
    credential_argv = [
        item
        for name in ANALYTICS_PROVIDERS + ("MISTRAL_API_KEY",)
        if name in approved
        for item in ("-e", name)
    ]
    os.execve(
        docker, [docker, *prefix, *credential_argv, container, *decoded], environment
    )


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except BoundaryError as error:
        print(f"devc-docker-exec: {error}", file=sys.stderr)
        sys.exit(126)
    except (OSError, ValueError):
        print("devc-docker-exec: Docker boundary could not execute", file=sys.stderr)
        sys.exit(126)
