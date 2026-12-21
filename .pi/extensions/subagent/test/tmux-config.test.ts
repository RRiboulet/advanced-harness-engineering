// The tmux config's truecolor comment made a claim a review then falsified: it
// said `terminal-features` is what tmux hands to inner programs and what flips
// pi's colour detection. Measured on tmux 3.3a, the environment inside a pane is
// byte-for-byte the same with and without that pair (`setenv -g` is the flip),
// and a long-lived server never re-reads the file after startup. Both facts cost
// a server restart and a `/proc/<pid>/environ` comparison to establish, and
// neither is visible from the config, so pin the sentences that carry them —
// and the absence of the sentence that was wrong.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const read = (...parts: string[]) => readFileSync(path.join(REPO_ROOT, ...parts), "utf8");

const CONF = read(".devcontainer/shell/tmux.conf");
const DEVC_SKILL = read("skills/devcontainer/SKILL.md");
const TMUX_SKILL = read("skills/tmux/SKILL.md");

test("tmux config: the falsified terminal-features claim does not come back", () => {
	// The old paragraph: "`terminal-features` is what tmux actually hands to
	// inner programs (via TERM/terminfo)". It was backwards — the lines change
	// nothing an inner program sees.
	assert.doesNotMatch(CONF, /terminal-features` is what tmux actually hands/);
	// The replacement states the measurement that refuted it, and the trade.
	assert.match(CONF, /`tput colors` stays 256 with or/);
	assert.match(CONF, /without these two lines/);
	assert.match(CONF, /Accepted trade/);
	assert.match(CONF, /be measured from inside this container/);
});

test("tmux config: general COLORTERM reach is stated without agent environment", () => {
	assert.match(CONF, /tmux does not forward COLORTERM/);
	assert.match(CONF, /`setenv -g` reaches only panes\s+(?:#\s+)?created afterwards/);
	assert.doesNotMatch(CONF, /PI_TRUE_COLOR|PI_CODING_AGENT_DIR/u);
});

test("tmux docs: devc uses its private named socket and canonical-path session keys", () => {
	assert.match(TMUX_SKILL, /devc[^\n]*private named socket[^\n]*`-L devc`/u);
	assert.match(TMUX_SKILL, /not the default socket/u);
	assert.match(TMUX_SKILL, /`dev-<workspace-key>`/u);
	assert.match(TMUX_SKILL, /16 lowercase hexadecimal digits/u);
	assert.match(TMUX_SKILL, /full canonical path/u);
	assert.match(TMUX_SKILL, /equal basenames/u);
	assert.match(TMUX_SKILL, /XDG_CONFIG_HOME/u, "the clean re-entry must retain its trusted config locator");
	assert.match(TMUX_SKILL, /final Docker exec adapter/u);
	assert.doesNotMatch(TMUX_SKILL, /pane wrapper reloads/u);
	assert.doesNotMatch(TMUX_SKILL, /dev-<name>/u);
	assert.doesNotMatch(TMUX_SKILL, /on the default socket it kills the `devc` sessions/u);
});

test("tmux docs: a clean client does not remediate an existing devc server", () => {
	assert.match(TMUX_SKILL, /`new-session -A` can attach to an old `devc` server/u);
	assert.match(TMUX_SKILL, /global environment or panes predate/u);
	assert.match(TMUX_SKILL, /separately approved recreation/u);
	assert.match(TMUX_SKILL, /before claiming R2 remediation/u);
});

test("tmux docs: a config edit needs a server restart, and the remedy says what it kills", () => {
	// The symptom is "colours did not change after editing ~/.tmux.conf"; the
	// only remedy is kill-server, which is usually forbidden on these sockets.
	assert.match(TMUX_SKILL, /never read it/);
	assert.match(TMUX_SKILL, /kills\n\s+every running child Pi/);
	assert.match(TMUX_SKILL, /kills the `devc` sessions/);
	assert.match(DEVC_SKILL, /does \*\*not\*\* re-read it/);
	// The troubleshooting row must not send the reader back to terminal-features.
	assert.doesNotMatch(DEVC_SKILL, /make sure `~\/\.tmux\.conf` has `set -as terminal-features/);
	assert.match(DEVC_SKILL, /is not the fix for this/);
});
