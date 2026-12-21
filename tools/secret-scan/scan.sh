#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

readonly PINNED_VERSION='8.30.1'
readonly CONFIG_SHA256='bb861cf042b82125bb2b24240a227c2580b3a2303971027b4f9464b0ea6d7a31'
readonly tool_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly config="$tool_dir/gitleaks.toml"

fail() {
  printf 'secret-scan: %s\n' "$1" >&2
  exit 1
}

mode="${1:-}"
[[ "$mode" = dir || "$mode" = git ]] || fail 'usage: scan.sh dir FILE | scan.sh git REPO BASE HEAD'
if [[ "$mode" = dir ]]; then
  [[ "$#" -eq 2 ]] || fail 'dir requires one explicit file'
  target="$2"
  [[ "$target" = /* && -f "$target" && ! -L "$target" ]] || fail 'target must be an absolute regular file'
else
  [[ "$#" -eq 4 ]] || fail 'git requires repository, base, and head'
  repo="$2"
  base="$3"
  head="$4"
  [[ "$repo" = /* && -d "$repo" ]] || fail 'repository must be an absolute directory'
  for oid in "$base" "$head"; do
    [[ "$oid" =~ ^[0-9a-f]{40}$ || "$oid" =~ ^[0-9a-f]{64}$ ]] || fail 'invalid commit object ID'
  done
fi

scanner="${GITLEAKS_BIN:-}"
[[ "$scanner" = /* && -f "$scanner" && -x "$scanner" ]] || fail 'scanner must be an absolute executable path'
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/secret-scan.XXXXXXXX")"
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if ! rm -rf -- "$work_dir" || [[ -e "$work_dir" ]]; then
    printf 'secret-scan: cleanup incomplete\n' >&2
    exit 1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -- "$work_dir/empty-ignore"

# Environment configuration and repository-local ignore/allow comments cannot
# replace the pinned config or exempt explicit scan targets.
unset GITLEAKS_CONFIG GITLEAKS_CONFIG_TOML
(
  cd -- "$tool_dir"
  printf '%s  %s\n' "$CONFIG_SHA256" 'gitleaks.toml' | sha256sum --check --strict -
) >/dev/null 2>&1 || fail 'configuration digest mismatch'
version="$("$scanner" version 2>/dev/null)" || fail 'scanner version check failed'
[[ "$version" = "$PINNED_VERSION" ]] || fail 'scanner version mismatch'

export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_ATTR_NOSYSTEM=1
export GIT_TERMINAL_PROMPT=0
export GIT_PAGER=cat
export PAGER=cat
export GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_LAZY_FETCH=1
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_SHALLOW_FILE
unset GIT_GRAFT_FILE GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
unset GIT_EXTERNAL_DIFF GIT_DIFF_OPTS
if [[ "$mode" = git ]]; then
  base_commit="$(git -C "$repo" rev-parse --verify "${base}^{commit}" 2>/dev/null)" || fail 'base commit is unavailable'
  [[ "$base_commit" = "$base" ]] || fail 'base object is not a commit'
  head_commit="$(git -C "$repo" rev-parse --verify "${head}^{commit}" 2>/dev/null)" || fail 'head commit is unavailable'
  [[ "$head_commit" = "$head" ]] || fail 'head object is not a commit'
  commit_count="$(git -C "$repo" rev-list --count "$base..$head" 2>/dev/null)" || fail 'commit range is unavailable'
  [[ "$commit_count" =~ ^[0-9]+$ && "$commit_count" -gt 0 ]] || fail 'commit range is empty'
fi

run_scanner() {
  local scan_mode="$1" status findings report="$work_dir/report.json"
  shift
  rm -f -- "$report"
  local -a flags=(
    --config "$config"
    --gitleaks-ignore-path "$work_dir/empty-ignore"
    --ignore-gitleaks-allow
    --redact=100
    --log-level error
    --no-banner
    --no-color
    --exit-code 10
    --timeout 300
    --report-format json
    --report-path "$report"
  )

  set +e
  case "$scan_mode" in
    dir)
      "$scanner" dir "${flags[@]}" -- "$1" >/dev/null 2>&1
      status=$?
      ;;
    git)
      "$scanner" git "${flags[@]}" \
        --log-opts="-m --text --no-textconv --no-ext-diff $base..$head" \
        "$repo" >/dev/null 2>&1
      status=$?
      ;;
  esac
  set -e

  # Only a count crosses this boundary. The redacted report stays in the
  # private temporary directory and is never printed or uploaded. Scanner
  # stdout/stderr is discarded above rather than retained as a raw-hit log.
  findings="$(
    python3 -I - "$report" 2>/dev/null <<'PY'
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
if path.is_symlink() or not path.is_file():
    raise SystemExit(1)
size = path.stat().st_size
if size == 0 or size > 64 * 1024 * 1024:
    raise SystemExit(1)
with path.open(encoding="utf-8") as stream:
    findings = json.load(stream)
if not isinstance(findings, list):
    raise SystemExit(1)
for finding in findings:
    if not isinstance(finding, dict):
        raise SystemExit(1)
    if finding.get("Secret") != "REDACTED":
        raise SystemExit(1)
    match = finding.get("Match")
    if not isinstance(match, str) or "REDACTED" not in match:
        raise SystemExit(1)
print(len(findings))
PY
  )" || fail 'missing, malformed, or unredacted report artifact'

  case "$status" in
    0)
      [[ "$findings" -eq 0 ]] || fail 'clean scanner status has findings'
      printf 'secret-scan: no generic findings\n'
      return 0
      ;;
    10)
      [[ "$findings" -gt 0 ]] || fail 'alert scanner status has no findings'
      printf 'secret-scan: potential secret material detected; raw findings suppressed\n' >&2
      return 10
      ;;
    *)
      fail 'scanner or configuration error'
      ;;
  esac
}

status=0
if [[ "$mode" = dir ]]; then
  run_scanner dir "$target" || status=$?
else
  run_scanner git || status=$?
fi
exit "$status"
