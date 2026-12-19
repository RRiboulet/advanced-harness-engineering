// Shared TUI visual vocabulary, ANSI sanitization, and plan wave helpers.
//
// Pure presentation primitives shared across the live status widget, main-chat
// tool cards, plan trees, and the interactive inspector overlay.

import type { ThemeColor } from "@earendil-works/pi-coding-agent";

import type { SubagentStatusKind } from "./status.ts";

/** Braille spinner frames used for active and starting runs. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

const STATIC_GLYPHS: Record<Exclude<SubagentStatusKind, "active" | "starting">, { icon: string; color: ThemeColor }> = {
	queued: { icon: "◦", color: "muted" },
	waiting: { icon: "◌", color: "muted" },
	stalled: { icon: "⏳", color: "error" },
	interrupted: { icon: "‖", color: "warning" },
	question: { icon: "?", color: "warning" },
	completed: { icon: "✓", color: "success" },
	failed: { icon: "✗", color: "error" },
	cancelled: { icon: "⊘", color: "muted" },
};

/**
 * Format a run identifier as `<role>#<4char>`, falling back to `agent#<4char>`
 * when no role is set.
 */
export function formatRunLabel(runId: string, role?: string): string {
	const trimmedRole = role?.trim();
	const prefix = trimmedRole && trimmedRole.length > 0 ? trimmedRole : "agent";
	return `${prefix}#${runId.slice(0, 4)}`;
}

/** Whether a status kind renders an animated spinner. */
export function isAnimatedStatus(kind: SubagentStatusKind): boolean {
	return kind === "active" || kind === "starting";
}

/** Resolve the status glyph and semantic theme color for a subagent state. */
export function statusGlyph(kind: SubagentStatusKind, spinnerTick = 0): { icon: string; color: ThemeColor } {
	if (kind === "active" || kind === "starting") {
		const len = SPINNER_FRAMES.length;
		const index = ((Math.trunc(spinnerTick) % len) + len) % len;
		return {
			icon: SPINNER_FRAMES[index],
			color: kind === "active" ? "accent" : "warning",
		};
	}
	return STATIC_GLYPHS[kind] ?? STATIC_GLYPHS.waiting;
}

// Matches:
// 1. OSC sequences: ESC ] ... (BEL or ST, or unterminated)
// 2. DCS / SOS / PM / APC sequences: ESC P/X/^/_ ... (ST or unterminated)
// 3. CSI sequences: ESC [ <params> <intermediates> <final?> (captures body after ESC [)
// 4. Multi-byte ESC sequences with intermediate bytes: ESC <intermediates> <final>
// 5. Single-char ESC sequences: ESC <final>
// 6. Stray ESC
const ANSI_CONTROL_RE =
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[([0-?]*[ -/]*[@-~]?)|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~]|\x1b/g;

const STRICT_SGR_RE = /^[0-9;:]*m$/;

/**
 * Strip non-SGR ANSI/VT control sequences (cursor movement, screen/line erase,
 * OSC hyperlinks/titles, private-mode CSI, unterminated sequences, single-char
 * ESC controls, stray ESC) and non-whitespace C0 control characters while
 * preserving strict SGR color/style codes (`\x1b[...m`), plain text, tabs,
 * and normalized newlines.
 */
export function sanitizeAnsiForTui(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(ANSI_CONTROL_RE, (match, csiBody?: string) => {
			if (csiBody !== undefined && STRICT_SGR_RE.test(csiBody)) {
				return match;
			}
			return "";
		})
		.replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, "");
}

/**
 * Partition plan steps into topological waves (`Wave 1` for steps with no
 * dependencies, `1 + max(dep wave)` for dependent steps) while preserving
 * deterministic request order within each wave.
 *
 * Degrades gracefully without throwing or looping on missing or cyclic
 * dependency references.
 */
export function computePlanWaves<T extends { id: string; dependsOn?: string[] }>(
	steps: readonly T[],
): Array<{ wave: number; steps: T[] }> {
	if (steps.length === 0) return [];

	const byId = new Map<string, T>();
	for (const step of steps) {
		if (!byId.has(step.id)) {
			byId.set(step.id, step);
		}
	}

	const memo = new Map<string, number>();
	const visiting = new Set<string>();

	const waveOf = (id: string): number => {
		const cached = memo.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 0;

		const step = byId.get(id);
		if (!step) return 0;

		visiting.add(id);
		let maxDepWave = 0;
		for (const depId of step.dependsOn ?? []) {
			const depWave = waveOf(depId);
			if (depWave > maxDepWave) {
				maxDepWave = depWave;
			}
		}
		visiting.delete(id);

		const wave = 1 + maxDepWave;
		memo.set(id, wave);
		return wave;
	};

	const grouped = new Map<number, T[]>();
	for (const step of steps) {
		const wave = waveOf(step.id);
		let bucket = grouped.get(wave);
		if (!bucket) {
			bucket = [];
			grouped.set(wave, bucket);
		}
		bucket.push(step);
	}

	return [...grouped.entries()]
		.sort(([a], [b]) => a - b)
		.map(([wave, waveSteps]) => ({ wave, steps: waveSteps }));
}
