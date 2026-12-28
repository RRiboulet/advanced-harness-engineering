/**
 * Shared preference proposal helpers.
 *
 * `PREFERENCE_DEFINITIONS` is the single source of truth for supported keys,
 * their real owning consumer, validation values, scope, native control and
 * natural-language aliases. This module only turns a natural-language request
 * into a deterministic plan proposal; it never reads or writes files. The flow
 * passes the proposal through the same preview/confirm/backup/atomic apply path
 * as interactive edits.
 */

import {
	PREFERENCE_DEFINITIONS,
	preferenceValueLabel,
	type PreferenceDefinition,
	type PreferenceValue,
} from "./constants.ts";
import { redactSecretLikeText } from "./draft.ts";

export const ADAPTIVE_PREFERENCES_ENV = "PI_HARNESS_ADAPTIVE";

export function isAdaptivePreferencesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ADAPTIVE_PREFERENCES_ENV]?.trim() === "1";
}

export interface PreferenceAssignment {
	id: string;
	value: PreferenceValue;
	label: string;
}

export type PreferenceProposal =
	| { status: "proposal"; assignments: PreferenceAssignment[]; lines: string[] }
	| { status: "ambiguous"; reason: string; candidates: string[]; nativeControl: string }
	| { status: "unsupported"; reason: string; nativeControl: string }
	| { status: "empty" };

export function preferenceOwnerDescription(definition: PreferenceDefinition): string {
	return definition.owner === "settings"
		? `Pi settings.json (${definition.path.join(".")})`
		: `delegation config (${definition.path.join(".")})`;
}

const STOPWORDS = new Set([
	"please",
	"can",
	"could",
	"would",
	"you",
	"i",
	"id",
	"im",
	"me",
	"my",
	"want",
	"wants",
	"like",
	"to",
	"the",
	"a",
	"an",
	"for",
	"of",
	"in",
	"on",
	"at",
	"it",
	"that",
	"this",
	"change",
	"set",
	"turn",
	"switch",
	"make",
	"configure",
	"update",
	"keep",
	"use",
	"with",
	"and",
	"or",
	"also",
	"just",
	"now",
	"preference",
	"preferences",
	"setting",
	"settings",
	"option",
	"options",
	"value",
	"currently",
	"current",
	"from",
	"as",
	"by",
	"do",
	"does",
	"should",
	"help",
]);

const VALUE_WORDS = new Set([
	"enable",
	"enabled",
	"disable",
	"disabled",
	"off",
	"on",
	"show",
	"hide",
	"hidden",
	"display",
	"unhide",
	"expand",
	"true",
	"false",
	"yes",
	"no",
	"only",
	"header",
	"fullscreen",
	"regular",
	"scrollback",
	"warn",
	"enforce",
	"idle",
	"streaming",
	"quiet",
	"0",
	"1",
]);

function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function padded(normalized: string): string {
	return ` ${normalized} `;
}

function aliasOccurs(haystackPadded: string, alias: string): boolean {
	return haystackPadded.includes(` ${alias} `);
}

function nativeControlSummary(): string {
	return "/onboarding preferences (interactive)";
}

function unsupportedTopicNativeControl(normalized: string): string | undefined {
	if (/\b(trust|defaultprojecttrust|permission|permissions|authorization|authorize|policy|security)\b/.test(normalized)) {
		return "Pi project trust prompts and policy/authorization files (not edited by onboarding)";
	}
	if (/\b(skill|skills|unlock|pin)\b/.test(normalized)) {
		return "/skill:<name>, /onboarding preferences (Skill commands), or explicit skill workflow activation (skills stay locked by default)";
	}
	if (/\b(secret|secrets|token|tokens|credential|credentials|api key|password)\b/.test(normalized)) {
		return "Pi /login or provider environment variables (onboarding never stores or prints secrets)";
	}
	if (/\b(gate|gates|review|reviews|verification|quality)\b/.test(normalized)) {
		return "/review, /gate status, and trusted .pi/orchestrator.json gate settings";
	}
	if (/\b(model|models|provider|thinking)\b/.test(normalized)) {
		return "/model, /thinking, or /onboarding models";
	}
	return undefined;
}

function hasNegativeHint(normalized: string): boolean {
	return /\b(disable|disabled|off|hide|hidden|stop|without|no|false|deactivate)\b/.test(normalized);
}

function hasPositiveHint(normalized: string): boolean {
	return /\b(enable|enabled|on|show|display|unhide|expand|true|yes|activate|allow)\b/.test(normalized);
}

type ValueInference =
	| { value: PreferenceValue }
	| { status: "ambiguous" | "unsupported"; reason: string };

function inferBoolean(
	definition: PreferenceDefinition,
	normalized: string,
): ValueInference {
	const negative = hasNegativeHint(normalized);
	const positive = hasPositiveHint(normalized);
	if (definition.id === "hideThinkingBlock") {
		if (/\b(show|display|unhide|expand)\b/.test(normalized)) {
			return { value: false };
		}
		if (/\b(hide|hidden)\b/.test(normalized)) {
			return { value: true };
		}
	}
	if (definition.id === "quietStartup" && !negative && /\bquiet\b/.test(normalized)) {
		return { value: true };
	}
	if (negative && positive) {
		return {
			status: "ambiguous",
			reason: `Conflicting value hints for ${definition.label}; ask which value to use.`,
		};
	}
	if (negative) return { value: false };
	if (positive) return { value: true };
	return {
		status: "ambiguous",
		reason: `No clear value for ${definition.label}; ask which value to use.`,
	};
}

function inferValue(definition: PreferenceDefinition, normalized: string): ValueInference {
	switch (definition.id) {
		case "codemode.mode": {
			if (/\bonly\b/.test(normalized)) return { value: "only" };
			if (hasNegativeHint(normalized)) {
				return {
					status: "unsupported",
					reason: "Codemode mode supports on or only; it cannot be disabled through this preference.",
				};
			}
			if (hasPositiveHint(normalized)) return { value: "on" };
			return {
				status: "ambiguous",
				reason: "Codemode mode needs on or only.",
			};
		}
		case "tuiMode": {
			if (/\bfullscreen\b/.test(normalized)) return { value: "fullscreen" };
			if (/\bregular\b|\bscrollback\b/.test(normalized)) return { value: "regular" };
			return {
				status: "ambiguous",
				reason: "TUI mode needs fullscreen or regular.",
			};
		}
		case "quietStartup": {
			if (/\bheader\b/.test(normalized) && !/\b(disable|off|false)\b/.test(normalized)) {
				return { value: "header" };
			}
			return inferBoolean(definition, normalized);
		}
		case "cacheWarming": {
			const negative = hasNegativeHint(normalized);
			if (/\bidle\b/.test(normalized)) return { value: "idle" };
			if (/\bstreaming\b/.test(normalized)) return { value: "streaming" };
			if (negative) return { value: "off" };
			if (/\bon\b|\benable\b|\benabled\b/.test(normalized)) {
				return {
					status: "ambiguous",
					reason: "Prompt cache warming can be idle or streaming; ask which value to use.",
				};
			}
			return {
				status: "ambiguous",
				reason: "Prompt cache warming needs idle, streaming or off.",
			};
		}
		case "delegation.mode": {
			if (/\bwarn\b/.test(normalized)) return { value: "warn" };
			if (/\benforce\b/.test(normalized)) return { value: "enforce" };
			if (/\boff\b/.test(normalized) || hasNegativeHint(normalized)) return { value: "off" };
			return {
				status: "unsupported",
				reason: "Delegation mode supports warn, enforce or off.",
			};
		}
		case "outputPad": {
			if (/\b0\b|\bno\b|\bzero\b|\boff\b/.test(normalized)) return { value: 0 };
			if (/\b1\b|\bon\b|\benable\b|\benabled\b/.test(normalized)) return { value: 1 };
			return {
				status: "ambiguous",
				reason: "Output padding supports 0 or 1.",
			};
		}
		default:
			return inferBoolean(definition, normalized);
	}
}

type MatchResult =
	| { status: "ok"; definitions: PreferenceDefinition[] }
	| { status: "ambiguous"; definitions: PreferenceDefinition[] }
	| { status: "unsupported"; definitions: PreferenceDefinition[] };

function matchedDefinitions(normalized: string): MatchResult {
	let remaining = padded(normalized);
	const matches: PreferenceDefinition[] = [];
	while (true) {
		const candidates: { definition: PreferenceDefinition; length: number }[] = [];
		for (const definition of PREFERENCE_DEFINITIONS) {
			let longest = 0;
			for (const alias of definition.aliases) {
				if (aliasOccurs(remaining, alias) && alias.length > longest) longest = alias.length;
			}
			if (longest > 0) candidates.push({ definition, length: longest });
		}
		if (candidates.length === 0) break;
		const maxLength = Math.max(...candidates.map((candidate) => candidate.length));
		const winners = candidates.filter((candidate) => candidate.length === maxLength);
		const uniqueWinners = [...new Set(winners.map((winner) => winner.definition))];
		if (uniqueWinners.length > 1) return { status: "ambiguous", definitions: uniqueWinners };
		const winner = uniqueWinners[0]!;
		matches.push(winner);
		// Remove every alias of the matched definition (longest first) so a
		// shorter alias inside the same phrase cannot trigger a false leftover.
		const aliases = [...winner.aliases].sort((a, b) => b.length - a.length);
		for (const alias of aliases) {
			while (aliasOccurs(remaining, alias)) {
				remaining = remaining.replace(` ${alias} `, " ");
			}
		}
		remaining = remaining.replace(/\s+/g, " ");
	}
	const uniqueMatches = [...new Set(matches)];
	const finalText = remaining.trim();
	if (finalText.length > 0) {
		const leftovers = finalText.split(" ").filter((token) => token.length > 0);
		const unknown = leftovers.filter((token) => !STOPWORDS.has(token) && !VALUE_WORDS.has(token));
		if (unknown.length > 0) return { status: "unsupported", definitions: uniqueMatches };
	}
	return { status: "ok", definitions: uniqueMatches };
}

/**
 * Turn free-form preference text into a validated proposal or a safe refusal.
 * The returned reason/lines never echo the raw request (which may contain
 * secret-shaped text).
 */
export function proposePreferences(text: string): PreferenceProposal {
	const raw = String(text ?? "").trim();
	if (!raw) return { status: "empty" };
	if (raw.length > 500) {
		return {
			status: "unsupported",
			reason: "The request is too long to map to a supported preference.",
			nativeControl: nativeControlSummary(),
		};
	}
	if (redactSecretLikeText(raw) !== raw) {
		return {
			status: "unsupported",
			reason: "The request appears to contain secret-shaped text; secrets are never echoed, stored or mapped to preferences.",
			nativeControl: "/login or provider environment variables",
		};
	}
	const normalized = normalize(raw);
	if (!normalized) {
		return {
			status: "unsupported",
			reason: "The request did not contain a recognizable preference.",
			nativeControl: nativeControlSummary(),
		};
	}

	const matchResult = matchedDefinitions(normalized);
	if (matchResult.status === "ambiguous") {
		const specific = unsupportedTopicNativeControl(normalized);
		const candidates = matchResult.definitions.map((definition) => definition.id);
		return {
			status: "ambiguous",
			reason: `The request matches multiple supported preferences: ${candidates.join(", ")}. Ask which setting to change.`,
			candidates,
			nativeControl:
				specific ?? matchResult.definitions.map((definition) => definition.nativeControl).join("; "),
		};
	}
	if (matchResult.status === "unsupported") {
		const defs = matchResult.definitions;
		const specific = unsupportedTopicNativeControl(normalized);
		const nativeControl =
			specific ??
			(defs.length > 0
				? defs.map((definition) => definition.nativeControl).join("; ")
				: nativeControlSummary());
		if (defs.length === 1) {
			const definition = defs[0]!;
			const inferred = inferValue(definition, normalized);
			return {
				status: "unsupported",
				reason:
					"status" in inferred
						? inferred.reason
						: `The request includes text that cannot be mapped safely for ${definition.label}.`,
				nativeControl,
			};
		}
		return {
			status: "unsupported",
			reason: specific
				? "The request asks for a setting outside supported onboarding preferences; it was refused without mapping."
				: "The request includes unsupported or ambiguous text and was not mapped.",
			nativeControl,
		};
	}
	const matched = matchResult.definitions;
	if (matched.length === 0) {
		const specific = unsupportedTopicNativeControl(normalized);
		return {
			status: "unsupported",
			reason: specific
				? "The request asks for a setting outside supported onboarding preferences; it was refused without mapping."
				: "No supported preference matches the request.",
			nativeControl: specific ?? nativeControlSummary(),
		};
	}

	const assignments: PreferenceAssignment[] = [];
	for (const definition of matched) {
		const inferred = inferValue(definition, normalized);
		if ("status" in inferred) {
			return {
				status: inferred.status,
				reason: inferred.reason,
				...(inferred.status === "ambiguous"
					? { candidates: [definition.id], nativeControl: definition.nativeControl }
					: { nativeControl: definition.nativeControl }),
			};
		}
		const allowed = definition.values.find((value) => Object.is(value, inferred.value));
		if (allowed === undefined) {
			return {
				status: "unsupported",
				reason: `Unsupported value for ${definition.label}; supported values: ${definition.values
					.map((value) => preferenceValueLabel(value))
					.join(", ")}.`,
				nativeControl: definition.nativeControl,
			};
		}
		assignments.push({
			id: definition.id,
			value: allowed as PreferenceValue,
			label: definition.label,
		});
	}
	if (assignments.length === 0) {
		return {
			status: "unsupported",
			reason: "No supported preference matches the request.",
			nativeControl: nativeControlSummary(),
		};
	}
	const lines = assignments.map((assignment) => {
		const definition = PREFERENCE_DEFINITIONS.find((item) => item.id === assignment.id)!;
		return `Proposed ${assignment.label}: ${preferenceValueLabel(assignment.value)} — owner ${preferenceOwnerDescription(definition)}.`;
	});
	return { status: "proposal", assignments, lines };
}
