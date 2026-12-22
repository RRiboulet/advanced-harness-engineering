#!/usr/bin/env python3
"""Security tests for credential isolation v2 core components.

Run: python3 bin/test-credential-isolation-v2.py
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from devc_roots import (  # noqa: E402
    RootsError,
    canonicalize_path,
    derive_checkout_key,
    lookup_workspace,
    parse_roots_file,
)

PASS = 0
FAIL = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  PASS: {name}")
    else:
        FAIL += 1
        print(f"  FAIL: {name} {detail}")


def test_roots_parser() -> None:
    print("\n=== Roots Parser Tests ===")
    with tempfile.TemporaryDirectory() as tmp:
        roots_file = Path(tmp) / "roots"

        # Valid roots record.
        roots_file.write_text(
            "# Comment\n"
            "\n"
            f"{tmp}/workspace-a canonical mistral\n"
            f"{tmp}/workspace-b canonical openrouter,opencode\n"
            f"{tmp}/workspace-c canonical none\n"
            f"{tmp}/staging alternate mistral\n"
        )
        # Create the directories so canonicalization works.
        for d in ["workspace-a", "workspace-b", "workspace-c", "staging"]:
            (Path(tmp) / d).mkdir()

        roots = parse_roots_file(roots_file)
        check("parse valid roots", len(roots) == 4)

        entry = lookup_workspace(f"{tmp}/workspace-a", roots)
        check("lookup canonical", entry is not None and entry.mode == "canonical")
        check("credential env vars", entry is not None and "MISTRAL_API_KEY" in entry.env_vars)

        entry = lookup_workspace(f"{tmp}/workspace-c", roots)
        check("lookup none credentials", entry is not None and len(entry.env_vars) == 0)

        entry = lookup_workspace(f"{tmp}/staging", roots)
        check("lookup alternate", entry is not None and entry.mode == "alternate")

        entry = lookup_workspace("/nonexistent", roots)
        check("lookup unknown returns None", entry is None)

        # Duplicate path rejection.
        roots_file.write_text(
            f"{tmp}/workspace-a canonical mistral\n"
            f"{tmp}/workspace-a alternate openrouter\n"
        )
        try:
            parse_roots_file(roots_file)
            check("duplicate path rejected", False, "should have raised")
        except RootsError:
            check("duplicate path rejected", True)

        # Invalid mode rejection.
        roots_file.write_text(f"{tmp}/workspace-a invalid mistral\n")
        try:
            parse_roots_file(roots_file)
            check("invalid mode rejected", False, "should have raised")
        except RootsError:
            check("invalid mode rejected", True)

        # Invalid credential rejection.
        roots_file.write_text(f"{tmp}/workspace-a canonical unknownkey\n")
        try:
            parse_roots_file(roots_file)
            check("invalid credential rejected", False, "should have raised")
        except RootsError:
            check("invalid credential rejected", True)

        # Missing file = empty (fail closed).
        roots = parse_roots_file(Path(tmp) / "nonexistent")
        check("missing file = empty roots", len(roots) == 0)


def test_symlink_resolution() -> None:
    print("\n=== Symlink Resolution Tests ===")
    with tempfile.TemporaryDirectory() as tmp:
        real_dir = Path(tmp) / "real-workspace"
        real_dir.mkdir()
        link = Path(tmp) / "link-workspace"
        link.symlink_to(real_dir)

        roots_file = Path(tmp) / "roots"
        roots_file.write_text(f"{real_dir} canonical mistral\n")

        roots = parse_roots_file(roots_file)
        # Lookup via symlink should resolve to the real path.
        entry = lookup_workspace(str(link), roots)
        check("symlink lookup resolves", entry is not None)
        check("symlink canonical path", entry is not None and entry.path == str(real_dir))


def test_checkout_key_derivation() -> None:
    print("\n=== Checkout Key Derivation Tests ===")
    key1 = derive_checkout_key("/home/user/project-a")
    key2 = derive_checkout_key("/home/user/project-b")
    key1_again = derive_checkout_key("/home/user/project-a")

    check("key is 16 hex chars", len(key1) == 16 and all(c in "0123456789abcdef" for c in key1))
    check("same path = same key", key1 == key1_again)
    check("different path = different key", key1 != key2)


def test_adapter_imports() -> None:
    print("\n=== Adapter Import Tests ===")
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "adapter", Path(__file__).parent / "devc-docker-exec-v2.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        check("adapter imports", True)
        check("adapter has verify_container_label", hasattr(module, "verify_container_label"))
        check("adapter has verify_daemon_endpoint", hasattr(module, "verify_daemon_endpoint"))
        check("adapter has load_approved_credentials", hasattr(module, "load_approved_credentials"))
        check("adapter has decode_payload", hasattr(module, "decode_payload"))
    except Exception as exc:
        check("adapter imports", False, str(exc))


def test_payload_encoding() -> None:
    print("\n=== Payload Encoding Tests ===")
    import base64

    def encode(arg: str) -> str:
        b64 = base64.urlsafe_b64encode(arg.encode()).decode().rstrip("=")
        return f"devc-exec-v2-{b64}"

    # Test round-trip via the adapter's decode_payload.
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "adapter", Path(__file__).parent / "devc-docker-exec-v2.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    test_cases = [
        "hello",
        "hello world",
        "",
        "--flag",
        "with'quotes\"and\ttabs",
        "unicode: héllo wörld",
        "a" * 1000,
    ]
    for original in test_cases:
        encoded = encode(original)
        try:
            decoded = module.decode_payload([encoded])
            check(f"round-trip {original[:20]!r}", decoded[0] == original)
        except Exception as exc:
            check(f"round-trip {original[:20]!r}", False, str(exc))

    # Malformed payload rejection.
    try:
        module.decode_payload(["not-encoded"])
        check("malformed payload rejected", False, "should have raised")
    except module.BoundaryError:
        check("malformed payload rejected", True)

    try:
        module.decode_payload(["devc-exec-v2-!!!invalid!!!"])
        check("invalid base64 rejected", False, "should have raised")
    except module.BoundaryError:
        check("invalid base64 rejected", True)


def main() -> int:
    print("Credential Isolation v2 — Core Security Tests")
    print("=" * 50)

    test_roots_parser()
    test_symlink_resolution()
    test_checkout_key_derivation()
    test_adapter_imports()
    test_payload_encoding()

    print("\n" + "=" * 50)
    print(f"Results: {PASS} passed, {FAIL} failed")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
