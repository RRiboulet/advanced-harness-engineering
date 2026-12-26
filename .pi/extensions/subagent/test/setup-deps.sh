#!/usr/bin/env bash
# Link the globally installed pi packages into ./node_modules so the subagent
# extension's test suite can run with `node --test` and no build step.
#
# Why symlinks instead of `npm install`:
#   - The tests must exercise the exact pi runtime this devcontainer provides
#     (pi 1.0.0, installed globally by .devcontainer/Dockerfile).
#   - No lockfile or version drift to manage, and nothing new is fetched.
#
# `node_modules/@earendil-works/` and `node_modules/typebox` are gitignored, so
# these links are never committed.
#
# Usage (from the repository root):
#   .pi/extensions/subagent/test/setup-deps.sh
#   node --test .pi/extensions/subagent/test/*.test.ts

set -euo pipefail

GLOBAL_ROOT="${PI_GLOBAL_ROOT:-$(npm root -g)}"
PI_ROOT="$GLOBAL_ROOT/@earendil-works/pi-coding-agent"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"

if [[ ! -d "$PI_ROOT" ]]; then
	echo "error: pi-coding-agent not found at $PI_ROOT" >&2
	echo "       set PI_GLOBAL_ROOT to override 'npm root -g'" >&2
	exit 1
fi

# npm may nest pi's dependencies inside pi-coding-agent or flatten them beside
# it in the global root. Resolve every target before creating any links so an
# incomplete installation cannot leave a partially linked, dangling tree.
dependencies=(
	"@earendil-works/pi-ai"
	"@earendil-works/pi-tui"
	"typebox"
)
targets=()
missing=0
for name in "${dependencies[@]}"; do
	nested="$PI_ROOT/node_modules/$name"
	flat="$GLOBAL_ROOT/$name"
	if [[ -d "$nested" ]]; then
		targets+=("$nested")
	elif [[ -d "$flat" ]]; then
		targets+=("$flat")
	else
		echo "error: $name not found at $nested or $flat" >&2
		missing=1
	fi
done
if (( missing )); then
	echo "error: no links created; complete the global pi installation or set PI_GLOBAL_ROOT" >&2
	exit 1
fi

mkdir -p "$REPO_ROOT/node_modules/@earendil-works"

link() {
	local target="$1" name="$2"
	ln -sfn "$target" "$REPO_ROOT/node_modules/$name"
	echo "linked node_modules/$name -> $target"
}

link "$PI_ROOT" "@earendil-works/pi-coding-agent"
for i in "${!dependencies[@]}"; do
	link "${targets[$i]}" "${dependencies[$i]}"
done