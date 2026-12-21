#!/usr/bin/env bash
# Run AHE's pinned Ruff lint and format gates on explicit files or files changed
# since a base. Changed mode skips Ruff when no Python files remain.
# Usage from any directory (paths are repository-relative):
#   bash scripts/check-ruff.sh scripts/validate.py
#   bash scripts/check-ruff.sh --changed <base-commit>

set -euo pipefail

RUFF_VERSION="0.16.4"

if [ "$#" -eq 0 ]; then
	echo "error: at least one changed Python file is required" >&2
	exit 2
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$REPO_ROOT"

changed=0
files=()
if [ "${1:-}" = "--changed" ]; then
	changed=1
	if [ "$#" -ne 2 ]; then
		echo "error: --changed requires exactly one base commit" >&2
		exit 2
	fi
	base="$2"
	if [[ ! "$base" =~ ^[0-9a-fA-F]{40}$ ]] || [[ "$base" =~ ^0+$ ]]; then
		echo "error: --changed requires a full, nonzero base commit SHA" >&2
		exit 2
	fi
	if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
		echo "error: base commit $base is unavailable; fetch it before running Ruff" >&2
		exit 2
	fi
	file_list="$(mktemp)"
	trap 'rm -f "$file_list"' EXIT
	if ! git diff --name-only -z --diff-filter=ACMRT "$base" -- '*.py' > "$file_list"; then
		echo "error: could not enumerate changed Python files from base $base" >&2
		exit 2
	fi
	if ! git ls-files --others --exclude-standard -z -- '*.py' >> "$file_list"; then
		echo "error: could not enumerate untracked Python files" >&2
		exit 2
	fi
	mapfile -d '' -t files < "$file_list"
	rm -f "$file_list"
	trap - EXIT
else
	files=("$@")
fi

if [ "${#files[@]}" -eq 0 ]; then
	if [ "$changed" -eq 1 ]; then
		echo "error: --changed mode requires a nonempty changed-Python-file set; Ruff was not executed" >&2
		echo "error: CI must skip this gate explicitly when no Python files changed" >&2
		exit 2
	fi
	echo "error: at least one changed Python file is required" >&2
	exit 2
fi

if ! command -v uvx >/dev/null 2>&1; then
	echo "error: uvx is required to run the pinned Ruff $RUFF_VERSION gate" >&2
	exit 127
fi

if [ ! -e pyproject.toml ] && [ ! -L pyproject.toml ]; then
	echo "error: explicit AHE Ruff config pyproject.toml is missing" >&2
	exit 2
fi
if ! resolved_config="$(realpath -- pyproject.toml 2>/dev/null)"; then
	echo "error: could not resolve Ruff config pyproject.toml" >&2
	exit 2
fi
if [[ "$resolved_config" != "$REPO_ROOT"/* ]]; then
	echo "error: Ruff config resolves outside the repository: pyproject.toml" >&2
	exit 2
fi
if [ ! -f "$resolved_config" ]; then
	echo "error: explicit AHE Ruff config pyproject.toml is missing" >&2
	exit 2
fi

ruff_files=()
for file in "${files[@]}"; do
	case "$file" in
		/*|..|../*|*/../*|*/..)
			echo "error: Ruff input must be a repository-relative path: $file" >&2
			exit 2
			;;
		*.py)
			;;
		*)
			echo "error: Ruff input is not a Python file: $file" >&2
			exit 2
			;;
	esac
	if [ ! -f "$file" ]; then
		echo "error: Ruff input is not an existing repository file: $file" >&2
		exit 2
	fi
	if ! resolved_file="$(realpath -- "$file" 2>/dev/null)"; then
		echo "error: could not resolve Ruff input: $file" >&2
		exit 2
	fi
	if [[ "$resolved_file" != "$REPO_ROOT"/* ]]; then
		echo "error: Ruff input resolves outside the repository: $file" >&2
		exit 2
	fi
	ruff_files+=("$resolved_file")
done

ruff=(uvx --from "ruff==$RUFF_VERSION" ruff)
version="$("${ruff[@]}" --version)"
if [ "$version" != "ruff $RUFF_VERSION" ]; then
	echo "error: expected ruff $RUFF_VERSION, got: $version" >&2
	exit 2
fi
printf '%s\n' "$version"
printf 'Ruff input: %s\n' "${files[@]}"

"${ruff[@]}" check --config "$resolved_config" "${ruff_files[@]}"
"${ruff[@]}" format --check --config "$resolved_config" "${ruff_files[@]}"
