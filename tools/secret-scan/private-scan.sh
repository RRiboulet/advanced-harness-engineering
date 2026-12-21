#!/usr/bin/env bash
# SECURITY: This script must be invoked with a scrubbed environment.
# Bash sources BASH_ENV before executing any script line, so an inherited
# BASH_ENV executes arbitrary code before the guards below run. Callers must
# use: env -i PATH="$PATH" HOME="$HOME" bash tools/secret-scan/private-scan.sh ...
# This guard detects (but cannot prevent) prior BASH_ENV execution.
if [[ -n "${BASH_ENV:-}" || -n "${ENV:-}" ]]; then
  printf 'private-secret-scan: refusing to run with BASH_ENV/ENV set; invoke via env -i\n' >&2
  exit 1
fi
set +xv
# Standalone trusted-private-CI wrapper. All pins and protected inputs are
# supplied externally; this file contains no protected rules or live digests.
set -euo pipefail
umask 077
export LC_ALL=C
# Scrub inherited environment variables that could affect subprocess behavior.
unset BASH_ENV ENV CDPATH GLOBIGNORE IFS POSIXLY_CORRECT SHELLOPTS BASHOPTS

fail() {
  printf 'private-secret-scan: %s\n' "$1" >&2
  exit 1
}

require_absolute() {
  case "$1" in
    /*) ;;
    *) fail 'private paths must be absolute' ;;
  esac
  case "$1" in
    *$'\n'*|*$'\r'*) fail 'private paths must not contain newlines' ;;
  esac
}

mode="${1:-}"
case "$mode" in
  dir)
    [[ "$#" -eq 2 ]] || fail 'usage: private-scan.sh dir FILE | private-scan.sh git REPO BASE HEAD'
    target="$2"
    require_absolute "$target"
    ;;
  git)
    [[ "$#" -eq 4 ]] || fail 'usage: private-scan.sh dir FILE | private-scan.sh git REPO BASE HEAD'
    target="$2"
    require_absolute "$target"
    ;;
  *) fail 'usage: private-scan.sh dir FILE | private-scan.sh git REPO BASE HEAD' ;;
esac

scanner="${GITLEAKS_BIN:-}"
config="${PRIVATE_CONFIG:-}"
wrapper="${PRIVATE_WRAPPER:-}"
expected_version="${PRIVATE_GITLEAKS_VERSION:-}"
scanner_pin="${PRIVATE_GITLEAKS_SHA256:-}"
config_pin="${PRIVATE_CONFIG_SHA256:-}"
wrapper_pin="${PRIVATE_WRAPPER_SHA256:-}"
for path in "$scanner" "$config" "$wrapper"; do
  require_absolute "$path"
done
[[ "$expected_version" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]] || fail 'missing or invalid scanner version pin'
[[ "$scanner_pin" =~ ^[0-9a-f]{64}$ ]] || fail 'missing or invalid scanner digest pin'
[[ "$config_pin" =~ ^[0-9a-f]{64}$ ]] || fail 'missing or invalid configuration digest pin'
[[ "$wrapper_pin" =~ ^[0-9a-f]{64}$ ]] || fail 'missing or invalid trusted wrapper digest pin'
require_absolute "${TMPDIR:-/tmp}"

# Validate ownership, modes, file types, and digests without executing the
# scanner or importing anything from the scan target's workspace. Private
# inputs must be owner-only; trusted executables/wrappers must not be writable
# by group/other. Configs must be self-contained and have no allowlists/extends.
metadata="$(
  python3 -I - "$scanner" "$config" "$wrapper" "$mode" "$target" 2>/dev/null <<'PY'
import hashlib
import os
import stat
import sys
import tomllib

scanner, config, wrapper, mode, target = sys.argv[1:]
uid = os.geteuid()


def fail():
    raise SystemExit(1)


def lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        fail()


def trusted_file(path, executable=False):
    info = lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_uid not in (uid, 0):
        fail()
    if stat.S_IMODE(info.st_mode) & 0o022:
        fail()
    if executable and not stat.S_IMODE(info.st_mode) & 0o111:
        fail()
    return info


def private_dir(path):
    info = lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
        fail()
    if stat.S_IMODE(info.st_mode) != 0o700:
        fail()


def private_file(path):
    info = trusted_file(path)
    if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600:
        fail()
    private_dir(os.path.dirname(path))


def digest(path):
    value = hashlib.sha256()
    try:
        with open(path, "rb") as stream:
            while True:
                chunk = stream.read(1024 * 1024)
                if not chunk:
                    break
                value.update(chunk)
    except OSError:
        fail()
    return value.hexdigest()


trusted_file(scanner, executable=True)
trusted_file(wrapper)
private_file(config)
if mode == "dir":
    private_file(target)
else:
    private_dir(target)
    private_dir(os.path.dirname(target))

try:
    with open(config, "rb") as stream:
        config_data = stream.read(16 * 1024 * 1024 + 1)
        if len(config_data) > 16 * 1024 * 1024 or stream.read(1):
            fail()
except OSError:
    fail()
try:
    document = tomllib.loads(config_data.decode("utf-8"))
except (UnicodeDecodeError, ValueError):
    fail()

# Closed full-content schema: decoded TOML keys, not their source spelling,
# determine validity. Unknown keys therefore reject allowlist/extend aliases,
# escaped exclusion keys, path restrictions, and nested rule exemptions.
if not set(document) <= {"title", "minVersion", "rules"}:
    fail()
for key in ("title", "minVersion"):
    if key in document and (type(document[key]) is not str or not document[key]):
        fail()
rules = document.get("rules")
if type(rules) is not list or not rules:
    fail()
rule_keys = {"id", "description", "regex", "keywords", "entropy", "secretGroup", "severity"}
for rule in rules:
    if type(rule) is not dict or not set(rule) <= rule_keys:
        fail()
    if any(type(rule.get(key)) is not str or not rule[key] for key in ("id", "regex")):
        fail()
    if "description" in rule and type(rule["description"]) is not str:
        fail()
    if "keywords" in rule:
        keywords = rule["keywords"]
        if type(keywords) is not list or any(type(keyword) is not str or not keyword for keyword in keywords):
            fail()
    if "entropy" in rule:
        entropy = rule["entropy"]
        if type(entropy) not in (int, float) or entropy < 0:
            fail()
    if "secretGroup" in rule and (type(rule["secretGroup"]) is not int or rule["secretGroup"] < 0):
        fail()
    if "severity" in rule and (type(rule["severity"]) is not str or not rule["severity"]):
        fail()

print(digest(scanner), hashlib.sha256(config_data).hexdigest(), digest(wrapper))
PY
)" || fail 'private input validation failed'
read -r actual_scanner_digest actual_config_digest actual_wrapper_digest extra <<<"$metadata"
[[ -z "${extra:-}" && "$actual_scanner_digest" =~ ^[0-9a-f]{64} &&
   "$actual_config_digest" =~ ^[0-9a-f]{64} && "$actual_wrapper_digest" =~ ^[0-9a-f]{64} ]] ||
  fail 'private input validation failed'
[[ "$actual_scanner_digest" = "$scanner_pin" ]] || fail 'scanner digest mismatch'
[[ "$actual_config_digest" = "$config_pin" ]] || fail 'configuration digest mismatch'
[[ "$actual_wrapper_digest" = "$wrapper_pin" ]] || fail 'trusted wrapper digest mismatch'

work_dir=''
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if [[ -n "$work_dir" ]]; then
    if ! rm -rf -- "$work_dir" || [[ -e "$work_dir" || -L "$work_dir" ]]; then
      printf 'private-secret-scan: cleanup incomplete\n' >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/private-secret-scan.XXXXXXXX")" ||
  fail 'could not create private temporary directory'
mkdir -- "$work_dir/tool" "$work_dir/tmp"
chmod 700 "$work_dir" "$work_dir/tool" "$work_dir/tmp"
cp "$scanner" "$work_dir/tool/scanner"
cp "$wrapper" "$work_dir/tool/scan.sh"
cp "$config" "$work_dir/tool/gitleaks.toml"
chmod 700 "$work_dir/tool/scanner" "$work_dir/tool/scan.sh"
chmod 600 "$work_dir/tool/gitleaks.toml"

# Re-verify the staged bytes, then change only the trusted wrapper's two pin
# constants. This reuses its explicit-target scanning, artifact validation,
# redaction, Git hardening, and cleanup instead of maintaining a second copy.
if ! python3 -I - "$work_dir" "$scanner_pin" "$config_pin" "$wrapper_pin" "$expected_version" 2>/dev/null <<'PY'
import hashlib
import os
import re
import stat
import sys

root, scanner_pin, config_pin, wrapper_pin, version = sys.argv[1:]
tool = os.path.join(root, "tool")


def read(name):
    with open(os.path.join(tool, name), "rb") as stream:
        return stream.read()


def check_digest(name, expected):
    if hashlib.sha256(read(name)).hexdigest() != expected:
        raise SystemExit(1)


for directory in (root, tool, os.path.join(root, "tmp")):
    if stat.S_IMODE(os.lstat(directory).st_mode) != 0o700:
        raise SystemExit(1)
for name, expected_mode in (("scanner", 0o700), ("scan.sh", 0o700), ("gitleaks.toml", 0o600)):
    if stat.S_IMODE(os.lstat(os.path.join(tool, name)).st_mode) != expected_mode:
        raise SystemExit(1)
check_digest("scanner", scanner_pin)
check_digest("gitleaks.toml", config_pin)
wrapper_bytes = read("scan.sh")
if hashlib.sha256(wrapper_bytes).hexdigest() != wrapper_pin:
    raise SystemExit(1)
wrapper = wrapper_bytes.decode("utf-8")
wrapper, version_count = re.subn(
    r"(?m)^readonly PINNED_VERSION='[0-9A-Za-z][0-9A-Za-z._+-]*'$",
    lambda match: "readonly PINNED_VERSION='" + version + "'",
    wrapper,
)
wrapper, config_count = re.subn(
    r"(?m)^readonly CONFIG_SHA256='[0-9a-f]{64}'$",
    lambda match: "readonly CONFIG_SHA256='" + config_pin + "'",
    wrapper,
)
if version_count != 1 or config_count != 1:
    raise SystemExit(1)
with open(os.path.join(tool, "scan.sh"), "w", encoding="utf-8", newline="\n") as stream:
    stream.write(wrapper)
PY
then
  fail 'trusted staging failed'
fi

# Discard all wrapper/scanner output: only the fixed redacted outcome below
# crosses the logging boundary. A minimal environment prevents BASH_ENV,
# PYTHONPATH, Git, and Gitleaks environment overrides from changing execution.
set +e
(
  cd -- "$work_dir" || exit 1
  env -i PATH="$PATH" LC_ALL=C TMPDIR="$work_dir/tmp" \
    GITLEAKS_BIN="$work_dir/tool/scanner" \
    bash "$work_dir/tool/scan.sh" "$mode" "${@:2}"
) >/dev/null 2>&1
status=$?
set -e

case "$status" in
  0)
    printf 'private-secret-scan: no protected findings\n'
    exit 0
    ;;
  10)
    printf 'private-secret-scan: potential protected material detected; raw findings suppressed\n' >&2
    exit 10
    ;;
  *) fail 'scanner, configuration, or artifact error' ;;
esac
