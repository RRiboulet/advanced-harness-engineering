#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

readonly PINNED_VERSION='8.30.1'
readonly tool_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly scan_script="$tool_dir/scan.sh"
readonly scanner="${GITLEAKS_BIN:?set GITLEAKS_BIN to the pinned scanner}"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# Synthetic repositories must not inherit caller-selected repositories,
# indexes, object stores, configuration, templates, or helper commands. This
# is a superset of git rev-parse --local-env-vars: it also clears GIT_NAMESPACE,
# GIT_CONFIG_*, GIT_TEMPLATE_DIR, and GIT_EXTERNAL_DIFF, which that list omits.
while IFS= read -r git_variable; do
  case "$git_variable" in
    GIT_*) unset "$git_variable" ;;
  esac
done < <(compgen -e)

# Keep Git away from user/system configuration and external helpers. Empty
# template and hook directories are created below and used by init_repo.
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
export GIT_ATTR_NOSYSTEM=1
export GIT_TERMINAL_PROMPT=0
export GIT_PAGER=cat
export PAGER=cat
export GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_LAZY_FETCH=1

[[ "$scanner" = /* && -f "$scanner" && -x "$scanner" ]] || fail 'scanner is not an absolute executable path'
[[ -f "$scan_script" ]] || fail 'scanner wrapper is missing'
[[ -f "$tool_dir/gitleaks.toml" ]] || fail 'generic configuration is missing'

test_root="$(mktemp -d "${TMPDIR:-/tmp}/secret-scan-test.XXXXXXXX")"
mkdir -p -- "$test_root/empty-templates" "$test_root/empty-hooks"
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

case_dir=''
fixture_dir=''
scan_tmp=''
output=''
case_token=''
script_under_test="$scan_script"
scanner_under_test="$scanner"
fixture_name='fixture.txt'
expected_status=0
repo=''
base=''
head=''

begin_case() {
  case_dir="$test_root/$1"
  fixture_dir="$case_dir/fixtures"
  scan_tmp="$case_dir/tmp"
  output="$test_root/$1.output"
  case_token=''
  script_under_test="$scan_script"
  scanner_under_test="$scanner"
  fixture_name='fixture.txt'
  expected_status=0
  mkdir -p -- "$fixture_dir" "$scan_tmp"
}

init_repo() {
  local repo="$1"
  mkdir -p -- "$repo"
  git -C "$repo" init -q --template="$test_root/empty-templates"
  git -C "$repo" config core.hooksPath "$test_root/empty-hooks"
  git -C "$repo" config user.name Synthetic
  git -C "$repo" config user.email synthetic@example.invalid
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
  [[ ! -e "$case_dir" ]] || fail "$1: fixture cleanup incomplete"
}

run_dir_scan() {
  local name="$1" status
  set +e
  TMPDIR="$scan_tmp" GITLEAKS_BIN="$scanner_under_test" \
    bash "$script_under_test" dir "$fixture_dir/$fixture_name" >"$output" 2>&1
  status=$?
  set -e
  [[ "$status" -eq "$expected_status" ]] || fail "$name: unexpected scanner status"
}

run_git_scan() {
  local name="$1" status
  set +e
  TMPDIR="$scan_tmp" GITLEAKS_BIN="$scanner_under_test" \
    bash "$script_under_test" git "$repo" "$base" "$head" >"$output" 2>&1
  status=$?
  set -e
  [[ "$status" -eq "$expected_status" ]] || fail "$name: unexpected scanner status"
}

# Exercise the helpers' error paths without allowing an expected failure to
# terminate the full test run. Exact diagnostics prevent unrelated errors from
# satisfying these checks.
set +e
(
  scan_tmp="$test_root/helper-find-tmp"
  mkdir -p -- "$scan_tmp"
  find() { return 2; }
  assert_tmp_empty 'helper find error'
) >"$test_root/helper-find.output" 2>&1
helper_status=$?
set -e
helper_output="$(<"$test_root/helper-find.output")"
[[ "$helper_status" -eq 1 && "$helper_output" = 'FAIL: helper find error: could not enumerate scanner temporary files (find status 2)' ]] ||
  fail 'find error helper self-test did not fail closed'

set +e
(
  case_token='synthetic'
  output="$test_root/helper-grep.input"
  : >"$output"
  grep() { return 2; }
  assert_output_redacted 'helper grep error'
) >"$test_root/helper-grep.output" 2>&1
helper_status=$?
set -e
helper_output="$(<"$test_root/helper-grep.output")"
[[ "$helper_status" -eq 1 && "$helper_output" = 'FAIL: helper grep error: redaction verification could not be completed (grep status 2)' ]] ||
  fail 'grep error helper self-test did not fail closed'
printf 'PASS: verification helpers reject grep and find errors\n'

# The positive is assembled at runtime and scanned by explicit path.
begin_case 'synthetic-positive'
fixture_name='positive.txt'
expected_status=10
printf -v case_token '%s' 's7V2' 'q9X4' 'm8L1' 'p6R3' 't5Y0'
printf 'api_key = "%s"\n' "$case_token" >"$fixture_dir/$fixture_name"
run_dir_scan 'synthetic positive'
end_case 'synthetic positive'
printf 'PASS: synthetic positive alerts without exemptions\n'

begin_case 'synthetic-negative'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
run_dir_scan 'synthetic negative'
end_case 'synthetic negative'
printf 'PASS: synthetic negative passes\n'

# Report parsing must not import Python modules from an untrusted workspace.
begin_case 'python-isolation'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
mkdir -p -- "$case_dir/cwd"
printf 'raise RuntimeError("untrusted workspace import executed")\n' >"$case_dir/cwd/json.py"
(
  cd -- "$case_dir/cwd"
  run_dir_scan 'python isolated report parser'
)
end_case 'python isolated report parser'
printf 'PASS: report parsing ignores workspace Python modules\n'

# A finding in an earlier commit must still alert after the head removes it.
begin_case 'git-earlier-commit'
repo="$case_dir/repo"
init_repo "$repo"
printf 'ordinary base text\n' >"$repo/file.txt"
git -C "$repo" add file.txt
git -C "$repo" commit -q -m base
base="$(git -C "$repo" rev-parse HEAD)"
printf -v case_token '%s' 's7V2' 'q9X4' 'm8L1' 'p6R3' 't5Y0'
printf 'api_key = "%s"\n' "$case_token" >"$repo/file.txt"
git -C "$repo" commit -qam earlier
printf 'ordinary head text\n' >"$repo/file.txt"
git -C "$repo" commit -qam head
head="$(git -C "$repo" rev-parse HEAD)"
expected_status=10
run_git_scan 'earlier commit positive'
assert_tmp_empty 'earlier commit positive'
assert_output_redacted 'earlier commit positive'

# The following range contains only an ordinary change and must pass.
printf 'another ordinary change\n' >>"$repo/file.txt"
git -C "$repo" commit -qam negative
base="$head"
head="$(git -C "$repo" rev-parse HEAD)"
expected_status=0
: >"$output"
run_git_scan 'git negative'
end_case 'git ranges'
printf 'PASS: git ranges include earlier commits and pass negative ranges\n'

# Git attributes must not turn added text into an unscanned binary patch.
begin_case 'git-diff-attribute'
repo="$case_dir/repo"
init_repo "$repo"
printf 'fixture.txt -diff\n' >"$repo/.gitattributes"
printf 'ordinary base text\n' >"$repo/fixture.txt"
git -C "$repo" add .gitattributes fixture.txt
git -C "$repo" commit -q -m base
base="$(git -C "$repo" rev-parse HEAD)"
printf -v case_token '%s' 's7V2' 'q9X4' 'm8L1' 'p6R3' 't5Y0'
printf 'api_key = "%s"\n' "$case_token" >"$repo/fixture.txt"
git -C "$repo" commit -qam positive
head="$(git -C "$repo" rev-parse HEAD)"
without_text="$(git -C "$repo" log -p --format= --no-ext-diff --no-textconv "$base..$head")"
with_text="$(git -C "$repo" log -p --format= --text --no-ext-diff --no-textconv "$base..$head")"
[[ "$without_text" != *"$case_token"* ]] || fail 'diff attribute fixture does not suppress the ordinary patch'
[[ "$with_text" == *"$case_token"* ]] || fail 'diff attribute fixture is not visible with forced text'
expected_status=10
run_git_scan 'diff attribute positive'
end_case 'diff attribute positive'
printf 'PASS: git scan forces text for binary-marked synthetic positive\n'

# Conflict resolution can introduce material only in the merge result.
begin_case 'git-merge-commit'
repo="$case_dir/repo"
init_repo "$repo"
mainline="$(git -C "$repo" symbolic-ref --short HEAD)"
printf 'ordinary base text\n' >"$repo/file.txt"
git -C "$repo" add file.txt
git -C "$repo" commit -q -m base
base="$(git -C "$repo" rev-parse HEAD)"
git -C "$repo" checkout -qb side
printf 'ordinary side text\n' >"$repo/file.txt"
git -C "$repo" commit -qam side
git -C "$repo" checkout -q "$mainline"
printf 'ordinary mainline text\n' >"$repo/file.txt"
git -C "$repo" commit -qam mainline
set +e
git -C "$repo" merge side >/dev/null 2>&1
merge_status=$?
set -e
[[ "$merge_status" -ne 0 ]] || fail 'merge fixture did not conflict'
printf -v case_token '%s' 's7V2' 'q9X4' 'm8L1' 'p6R3' 't5Y0'
printf 'api_key = "%s"\n' "$case_token" >"$repo/file.txt"
git -C "$repo" add file.txt
git -C "$repo" commit -q -m merge
head="$(git -C "$repo" rev-parse HEAD)"
expected_status=10
run_git_scan 'merge commit positive'
end_case 'merge commit positive'
printf 'PASS: merge-only synthetic positive alerts\n'

# Scanner errors must not be converted into a pass, and temporary files must
# still be removed.
begin_case 'scanner-error'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
scanner_under_test="$case_dir/fake-scanner"
cat >"$scanner_under_test" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" = version ]]; then
  printf '%s\\n' '$PINNED_VERSION'
  exit 0
fi
exit 42
EOF
chmod 700 "$scanner_under_test"
expected_status=1
run_dir_scan 'scanner error'
end_case 'scanner error'
printf 'PASS: scanner error fails closed and cleans up\n'

# Changing the pinned configuration must fail its digest check.
begin_case 'config-error'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
mkdir -p -- "$case_dir/tool"
cp -- "$scan_script" "$tool_dir/gitleaks.toml" "$case_dir/tool/"
printf '\ninvalid = [\n' >>"$case_dir/tool/gitleaks.toml"
script_under_test="$case_dir/tool/scan.sh"
expected_status=1
run_dir_scan 'configuration error'
end_case 'configuration error'
printf 'PASS: configuration error fails closed and cleans up\n'

# A zero scanner status without its required report is an artifact error.
begin_case 'artifact-error'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
scanner_under_test="$case_dir/fake-scanner"
cat >"$scanner_under_test" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" = version ]]; then
  printf '%s\\n' '$PINNED_VERSION'
  exit 0
fi
exit 0
EOF
chmod 700 "$scanner_under_test"
expected_status=1
run_dir_scan 'artifact error'
end_case 'artifact error'
printf 'PASS: artifact error fails closed and cleans up\n'

# A report containing findings cannot accompany a zero scanner status.
begin_case 'missed-positive-error'
printf 'ordinary prose with no credential material\n' >"$fixture_dir/$fixture_name"
scanner_under_test="$case_dir/fake-scanner"
cat >"$scanner_under_test" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" = version ]]; then
  printf '%s\n' '8.30.1'
  exit 0
fi
report=''
while [[ "$#" -gt 0 ]]; do
  if [[ "$1" = --report-path ]]; then
    report="$2"
    shift 2
  else
    shift
  fi
done
[[ -n "$report" ]] || exit 43
printf '[{"Secret":"REDACTED","Match":"REDACTED"}]\n' >"$report"
exit 0
EOF
chmod 700 "$scanner_under_test"
expected_status=1
run_dir_scan 'missed positive'
end_case 'missed positive'
printf 'PASS: inconsistent clean result fails closed and cleans up\n'

rm -rf -- "$test_root"
[[ ! -e "$test_root" ]] || fail 'final test cleanup incomplete'
trap - EXIT HUP INT TERM
printf 'PASS: all synthetic fixtures and temporary artifacts removed\n'
