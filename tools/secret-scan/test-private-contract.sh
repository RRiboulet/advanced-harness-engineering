#!/usr/bin/env bash
# Synthetic-only local contract test; not a production/private scanner.
# Usage: GITLEAKS_BIN=/absolute/verified/gitleaks bash tools/secret-scan/test-private-contract.sh
# GITLEAKS_BIN must come from the official, archive-digest-verified 8.30.1
# release. This script checks its version but cannot prove binary provenance,
# provide trusted CI/access control, protect real configuration, or clear real data.
set -euo pipefail
umask 077
export LC_ALL=C

readonly PINNED_VERSION='8.30.1'
readonly tool_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly public_scan="$tool_dir/scan.sh"
readonly scanner="${GITLEAKS_BIN:?set GITLEAKS_BIN to the archive-verified pinned scanner}"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

[[ "$scanner" = /* && -f "$scanner" && -x "$scanner" ]] ||
  fail 'scanner is not an absolute executable path'
[[ -f "$public_scan" && -f "$tool_dir/gitleaks.toml" ]] ||
  fail 'public wrapper or configuration is missing'
version="$("$scanner" version 2>/dev/null)" || fail 'scanner version check failed'
[[ "$version" = "$PINNED_VERSION" ]] || fail 'scanner version mismatch'

test_root="$(mktemp -d "${TMPDIR:-/tmp}/secret-scan-private-contract.XXXXXXXX")"
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if ! rm -rf -- "$test_root" || [[ -e "$test_root" ]]; then
    printf 'FAIL: test cleanup incomplete\n' >&2
    exit 1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
[[ "$(stat -c '%a' "$test_root")" = 700 ]] || fail 'temporary root is not mode 0700'

case_dir=''
fixture_dir=''
scan_tmp=''
output=''
audit=''
case_token=''
script_under_test="$public_scan"
scanner_under_test="$scanner"
fixture_name='fixture.txt'
expected_status=0
fake_mode=''

begin_case() {
  case_dir="$test_root/$1"
  fixture_dir="$case_dir/fixtures"
  scan_tmp="$case_dir/tmp"
  output="$test_root/$1.output"
  audit="$case_dir/audit"
  case_token=''
  script_under_test="$public_scan"
  scanner_under_test="$scanner"
  fixture_name='fixture.txt'
  expected_status=0
  fake_mode=''
  mkdir -p -- "$fixture_dir" "$scan_tmp"
}

assert_tmp_empty() {
  local remaining status
  [[ -d "$scan_tmp" ]] || fail "$1: scanner temporary directory is missing"
  if remaining="$(find "$scan_tmp" -mindepth 1 -print -quit)"; then
    [[ -z "$remaining" ]] || fail "$1: scanner temporary files remain"
  else
    status=$?
    fail "$1: could not enumerate scanner temporary files (find status $status)"
  fi
}

assert_output_redacted() {
  local status
  [[ -n "$case_token" ]] || return 0
  if grep -Fq -- "$case_token" "$output"; then
    fail "$1: raw synthetic material appeared in output"
  else
    status=$?
    [[ "$status" -eq 1 ]] || fail "$1: redaction verification could not be completed (grep status $status)"
  fi
}

end_case() {
  assert_tmp_empty "$1"
  assert_output_redacted "$1"
  rm -rf -- "$case_dir"
  rm -f -- "$output"
  [[ ! -e "$case_dir" && ! -e "$output" ]] || fail "$1: fixture cleanup incomplete"
}

run_dir_scan() {
  local name="$1" status
  set +e
  TMPDIR="$scan_tmp" GITLEAKS_BIN="$scanner_under_test" \
    FAKE_MODE="$fake_mode" PRIVATE_CONTRACT_AUDIT="$audit" \
    SYNTHETIC_CASE_TOKEN="$case_token" \
    bash "$script_under_test" dir "$fixture_dir/$fixture_name" >"$output" 2>&1
  status=$?
  set -e
  [[ "$status" -eq "$expected_status" ]] || fail "$name: unexpected scanner status $status"
  assert_tmp_empty "$name"
  assert_output_redacted "$name"
}

use_private_wrapper() {
  local config_digest
  mkdir -p -- "$case_dir/tool"
  cp -- "$public_scan" "$case_dir/tool/scan.sh"
  cat >"$case_dir/tool/gitleaks.toml" <<'EOF'
title = "Temporary synthetic contract rule only"
minVersion = "v8.30.1"

[[rules]]
id = "synthetic-private-contract"
description = "Synthetic local contract marker; not a production rule"
regex = '''\bsynthprivate_[A-Z0-9]{16}\b'''
keywords = ["synthprivate_"]
EOF
  chmod 700 "$case_dir/tool" "$case_dir/tool/scan.sh"
  chmod 600 "$case_dir/tool/gitleaks.toml"
  config_digest="$(sha256sum -- "$case_dir/tool/gitleaks.toml")"
  config_digest="${config_digest%% *}"
  [[ "$config_digest" =~ ^[0-9a-f]{64}$ ]] || fail 'could not digest synthetic configuration'
  python3 -I - "$case_dir/tool/scan.sh" "$config_digest" <<'PY'
from pathlib import Path
import re
import sys

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
updated, count = re.subn(
    r"(?m)^readonly CONFIG_SHA256='[0-9a-f]{64}'$",
    f"readonly CONFIG_SHA256='{sys.argv[2]}'",
    text,
)
if count != 1:
    raise SystemExit(1)
path.write_text(updated, encoding="utf-8")
PY
  script_under_test="$case_dir/tool/scan.sh"
  [[ "$(stat -c '%a' "$case_dir")" = 700 &&
     "$(stat -c '%a' "$case_dir/tool")" = 700 &&
     "$(stat -c '%a' "$case_dir/tool/gitleaks.toml")" = 600 ]] ||
    fail 'synthetic private permissions are too broad'
}

use_fake_scanner() {
  fake_mode="$1"
  scanner_under_test="$case_dir/fake-scanner"
  cat >"$scanner_under_test" <<'EOF'
#!/usr/bin/env bash
set -u
if [[ "${1:-}" = version ]]; then
  if [[ "${FAKE_MODE:-}" = version-error ]]; then
    printf '%s\n' '8.30.0'
  else
    printf '%s\n' '8.30.1'
  fi
  exit 0
fi
report=''
config=''
target=''
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --report-path) report="$2"; shift 2 ;;
    --config) config="$2"; shift 2 ;;
    --) shift; target="${1:-}"; break ;;
    *) shift ;;
  esac
done
case "${FAKE_MODE:-}" in
  scanner-error) exit 42 ;;
  missing-report) exit 0 ;;
  malformed-report)
    [[ -n "$report" ]] || exit 43
    printf 'not json\n' >"$report"
    exit 0
    ;;
  unredacted-report)
    [[ -n "$report" ]] || exit 43
    printf 'raw scanner output: %s\n' "$SYNTHETIC_CASE_TOKEN"
    printf '[{"Secret":"%s","Match":"%s"}]\n' \
      "$SYNTHETIC_CASE_TOKEN" "$SYNTHETIC_CASE_TOKEN" >"$report"
    exit 10
    ;;
  permissions)
    [[ -n "$report" && -n "$config" && -n "$target" && -n "${PRIVATE_CONTRACT_AUDIT:-}" ]] || exit 44
    printf '[]\n' >"$report"
    {
      printf 'config=%s\n' "$(stat -c '%a' "$config")"
      printf 'report_dir=%s\n' "$(stat -c '%a' "${report%/*}")"
      printf 'target=%s\n' "$(stat -c '%a' "$target")"
      printf 'report=%s\n' "$(stat -c '%a' "$report")"
    } >"$PRIVATE_CONTRACT_AUDIT"
    exit 0
    ;;
  *) exit 45 ;;
esac
EOF
  chmod 700 "$scanner_under_test"
}

write_positive() {
  printf -v case_token '%s' 'synth' 'private_' '7Q4M' '9X2K' '6R8T' '3V5N'
  printf 'contract = "%s"\n' "$case_token" >"$fixture_dir/$fixture_name"
  chmod 600 "$fixture_dir/$fixture_name"
}

write_negative() {
  printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
  chmod 600 "$fixture_dir/$fixture_name"
}

# The generic public configuration must not detect the synthetic private marker.
begin_case 'public-control'
write_positive
run_dir_scan 'public configuration control'
[[ "$(<"$output")" = 'secret-scan: no generic findings' ]] || fail 'public control was not clean'
end_case 'public configuration control'
printf 'PASS: public config alone ignores the synthetic private marker\n'

begin_case 'private-positive'
use_private_wrapper
write_positive
expected_status=10
run_dir_scan 'private synthetic positive'
[[ "$(<"$output")" = 'secret-scan: potential secret material detected; raw findings suppressed' ]] ||
  fail 'private positive output was not redacted'
end_case 'private synthetic positive'
printf 'PASS: pinned synthetic private positive alerts with redacted output\n'

begin_case 'private-negative'
use_private_wrapper
write_negative
run_dir_scan 'private synthetic negative'
[[ "$(<"$output")" = 'secret-scan: no generic findings' ]] || fail 'private negative was not clean'
end_case 'private synthetic negative'
printf 'PASS: pinned synthetic private negative passes\n'

begin_case 'permissions'
use_private_wrapper
write_negative
use_fake_scanner permissions
run_dir_scan 'private artifact permissions'
[[ "$(<"$audit")" = $'config=600\nreport_dir=700\ntarget=600\nreport=600' ]] ||
  fail 'private config, target, report, or report directory permissions are too broad'
[[ "$(stat -c '%a' "$audit")" = 600 ]] || fail 'permission audit is too broad'
end_case 'private artifact permissions'
printf 'PASS: synthetic config, targets, reports, and temporary directories are private\n'

begin_case 'scanner-version-error'
use_private_wrapper
write_negative
use_fake_scanner version-error
expected_status=1
run_dir_scan 'scanner version error'
end_case 'scanner version error'
printf 'PASS: unpinned scanner fails closed and cleans up\n'

begin_case 'scanner-error'
use_private_wrapper
write_negative
use_fake_scanner scanner-error
expected_status=1
run_dir_scan 'scanner error'
end_case 'scanner error'
printf 'PASS: scanner error fails closed and cleans up\n'

begin_case 'config-error'
use_private_wrapper
write_negative
printf '\ninvalid = [\n' >>"$case_dir/tool/gitleaks.toml"
expected_status=1
run_dir_scan 'configuration digest error'
[[ "$(<"$output")" = 'secret-scan: configuration digest mismatch' ]] || fail 'configuration pin was not enforced'
end_case 'configuration digest error'
printf 'PASS: changed synthetic private config fails its digest check and cleans up\n'

begin_case 'missing-report'
use_private_wrapper
write_negative
use_fake_scanner missing-report
expected_status=1
run_dir_scan 'missing report'
end_case 'missing report'
printf 'PASS: missing report fails closed and cleans up\n'

begin_case 'malformed-report'
use_private_wrapper
write_negative
use_fake_scanner malformed-report
expected_status=1
run_dir_scan 'malformed report'
end_case 'malformed report'
printf 'PASS: malformed report fails closed and cleans up\n'

begin_case 'unredacted-report'
use_private_wrapper
write_positive
use_fake_scanner unredacted-report
expected_status=1
run_dir_scan 'unredacted report'
[[ "$(<"$output")" = 'secret-scan: missing, malformed, or unredacted report artifact' ]] ||
  fail 'unredacted report did not fail with the expected redacted diagnostic'
end_case 'unredacted report'
printf 'PASS: raw scanner output and unredacted reports are rejected without disclosure\n'

rm -rf -- "$test_root"
[[ ! -e "$test_root" ]] || fail 'final test cleanup incomplete'
trap - EXIT HUP INT TERM
printf 'PASS: all synthetic fixtures and artifacts removed; no trusted CI or real-data clearance provided\n'
