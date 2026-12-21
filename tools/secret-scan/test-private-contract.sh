#!/usr/bin/env bash
set +xv
# Synthetic-only contract test for the standalone trusted private runner.
# Usage: GITLEAKS_BIN=/absolute/verified/gitleaks bash tools/secret-scan/test-private-contract.sh
# This local test does not provide trusted CI, access control, or real-data clearance.
set -euo pipefail
umask 077
export LC_ALL=C

readonly PINNED_VERSION='8.30.1'
readonly tool_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly private_scan="$tool_dir/private-scan.sh"
readonly public_scan="$tool_dir/scan.sh"
readonly scanner="${GITLEAKS_BIN:?set GITLEAKS_BIN to the archive-verified pinned scanner}"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

digest() {
  python3 -I - "$1" 2>/dev/null <<'PY'
import hashlib
import sys

value = hashlib.sha256()
with open(sys.argv[1], "rb") as stream:
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        value.update(chunk)
print(value.hexdigest())
PY
}

[[ "$scanner" = /* && -f "$scanner" && -x "$scanner" ]] ||
  fail 'scanner is not an absolute executable path'
[[ -f "$private_scan" && -f "$public_scan" ]] || fail 'private runner or trusted wrapper is missing'
version="$("$scanner" version 2>/dev/null)" || fail 'scanner version check failed'
[[ "$version" = "$PINNED_VERSION" ]] || fail 'scanner version mismatch'
scanner_digest="$(digest "$scanner")" || fail 'could not digest scanner'
wrapper_digest="$(digest "$public_scan")" || fail 'could not digest trusted wrapper'
[[ "$scanner_digest" =~ ^[0-9a-f]{64}$ && "$wrapper_digest" =~ ^[0-9a-f]{64}$ ]] ||
  fail 'could not calculate synthetic asset pins'

test_root="$(mktemp -d "${TMPDIR:-/tmp}/secret-scan-private-contract.XXXXXXXX")"
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if ! rm -rf -- "$test_root" || [[ -e "$test_root" || -L "$test_root" ]]; then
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
config=''
config_pin=''
case_token=''
scanner_under_test=''
scanner_pin=''
wrapper_pin=''
expected_version=''
path_under_test=''
fixture_name='fixture.txt'
expected_status=0

begin_case() {
  case_dir="$test_root/$1"
  fixture_dir="$case_dir/fixtures"
  scan_tmp="$case_dir/tmp"
  output="$test_root/$1.output"
  audit="$case_dir/audit"
  config="$case_dir/tool/gitleaks.toml"
  config_pin=''
  case_token=''
  scanner_under_test="$scanner"
  scanner_pin="$scanner_digest"
  wrapper_pin="$wrapper_digest"
  expected_version="$PINNED_VERSION"
  path_under_test="$PATH"
  fixture_name='fixture.txt'
  expected_status=0
  mkdir -p -- "$fixture_dir" "$scan_tmp" "$case_dir/cwd" "$case_dir/tool" "$case_dir/untrusted"
  chmod 700 "$case_dir" "$fixture_dir" "$scan_tmp" "$case_dir/cwd" "$case_dir/tool" "$case_dir/untrusted"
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

# Internal seam used by the inherited-tracing regression below. The parent
# captures all output and checks both the sentinel and the fixed trace banner;
# probe failures never print the supplied synthetic value.
if [[ "${1:-}" = '--trace-probe' ]]; then
  [[ "$#" -eq 1 ]] || fail 'trace probe usage'
  case_token="${PRIVATE_CONTRACT_TRACE_SENTINEL:?set a synthetic trace sentinel}"
  output="$test_root/trace-probe.output"
  : >"$output"
  assert_output_redacted 'inherited tracing probe'
  rm -rf -- "$test_root"
  [[ ! -e "$test_root" && ! -L "$test_root" ]] || fail 'trace probe cleanup incomplete'
  trap - EXIT HUP INT TERM
  exit 0
fi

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
  (
    cd -- "$case_dir/cwd"
    TMPDIR="$scan_tmp" \
      PATH="$path_under_test" \
      GITLEAKS_BIN="$scanner_under_test" \
      PRIVATE_GITLEAKS_VERSION="$expected_version" \
      PRIVATE_GITLEAKS_SHA256="$scanner_pin" \
      PRIVATE_CONFIG="$config" \
      PRIVATE_CONFIG_SHA256="$config_pin" \
      PRIVATE_WRAPPER="$public_scan" \
      PRIVATE_WRAPPER_SHA256="$wrapper_pin" \
      PYTHONPATH="$case_dir/untrusted" \
      bash "$private_scan" dir "$fixture_dir/$fixture_name"
  ) >"$output" 2>&1
  status=$?
  set -e
  [[ "$status" -eq "$expected_status" ]] || fail "$name: unexpected scanner status $status"
  assert_tmp_empty "$name"
  assert_output_redacted "$name"
}

run_public_dir_scan() {
  local name="$1" status
  set +e
  TMPDIR="$scan_tmp" GITLEAKS_BIN="$scanner" \
    bash "$public_scan" dir "$fixture_dir/$fixture_name" >"$output" 2>&1
  status=$?
  set -e
  [[ "$status" -eq 0 ]] || fail "$name: public control status was $status"
  assert_tmp_empty "$name"
  assert_output_redacted "$name"
}

use_private_config() {
  cat >"$config" <<'EOF'
title = "Temporary synthetic contract rule only"
minVersion = "v8.30.1"

[[rules]]
id = "synthetic-private-contract"
description = "Synthetic local contract marker; not a production rule"
regex = '''\bsynthprivate_[A-Z0-9]{16}\b'''
keywords = ["synthprivate_"]
EOF
  chmod 600 "$config"
  config_pin="$(digest "$config")" || fail 'could not digest synthetic configuration'
  [[ "$config_pin" =~ ^[0-9a-f]{64}$ ]] || fail 'invalid synthetic configuration digest'
}

use_fake_scanner() {
  scanner_under_test="$case_dir/fake-scanner"
  {
    printf '#!/usr/bin/env bash\nset -u\nmode=%q\naudit=%q\n' "$1" "$audit"
    cat <<'EOF'
case "$mode" in
  digest-mismatch|config-mismatch|missing-pin|unsafe-config)
    printf 'executed\n' >"$audit"
    ;;
esac
if [[ "${1:-}" = version ]]; then
  case "$mode" in
    version-error) printf '%s\n' '8.30.0' ;;
    *) printf '%s\n' '8.30.1' ;;
  esac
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
case "$mode" in
  scanner-error) exit 42 ;;
  missing-report) exit 0 ;;
  malformed-report)
    [[ -n "$report" ]] || exit 43
    printf 'not json\n' >"$report"
    exit 0
    ;;
  unredacted-report)
    [[ -n "$report" && -n "$target" ]] || exit 43
    token="$(sed -n 's/^contract = "\(.*\)"$/\1/p' "$target")"
    [[ -n "$token" ]] || exit 44
    printf 'raw scanner output: %s\n' "$token"
    printf '[{"Secret":"%s","Match":"%s"}]\n' "$token" "$token" >"$report"
    exit 10
    ;;
  permissions)
    [[ -n "$report" && -n "$config" && -n "$target" ]] || exit 44
    printf '[]\n' >"$report"
    {
      printf 'config=%s\n' "$(stat -c '%a' "$config")"
      printf 'report_dir=%s\n' "$(stat -c '%a' "${report%/*}")"
      printf 'target=%s\n' "$(stat -c '%a' "$target")"
      printf 'report=%s\n' "$(stat -c '%a' "$report")"
    } >"$audit"
    exit 0
    ;;
  *) exit 45 ;;
esac
EOF
  } >"$scanner_under_test"
  chmod 700 "$scanner_under_test"
  scanner_pin="$(digest "$scanner_under_test")" || fail 'could not digest fake scanner'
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
run_public_dir_scan 'public configuration control'
[[ "$(<"$output")" = 'secret-scan: no generic findings' ]] || fail 'public control was not clean'
end_case 'public configuration control'
printf 'PASS: public config alone ignores the synthetic private marker\n'

begin_case 'private-positive'
use_private_config
write_positive
expected_status=10
run_dir_scan 'private synthetic positive'
[[ "$(<"$output")" = 'private-secret-scan: potential protected material detected; raw findings suppressed' ]] ||
  fail 'private positive output was not redacted'
end_case 'private synthetic positive'
printf 'PASS: real pinned scanner alerts on a synthetic private positive\n'

begin_case 'private-negative'
use_private_config
write_negative
run_dir_scan 'private synthetic negative'
[[ "$(<"$output")" = 'private-secret-scan: no protected findings' ]] || fail 'private negative was not clean'
end_case 'private synthetic negative'
printf 'PASS: real pinned scanner passes a synthetic private negative\n'

begin_case 'permissions'
use_private_config
write_negative
use_fake_scanner permissions
run_dir_scan 'private artifact permissions'
[[ "$(<"$audit")" = $'config=600\nreport_dir=700\ntarget=600\nreport=600' ]] ||
  fail 'private config, target, report, or report directory permissions are too broad'
[[ "$(stat -c '%a' "$audit")" = 600 ]] || fail 'permission audit is too broad'
end_case 'private artifact permissions'
printf 'PASS: staged config, targets, reports, and temporary directories are private\n'

begin_case 'python-isolation'
use_private_config
write_negative
printf 'raise RuntimeError("untrusted json import executed")\n' >"$case_dir/untrusted/json.py"
printf 'raise RuntimeError("untrusted hashlib import executed")\n' >"$case_dir/untrusted/hashlib.py"
printf 'raise RuntimeError("untrusted site import executed")\n' >"$case_dir/untrusted/sitecustomize.py"
cp -- "$case_dir/untrusted/json.py" "$case_dir/cwd/json.py"
run_dir_scan 'private Python isolation'
end_case 'private Python isolation'
printf 'PASS: private validation and report parsing ignore workspace Python modules\n'

begin_case 'scanner-digest-mismatch'
use_private_config
write_negative
use_fake_scanner digest-mismatch
scanner_pin="$(printf '0%.0s' {1..64})"
expected_status=1
run_dir_scan 'scanner digest mismatch'
[[ ! -e "$audit" ]] || fail 'digest-mismatched scanner was executed'
end_case 'scanner digest mismatch'
printf 'PASS: scanner digest mismatch fails before execution and cleans up\n'

begin_case 'wrapper-digest-mismatch'
use_private_config
write_negative
use_fake_scanner digest-mismatch
wrapper_pin="$(printf '0%.0s' {1..64})"
expected_status=1
run_dir_scan 'wrapper digest mismatch'
[[ ! -e "$audit" ]] || fail 'scanner executed with a mismatched trusted wrapper'
end_case 'wrapper digest mismatch'
printf 'PASS: trusted wrapper digest mismatch fails before execution\n'

begin_case 'staged-wrapper-substitution'
use_private_config
write_negative
use_fake_scanner unsafe-config
mkdir -- "$case_dir/cp-bin"
chmod 700 "$case_dir/cp-bin"
real_cp="$(command -v cp)"
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\n'
  printf 'real_cp=%q\n' "$real_cp"
  cat <<'EOF'
"$real_cp" "$@"
destination="${!#}"
if [[ "$destination" = */tool/scan.sh ]]; then
  printf '\n# synthetic staged wrapper substitution\n' >>"$destination"
fi
EOF
} >"$case_dir/cp-bin/cp"
chmod 700 "$case_dir/cp-bin/cp"
path_under_test="$case_dir/cp-bin:$PATH"
expected_status=1
run_dir_scan 'staged wrapper substitution'
[[ "$(<"$output")" = 'private-secret-scan: trusted staging failed' ]] ||
  fail 'modified staged wrapper bytes were not rejected'
[[ ! -e "$audit" ]] || fail 'scanner executed after staged wrapper substitution'
end_case 'staged wrapper substitution'
printf 'PASS: exact staged wrapper bytes are verified before patching or execution\n'

begin_case 'scanner-version-error'
use_private_config
write_negative
use_fake_scanner version-error
expected_status=1
run_dir_scan 'scanner version error'
end_case 'scanner version error'
printf 'PASS: scanner version mismatch fails closed and cleans up\n'

begin_case 'missing-config-pin'
use_private_config
write_negative
use_fake_scanner missing-pin
config_pin=''
expected_status=1
run_dir_scan 'missing config pin'
[[ ! -e "$audit" ]] || fail 'scanner executed without a config pin'
end_case 'missing config pin'
printf 'PASS: missing external config pin fails before execution\n'

begin_case 'config-digest-mismatch'
use_private_config
write_negative
use_fake_scanner config-mismatch
printf '\n# digest-changing synthetic edit\n' >>"$config"
expected_status=1
run_dir_scan 'configuration digest mismatch'
[[ ! -e "$audit" ]] || fail 'scanner executed with a mismatched config'
[[ "$(<"$output")" = 'private-secret-scan: configuration digest mismatch' ]] || fail 'config pin was not enforced'
end_case 'configuration digest mismatch'
printf 'PASS: changed synthetic private config fails its digest check\n'

begin_case 'invalid-config'
use_private_config
write_negative
printf '\ninvalid = [\n' >>"$config"
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest malformed synthetic config'
expected_status=1
run_dir_scan 'malformed configuration rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'malformed configuration did not fail structural validation'
end_case 'malformed configuration rejection'
printf 'PASS: malformed protected TOML fails structural validation and cleans up\n'

begin_case 'config-permissions'
use_private_config
write_negative
chmod 644 "$config"
expected_status=1
run_dir_scan 'configuration permissions'
end_case 'configuration permissions'
printf 'PASS: broad private configuration permissions fail closed\n'

begin_case 'path-exemption'
use_private_config
cat >>"$config" <<'EOF'

[[allowlists]]
paths = ['''.*''']
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest path-exemption config'
write_positive
use_fake_scanner unsafe-config
expected_status=1
run_dir_scan 'path exemption rejection'
[[ ! -e "$audit" ]] || fail 'scanner executed with a path exemption'
end_case 'path exemption rejection'
printf 'PASS: even a correctly pinned path-exemption config is rejected\n'

begin_case 'escaped-allowlist'
use_private_config
cat >>"$config" <<'EOF'

["\u0061llowlist"]
paths = ['''.*''']
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest escaped-allowlist config'
write_positive
expected_status=1
run_dir_scan 'escaped allowlist rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'escaped allowlist did not fail structural validation'
end_case 'escaped allowlist rejection'
printf 'PASS: TOML-escaped global allowlist keys are rejected before scanning\n'

begin_case 'escaped-extension'
cat >"$config" <<'EOF'
title = "Temporary synthetic contract rule only"
minVersion = "v8.30.1"
"\u0065xtend" = "default"

[[rules]]
id = "synthetic-private-contract"
description = "Synthetic local contract marker; not a production rule"
regex = '''\bsynthprivate_[A-Z0-9]{16}\b'''
keywords = ["synthprivate_"]
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest escaped-extension config'
write_positive
expected_status=1
run_dir_scan 'escaped extension rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'escaped extension did not fail structural validation'
end_case 'escaped extension rejection'
printf 'PASS: TOML-escaped extension keys are rejected before scanning\n'

begin_case 'rule-path-exemption'
use_private_config
cat >>"$config" <<'EOF'

[rules."\u0061llowlist"]
paths = ['''.*''']
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest rule-path config'
write_positive
expected_status=1
run_dir_scan 'rule path exemption rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'rule-level path exemption did not fail structural validation'
end_case 'rule path exemption rejection'
printf 'PASS: escaped rule-level allowlist path restrictions are rejected\n'

begin_case 'empty-rules'
cat >"$config" <<'EOF'
title = "Temporary synthetic empty rule set"
rules = []
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest empty-rules config'
write_positive
expected_status=1
run_dir_scan 'empty rules rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'empty rule set did not fail structural validation'
end_case 'empty rules rejection'
printf 'PASS: an empty protected rule set fails closed\n'

begin_case 'inactive-rule'
cat >"$config" <<'EOF'
[[rules]]
id = "synthetic-inactive"
description = "Synthetic empty regex must not become an active rule"
regex = ''
keywords = ["synthprivate_"]
EOF
chmod 600 "$config"
config_pin="$(digest "$config")" || fail 'could not digest inactive-rule config'
write_positive
expected_status=1
run_dir_scan 'inactive rule rejection'
[[ "$(<"$output")" = 'private-secret-scan: private input validation failed' ]] ||
  fail 'inactive rule did not fail structural validation'
end_case 'inactive rule rejection'
printf 'PASS: an empty-rule regex fails structural validation before scanning\n'

begin_case 'inherited-tracing'
printf -v case_token '%s' 'synth' 'private_' 'T7R4' 'C9X2' 'K6M8' 'Q3V5'
set +e
env SHELLOPTS=xtrace:verbose PRIVATE_CONTRACT_TRACE_SENTINEL="$case_token" \
  GITLEAKS_BIN="$scanner" \
  bash "$tool_dir/test-private-contract.sh" --trace-probe >"$output" 2>&1
status=$?
set -e
[[ "$status" -eq 0 ]] || fail "inherited tracing probe status was $status"
assert_output_redacted 'inherited tracing probe'
trace_banner=$'#!/usr/bin/env bash\nset +xv\n+ set +xv'
[[ "$(<"$output")" = "$trace_banner" ]] ||
  fail 'inherited tracing reached synthetic fixture processing'
end_case 'inherited tracing probe'
printf 'PASS: inherited xtrace and verbose modes stop before synthetic fixture processing\n'

begin_case 'scanner-error'
use_private_config
write_negative
use_fake_scanner scanner-error
expected_status=1
run_dir_scan 'scanner error'
end_case 'scanner error'
printf 'PASS: scanner error fails closed and cleans up\n'

begin_case 'missing-report'
use_private_config
write_negative
use_fake_scanner missing-report
expected_status=1
run_dir_scan 'missing report'
end_case 'missing report'
printf 'PASS: missing report fails closed and cleans up\n'

begin_case 'malformed-report'
use_private_config
write_negative
use_fake_scanner malformed-report
expected_status=1
run_dir_scan 'malformed report'
end_case 'malformed report'
printf 'PASS: malformed report fails closed and cleans up\n'

begin_case 'unredacted-report'
use_private_config
write_positive
use_fake_scanner unredacted-report
expected_status=1
run_dir_scan 'unredacted report'
end_case 'unredacted report'
printf 'PASS: raw scanner output and unredacted reports are suppressed and rejected\n'

rm -rf -- "$test_root"
[[ ! -e "$test_root" && ! -L "$test_root" ]] || fail 'final test cleanup incomplete'
trap - EXIT HUP INT TERM
printf 'PASS: all synthetic fixtures and artifacts removed; no trusted CI or real-data clearance provided\n'
