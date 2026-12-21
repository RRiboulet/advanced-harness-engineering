#!/usr/bin/env bash
# Initialize only the dedicated test-dependency volume in the one-shot
# test-deps-init service. The workspace itself is not mounted here.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
	echo "error: test-deps initialization must run in the dedicated root service" >&2
	exit 1
fi
if [ -L /test-deps ] || [ ! -d /test-deps ]; then
	echo "error: /test-deps must be the dedicated test-deps directory, not a symlink" >&2
	exit 1
fi
if [ -L /run/ahe-workspace-owner ] || [ ! -f /run/ahe-workspace-owner ]; then
	echo "error: /run/ahe-workspace-owner must be the read-only package-lock bind mount" >&2
	exit 1
fi

# The initializer image has not undergone devcontainer UID remapping, so its
# vscode account may differ from the workspace service. Copy only the numeric
# owner from the read-only checkout file; never recurse or chown the workspace.
chown --no-dereference --reference=/run/ahe-workspace-owner "/test-deps"
