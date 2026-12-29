#!/usr/bin/env bash
# Assisted bootstrap for advanced-harness-engineering from this local checkout.
#
# Read-only unless the user explicitly confirms an install action (or passes
# --install <action>). Never runs sudo or another privileged command, never
# guesses that a missing onboarding.json means a fresh installation, and never
# overwrites an existing onboarding.json.
#
# Usage: scripts/bootstrap.sh [options]
# Run with --help for details.
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SELF_DIR/.." && pwd -P)"
HARNESS_NAME="advanced-harness-engineering"

# Package name from this checkout, used to recognize another copy/checkout.
if [ -f "$REPO_ROOT/package.json" ]; then
	parsed_name="$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" | sed -n '1p' || true)"
	if [ -n "$parsed_name" ]; then HARNESS_NAME="$parsed_name"; fi
fi

MODE="interactive"
JSON_OUTPUT=0
NO_PROMPT=0
AGENT_DIR_ARG=""
REQUESTED_ACTIONS=""
ORIGINAL_PATH="${PATH:-}"

EXIT_CODE=0
MARKER_CREATED=0
MARKER_PRESERVED=0
FRESH_INSTALL_CONFIRMED=0
PATH_WARNING=""

# Filled by detection.
CONFLICTS=()
WARNINGS=()
BLOCKERS=()
SUGGESTIONS=()
ACTION_RESULTS=()

usage() {
	cat <<EOF
Assisted bootstrap for $HARNESS_NAME from this local checkout ($REPO_ROOT).

This script inspects the host and offers only safe, non-privileged actions, one
at a time, with explicit confirmation. It never runs sudo or another privileged
command, and it never writes anything in --check or help mode.

Usage: scripts/bootstrap.sh [options]

Options:
  --check             Inspect the environment and readiness; never writes or
                      installs and never prompts. Exits 0 after reporting.
  --json              Emit the report as JSON. With no --install action this
                      implies --check. Progress goes to stderr when actions run.
  --agent-dir DIR     Active Pi agent directory. Default: \$PI_CODING_AGENT_DIR
                      when set, otherwise \$HOME/.pi/agent.
  --install ACTION    Explicitly approve one safe install action without
                      prompting. Repeatable or comma-separated. Actions:
                      pi, harness, git, node, gh, tmux.
                      (Actions that need root are reported as unsupported or
                      given manual guidance instead of being run automatically.)
  --no-prompt         Report and run only actions explicitly passed with
                      --install; never ask interactive questions.
  -h, --help          Show this help and exit.

Supported safe installs:
  * Pi coding agent, only when a non-privileged method applies:
      - npm install -g --ignore-scripts @earendil-works/pi-coding-agent
        (when npm is present, Node is >= 22.19, and npm's global prefix is writable)
      No downloaded shell installers are executed; without npm the script
      reports manual guidance instead.
  * Harness package from this local checkout:
      pi install <this-checkout>
    This follows the repository's local-path rule (never git: for this
    checkout), avoids duplicate installs, and verifies the declaration in the
    active agent directory's settings.json.
  * Missing git/node/gh/tmux when Homebrew is available and the user is not
    root (brew install <tool>). Docker is never installed automatically.
  * Missing Git/Node/npm/Pi or optional gh/docker/tmux without a safe method get
    actionable manual guidance for the detected OS/package manager.

Onboarding marker:
  <active-agent-dir>/onboarding.json is created exclusively, with mode 0600:
    {"schemaVersion":1,"installedAt":"<ISO-8601 UTC>","status":"pending","lastCompletedStep":null}
  It is created ONLY after a harness installation was actually performed and
  verified during this run, and only when no harness installation existed
  before. An existing installation without the marker is treated as an existing
  user: no marker is created, no onboarding prompt is shown, and an existing
  marker is preserved byte-for-byte on every re-run.

Environment:
  PI_CODING_AGENT_DIR   Active agent directory when --agent-dir is not given.
  HOME                  User home for defaults and files.
EOF
}

die() {
	printf 'bootstrap: %s\n' "$*" >&2
	exit 1
}

say() {
	printf '%s\n' "$*"
}

say_action() {
	if [ "$JSON_OUTPUT" -eq 1 ]; then
		printf '%s\n' "$*" >&2
	else
		printf '%s\n' "$*"
	fi
}

run_action_command() {
	if [ "$JSON_OUTPUT" -eq 1 ]; then
		"$@" >&2
	else
		"$@"
	fi
}

while [ "$#" -gt 0 ]; do
	case "$1" in
	--check)
		MODE="check"
		shift
		;;
	--json)
		JSON_OUTPUT=1
		shift
		;;
	--no-prompt | --non-interactive)
		NO_PROMPT=1
		shift
		;;
	--agent-dir)
		[ "$#" -ge 2 ] && [ -n "$2" ] || die "--agent-dir needs a directory"
		AGENT_DIR_ARG="$2"
		shift 2
		;;
	--agent-dir=*)
		AGENT_DIR_ARG="${1#*=}"
		[ -n "$AGENT_DIR_ARG" ] || die "--agent-dir needs a directory"
		shift
		;;
	--install)
		[ "$#" -ge 2 ] && [ -n "$2" ] || die "--install needs an action"
		REQUESTED_ACTIONS="${REQUESTED_ACTIONS:+$REQUESTED_ACTIONS,}$2"
		shift 2
		;;
	--install=*)
		value="${1#*=}"
		[ -n "$value" ] || die "--install needs an action"
		REQUESTED_ACTIONS="${REQUESTED_ACTIONS:+$REQUESTED_ACTIONS,}$value"
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		printf 'bootstrap: unknown option: %s\n' "$1" >&2
		usage >&2
		exit 1
		;;
	esac
done

if [ "$JSON_OUTPUT" -eq 1 ] && [ -z "$REQUESTED_ACTIONS" ]; then
	MODE="check"
fi
if [ "$MODE" = "check" ] && [ -n "$REQUESTED_ACTIONS" ]; then
	die "--check cannot be combined with --install"
fi

# Validate explicitly requested actions.
if [ -n "$REQUESTED_ACTIONS" ]; then
	old_ifs="$IFS"
	IFS=','
	for action in $REQUESTED_ACTIONS; do
		case "$action" in
		pi | harness | git | node | gh | tmux) ;;
		*)
			IFS="$old_ifs"
			die "unknown --install action: $action (supported: pi, harness, git, node, gh, tmux)"
			;;
		esac
	done
	IFS="$old_ifs"
fi

action_requested() {
	case ",$REQUESTED_ACTIONS," in
	*",$1,"*) return 0 ;;
	*) return 1 ;;
	esac
}

have_cmd() {
	command -v "$1" >/dev/null 2>&1
}

first_line() {
	local out
	out="$("$@" 2>/dev/null || true)"
	out="${out%%$'\n'*}"
	printf '%s' "$out"
}

is_truthy() {
	case "${1:-}" in
	"" | 0 | false | FALSE | False | no | NO) return 1 ;;
	*) return 0 ;;
	esac
}

expand_home() {
	case "$1" in
	"~") printf '%s\n' "$HOME" ;;
	"~/"*) printf '%s/%s\n' "$HOME" "${1#\~/}" ;;
	*) printf '%s\n' "$1" ;;
	esac
}

canonical_path() {
	local p="$1" parent base
	while [ "${p%/}" != "$p" ] && [ "$p" != "/" ]; do
		p="${p%/}"
	done
	if [ -d "$p" ]; then
		(cd "$p" 2>/dev/null && pwd -P) || printf '%s\n' "$p"
		return 0
	fi
	parent="$(dirname "$p")"
	base="$(basename "$p")"
	if [ -d "$parent" ]; then
		printf '%s/%s\n' "$(cd "$parent" 2>/dev/null && pwd -P)" "$base"
	else
		printf '%s\n' "$p"
	fi
}

resolve_local_source() {
	local settings_dir="$1" source="$2"
	case "$source" in
	/*) printf '%s\n' "$source" ;;
	*) printf '%s\n' "$settings_dir/$source" ;;
	esac
}

sanitize_source() {
	printf '%s' "$1" | sed -E \
		-e 's#(https?://)[^/@]+@#\1***@#g' \
		-e 's#([?#])[^[:space:]]*#\1***#g'
}

file_mode() {
	local mode
	mode="$(stat -c %a "$1" 2>/dev/null || stat -f %OLp "$1" 2>/dev/null || printf 'unknown')"
	while [ "${#mode}" -gt 1 ] && [ "${mode#0}" != "$mode" ]; do
		mode="${mode#0}"
	done
	printf '%s' "$mode"
}

path_writable() {
	local p="$1" parent
	while [ ! -e "$p" ]; do
		parent="$(dirname "$p")"
		[ "$parent" != "$p" ] || return 1
		p="$parent"
	done
	[ -w "$p" ] && return 0
	return 1
}

# Resolve the active agent directory before any detection.
expand_agent_dir() {
	local value="$1"
	value="$(expand_home "$value")"
	case "$value" in
	/*) ;;
	*) value="$PWD/$value" ;;
	esac
	printf '%s\n' "$(canonical_path "$value")"
}

if [ -n "$AGENT_DIR_ARG" ]; then
	AGENT_DIR="$(expand_agent_dir "$AGENT_DIR_ARG")"
	AGENT_DIR_SOURCE="--agent-dir"
elif [ -n "${PI_CODING_AGENT_DIR-}" ]; then
	AGENT_DIR="$(expand_agent_dir "$PI_CODING_AGENT_DIR")"
	AGENT_DIR_SOURCE="PI_CODING_AGENT_DIR"
else
	AGENT_DIR="$(expand_agent_dir "$HOME/.pi/agent")"
	AGENT_DIR_SOURCE="default"
fi

# ---------------------------------------------------------------------------
# JSON helpers
# ---------------------------------------------------------------------------

JSON_PARSER="none"
PARSER_DETECTED=0

detect_parser() {
	[ "$PARSER_DETECTED" -eq 0 ] || return 0
	PARSER_DETECTED=1
	if have_cmd jq && [ "$(jq -n '1' 2>/dev/null || true)" = "1" ]; then
		JSON_PARSER="jq"
	elif have_cmd node && [ "$(node -e 'process.stdout.write("ok")' 2>/dev/null || true)" = "ok" ]; then
		JSON_PARSER="node"
	elif have_cmd python3 && [ "$(python3 -c 'print("ok")' 2>/dev/null || true)" = "ok" ]; then
		JSON_PARSER="python3"
	else
		JSON_PARSER="none"
	fi
}

json_valid() {
	local file="$1"
	case "$JSON_PARSER" in
	jq) jq -e . "$file" >/dev/null 2>&1 ;;
	node) node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$file" >/dev/null 2>&1 ;;
	python3) python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$file" >/dev/null 2>&1 ;;
	*) return 2 ;;
	esac
}

settings_packages() {
	local file="$1"
	case "$JSON_PARSER" in
	jq)
		jq -r '(.packages // [])[] | if type == "object" then (.source // "") else (if . == null then "" else tostring end) end' "$file" 2>/dev/null || true
		;;
	node)
		node -e '
			const fs = require("fs");
			let d;
			try { d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.exit(0); }
			const list = Array.isArray(d.packages) ? d.packages : [];
			for (const p of list) {
				const s = p && typeof p === "object" ? p.source : p;
				if (typeof s === "string" && s) console.log(s);
			}
		' "$file" 2>/dev/null || true
		;;
	python3)
		python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
for p in d.get("packages", []) if isinstance(d, dict) else []:
    s = p.get("source") if isinstance(p, dict) else p
    if isinstance(s, str) and s:
        print(s)
' "$file" 2>/dev/null || true
		;;
	*) ;;
	esac
}

json_field() {
	local file="$1" key="$2"
	case "$JSON_PARSER" in
	jq)
		jq -r --arg key "$key" 'if type == "object" and has($key) then (.[$key] | if . == null then "null" else tostring end) else "" end' "$file" 2>/dev/null || true
		;;
	node)
		node -e '
			const fs = require("fs");
			const key = process.argv[2];
			let d;
			try { d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.exit(0); }
			if (d && typeof d === "object" && Object.prototype.hasOwnProperty.call(d, key)) {
				const v = d[key];
				console.log(v === null ? "null" : String(v));
			}
		' "$file" "$key" 2>/dev/null || true
		;;
	python3)
		python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
key = sys.argv[2]
if isinstance(d, dict) and key in d:
    v = d[key]
    print("null" if v is None else str(v))
' "$file" "$key" 2>/dev/null || true
		;;
	*) ;;
	esac
}

trust_keys() {
	local file="$1"
	case "$JSON_PARSER" in
	jq) jq -r 'if type == "object" then keys[] else empty end' "$file" 2>/dev/null || true ;;
	node)
		node -e '
			const fs = require("fs");
			let d;
			try { d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.exit(0); }
			if (d && typeof d === "object" && !Array.isArray(d)) for (const k of Object.keys(d)) console.log(k);
		' "$file" 2>/dev/null || true
		;;
	python3)
		python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
if isinstance(d, dict):
    for k in d:
        print(k)
' "$file" 2>/dev/null || true
		;;
	*) ;;
	esac
}

json_nonempty_object() {
	local file="$1"
	case "$JSON_PARSER" in
	jq) jq -e 'type == "object" and length > 0' "$file" >/dev/null 2>&1 ;;
	node) node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.exit(d && typeof d==="object" && !Array.isArray(d) && Object.keys(d).length>0 ? 0 : 1)' "$file" >/dev/null 2>&1 ;;
	python3) python3 -c 'import json,sys; d=json.load(open(sys.argv[1],encoding="utf-8")); sys.exit(0 if isinstance(d,dict) and len(d)>0 else 1)' "$file" >/dev/null 2>&1 ;;
	*) [ -s "$file" ] ;;
	esac
}

json_escape() {
	local s="$1"
	s="$(printf '%s' "$s" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g' -e 's/\r/\\r/g' | tr '\n' ' ')"
	printf '%s' "$s"
}

jstr() {
	printf '"%s"' "$(json_escape "$1")"
}

jbool() {
	if [ "$1" = "1" ]; then
		printf 'true'
	else
		printf 'false'
	fi
}

# ---------------------------------------------------------------------------
# Environment detection (read-only)
# ---------------------------------------------------------------------------

detect_platform() {
	local raw_os raw_arch wsl
	raw_os="$(uname -s 2>/dev/null || printf 'unknown')"
	raw_arch="$(uname -m 2>/dev/null || printf 'unknown')"
	KERNEL="$(uname -r 2>/dev/null || printf 'unknown')"
	RAW_OS="$raw_os"
	RAW_ARCH="$raw_arch"

	case "$raw_os" in
	Darwin) OS_NAME="macOS" ;;
	Linux) OS_NAME="Linux" ;;
	MINGW* | MSYS* | CYGWIN*) OS_NAME="Windows" ;;
	*) OS_NAME="$raw_os" ;;
	esac

	case "$raw_arch" in
	x86_64 | amd64) ARCH="x86_64" ;;
	arm64 | aarch64) ARCH="arm64" ;;
	*) ARCH="$raw_arch" ;;
	esac

	PLATFORM="unsupported"
	PLATFORM_SUPPORTED=0
	CONTAINER_CONTEXT="none"
	if is_truthy "${REMOTE_CONTAINERS-}" || is_truthy "${DEVCONTAINER-}" || is_truthy "${CODESPACES-}" ||
		{ [ -f /.dockerenv ] && [ -d /workspace/.devcontainer ]; }; then
		PLATFORM="devcontainer"
		PLATFORM_SUPPORTED=1
		CONTAINER_CONTEXT="devcontainer"
	elif [ "$OS_NAME" = "Linux" ]; then
		wsl=0
		if [ -n "${WSL_DISTRO_NAME-}" ] || [ -n "${WSL_INTEROP-}" ]; then
			wsl=1
		fi
		case "$KERNEL" in
		*[Mm]icrosoft* | *WSL*) wsl=1 ;;
		esac
		if [ "$wsl" -eq 1 ]; then
			case "$KERNEL" in
			*WSL2* | *microsoft-standard*) PLATFORM="wsl2" ;;
			*[Mm]icrosoft*) PLATFORM="wsl1" ;;
			*) PLATFORM="wsl2" ;;
			esac
			if [ "$PLATFORM" = "wsl2" ]; then
				PLATFORM_SUPPORTED=1
			else
				PLATFORM_SUPPORTED=0
			fi
		else
			PLATFORM="linux"
			PLATFORM_SUPPORTED=1
		fi
	elif [ "$OS_NAME" = "macOS" ]; then
		PLATFORM="macos"
		PLATFORM_SUPPORTED=1
	elif [ "$OS_NAME" = "Windows" ]; then
		PLATFORM="windows"
		PLATFORM_SUPPORTED=0
	else
		PLATFORM="unsupported"
		PLATFORM_SUPPORTED=0
	fi
	if [ "$CONTAINER_CONTEXT" = "none" ]; then
		if [ -f /.dockerenv ]; then
			CONTAINER_CONTEXT="docker"
		elif [ -f /run/.containerenv ]; then
			CONTAINER_CONTEXT="container"
		elif [ -n "${container-}" ] && is_truthy "${container-}"; then
			CONTAINER_CONTEXT="${container-}"
		fi
	fi
}

detect_package_manager() {
	PKG_MANAGER=""
	local c
	if [ "$OS_NAME" = "macOS" ]; then
		for c in brew port nix; do
			if have_cmd "$c"; then
				PKG_MANAGER="$c"
				return 0
			fi
		done
	else
		for c in apt-get dnf yum pacman zypper apk brew nix; do
			if have_cmd "$c"; then
				PKG_MANAGER="$c"
				return 0
			fi
		done
	fi
}

detect_tools() {
	GIT_PRESENT=0
	GIT_PATH=""
	GIT_VERSION=""
	if have_cmd git; then
		GIT_PRESENT=1
		GIT_PATH="$(command -v git)"
		GIT_VERSION="$(first_line git --version)"
	fi

	NODE_PRESENT=0
	NODE_PATH=""
	NODE_VERSION=""
	if have_cmd node; then
		NODE_PRESENT=1
		NODE_PATH="$(command -v node)"
		NODE_VERSION="$(first_line node --version)"
	fi

	NPM_PRESENT=0
	NPM_PATH=""
	NPM_VERSION=""
	if have_cmd npm; then
		NPM_PRESENT=1
		NPM_PATH="$(command -v npm)"
		NPM_VERSION="$(first_line npm --version)"
	fi

	PI_PRESENT=0
	PI_PATH=""
	PI_VERSION=""
	PI_OFF_PATH=""
	if have_cmd pi; then
		PI_PRESENT=1
		PI_PATH="$(command -v pi)"
		PI_VERSION="$(first_line pi --version)"
	else
		local candidate
		for candidate in "$HOME/.local/bin/pi" "$HOME/.pi/bin/pi" "$HOME/bin/pi"; do
			if [ -x "$candidate" ]; then
				PI_OFF_PATH="$candidate"
				break
			fi
		done
	fi

	GH_PRESENT=0
	GH_PATH=""
	GH_VERSION=""
	GH_AUTH_OK=0
	GH_AUTH_NOTE=""
	if have_cmd gh; then
		GH_PRESENT=1
		GH_PATH="$(command -v gh)"
		GH_VERSION="$(first_line gh --version)"
		local gh_config gh_hosts
		gh_config="${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}"
		gh_hosts="$gh_config/hosts.yml"
		if [ -n "${GH_TOKEN-}" ] || [ -n "${GITHUB_TOKEN-}" ]; then
			GH_AUTH_OK=1
			GH_AUTH_NOTE="token environment variable set (value not read; unverified; run gh auth status to verify)"
		elif [ -f "$gh_hosts" ]; then
			GH_AUTH_OK=1
			GH_AUTH_NOTE="hosts.yml present (unverified; run gh auth status to verify)"
		else
			GH_AUTH_OK=0
			GH_AUTH_NOTE="not configured; run gh auth login"
		fi
	else
		GH_AUTH_NOTE="not installed"
	fi

	DOCKER_PRESENT=0
	DOCKER_PATH=""
	DOCKER_VERSION=""
	if have_cmd docker; then
		DOCKER_PRESENT=1
		DOCKER_PATH="$(command -v docker)"
		DOCKER_VERSION="$(first_line docker --version)"
	fi

	TMUX_PRESENT=0
	TMUX_PATH=""
	TMUX_VERSION=""
	if have_cmd tmux; then
		TMUX_PRESENT=1
		TMUX_PATH="$(command -v tmux)"
		TMUX_VERSION="$(first_line tmux -V)"
	fi

	NODE_OK=0
	if [ "$NODE_PRESENT" -eq 1 ]; then
		local v major minor rest
		v="${NODE_VERSION#v}"
		major="${v%%.*}"
		rest="${v#*.}"
		minor="${rest%%.*}"
		case "$major$minor" in
		*[!0-9]* | "")
			NODE_OK=0
			;;
		*)
			if [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]; }; then
				NODE_OK=1
			fi
			;;
		esac
	fi

	local uid
	uid="$(id -u 2>/dev/null || printf '%s' "${EUID:-0}")"
	if [ "$uid" != "0" ]; then
		NON_ROOT=1
	else
		NON_ROOT=0
	fi

	BREW_ELIGIBLE=0
	if [ "$NON_ROOT" -eq 1 ] && have_cmd brew && [ "$PLATFORM_SUPPORTED" -eq 1 ]; then
		BREW_ELIGIBLE=1
	fi
}

detect_worktree() {
	IS_WORKTREE=0
	GIT_MAIN=""
	[ -e "$REPO_ROOT/.git" ] || return 0
	have_cmd git || return 0
	local common main_dir main_canon
	common="$(git -C "$REPO_ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
	[ -n "$common" ] || return 0
	case "$common" in
	/*) ;;
	*) common="$REPO_ROOT/$common" ;;
	esac
	main_dir="$(dirname "$common")"
	main_canon="$(canonical_path "$main_dir")"
	if [ -n "$main_canon" ] && [ "$main_canon" != "$REPO_ROOT" ]; then
		IS_WORKTREE=1
		GIT_MAIN="$main_canon"
	fi
}

detect_config() {
	ACTIVE_SETTINGS="$AGENT_DIR/settings.json"
	PROJECT_SETTINGS="$REPO_ROOT/.pi/settings.json"

	SETTINGS_PRESENT=0
	SETTINGS_VALID="missing"
	if [ -f "$ACTIVE_SETTINGS" ]; then
		SETTINGS_PRESENT=1
		local rc
		if json_valid "$ACTIVE_SETTINGS"; then rc=0; else rc=$?; fi
		if [ "$rc" -eq 0 ]; then
			SETTINGS_VALID="valid"
		elif [ "$rc" -eq 2 ]; then
			SETTINGS_VALID="unknown"
		else
			SETTINGS_VALID="invalid"
		fi
	fi

	PROJECT_SETTINGS_PRESENT=0
	PROJECT_SETTINGS_VALID="missing"
	if [ -f "$PROJECT_SETTINGS" ]; then
		PROJECT_SETTINGS_PRESENT=1
		local prc
		if json_valid "$PROJECT_SETTINGS"; then prc=0; else prc=$?; fi
		if [ "$prc" -eq 0 ]; then
			PROJECT_SETTINGS_VALID="valid"
		elif [ "$prc" -eq 2 ]; then
			PROJECT_SETTINGS_VALID="unknown"
		else
			PROJECT_SETTINGS_VALID="invalid"
		fi
	fi

	AGENT_DIR_EXISTS=0
	AGENT_DIR_WRITABLE=0
	if [ -d "$AGENT_DIR" ]; then
		AGENT_DIR_EXISTS=1
		if [ -w "$AGENT_DIR" ]; then AGENT_DIR_WRITABLE=1; fi
	elif path_writable "$AGENT_DIR"; then
		AGENT_DIR_WRITABLE=1
	fi

	AUTH_PRESENT=0
	AUTH_MODE=""
	AUTH_INSECURE=0
	AUTH_VALID="missing"
	if [ -f "$AGENT_DIR/auth.json" ]; then
		AUTH_PRESENT=1
		AUTH_MODE="$(file_mode "$AGENT_DIR/auth.json")"
		case "$AUTH_MODE" in
		[0-7]00) AUTH_INSECURE=0 ;;
		*) AUTH_INSECURE=1 ;;
		esac
		local arc
		if json_valid "$AGENT_DIR/auth.json"; then arc=0; else arc=$?; fi
		if [ "$arc" -eq 0 ]; then AUTH_VALID="valid"; elif [ "$arc" -eq 2 ]; then AUTH_VALID="unknown"; else AUTH_VALID="invalid"; fi
	fi

	MODELS_PRESENT=0
	if [ -f "$AGENT_DIR/models.json" ] || [ -f "$AGENT_DIR/models-store.json" ]; then
		MODELS_PRESENT=1
	fi

	DEFAULT_PROVIDER=""
	DEFAULT_MODEL=""
	if [ "$SETTINGS_VALID" = "valid" ]; then
		DEFAULT_PROVIDER="$(first_line json_field "$ACTIVE_SETTINGS" defaultProvider)"
		DEFAULT_MODEL="$(first_line json_field "$ACTIVE_SETTINGS" defaultModel)"
		if [ "$DEFAULT_PROVIDER" = "null" ]; then DEFAULT_PROVIDER=""; fi
		if [ "$DEFAULT_MODEL" = "null" ]; then DEFAULT_MODEL=""; fi
	fi

	AUTH_ENV_SET=""
	local name val
	for name in ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY MISTRAL_API_KEY GROQ_API_KEY XAI_API_KEY DEEPSEEK_API_KEY FIREWORKS_API_KEY TOGETHER_API_KEY; do
		eval "val=\${$name-}"
		if [ -n "$val" ]; then
			AUTH_ENV_SET="${AUTH_ENV_SET:+$AUTH_ENV_SET, }$name"
		fi
	done

	AUTH_READY=0
	if [ "$AUTH_PRESENT" -eq 1 ] && [ -s "$AGENT_DIR/auth.json" ]; then
		if [ "$AUTH_VALID" = "valid" ] && json_nonempty_object "$AGENT_DIR/auth.json"; then
			AUTH_READY=1
		elif [ "$AUTH_VALID" = "unknown" ]; then
			AUTH_READY=1
		fi
	fi
	if [ -n "$AUTH_ENV_SET" ]; then AUTH_READY=1; fi

	TRUST_PRESENT=0
	TRUST_VALID="missing"
	REPO_TRUSTED=0
	if [ -f "$AGENT_DIR/trust.json" ]; then
		TRUST_PRESENT=1
		local trc
		if json_valid "$AGENT_DIR/trust.json"; then trc=0; else trc=$?; fi
		if [ "$trc" -eq 0 ]; then
			TRUST_VALID="valid"
			local key key_canon
			while IFS= read -r key; do
				[ -n "$key" ] || continue
				key="$(expand_home "$key")"
				key_canon="$(canonical_path "$key")"
				while [ "${key_canon%/}" != "$key_canon" ] && [ "$key_canon" != "/" ]; do
					key_canon="${key_canon%/}"
				done
				if [ "$key_canon" = "/" ]; then
					REPO_TRUSTED=1
					break
				fi
				case "$REPO_ROOT" in
				"$key_canon" | "$key_canon"/*)
					REPO_TRUSTED=1
					break
					;;
				esac
			done < <(trust_keys "$AGENT_DIR/trust.json")
		elif [ "$trc" -eq 2 ]; then
			TRUST_VALID="unknown"
			if have_cmd grep && grep -qF "$REPO_ROOT" "$AGENT_DIR/trust.json" 2>/dev/null; then REPO_TRUSTED=1; fi
		else
			TRUST_VALID="invalid"
		fi
	fi

	MARKER_PATH="$AGENT_DIR/onboarding.json"
	MARKER_PRESENT=0
	MARKER_VALID="missing"
	MARKER_STATUS=""
	MARKER_LAST=""
	MARKER_SCHEMA=""
	if [ -e "$MARKER_PATH" ] || [ -L "$MARKER_PATH" ]; then
		MARKER_PRESENT=1
		if [ -L "$MARKER_PATH" ] || [ ! -f "$MARKER_PATH" ]; then
			MARKER_VALID="invalid"
		else
			local mrc
			if json_valid "$MARKER_PATH"; then mrc=0; else mrc=$?; fi
			if [ "$mrc" -eq 0 ]; then
				MARKER_VALID="valid"
				MARKER_SCHEMA="$(first_line json_field "$MARKER_PATH" schemaVersion)"
				MARKER_STATUS="$(first_line json_field "$MARKER_PATH" status)"
				MARKER_LAST="$(first_line json_field "$MARKER_PATH" lastCompletedStep)"
				if [ "$MARKER_SCHEMA" = "null" ]; then MARKER_SCHEMA=""; fi
				if [ "$MARKER_STATUS" = "null" ]; then MARKER_STATUS=""; fi
				if [ "$MARKER_LAST" = "null" ]; then MARKER_LAST=""; fi
			elif [ "$mrc" -eq 2 ]; then
				MARKER_VALID="unknown"
			else
				MARKER_VALID="invalid"
			fi
		fi
	fi
}

add_conflict() {
	CONFLICTS[${#CONFLICTS[@]}]="$1"
}

package_name_at() {
	local dir="$1" file="$1/package.json"
	[ -f "$file" ] || return 0
	case "$JSON_PARSER" in
	jq) jq -r '.name // empty' "$file" 2>/dev/null | sed -n '1p' || true ;;
	node) node -e 'const fs=require("fs");try{const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(typeof d.name==="string")console.log(d.name)}catch(e){}' "$file" 2>/dev/null | sed -n '1p' || true ;;
	python3) python3 -c 'import json,sys
try:
 d=json.load(open(sys.argv[1],encoding="utf-8"))
 if isinstance(d,dict) and isinstance(d.get("name"),str): print(d["name"])
except Exception: pass' "$file" 2>/dev/null | sed -n '1p' || true ;;
	*) sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$file" | sed -n '1p' || true ;;
	esac
}

classify_source() {
	local label="$1" settings_dir="$2" source="$3"
	[ -n "$source" ] || return 0
	local safe_source resolved canon name
	safe_source="$(sanitize_source "$source")"
	case "$source" in
	git:* | http://* | https://* | npm:*)
		case "$source" in
		*"$HARNESS_NAME"*)
			add_conflict "$label package source is a remote copy ($safe_source); this checkout requires a local-path install and a remote copy duplicates the checkout. Remove it with: pi remove '$safe_source'"
			;;
		esac
		;;
	*)
		resolved="$(resolve_local_source "$settings_dir" "$source")"
		canon="$(canonical_path "$resolved")"
		if [ "$canon" = "$REPO_ROOT" ]; then
			if [ "$label" = "user" ]; then
				ACTIVE_EXACT_COUNT=$((ACTIVE_EXACT_COUNT + 1))
			else
				PROJECT_EXACT_COUNT=$((PROJECT_EXACT_COUNT + 1))
			fi
		else
			name=""
			if [ -d "$canon" ] && [ -f "$canon/package.json" ]; then
				name="$(package_name_at "$canon")"
			fi
			if [ "$name" = "$HARNESS_NAME" ]; then
				add_conflict "$label package source points at another checkout of $HARNESS_NAME ($safe_source). Remove it before installing from $REPO_ROOT (pi remove '$safe_source')"
			else
				case "$canon" in
				*"$HARNESS_NAME"*)
					add_conflict "$label package source may be another copy of $HARNESS_NAME ($safe_source); resolve it manually before installing"
					;;
				esac
			fi
		fi
		;;
	esac
}

skill_collision_count() {
	local count=0 entry target canon marker
	[ -d "$HOME/.agents/skills" ] || {
		printf '0\n'
		return 0
	}
	for entry in "$HOME/.agents/skills"/*; do
		[ -L "$entry" ] || [ -d "$entry" ] || continue
		if [ -L "$entry" ]; then
			target="$(readlink "$entry" 2>/dev/null || true)"
			[ -n "$target" ] || continue
			case "$target" in
			/*) ;;
			*) target="$(dirname "$entry")/$target" ;;
			esac
			canon="$(canonical_path "$target")"
			case "$canon" in
			"$REPO_ROOT"/skills/*)
				count=$((count + 1))
				;;
			esac
		elif [ -f "$entry/.agent-skills-install" ]; then
			marker="$(cat "$entry/.agent-skills-install" 2>/dev/null || true)"
			if [ "$(canonical_path "$marker")" = "$REPO_ROOT" ]; then
				count=$((count + 1))
			fi
		fi
	done
	printf '%s\n' "$count"
}

detect_harness() {
	CONFLICTS=()
	ACTIVE_EXACT_COUNT=0
	PROJECT_EXACT_COUNT=0

	if [ "$SETTINGS_VALID" = "invalid" ]; then
		add_conflict "active settings.json is not valid JSON ($ACTIVE_SETTINGS); repair it before installing"
	fi
	if [ "$PROJECT_SETTINGS_VALID" = "invalid" ]; then
		add_conflict "project settings.json is not valid JSON ($PROJECT_SETTINGS); repair it before installing"
	fi
	if [ "$TRUST_VALID" = "invalid" ]; then
		add_conflict "trust.json is not valid JSON ($AGENT_DIR/trust.json); repair it before running Pi"
	fi

	if [ "$SETTINGS_VALID" = "valid" ]; then
		local src
		while IFS= read -r src; do
			[ -n "$src" ] || continue
			classify_source "user" "$AGENT_DIR" "$src"
		done < <(settings_packages "$ACTIVE_SETTINGS")
	elif [ "$SETTINGS_VALID" = "unknown" ]; then
		if grep -qF "$REPO_ROOT" "$ACTIVE_SETTINGS" 2>/dev/null; then
			ACTIVE_EXACT_COUNT=1
		elif grep -qF "$HARNESS_NAME" "$ACTIVE_SETTINGS" 2>/dev/null; then
			if grep -qE '(git:|https?://|npm:)' "$ACTIVE_SETTINGS" 2>/dev/null; then
				add_conflict "active package source is a remote copy of $HARNESS_NAME; remove it before installing from $REPO_ROOT"
			else
				add_conflict "active package source may be another copy of $HARNESS_NAME; resolve it manually before installing"
			fi
		fi
	fi

	if [ "$PROJECT_SETTINGS_VALID" = "valid" ]; then
		local psrc
		while IFS= read -r psrc; do
			[ -n "$psrc" ] || continue
			classify_source "project" "$(dirname "$PROJECT_SETTINGS")" "$psrc"
		done < <(settings_packages "$PROJECT_SETTINGS")
	elif [ "$PROJECT_SETTINGS_VALID" = "unknown" ]; then
		if grep -qF "$REPO_ROOT" "$PROJECT_SETTINGS" 2>/dev/null; then
			PROJECT_EXACT_COUNT=1
		elif grep -qF "$HARNESS_NAME" "$PROJECT_SETTINGS" 2>/dev/null; then
			if grep -qE '(git:|https?://|npm:)' "$PROJECT_SETTINGS" 2>/dev/null; then
				add_conflict "project package source is a remote copy of $HARNESS_NAME; remove it before installing from $REPO_ROOT"
			else
				add_conflict "project package source may be another copy of $HARNESS_NAME; resolve it manually before installing"
			fi
		fi
	fi

	if [ "$ACTIVE_EXACT_COUNT" -gt 1 ]; then
		add_conflict "active agent settings lists this checkout $ACTIVE_EXACT_COUNT times; remove duplicate package entries"
	fi
	if [ "$PROJECT_EXACT_COUNT" -gt 1 ]; then
		add_conflict "project .pi/settings.json lists this checkout $PROJECT_EXACT_COUNT times; remove duplicate package entries"
	fi
	if [ "$ACTIVE_EXACT_COUNT" -gt 0 ] && [ "$PROJECT_EXACT_COUNT" -gt 0 ]; then
		add_conflict "this harness is installed both user-level and project-locally; Pi can load both copies and report duplicate tools. Keep exactly one (prefer the user-level local-path install)"
	fi

	SKILL_COLLISION_COUNT="$(skill_collision_count)"
	if [ "$SKILL_COLLISION_COUNT" -gt 0 ]; then
		add_conflict "$SKILL_COLLISION_COUNT skill entr$([ "$SKILL_COLLISION_COUNT" -eq 1 ] && printf 'y' || printf 'ies') in $HOME/.agents/skills point at this checkout; remove them with: bash '$REPO_ROOT/scripts/install.sh' --uninstall (use --instructions-only for AGENTS.md instead)"
	fi

	if [ "$IS_WORKTREE" -eq 1 ]; then
		add_conflict "linked git worktree detected (main checkout: $GIT_MAIN); do not install this package from a worktree. Use '$GIT_MAIN/bin/pi-agent-dir --shell' (or run bootstrap from the main checkout) so the worktree keeps a package-free agent dir"
	fi

	if [ "$PLATFORM" = "devcontainer" ]; then
		if [ "$ACTIVE_EXACT_COUNT" -gt 0 ] || [ "$PROJECT_EXACT_COUNT" -gt 0 ]; then
			add_conflict "this devcontainer should load the harness from /workspace checkout resources without a package declaration; remove the package entry to preserve the package-free agent dir"
		fi
	fi

	if [ "${#CONFLICTS[@]}" -gt 0 ]; then
		HARNESS_STATE="conflict"
	elif [ "$PLATFORM" = "devcontainer" ]; then
		HARNESS_STATE="checkout"
	elif [ "$ACTIVE_EXACT_COUNT" -eq 1 ]; then
		HARNESS_STATE="installed"
	elif [ "$PROJECT_EXACT_COUNT" -eq 1 ]; then
		HARNESS_STATE="installed-project"
	else
		HARNESS_STATE="not-installed"
	fi

	HARNESS_ACTIVE=0
	case "$HARNESS_STATE" in
	installed | installed-project | checkout) HARNESS_ACTIVE=1 ;;
	esac
	FRESH_CANDIDATE=0
	if [ "$HARNESS_STATE" = "not-installed" ] && [ "$MARKER_PRESENT" -eq 0 ]; then
		FRESH_CANDIDATE=1
	fi
}

detect_pi_install_method() {
	PI_INSTALL_METHOD=""
	PI_INSTALL_COMMAND=""
	PI_INSTALL_NOTE=""
	[ "$PI_PRESENT" -eq 0 ] || return 0
	[ "$PLATFORM_SUPPORTED" -eq 1 ] || return 0
	if [ -n "$PI_OFF_PATH" ]; then
		PI_INSTALL_NOTE="Pi exists at $PI_OFF_PATH but is not on PATH"
		return 0
	fi

	if [ "$NPM_PRESENT" -eq 1 ] && [ "$NODE_OK" -eq 1 ]; then
		local prefix
		prefix="$(first_line npm prefix -g)"
		if [ -n "$prefix" ] && path_writable "$prefix"; then
			PI_INSTALL_METHOD="npm"
			PI_INSTALL_COMMAND="npm install -g --ignore-scripts @earendil-works/pi-coding-agent"
			PI_INSTALL_NOTE="npm global prefix is writable ($prefix)"
			return 0
		fi
	fi
	PI_INSTALL_NOTE="no safe non-privileged install method detected"
}

# ---------------------------------------------------------------------------
# Manual guidance
# ---------------------------------------------------------------------------

manual_hint() {
	local tool="$1"
	case "$tool" in
	git)
		case "$PKG_MANAGER" in
		apt-get) printf '%s\n' "sudo apt-get update && sudo apt-get install -y git" ;;
		dnf) printf '%s\n' "sudo dnf install -y git" ;;
		yum) printf '%s\n' "sudo yum install -y git" ;;
		pacman) printf '%s\n' "sudo pacman -S git" ;;
		zypper) printf '%s\n' "sudo zypper install git" ;;
		apk) printf '%s\n' "sudo apk add git" ;;
		brew) printf '%s\n' "brew install git" ;;
		nix) printf '%s\n' "nix profile add nixpkgs#git" ;;
		*) printf '%s\n' "Install Git with your OS package manager or from https://git-scm.com/downloads" ;;
		esac
		;;
	node)
		case "$PKG_MANAGER" in
		brew) printf '%s\n' "brew install node (Node.js >= 22.19.0)" ;;
		apt-get) printf '%s\n' "Install Node.js >= 22.19.0 (https://nodejs.org/en/download, nvm, or fnm); distro nodejs/npm packages may be older: sudo apt-get install -y nodejs npm" ;;
		dnf | yum) printf '%s\n' "Install Node.js >= 22.19.0 (https://nodejs.org/en/download, nvm, or fnm); verify with: node --version" ;;
		pacman) printf '%s\n' "sudo pacman -S nodejs npm (verify Node.js >= 22.19.0)" ;;
		zypper) printf '%s\n' "sudo zypper install nodejs npm (verify Node.js >= 22.19.0)" ;;
		apk) printf '%s\n' "sudo apk add nodejs npm (verify Node.js >= 22.19.0)" ;;
		nix) printf '%s\n' "nix profile add nixpkgs#nodejs" ;;
		*) printf '%s\n' "Install Node.js >= 22.19.0 from https://nodejs.org/en/download (or with nvm/fnm), then verify: node --version" ;;
		esac
		;;
	npm)
		printf '%s\n' "Install npm together with Node.js >= 22.19.0"
		;;
	pi)
		printf '%s\n' "Install the Pi coding agent from https://pi.dev (with Node.js >= 22.19: npm install -g --ignore-scripts @earendil-works/pi-coding-agent)"
		;;
	gh)
		case "$PKG_MANAGER" in
		apt-get) printf '%s\n' "sudo apt-get update && sudo apt-get install -y gh  (see https://github.com/cli/cli#installation if unavailable)" ;;
		dnf) printf '%s\n' "sudo dnf install -y gh" ;;
		yum) printf '%s\n' "sudo yum install -y gh  (see https://github.com/cli/cli#installation)" ;;
		pacman) printf '%s\n' "sudo pacman -S github-cli" ;;
		zypper) printf '%s\n' "sudo zypper install gh" ;;
		apk) printf '%s\n' "sudo apk add github-cli" ;;
		brew) printf '%s\n' "brew install gh" ;;
		nix) printf '%s\n' "nix profile add nixpkgs#gh" ;;
		*) printf '%s\n' "Install GitHub CLI: https://github.com/cli/cli#installation, then run gh auth login" ;;
		esac
		;;
	docker)
		case "$PLATFORM" in
		macos) printf '%s\n' "Install Docker Desktop or Colima (https://docs.docker.com/get-docker/)" ;;
		wsl2) printf '%s\n' "Install Docker Desktop on Windows and enable WSL integration, or install Docker Engine inside the distribution (https://docs.docker.com/engine/install/)" ;;
		*) printf '%s\n' "Install Docker Engine/Desktop for your OS (https://docs.docker.com/get-docker/); privileged setup is left to you" ;;
		esac
		;;
	tmux)
		case "$PKG_MANAGER" in
		apt-get) printf '%s\n' "sudo apt-get update && sudo apt-get install -y tmux" ;;
		dnf) printf '%s\n' "sudo dnf install -y tmux" ;;
		yum) printf '%s\n' "sudo yum install -y tmux" ;;
		pacman) printf '%s\n' "sudo pacman -S tmux" ;;
		zypper) printf '%s\n' "sudo zypper install tmux" ;;
		apk) printf '%s\n' "sudo apk add tmux" ;;
		brew) printf '%s\n' "brew install tmux" ;;
		nix) printf '%s\n' "nix profile add nixpkgs#tmux" ;;
		*) printf '%s\n' "Install tmux with your OS package manager or from https://github.com/tmux/tmux" ;;
		esac
		;;
	esac
}

# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------

action_state_for() {
	local id="$1"
	case "$id" in
	pi)
		if [ "$PI_PRESENT" -eq 1 ]; then printf 'already\n'; return 0; fi
		if [ "$PLATFORM_SUPPORTED" -eq 0 ]; then printf 'blocked\n'; return 0; fi
		detect_pi_install_method
		if [ -n "$PI_INSTALL_METHOD" ]; then printf 'supported\n'; else printf 'unsupported\n'; fi
		;;
	harness)
		case "$HARNESS_STATE" in
		installed | installed-project | checkout) printf 'already\n' ;;
		conflict) printf 'blocked\n' ;;
		*)
			if [ "$PLATFORM_SUPPORTED" -eq 0 ]; then printf 'blocked\n'; return 0; fi
			if [ "$PI_PRESENT" -eq 0 ]; then printf 'needs-pi\n'; return 0; fi
			printf 'supported\n'
			;;
		esac
		;;
	git)
		if [ "$GIT_PRESENT" -eq 1 ]; then printf 'already\n'; elif [ "$BREW_ELIGIBLE" -eq 1 ]; then printf 'supported\n'; else printf 'manual\n'; fi
		;;
	node)
		if [ "$NODE_PRESENT" -eq 1 ]; then
			if [ "$NODE_OK" -eq 1 ]; then printf 'already\n'; else printf 'manual\n'; fi
		elif [ "$BREW_ELIGIBLE" -eq 1 ]; then printf 'supported\n'
		else printf 'manual\n'
		fi
		;;
	gh)
		if [ "$GH_PRESENT" -eq 1 ]; then printf 'already\n'; elif [ "$BREW_ELIGIBLE" -eq 1 ]; then printf 'supported\n'; else printf 'manual\n'; fi
		;;
	tmux)
		if [ "$TMUX_PRESENT" -eq 1 ]; then printf 'already\n'; elif [ "$BREW_ELIGIBLE" -eq 1 ]; then printf 'supported\n'; else printf 'manual\n'; fi
		;;
	docker)
		if [ "$DOCKER_PRESENT" -eq 1 ]; then printf 'already\n'; else printf 'manual\n'; fi
		;;
	esac
}

action_command_for() {
	case "$1" in
	pi)
		if [ -n "$PI_INSTALL_COMMAND" ]; then printf '%s\n' "$PI_INSTALL_COMMAND"; else printf '%s\n' "manual: $(manual_hint pi)"; fi
		;;
	harness)
		printf 'PI_CODING_AGENT_DIR=%s pi install %s\n' "$AGENT_DIR" "$REPO_ROOT"
		;;
	git | node | gh | tmux)
		printf 'brew install %s\n' "$1"
		;;
	docker) printf '%s\n' "manual: $(manual_hint docker)" ;;
	esac
}

record_result() {
	ACTION_RESULTS[${#ACTION_RESULTS[@]}]="$1|$2|$3"
}

ensure_pi_on_path_after_install() {
	local prefix dir candidate_original
	candidate_original="$PATH"
	if ! have_cmd pi; then
		local candidates="$HOME/.local/bin $HOME/.pi/bin"
		if [ "$NPM_PRESENT" -eq 1 ]; then
			prefix="$(first_line npm prefix -g)"
			if [ -n "$prefix" ]; then candidates="$candidates $prefix/bin"; fi
		fi
		for dir in $candidates; do
			if [ -x "$dir/pi" ]; then
				PATH="$dir:$PATH"
				export PATH
				break
			fi
		done
	fi
	hash -r 2>/dev/null || true
	if have_cmd pi; then
		local pi_dir
		pi_dir="$(dirname "$(command -v pi)")"
		case ":$ORIGINAL_PATH:" in
		*":$pi_dir:"*) ;;
		*)
			PATH_WARNING="pi was installed in $pi_dir, which is not on your original PATH; add it to your shell configuration (for example: export PATH=\"$pi_dir:\$PATH\")"
			;;
		esac
	fi
}

run_pi_install() {
	local method command
	detect_all
	if [ "$PI_PRESENT" -eq 1 ]; then
		record_result "pi" "already" "Pi is already installed"
		say_action "Pi: already installed ($PI_PATH)"
		return 0
	fi
	detect_pi_install_method
	method="$PI_INSTALL_METHOD"
	command="$PI_INSTALL_COMMAND"
	if [ -z "$method" ]; then
		record_result "pi" "failed" "no supported safe Pi install method; manual: $(manual_hint pi)"
		say_action "Pi: cannot install automatically — $(manual_hint pi)"
		EXIT_CODE=1
		return 1
	fi

	say_action "Installing Pi: $command"
	if [ "$method" != "npm" ]; then
		record_result "pi" "failed" "no supported safe Pi install method; manual: $(manual_hint pi)"
		say_action "Pi: cannot install automatically — $(manual_hint pi)"
		EXIT_CODE=1
		return 1
	fi
	local ok=0
	if run_action_command npm install -g --ignore-scripts @earendil-works/pi-coding-agent; then ok=1; else ok=0; fi
	ensure_pi_on_path_after_install
	detect_all
	if [ "$ok" -eq 1 ] && [ "$PI_PRESENT" -eq 1 ] && pi --version >/dev/null 2>&1; then
		record_result "pi" "installed" "installed $PI_INSTALL_COMMAND"
		say_action "Pi: installed ($PI_PATH, verified with pi --version)"
		return 0
	fi
	record_result "pi" "failed" "Pi installation did not verify; manual: $(manual_hint pi)"
	say_action "Pi: installation failed verification — $(manual_hint pi)"
	EXIT_CODE=1
	return 1
}

run_brew_install() {
	local tool="$1"
	detect_all
	case "$tool" in
	git) [ "$GIT_PRESENT" -eq 0 ] || {
		record_result "$tool" "already" "$tool is already installed"
		say_action "$tool: already installed"
		return 0
	} ;;
	node) [ "$NODE_PRESENT" -eq 0 ] || {
		record_result "$tool" "already" "node is already installed"
		say_action "node: already installed"
		return 0
	} ;;
	gh) [ "$GH_PRESENT" -eq 0 ] || {
		record_result "$tool" "already" "gh is already installed"
		say_action "gh: already installed"
		return 0
	} ;;
	tmux) [ "$TMUX_PRESENT" -eq 0 ] || {
		record_result "$tool" "already" "tmux is already installed"
		say_action "tmux: already installed"
		return 0
	} ;;
	esac
	if [ "$BREW_ELIGIBLE" -ne 1 ]; then
		record_result "$tool" "failed" "unsupported automatically; manual: $(manual_hint "$tool")"
		say_action "$tool: cannot install automatically (no unprivileged method) — $(manual_hint "$tool")"
		EXIT_CODE=1
		return 1
	fi
	say_action "Installing $tool: brew install $tool"
	if run_action_command brew install "$tool"; then
		local brew_prefix
		brew_prefix="$(first_line brew --prefix 2>/dev/null || true)"
		if [ -n "$brew_prefix" ] && [ -d "$brew_prefix/bin" ]; then
			PATH="$brew_prefix/bin:$PATH"
			export PATH
		fi
		detect_all
		local present=0
		case "$tool" in
		git) if [ "$GIT_PRESENT" -eq 1 ]; then present=1; fi ;;
		node) if [ "$NODE_PRESENT" -eq 1 ]; then present=1; fi ;;
		gh) if [ "$GH_PRESENT" -eq 1 ]; then present=1; fi ;;
		tmux) if [ "$TMUX_PRESENT" -eq 1 ]; then present=1; fi ;;
		esac
		if [ "$present" -eq 1 ]; then
			record_result "$tool" "installed" "brew install $tool"
			say_action "$tool: installed via Homebrew"
			return 0
		fi
	fi
	record_result "$tool" "failed" "brew install $tool failed; manual: $(manual_hint "$tool")"
	say_action "$tool: Homebrew install failed — $(manual_hint "$tool")"
	EXIT_CODE=1
	return 1
}

create_marker_exclusively() {
	local marker="$MARKER_PATH" now tmp
	if [ -e "$marker" ] || [ -L "$marker" ]; then
		MARKER_PRESERVED=1
		return 0
	fi
	if [ ! -d "$AGENT_DIR" ]; then
		(umask 077; mkdir -p "$AGENT_DIR") || return 1
	fi
	now="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
	[ -n "$now" ] || return 1
	tmp="$AGENT_DIR/.onboarding.json.tmp.$$"
	(
		umask 077
		set -C
		printf '{"schemaVersion":1,"installedAt":"%s","status":"pending","lastCompletedStep":null}\n' "$now" >"$tmp"
	) || {
		rm -f "$tmp" 2>/dev/null || true
		return 1
	}
	chmod 600 "$tmp" 2>/dev/null || true
	if ln "$tmp" "$marker" 2>/dev/null; then
		rm -f "$tmp" 2>/dev/null || true
		chmod 600 "$marker" 2>/dev/null || true
		MARKER_CREATED=1
		return 0
	fi
	rm -f "$tmp" 2>/dev/null || true
	if [ -e "$marker" ] || [ -L "$marker" ]; then
		MARKER_PRESERVED=1
		return 0
	fi
	return 1
}

run_harness_install() {
	detect_all
	case "$HARNESS_STATE" in
	installed | installed-project | checkout)
		record_result "harness" "already" "harness is already available ($HARNESS_STATE)"
		say_action "Harness: already installed ($HARNESS_STATE)"
		return 0
		;;
	conflict)
		record_result "harness" "failed" "conflicts detected; resolve them before installing"
		say_action "Harness: not installed because conflicts were detected"
		EXIT_CODE=1
		return 1
		;;
	esac
	if [ "${#CONFLICTS[@]}" -gt 0 ]; then
		record_result "harness" "failed" "conflicts detected; resolve them before installing"
		say_action "Harness: not installed because conflicts were detected"
		EXIT_CODE=1
		return 1
	fi
	if [ "$PLATFORM_SUPPORTED" -ne 1 ]; then
		record_result "harness" "failed" "unsupported platform"
		say_action "Harness: unsupported platform ($PLATFORM); use Linux, macOS, WSL2, or the devcontainer"
		EXIT_CODE=1
		return 1
	fi
	if [ "$PI_PRESENT" -ne 1 ]; then
		record_result "harness" "failed" "Pi is required first; manual: $(manual_hint pi)"
		say_action "Harness: Pi is not installed — $(manual_hint pi)"
		EXIT_CODE=1
		return 1
	fi

	# Pre-install state must be genuinely not-installed for marker eligibility.
	local was_fresh=0
	if [ "$HARNESS_STATE" = "not-installed" ] && [ "$ACTIVE_EXACT_COUNT" -eq 0 ] && [ "$PROJECT_EXACT_COUNT" -eq 0 ]; then
		was_fresh=1
	fi

	say_action "Installing harness from local checkout: pi install \"$REPO_ROOT\""
	if ! run_action_command env PI_CODING_AGENT_DIR="$AGENT_DIR" pi install "$REPO_ROOT"; then
		record_result "harness" "failed" "pi install exited non-zero"
		say_action "Harness: pi install failed; nothing was marked fresh"
		EXIT_CODE=1
		return 1
	fi

	detect_all
	local verified=0
	if [ "$SETTINGS_VALID" = "valid" ] && [ "$ACTIVE_EXACT_COUNT" -eq 1 ] && [ "$HARNESS_STATE" = "installed" ] && [ "${#CONFLICTS[@]}" -eq 0 ]; then
		verified=1
	fi
	if [ "$verified" -ne 1 ]; then
		if [ "${#CONFLICTS[@]}" -gt 0 ]; then
			record_result "harness" "failed" "pi install (or concurrent changes) left conflicts: ${CONFLICTS[0]}"
			say_action "Harness: installation left conflicts (${CONFLICTS[0]}); onboarding marker not created"
		else
			record_result "harness" "failed" "pi install exited 0 but $ACTIVE_SETTINGS does not declare $REPO_ROOT exactly once"
			say_action "Harness: installation could not be verified in $ACTIVE_SETTINGS; onboarding marker not created"
		fi
		EXIT_CODE=1
		return 1
	fi

	record_result "harness" "installed" "verified local declaration in $ACTIVE_SETTINGS"
	say_action "Harness: installed and verified in $ACTIVE_SETTINGS"
	say_action "Next: start Pi from $REPO_ROOT with: pi"
	if [ "$AUTH_READY" -ne 1 ]; then
		say_action "Then authenticate in Pi with /login or configure a provider environment variable"
	fi

	if [ "$was_fresh" -eq 1 ]; then
		FRESH_INSTALL_CONFIRMED=1
		if create_marker_exclusively; then
			if [ "$MARKER_CREATED" -eq 1 ]; then
				say_action "Onboarding marker: created $MARKER_PATH (mode 0600)"
			elif [ "$MARKER_PRESERVED" -eq 1 ]; then
				say_action "Onboarding marker: existing $MARKER_PATH preserved"
			fi
		else
			record_result "marker" "failed" "could not create $MARKER_PATH exclusively; run /onboarding manually in Pi"
			say_action "Onboarding marker: could not create $MARKER_PATH; no invitation was issued — run /onboarding manually in Pi"
			EXIT_CODE=1
			return 1
		fi
	else
		say_action "Onboarding marker: not created (an existing installation was already present)"
	fi
	return 0
}

run_requested_action() {
	local id="$1" state
	detect_all
	state="$(action_state_for "$id")"
	case "$id" in
	pi)
		if [ "$state" = "already" ]; then
			record_result "pi" "already" "Pi is already installed"
			say_action "Pi: already installed ($PI_PATH)"
		else
			run_pi_install
		fi
		;;
	harness)
		run_harness_install
		;;
	git | node | gh | tmux)
		if [ "$state" = "already" ]; then
			record_result "$id" "already" "$id is already installed"
			say_action "$id: already installed"
		elif [ "$state" = "supported" ]; then
			run_brew_install "$id"
		else
			record_result "$id" "failed" "unsupported automatically; manual: $(manual_hint "$id")"
			say_action "$id: cannot install automatically — $(manual_hint "$id")"
			EXIT_CODE=1
		fi
		;;
	esac
}

run_explicit_actions() {
	local id
	for id in git node pi harness gh tmux; do
		action_requested "$id" || continue
		if ! run_requested_action "$id"; then
			return 1
		fi
	done
}

offer_action() {
	local id="$1" label="$2" command="$3" reply
	if [ "$NO_PROMPT" -eq 1 ]; then return 1; fi
	printf '\nInstall %s?\n  Command: %s\nProceed? [y/N] ' "$label" "$command"
	if ! IFS= read -r reply; then
		printf '\n'
		record_result "$id" "declined" "no interactive input"
		return 1
	fi
	case "$reply" in
	y | Y | yes | YES | Yes)
		return 0
		;;
	*)
		record_result "$id" "declined" "user declined"
		printf 'Skipped.\n'
		return 1
		;;
	esac
}

run_interactive() {
	# Existing installations, conflicts, devcontainers, and unsupported
	# platforms never get fresh-onboarding prompts.
	if [ "$FRESH_CANDIDATE" -ne 1 ] || [ "$PLATFORM_SUPPORTED" -ne 1 ] || [ "$IS_WORKTREE" -eq 1 ] || [ "$PLATFORM" = "devcontainer" ]; then
		return 0
	fi
	[ "${#CONFLICTS[@]}" -eq 0 ] || return 0
	if [ "$NO_PROMPT" -eq 1 ]; then return 0; fi

	if [ "$GIT_PRESENT" -eq 0 ] && [ "$BREW_ELIGIBLE" -eq 1 ]; then
		if offer_action git "Git via Homebrew" "brew install git"; then
			run_brew_install git
		fi
	fi
	if [ "$NODE_PRESENT" -eq 0 ] && [ "$BREW_ELIGIBLE" -eq 1 ]; then
		if offer_action node "Node.js via Homebrew (requires >= 22.19.0)" "brew install node"; then
			run_brew_install node
		fi
	fi
	detect_pi_install_method
	if [ "$PI_PRESENT" -eq 0 ] && [ -n "$PI_INSTALL_METHOD" ]; then
		if offer_action pi "Pi coding agent ($PI_INSTALL_NOTE)" "$PI_INSTALL_COMMAND"; then
			run_pi_install
		fi
	fi
	if [ "$HARNESS_STATE" = "not-installed" ] && [ "${#CONFLICTS[@]}" -eq 0 ] && [ "$PI_PRESENT" -eq 1 ]; then
		if offer_action harness "the harness from this local checkout" "PI_CODING_AGENT_DIR=$AGENT_DIR pi install $REPO_ROOT"; then
			run_harness_install
		fi
	fi
	if [ "$GH_PRESENT" -eq 0 ] && [ "$BREW_ELIGIBLE" -eq 1 ]; then
		if offer_action gh "GitHub CLI (optional prerequisite) via Homebrew" "brew install gh"; then
			run_brew_install gh
		fi
	fi
	if [ "$TMUX_PRESENT" -eq 0 ] && [ "$BREW_ELIGIBLE" -eq 1 ]; then
		if offer_action tmux "tmux (optional prerequisite) via Homebrew" "brew install tmux"; then
			run_brew_install tmux
		fi
	fi
}

# ---------------------------------------------------------------------------
# Readiness and reporting
# ---------------------------------------------------------------------------

compute_readiness() {
	BLOCKERS=()
	WARNINGS=()
	SUGGESTIONS=()

	if [ "$PLATFORM_SUPPORTED" -ne 1 ]; then
		case "$PLATFORM" in
		windows) BLOCKERS[${#BLOCKERS[@]}]="Native Windows is not supported; use WSL2 and run this script inside the Linux distribution" ;;
		wsl1) BLOCKERS[${#BLOCKERS[@]}]="WSL1 is not supported; upgrade the distribution to WSL2" ;;
		*) BLOCKERS[${#BLOCKERS[@]}]="Unsupported platform: $OS_NAME ($ARCH); supported: Linux, macOS, WSL2, and the repo devcontainer" ;;
		esac
	fi
	local c
	for c in ${CONFLICTS[@]+"${CONFLICTS[@]}"}; do
		BLOCKERS[${#BLOCKERS[@]}]="$c"
	done
	if [ "$SETTINGS_VALID" = "invalid" ]; then
		BLOCKERS[${#BLOCKERS[@]}]="$ACTIVE_SETTINGS is not valid JSON"
	fi
	if [ "$TRUST_VALID" = "invalid" ]; then
		BLOCKERS[${#BLOCKERS[@]}]="$AGENT_DIR/trust.json is not valid JSON"
	fi

	if [ "$GIT_PRESENT" -eq 0 ]; then
		WARNINGS[${#WARNINGS[@]}]="Git is not installed — $(manual_hint git)"
	fi
	if [ "$NODE_PRESENT" -eq 0 ]; then
		WARNINGS[${#WARNINGS[@]}]="Node.js is not installed — $(manual_hint node)"
	elif [ "$NODE_OK" -ne 1 ]; then
		WARNINGS[${#WARNINGS[@]}]="Node.js $NODE_VERSION is older than 22.19.0 — $(manual_hint node)"
	fi
	if [ "$PI_PRESENT" -eq 0 ]; then
		if [ -n "$PI_OFF_PATH" ]; then
			WARNINGS[${#WARNINGS[@]}]="Pi exists at $PI_OFF_PATH but is not on PATH; add $(dirname "$PI_OFF_PATH") to PATH"
		elif [ -n "$PI_INSTALL_METHOD" ]; then
			WARNINGS[${#WARNINGS[@]}]="Pi is not installed — supported action: $PI_INSTALL_COMMAND"
		else
			WARNINGS[${#WARNINGS[@]}]="Pi is not installed — $(manual_hint pi)"
		fi
	fi
	if [ "$HARNESS_STATE" = "not-installed" ]; then
		WARNINGS[${#WARNINGS[@]}]="Harness is not installed in the active agent directory"
	elif [ "$HARNESS_STATE" = "installed-project" ]; then
		WARNINGS[${#WARNINGS[@]}]="Harness is installed project-locally in $PROJECT_SETTINGS"
	elif [ "$HARNESS_STATE" = "checkout" ]; then
		WARNINGS[${#WARNINGS[@]}]="Devcontainer: harness is loaded directly from the checkout (package-free agent dir)"
	fi
	if [ -n "$PATH_WARNING" ]; then
		WARNINGS[${#WARNINGS[@]}]="$PATH_WARNING"
	fi
	if [ "$AUTH_READY" -ne 1 ]; then
		WARNINGS[${#WARNINGS[@]}]="No Pi credentials detected (auth.json or provider environment variables); run pi and /login or configure a provider key"
	elif [ "$AUTH_INSECURE" -eq 1 ] && [ "$AUTH_PRESENT" -eq 1 ]; then
		WARNINGS[${#WARNINGS[@]}]="auth.json permissions are $AUTH_MODE; restrict to 600 (contents were not read)"
	fi
	if [ "$TRUST_PRESENT" -eq 0 ] && [ "$PLATFORM" != "devcontainer" ]; then
		WARNINGS[${#WARNINGS[@]}]="Project trust for $REPO_ROOT is not recorded in $AGENT_DIR/trust.json; Pi may ask for trust on first run"
	elif [ "$TRUST_VALID" = "valid" ] && [ "$REPO_TRUSTED" -ne 1 ] && [ "$HARNESS_STATE" != "installed" ] && [ "$HARNESS_STATE" != "installed-project" ] && [ "$PLATFORM" != "devcontainer" ]; then
		WARNINGS[${#WARNINGS[@]}]="Project trust for $REPO_ROOT is not recorded in $AGENT_DIR/trust.json; Pi may ask for trust on first run"
	fi
	if [ "$AGENT_DIR_WRITABLE" -ne 1 ] && { [ "$HARNESS_STATE" = "not-installed" ] || [ "$PI_PRESENT" -eq 0 ]; }; then
		BLOCKERS[${#BLOCKERS[@]}]="Active agent directory is not writable: $AGENT_DIR"
	fi
	if [ "$MARKER_PRESENT" -eq 0 ] && [ "$HARNESS_STATE" = "not-installed" ]; then
		WARNINGS[${#WARNINGS[@]}]="onboarding.json is absent; it will be created only after a confirmed fresh harness installation"
	elif [ "$MARKER_PRESENT" -eq 1 ] && [ "$MARKER_VALID" = "invalid" ]; then
		WARNINGS[${#WARNINGS[@]}]="Existing $MARKER_PATH is not valid JSON; it is preserved unchanged — run /onboarding manually in Pi to inspect or repair"
	fi

	if [ "$GH_PRESENT" -eq 0 ]; then
		WARNINGS[${#WARNINGS[@]}]="Optional gh is not installed — $(manual_hint gh)"
	elif [ "$GH_AUTH_OK" -ne 1 ]; then
		WARNINGS[${#WARNINGS[@]}]="Optional gh is installed but credentials were not detected locally — $GH_AUTH_NOTE"
	fi
	if [ "$DOCKER_PRESENT" -eq 0 ]; then
		WARNINGS[${#WARNINGS[@]}]="Optional docker is not installed — $(manual_hint docker)"
	fi
	if [ "$TMUX_PRESENT" -eq 0 ]; then
		WARNINGS[${#WARNINGS[@]}]="Optional tmux is not installed — $(manual_hint tmux)"
	fi

	# Concrete next-step suggestions.
	if [ "$IS_WORKTREE" -eq 1 ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="From a linked worktree use $GIT_MAIN/bin/pi-agent-dir --shell, or run this bootstrap from the main checkout $GIT_MAIN"
	fi
	if [ "$PLATFORM" = "windows" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Open WSL2 (wsl --install), clone this checkout inside the Linux distribution, and rerun this script there"
	elif [ "$PLATFORM" = "wsl1" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Convert the distribution to WSL2 (wsl --set-version <distro> 2) and rerun"
	fi
	if [ "$MARKER_PRESENT" -eq 0 ] && [ "$HARNESS_STATE" = "not-installed" ] && [ "${#CONFLICTS[@]}" -eq 0 ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Run scripts/bootstrap.sh interactively to install supported missing pieces one at a time, or rerun with --install pi,harness after reviewing the plan"
	fi
	if [ "$MARKER_PRESENT" -eq 1 ]; then
		if [ "$MARKER_VALID" = "valid" ]; then
			SUGGESTIONS[${#SUGGESTIONS[@]}]="Existing onboarding state is preserved; continue onboarding from $MARKER_PATH (status=$MARKER_STATUS, lastCompletedStep=$MARKER_LAST) or run /onboarding manually"
		else
			SUGGESTIONS[${#SUGGESTIONS[@]}]="Run /onboarding manually in Pi to inspect or repair the preserved onboarding state"
		fi
	fi
	if [ "$HARNESS_STATE" = "not-installed" ] && [ "$PI_PRESENT" -eq 1 ] && [ "${#CONFLICTS[@]}" -eq 0 ] && [ "$PLATFORM_SUPPORTED" -eq 1 ] && [ "$PLATFORM" != "devcontainer" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Install the harness from this local checkout: PI_CODING_AGENT_DIR=$AGENT_DIR pi install $REPO_ROOT"
	fi
	if [ "$HARNESS_ACTIVE" -eq 1 ] && [ "$PI_PRESENT" -eq 1 ]; then
		if [ "$AUTH_READY" -eq 1 ]; then
			SUGGESTIONS[${#SUGGESTIONS[@]}]="Start Pi in this checkout with: pi"
		else
			SUGGESTIONS[${#SUGGESTIONS[@]}]="Start Pi in this checkout with: pi, then authenticate with /login or configure a provider environment variable"
		fi
	fi
	if [ "$REPO_TRUSTED" -ne 1 ] && [ "$HARNESS_STATE" != "installed" ] && [ "$HARNESS_STATE" != "installed-project" ] && [ "$PLATFORM" != "devcontainer" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="On first Pi run in $REPO_ROOT, review and approve project trust with /trust (or configure it in $AGENT_DIR/trust.json)"
	fi
	if [ -n "$PI_OFF_PATH" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Add the Pi binary directory to PATH: export PATH=\"$(dirname "$PI_OFF_PATH"):\$PATH\""
	fi
	if [ "$PLATFORM" = "devcontainer" ]; then
		SUGGESTIONS[${#SUGGESTIONS[@]}]="Devcontainer: use the checkout's .pi resources directly; rebuild the devcontainer if tools are missing, do not add a package entry"
	fi

	READY=0
	if [ "$PLATFORM_SUPPORTED" -eq 1 ] && [ "${#BLOCKERS[@]}" -eq 0 ] && [ "$HARNESS_ACTIVE" -eq 1 ] && [ "$PI_PRESENT" -eq 1 ] && [ "$SETTINGS_VALID" != "invalid" ]; then
		READY=1
	fi
}

tool_summary_line() {
	local name="$1" present="$2" version="$3" path="$4" optional="${5:-0}"
	if [ "$present" -eq 1 ]; then
		printf '  %-6s %s' "$name" "${version:-present (version unknown)}"
		if [ -n "$path" ]; then printf '  (%s)' "$path"; fi
		printf '\n'
	else
		if [ "$optional" -eq 1 ]; then
			printf '  %-6s missing (optional)\n' "$name"
		else
			printf '  %-6s missing\n' "$name"
		fi
	fi
}

print_human_report() {
	say "Advanced Harness Engineering bootstrap (local checkout)"
	say "Checkout: $REPO_ROOT"
	say "Platform: $PLATFORM ($OS_NAME, $ARCH, kernel $KERNEL)"
	if [ "$PLATFORM_SUPPORTED" -eq 1 ]; then
		say "Platform support: supported"
	else
		say "Platform support: unsupported (manual guidance below)"
	fi
	if [ "$CONTAINER_CONTEXT" != "none" ]; then
		say "Container context: $CONTAINER_CONTEXT"
	fi
	if [ -n "$PKG_MANAGER" ]; then
		say "Package manager: $PKG_MANAGER"
	else
		say "Package manager: none detected"
	fi
	local shell_name="unknown"
	if [ -n "${SHELL-}" ]; then shell_name="$(basename "$SHELL")"; fi
	say "Shell: $shell_name"
	case ":$PATH:" in
	*":$HOME/.local/bin:"*) say "PATH: ~/.local/bin is on PATH" ;;
	*) say "PATH: ~/.local/bin is not on PATH" ;;
	esac

	say ""
	say "Tools:"
	tool_summary_line "git" "$GIT_PRESENT" "$GIT_VERSION" "$GIT_PATH"
	tool_summary_line "node" "$NODE_PRESENT" "$NODE_VERSION" "$NODE_PATH"
	if [ "$NODE_PRESENT" -eq 1 ] && [ "$NODE_OK" -ne 1 ]; then
		say "         Node.js >= 22.19.0 is required for the npm Pi install path"
	fi
	tool_summary_line "npm" "$NPM_PRESENT" "$NPM_VERSION" "$NPM_PATH"
	tool_summary_line "pi" "$PI_PRESENT" "$PI_VERSION" "$PI_PATH"
	if [ "$PI_PRESENT" -eq 0 ] && [ -z "$PI_INSTALL_METHOD" ]; then
		detect_pi_install_method
	fi
	if [ "$PI_PRESENT" -eq 0 ]; then
		if [ -n "$PI_OFF_PATH" ]; then
			say "         found at $PI_OFF_PATH but not on PATH; add $(dirname "$PI_OFF_PATH") to PATH: export PATH=\"$(dirname "$PI_OFF_PATH"):\$PATH\""
		elif [ -n "$PI_INSTALL_METHOD" ]; then
			say "         supported install: $PI_INSTALL_COMMAND ($PI_INSTALL_NOTE)"
		else
			say "         manual: $(manual_hint pi)"
		fi
	fi
	for missing in git node npm; do
		case "$missing" in
		git) [ "$GIT_PRESENT" -eq 0 ] || continue ;;
		node) [ "$NODE_PRESENT" -eq 0 ] || continue ;;
		npm) [ "$NPM_PRESENT" -eq 0 ] || continue ;;
		esac
		say "         manual: $(manual_hint "$missing")"
	done

	say ""
	say "Optional prerequisites:"
	if [ "$GH_PRESENT" -eq 1 ]; then
		say "  gh     ${GH_VERSION:-present}  ($GH_PATH) — $GH_AUTH_NOTE"
	else
		say "  gh     missing — manual: $(manual_hint gh)"
	fi
	if [ "$DOCKER_PRESENT" -eq 1 ]; then
		say "  docker ${DOCKER_VERSION:-present}  ($DOCKER_PATH)"
	else
		say "  docker missing — manual: $(manual_hint docker)"
	fi
	if [ "$TMUX_PRESENT" -eq 1 ]; then
		say "  tmux   ${TMUX_VERSION:-present}  ($TMUX_PATH)"
	else
		say "  tmux   missing — manual: $(manual_hint tmux)"
	fi

	say ""
	say "Active Pi agent dir: $AGENT_DIR ($AGENT_DIR_SOURCE; exists=$AGENT_DIR_EXISTS writable=$AGENT_DIR_WRITABLE)"
	say "Harness installation: $HARNESS_STATE"
	if [ "$HARNESS_STATE" = "installed" ]; then
		say "  source: $ACTIVE_SETTINGS (local path verified: $REPO_ROOT)"
	elif [ "$HARNESS_STATE" = "installed-project" ]; then
		say "  source: $PROJECT_SETTINGS (project-local local path verified: $REPO_ROOT)"
	elif [ "$HARNESS_STATE" = "checkout" ]; then
		say "  source: checkout discovery (no package install in devcontainer)"
	elif [ "$HARNESS_STATE" = "not-installed" ]; then
		say "  no harness package declaration found in active or project settings"
	fi
	if [ "$IS_WORKTREE" -eq 1 ]; then
		say "Worktree: linked worktree (main checkout: $GIT_MAIN)"
	fi
	if [ "${#CONFLICTS[@]}" -gt 0 ]; then
		say "Conflicts:"
		local c
		for c in ${CONFLICTS[@]+"${CONFLICTS[@]}"}; do
			say "  - $c"
		done
	else
		say "Conflicts: none"
	fi

	say ""
	say "Onboarding marker: $MARKER_PATH"
	if [ "$MARKER_PRESENT" -eq 1 ]; then
		if [ "$MARKER_VALID" = "valid" ]; then
			say "  present (schemaVersion=${MARKER_SCHEMA:-null} status=${MARKER_STATUS:-null} lastCompletedStep=${MARKER_LAST:-null})"
		else
			say "  present but $MARKER_VALID; preserved unchanged on reruns"
		fi
	else
		say "  absent (not created unless this run performs and verifies a genuinely fresh harness install)"
	fi

	say ""
	say "Config/auth readiness (no secret values read or printed):"
	say "  settings.json: present=$SETTINGS_PRESENT valid=$SETTINGS_VALID"
	say "  auth.json: present=$AUTH_PRESENT valid=$AUTH_VALID mode=${AUTH_MODE:-n/a} ready=$AUTH_READY"
	say "  provider env vars set: ${AUTH_ENV_SET:-none}"
	if [ -n "$DEFAULT_PROVIDER" ] || [ -n "$DEFAULT_MODEL" ]; then
		say "  default model: provider=${DEFAULT_PROVIDER:-unset}, model=${DEFAULT_MODEL:-unset}"
	else
		say "  default model: not set in user settings"
	fi
	say "  models config/store present: $MODELS_PRESENT"
	say "  trust.json: present=$TRUST_PRESENT valid=$TRUST_VALID repoTrusted=$REPO_TRUSTED"

	say ""
	if [ "$READY" -eq 1 ]; then
		say "Readiness: ready"
	else
		say "Readiness: not ready"
	fi
	local b w s
	if [ "${#BLOCKERS[@]}" -gt 0 ]; then
		say "Blockers:"
		for b in ${BLOCKERS[@]+"${BLOCKERS[@]}"}; do
			say "  - $b"
		done
	fi
	if [ "${#WARNINGS[@]}" -gt 0 ]; then
		say "Warnings / next steps:"
		for w in ${WARNINGS[@]+"${WARNINGS[@]}"}; do
			say "  - $w"
		done
	fi
	if [ "${#SUGGESTIONS[@]}" -gt 0 ]; then
		say "Suggested actions:"
		for s in ${SUGGESTIONS[@]+"${SUGGESTIONS[@]}"}; do
			say "  - $s"
		done
	fi

	say ""
	say "Supported safe installs (offered individually with explicit confirmation):"
	local found_action=0 id state cmd
	for id in git node pi harness gh tmux; do
		state="$(action_state_for "$id")"
		if [ "$state" = "supported" ]; then
			cmd="$(action_command_for "$id")"
			say "  $id: $cmd"
			found_action=1
		fi
	done
	if [ "$found_action" -eq 0 ]; then
		say "  none available right now (see manual guidance above)"
	fi
	say "  docker is never installed automatically (manual guidance above)"
}

print_json_report() {
	local c w b id state cmd state_for
	printf '{\n'
	printf '  "schemaVersion": 1,\n'
	printf '  "environment": {\n'
	printf '    "platform": %s,\n' "$(jstr "$PLATFORM")"
	printf '    "os": %s,\n' "$(jstr "$OS_NAME")"
	printf '    "arch": %s,\n' "$(jstr "$ARCH")"
	printf '    "kernel": %s,\n' "$(jstr "$KERNEL")"
	printf '    "platformSupported": %s,\n' "$(jbool "$PLATFORM_SUPPORTED")"
	printf '    "container": %s\n' "$(jstr "$CONTAINER_CONTEXT")"
	printf '  },\n'
	printf '  "packageManager": %s,\n' "$([ -n "$PKG_MANAGER" ] && jstr "$PKG_MANAGER" || printf 'null')"
	printf '  "shell": {\n'
	if [ -n "${SHELL-}" ]; then shell_name="$(basename "$SHELL")"; else shell_name="unknown"; fi
	printf '    "current": %s,\n' "$(jstr "$shell_name")"
	local local_bin_on_path=0
	case ":$PATH:" in *":$HOME/.local/bin:"*) local_bin_on_path=1 ;; esac
	printf '    "localBinOnPath": %s\n' "$(jbool "$local_bin_on_path")"
	printf '  },\n'
	printf '  "tools": {\n'
	printf '    "git": {"present": %s, "path": %s, "version": %s},\n' "$(jbool "$GIT_PRESENT")" "$(jstr "$GIT_PATH")" "$(jstr "$GIT_VERSION")"
	printf '    "node": {"present": %s, "path": %s, "version": %s, "supported": %s},\n' "$(jbool "$NODE_PRESENT")" "$(jstr "$NODE_PATH")" "$(jstr "$NODE_VERSION")" "$(jbool "$NODE_OK")"
	printf '    "npm": {"present": %s, "path": %s, "version": %s},\n' "$(jbool "$NPM_PRESENT")" "$(jstr "$NPM_PATH")" "$(jstr "$NPM_VERSION")"
	printf '    "pi": {"present": %s, "path": %s, "version": %s}\n' "$(jbool "$PI_PRESENT")" "$(jstr "$PI_PATH")" "$(jstr "$PI_VERSION")"
	printf '  },\n'
	printf '  "optional": {\n'
	printf '    "gh": {"present": %s, "path": %s, "version": %s, "authReady": %s, "authNote": %s},\n' "$(jbool "$GH_PRESENT")" "$(jstr "$GH_PATH")" "$(jstr "$GH_VERSION")" "$(jbool "$GH_AUTH_OK")" "$(jstr "$GH_AUTH_NOTE")"
	printf '    "docker": {"present": %s, "path": %s, "version": %s},\n' "$(jbool "$DOCKER_PRESENT")" "$(jstr "$DOCKER_PATH")" "$(jstr "$DOCKER_VERSION")"
	printf '    "tmux": {"present": %s, "path": %s, "version": %s}\n' "$(jbool "$TMUX_PRESENT")" "$(jstr "$TMUX_PATH")" "$(jstr "$TMUX_VERSION")"
	printf '  },\n'
	printf '  "agentDir": {\n'
	printf '    "path": %s,\n' "$(jstr "$AGENT_DIR")"
	printf '    "source": %s,\n' "$(jstr "$AGENT_DIR_SOURCE")"
	printf '    "exists": %s,\n' "$(jbool "$AGENT_DIR_EXISTS")"
	printf '    "writable": %s\n' "$(jbool "$AGENT_DIR_WRITABLE")"
	printf '  },\n'
	printf '  "harness": {\n'
	printf '    "repoRoot": %s,\n' "$(jstr "$REPO_ROOT")"
	printf '    "name": %s,\n' "$(jstr "$HARNESS_NAME")"
	printf '    "state": %s,\n' "$(jstr "$HARNESS_STATE")"
	printf '    "active": %s,\n' "$(jbool "$HARNESS_ACTIVE")"
	printf '    "freshCandidate": %s,\n' "$(jbool "$FRESH_CANDIDATE")"
	printf '    "activeExactEntries": %s,\n' "$ACTIVE_EXACT_COUNT"
	printf '    "projectExactEntries": %s,\n' "$PROJECT_EXACT_COUNT"
	printf '    "skillCollisions": %s,\n' "${SKILL_COLLISION_COUNT:-0}"
	printf '    "worktree": %s,\n' "$(jbool "$IS_WORKTREE")"
	printf '    "mainCheckout": %s,\n' "$([ -n "$GIT_MAIN" ] && jstr "$GIT_MAIN" || printf 'null')"
	printf '    "conflicts": ['
	local first=1
	for c in ${CONFLICTS[@]+"${CONFLICTS[@]}"}; do
		[ "$first" -eq 1 ] || printf ', '
		first=0
		printf '%s' "$(jstr "$c")"
	done
	printf ']\n'
	printf '  },\n'
	printf '  "onboarding": {\n'
	printf '    "markerPath": %s,\n' "$(jstr "$MARKER_PATH")"
	printf '    "exists": %s,\n' "$(jbool "$MARKER_PRESENT")"
	printf '    "valid": %s,\n' "$(jstr "$MARKER_VALID")"
	case "$MARKER_SCHEMA" in
	"") printf '    "schemaVersion": null,\n' ;;
	*[!0-9]*) printf '    "schemaVersion": %s,\n' "$(jstr "$MARKER_SCHEMA")" ;;
	*) printf '    "schemaVersion": %s,\n' "$MARKER_SCHEMA" ;;
	esac
	printf '    "status": %s,\n' "$([ -n "$MARKER_STATUS" ] && jstr "$MARKER_STATUS" || printf 'null')"
	printf '    "lastCompletedStep": %s,\n' "$([ -n "$MARKER_LAST" ] && jstr "$MARKER_LAST" || printf 'null')"
	printf '    "createdThisRun": %s,\n' "$(jbool "$MARKER_CREATED")"
	printf '    "preservedThisRun": %s\n' "$(jbool "$MARKER_PRESERVED")"
	printf '  },\n'
	printf '  "config": {\n'
	printf '    "settingsPresent": %s,\n' "$(jbool "$SETTINGS_PRESENT")"
	printf '    "settingsValid": %s,\n' "$(jstr "$SETTINGS_VALID")"
	printf '    "authPresent": %s,\n' "$(jbool "$AUTH_PRESENT")"
	printf '    "authValid": %s,\n' "$(jstr "$AUTH_VALID")"
	printf '    "authMode": %s,\n' "$([ -n "$AUTH_MODE" ] && jstr "$AUTH_MODE" || printf 'null')"
	printf '    "authReady": %s,\n' "$(jbool "$AUTH_READY")"
	printf '    "providerEnvSet": %s,\n' "$(jstr "$AUTH_ENV_SET")"
	printf '    "defaultProvider": %s,\n' "$([ -n "$DEFAULT_PROVIDER" ] && jstr "$DEFAULT_PROVIDER" || printf 'null')"
	printf '    "defaultModel": %s,\n' "$([ -n "$DEFAULT_MODEL" ] && jstr "$DEFAULT_MODEL" || printf 'null')"
	printf '    "modelsPresent": %s,\n' "$(jbool "$MODELS_PRESENT")"
	printf '    "trustPresent": %s,\n' "$(jbool "$TRUST_PRESENT")"
	printf '    "trustValid": %s,\n' "$(jstr "$TRUST_VALID")"
	printf '    "repoTrusted": %s\n' "$(jbool "$REPO_TRUSTED")"
	printf '  },\n'
	printf '  "readiness": {\n'
	printf '    "ready": %s,\n' "$(jbool "$READY")"
	printf '    "blockers": ['
	first=1
	for b in ${BLOCKERS[@]+"${BLOCKERS[@]}"}; do
		[ "$first" -eq 1 ] || printf ', '
		first=0
		printf '%s' "$(jstr "$b")"
	done
	printf '],\n'
	printf '    "warnings": ['
	first=1
	for w in ${WARNINGS[@]+"${WARNINGS[@]}"}; do
		[ "$first" -eq 1 ] || printf ', '
		first=0
		printf '%s' "$(jstr "$w")"
	done
	printf ']\n'
	printf '  },\n'
	printf '  "actions": {\n'
	local comma=0
	for id in git node pi harness gh tmux docker; do
		state_for="$(action_state_for "$id")"
		cmd="$(action_command_for "$id")"
		if [ "$comma" -eq 1 ]; then printf ',\n'; fi
		comma=1
		printf '    %s: {"status": %s, "command": %s, "state": %s}' "$(jstr "$id")" "$(jstr "$state_for")" "$(jstr "$cmd")" "$(jstr "$(action_state_for "$id")")"
	done
	printf '\n  },\n'
	printf '  "actionResults": ['
	first=1
	local item item_id item_status item_msg
	for item in ${ACTION_RESULTS[@]+"${ACTION_RESULTS[@]}"}; do
		item_id="${item%%|*}"
		rest="${item#*|}"
		item_status="${rest%%|*}"
		item_msg="${rest#*|}"
		[ "$first" -eq 1 ] || printf ', '
		first=0
		printf '{"id": %s, "status": %s, "message": %s}' "$(jstr "$item_id")" "$(jstr "$item_status")" "$(jstr "$item_msg")"
	done
	printf ']\n'
	printf '}\n'
}

print_action_results() {
	[ "${#ACTION_RESULTS[@]}" -gt 0 ] || return 0
	say ""
	say "Actions:"
	local item item_id item_status item_msg
	for item in ${ACTION_RESULTS[@]+"${ACTION_RESULTS[@]}"}; do
		item_id="${item%%|*}"
		rest="${item#*|}"
		item_status="${rest%%|*}"
		item_msg="${rest#*|}"
		say "  $item_id: $item_status — $item_msg"
	done
}

detect_all() {
	detect_parser
	detect_platform
	detect_package_manager
	detect_tools
	detect_worktree
	detect_config
	detect_harness
	detect_pi_install_method
	compute_readiness
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

detect_all

if [ "$MODE" = "check" ]; then
	if [ "$JSON_OUTPUT" -eq 1 ]; then
		print_json_report
	else
		print_human_report
	fi
	exit 0
fi

if [ -n "$REQUESTED_ACTIONS" ]; then
	if [ "$JSON_OUTPUT" -eq 0 ]; then
		print_human_report
		print_action_results
	fi
	if [ "$JSON_OUTPUT" -eq 1 ]; then
		if ! run_explicit_actions; then
			[ "$EXIT_CODE" -ne 0 ] || EXIT_CODE=1
		fi
	else
		run_explicit_actions
	fi
	detect_all
	compute_readiness
	if [ "$JSON_OUTPUT" -eq 1 ]; then
		print_json_report
	else
		print_action_results
		if [ "$MARKER_CREATED" -eq 1 ]; then
			say "Onboarding marker: created $MARKER_PATH (mode 0600)"
		elif [ "$MARKER_PRESERVED" -eq 1 ]; then
			say "Onboarding marker: existing $MARKER_PATH preserved"
		fi
	fi
	exit "$EXIT_CODE"
fi

# Interactive report + per-action confirmation.
if [ "$JSON_OUTPUT" -eq 1 ]; then
	# --json without actions was turned into check mode above.
	print_json_report
	exit 0
fi
print_human_report
if [ "${#CONFLICTS[@]}" -gt 0 ] || [ "$PLATFORM_SUPPORTED" -ne 1 ]; then
	compute_readiness
	exit 1
fi
run_interactive
detect_all
compute_readiness
print_action_results
if [ "$MARKER_CREATED" -eq 1 ]; then
	say "Onboarding marker: created $MARKER_PATH (mode 0600)"
elif [ "$MARKER_PRESENT" -eq 1 ]; then
	say "Onboarding marker: $MARKER_PATH present (state preserved)"
else
	say "Onboarding marker: absent (unchanged)"
fi
if [ "$EXIT_CODE" -ne 0 ]; then
	exit "$EXIT_CODE"
fi
if [ "$READY" -ne 1 ] && [ "$FRESH_CANDIDATE" -ne 1 ]; then
	:
fi
exit 0
