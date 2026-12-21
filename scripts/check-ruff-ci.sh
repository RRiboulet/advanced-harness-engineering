#!/usr/bin/env bash
# CI wrapper for check-ruff.sh. Detects changed Python files without
# SIGPIPE-prone grep -q pipelines, then invokes the fail-closed Ruff gate.
# Usage: bash scripts/check-ruff-ci.sh <base-commit>
set -euo pipefail

if [ "$#" -ne 1 ]; then
	echo "error: usage: check-ruff-ci.sh <base-commit>" >&2
	exit 2
fi

base="$1"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$REPO_ROOT"

# Capture file list to a temp file — never pipe git into grep -q (SIGPIPE).
file_list="$(mktemp)"
trap 'rm -f "$file_list"' EXIT

if ! git diff --name-only --diff-filter=ACMRT "$base" -- '*.py' > "$file_list"; then
	echo "error: could not enumerate changed Python files from base $base" >&2
	exit 2
fi
if ! git ls-files --others --exclude-standard -- '*.py' >> "$file_list"; then
	echo "error: could not enumerate untracked Python files" >&2
	exit 2
fi

if [ -s "$file_list" ]; then
	bash scripts/check-ruff.sh --changed "$base"
else
	echo "No Python files changed; explicitly skipping Ruff gate."
	exit 0
fi
