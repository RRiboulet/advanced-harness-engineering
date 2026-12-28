// Unit tests for shared subagent TUI formatting, ANSI sanitization, and wave helpers (ticket 01).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { SubagentStatusKind } from "../../status.ts";
import {
	computePlanWaves,
	formatRunLabel,
	isAnimatedStatus,
	SPINNER_FRAMES,
	sanitizeAnsiForTui,
	statusGlyph,
} from "../../tui-format.ts";

describe("formatRunLabel", () => {
	test("formats <role>#<4char> when role is provided", () => {
		assert.equal(formatRunLabel("947a1234-0000-4000-8000-000000000000", "explore"), "explore#947a");
		assert.equal(formatRunLabel("b31cffff", "coder"), "coder#b31c");
	});

	test("trims whitespace around role", () => {
		assert.equal(formatRunLabel("947a1234", "  reviewer  "), "reviewer#947a");
	});

	test("falls back to agent#<4char> when role is missing or empty", () => {
		assert.equal(formatRunLabel("947a1234"), "agent#947a");
		assert.equal(formatRunLabel("947a1234", ""), "agent#947a");
		assert.equal(formatRunLabel("947a1234", "   "), "agent#947a");
	});
});

describe("statusGlyph and SPINNER_FRAMES", () => {
	test("exposes the 10-frame Braille spinner", () => {
		assert.deepEqual(SPINNER_FRAMES, ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]);
	});

	test("isAnimatedStatus is true only for active and starting", () => {
		assert.equal(isAnimatedStatus("active"), true);
		assert.equal(isAnimatedStatus("starting"), true);

		const staticKinds: SubagentStatusKind[] = [
			"queued",
			"waiting",
			"stalled",
			"interrupted",
			"question",
			"completed",
			"failed",
			"cancelled",
		];
		for (const kind of staticKinds) {
			assert.equal(isAnimatedStatus(kind), false, `expected ${kind} not to be animated`);
		}
	});

	test("cycles through Braille spinner frames for active and starting", () => {
		for (let i = 0; i < SPINNER_FRAMES.length * 2; i++) {
			const expected = SPINNER_FRAMES[i % SPINNER_FRAMES.length];
			assert.equal(statusGlyph("active", i).icon, expected);
			assert.equal(statusGlyph("starting", i).icon, expected);
		}
		// Handles omitted or negative tick gracefully.
		assert.equal(statusGlyph("active").icon, SPINNER_FRAMES[0]);
		assert.equal(statusGlyph("active", -1).icon, SPINNER_FRAMES[SPINNER_FRAMES.length - 1]);
	});

	test("assigns distinct static glyphs and semantic colors for all non-animated states", () => {
		const staticKinds: SubagentStatusKind[] = [
			"queued",
			"waiting",
			"stalled",
			"interrupted",
			"question",
			"completed",
			"failed",
			"cancelled",
		];
		const seenIcons = new Set<string>();
		const spinnerSet = new Set<string>(SPINNER_FRAMES);

		for (const kind of staticKinds) {
			const g0 = statusGlyph(kind, 0);
			const g1 = statusGlyph(kind, 3);
			assert.equal(g0.icon, g1.icon, `${kind} glyph must be static across ticks`);
			assert.equal(g0.color, g1.color, `${kind} color must be static across ticks`);
			assert.ok(g0.icon.length > 0, `${kind} must have a non-empty icon`);
			assert.ok(!spinnerSet.has(g0.icon), `${kind} must not reuse a spinner frame`);
			assert.ok(!seenIcons.has(g0.icon), `${kind} icon ${g0.icon} collides with another state`);
			seenIcons.add(g0.icon);
		}

		assert.equal(statusGlyph("completed").color, "success");
		assert.equal(statusGlyph("failed").color, "error");
		assert.equal(statusGlyph("stalled").color, "error");
		assert.equal(statusGlyph("question").color, "warning");
	});

	test("falls back to waiting glyph for unexpected or malformed status strings", () => {
		const fallback = statusGlyph("waiting");
		assert.deepEqual(statusGlyph("unexpected-status" as SubagentStatusKind), fallback);
		assert.deepEqual(statusGlyph("" as SubagentStatusKind), fallback);
	});
});

describe("sanitizeAnsiForTui", () => {
	test("preserves plain text, tabs, newlines, and SGR color/style sequences", () => {
		const input = "\x1b[32mPASS\x1b[0m\tline1\n\x1b[1;31mFAIL\x1b[m\tline2\n\x1b[38;5;196m256\x1b[0m";
		assert.equal(sanitizeAnsiForTui(input), input);
	});

	test("strips non-SGR CSI sequences (cursor move, erase, scroll, private modes)", () => {
		const input = "\x1b[2J\x1b[1;1H\x1b[?25lhello \x1b[3Aworld\x1b[K\x1b[?25h";
		assert.equal(sanitizeAnsiForTui(input), "hello world");
	});

	test("strips OSC sequences terminated by BEL or ST", () => {
		const bel = "\x1b]0;My Title\x07visible";
		const st = "\x1b]8;;https://example.com\x1b\\click here\x1b]8;;\x1b\\";
		assert.equal(sanitizeAnsiForTui(bel), "visible");
		assert.equal(sanitizeAnsiForTui(st), "click here");
	});

	test("strips single-char ESC and charset sequences while keeping SGR", () => {
		const input = "\x1b7\x1b(B\x1b[33mwarn\x1b[0m\x1b8\x1bM\x1bc";
		assert.equal(sanitizeAnsiForTui(input), "\x1b[33mwarn\x1b[0m");
	});

	test("rejects private-mode CSI ending in m, unterminated sequences, stray ESC, and bare CR/C0 controls", () => {
		assert.equal(sanitizeAnsiForTui("\x1b[>4;2mhello\x1b[0m"), "hello\x1b[0m");
		assert.equal(sanitizeAnsiForTui("\x1b[?1;2mworld"), "world");
		assert.equal(sanitizeAnsiForTui("prefix\x1b]0;unterminated-title"), "prefix");
		assert.equal(sanitizeAnsiForTui("a\x1b[31"), "a");
		assert.equal(sanitizeAnsiForTui("a\x1bP1$r\x1b\\b\x1b_unterminated"), "ab");
		assert.equal(sanitizeAnsiForTui("stray\x1b"), "stray");
		assert.equal(sanitizeAnsiForTui("line1\r\nline2\r\x08\x07\tok"), "line1\nline2\tok");
		assert.equal(sanitizeAnsiForTui("\x1b[31mred\x1b[38;2;10;20;30mrgb\x1b[0m"), "\x1b[31mred\x1b[38;2;10;20;30mrgb\x1b[0m");
	});
});

describe("computePlanWaves", () => {
	test("returns empty array for empty input", () => {
		assert.deepEqual(computePlanWaves([]), []);
	});

	test("puts independent steps in wave 1 and dependent steps in 1 + max(dep wave)", () => {
		const steps = [
			{ id: "a" },
			{ id: "b", dependsOn: [] },
			{ id: "c", dependsOn: ["a"] },
			{ id: "d", dependsOn: ["a", "b"] },
			{ id: "e", dependsOn: ["c", "d"] },
		];
		const waves = computePlanWaves(steps);
		assert.deepEqual(
			waves.map((w) => ({ wave: w.wave, ids: w.steps.map((s) => s.id) })),
			[
				{ wave: 1, ids: ["a", "b"] },
				{ wave: 2, ids: ["c", "d"] },
				{ wave: 3, ids: ["e"] },
			],
		);
	});

	test("preserves deterministic request order within each wave even when declared out of topological order", () => {
		const steps = [
			{ id: "final", dependsOn: ["mid2", "mid1"] },
			{ id: "mid1", dependsOn: ["root"] },
			{ id: "root" },
			{ id: "mid2", dependsOn: ["root"] },
		];
		const waves = computePlanWaves(steps);
		assert.deepEqual(
			waves.map((w) => ({ wave: w.wave, ids: w.steps.map((s) => s.id) })),
			[
				{ wave: 1, ids: ["root"] },
				{ wave: 2, ids: ["mid1", "mid2"] },
				{ wave: 3, ids: ["final"] },
			],
		);
	});

	test("degrades gracefully without throwing or looping on missing or cyclic dependencies", () => {
		const steps = [
			{ id: "a", dependsOn: ["missing"] },
			{ id: "b", dependsOn: ["c"] },
			{ id: "c", dependsOn: ["b"] },
			{ id: "d", dependsOn: ["b"] },
		];
		const waves = computePlanWaves(steps);
		const allIds = waves.flatMap((w) => w.steps.map((s) => s.id));
		assert.deepEqual(allIds.sort(), ["a", "b", "c", "d"]);
		assert.ok(waves.every((w) => w.wave >= 1));
	});
});
