export const MAX_TURNS_ENV = "PI_SUBAGENT_MAX_TURNS";
const DEFAULT_MAX_TURNS_CODER = 30;
const DEFAULT_MAX_TURNS_READONLY_OR_REVIEW = 20;
export const SUBAGENT_MAX_TURNS_MARGIN = 0.15;

export function applyMaxTurnsMargin(turns: number): number {
	return Math.min(
		Number.MAX_SAFE_INTEGER,
		Math.max(turns + 1, Math.ceil(turns * (1 + SUBAGENT_MAX_TURNS_MARGIN))),
	);
}

/** Resolve the effective role/explicit turn budget with the safety margin applied. */
export function resolveMaxTurns(explicit: number | undefined, role: string | undefined): number {
	let base: number;
	if (explicit !== undefined) {
		if (!Number.isSafeInteger(explicit) || explicit < 1) {
			throw new Error(`maxTurns must be a safe integer >= 1 (got ${String(explicit)}).`);
		}
		base = explicit;
	} else {
		const normalized = role?.trim().toLowerCase();
		if (
			normalized === "explore" ||
			normalized === "research" ||
			normalized === "oracle" ||
			normalized === "reviewer" ||
			normalized === "security-reviewer"
		) {
			base = DEFAULT_MAX_TURNS_READONLY_OR_REVIEW;
		} else {
			base = DEFAULT_MAX_TURNS_CODER;
		}
	}
	return applyMaxTurnsMargin(base);
}

export interface TurnBudgetWarning {
	customType: "subagent-turn-budget";
	content: string;
}

export interface TurnBudgetGuard {
	onTurnEnd(input: {
		outcome: "completed" | "aborted" | "error";
		hasToolResults: boolean;
	}): TurnBudgetWarning | undefined;
}

export function parseChildMaxTurnsEnv(raw: string | undefined): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
	return parsed;
}

export function createTurnBudgetGuard(maxTurns: number | undefined): TurnBudgetGuard {
	let turns = 0;
	let wrapUpSent = false;
	let finalTurnSent = false;
	const validMaxTurns =
		typeof maxTurns === "number" && Number.isSafeInteger(maxTurns) && maxTurns >= 1 ? maxTurns : undefined;

	return {
		onTurnEnd(input) {
			turns += 1;
			if (validMaxTurns === undefined) return undefined;
			if (input.outcome !== "completed" || !input.hasToolResults) return undefined;

			if (validMaxTurns >= 4 && !wrapUpSent && turns === validMaxTurns - 3) {
				wrapUpSent = true;
				return {
					customType: "subagent-turn-budget",
					content:
						`Turn budget warning: only 3 turns remain before the maxTurns ceiling (${validMaxTurns}). ` +
						`Wrap up exploration, run final verification, and emit your subagent-report now.`,
				};
			}

			if (validMaxTurns >= 2 && !finalTurnSent && turns === validMaxTurns - 1) {
				finalTurnSent = true;
				return {
					customType: "subagent-turn-budget",
					content:
						`Final turn warning: this is your last turn before the maxTurns ceiling (${validMaxTurns}). ` +
						`Do NOT call any more tools; emit your final summary and \`\`\`subagent-report\`\`\` block on this turn.`,
				};
			}

			return undefined;
		},
	};
}
