#!/usr/bin/env bash
# Reproduce the extension test dependencies from package-lock.json in this
# checkout. No global pi installation, agent directory, session, or auth is used.
#
# Safety: npm ci replaces node_modules. Refuse to run over a host symlink or an
# existing directory this script did not install, so a host checkout's links and
# unrelated user work are never removed. The devcontainer mounts an empty,
# separate volume at /workspace/node_modules for this purpose.
#
# Usage (from any directory):
#   bash /path/to/checkout/.pi/extensions/subagent/test/setup-deps.sh
#   cd /path/to/checkout && node --test .pi/extensions/subagent/test/*.test.ts

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
NODE_MODULES="$REPO_ROOT/node_modules"
MARKER="$NODE_MODULES/.ahe-test-deps"

if [ ! -f "$REPO_ROOT/package-lock.json" ]; then
	echo "error: $REPO_ROOT/package-lock.json is missing; test dependencies cannot be reproduced" >&2
	exit 1
fi

# npm ci replaces node_modules, so checking the marker and installing must be
# one serialized operation. Lock the lockfile itself: it is stable for the life
# of this checkout, unlike a lock inside the directory that npm ci removes.
# Different checkouts have different lockfiles and project-scoped volumes.
exec 9<"$REPO_ROOT/package-lock.json"
if ! flock -w 900 9; then
	echo "error: timed out waiting for another test dependency install in $REPO_ROOT" >&2
	exit 1
fi

if [ -L "$NODE_MODULES" ]; then
	echo "error: refusing to replace the node_modules symlink at $NODE_MODULES" >&2
	exit 1
fi

# These are the links created by the retired global-pi setup. Check them even
# when a marker exists: a link must never be followed or replaced by npm ci.
for name in \
	"@earendil-works/pi-coding-agent" \
	"@earendil-works/pi-ai" \
	"@earendil-works/pi-tui" \
	"typebox"; do
	if [ -L "$NODE_MODULES/$name" ]; then
		echo "error: refusing to replace host dependency symlink $NODE_MODULES/$name" >&2
		echo "       use the devcontainer's isolated node_modules mount or a clean checkout" >&2
		exit 1
	fi
done

if [ -e "$NODE_MODULES" ] && [ ! -d "$NODE_MODULES" ]; then
	echo "error: refusing to replace non-directory $NODE_MODULES" >&2
	exit 1
fi

if [ -d "$NODE_MODULES" ] \
	&& [ -n "$(find "$NODE_MODULES" -mindepth 1 -maxdepth 1 -print -quit)" ] \
	&& { [ ! -f "$MARKER" ] || [ -L "$MARKER" ]; }; then
	echo "error: refusing to replace $NODE_MODULES; it was not installed by this script" >&2
	echo "       move it aside explicitly or use the devcontainer's isolated mount" >&2
	exit 1
fi

cd "$REPO_ROOT"
npm ci --ignore-scripts --no-audit --no-fund

# npm ci removes the old marker with node_modules. Recreate it only after a
# successful install so the next run can distinguish our dependencies from
# pre-existing user work. Record the lock hash for diagnostics, not as a gate.
mkdir -p "$NODE_MODULES"
sha256sum "$REPO_ROOT/package-lock.json" | cut -d' ' -f1 > "$MARKER.tmp"
mv "$MARKER.tmp" "$MARKER"

echo "installed locked test dependencies in $NODE_MODULES"
