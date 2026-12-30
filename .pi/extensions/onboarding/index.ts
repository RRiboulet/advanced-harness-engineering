/**
 * Onboarding extension entry point.
 *
 * Registers `/onboarding [status|doctor|models|delegation|integrations|preferences|first-task]`
 * and the TUI-only startup reminder.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ONBOARDING_COMMAND } from "./constants.ts";
import { handleSessionStart, runOnboardingCommand, type OnboardingDeps } from "./flow.ts";

const SUBCOMMANDS = ["status", "doctor", "models", "delegation", "integrations", "preferences", "first-task"] as const;

/**
 * Pi sets `hasUI: true` in RPC mode too, but RPC `custom()` is a no-op and
 * terminal selectors/confirmations must not open. The flow checks `hasUI`, so
 * normalize non-TUI contexts at the command boundary (flow.ts should also
 * guard on `mode === "tui"` directly).
 */
function nonInteractiveContext(ctx: ExtensionContext): ExtensionContext {
	if (ctx.mode === "tui") return ctx;
	return new Proxy(ctx, {
		get(target, property, receiver) {
			if (property === "hasUI") return false;
			return Reflect.get(target, property, receiver);
		},
	});
}

export default function onboardingExtension(pi: ExtensionAPI, deps: OnboardingDeps = {}): void {
	pi.registerCommand(ONBOARDING_COMMAND, {
		description:
			"Guided onboarding dashboard plus status/doctor/models/delegation/integrations/preferences/first-task",
		getArgumentCompletions: (prefix: string) => {
			const trimmed = prefix.trim().toLowerCase();
			const matches = SUBCOMMANDS.filter((name) => name.startsWith(trimmed));
			if (matches.length === 0) return null;
			return matches.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			await runOnboardingCommand(pi, nonInteractiveContext(ctx), args ?? "", deps);
		},
	});

	// A duplicate startup event (for example from a double dispatch) must not
	// stack two invitations or wizards. Sequential restarts are unaffected:
	// the guard only covers an in-flight handler.
	let startupInFlight = false;
	pi.on("session_start", async (event, ctx) => {
		if (startupInFlight) return;
		startupInFlight = true;
		try {
			await handleSessionStart(pi, ctx, event, deps);
		} finally {
			startupInFlight = false;
		}
	});
}
