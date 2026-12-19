export const MAX_TURNS_ENV = "PI_SUBAGENT_MAX_TURNS";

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
