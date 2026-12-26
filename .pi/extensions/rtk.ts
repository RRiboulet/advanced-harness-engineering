// RTK Pi extension — rewrites an exact literal Set of read-only bash commands
// to use rtk for token savings.
// Requires: rtk >= 0.25.0 in PATH.
//
// All rewrite decisions live in `rtk rewrite` (the single source of truth), but
// this extension only offers it exact literal allowlisted commands and only
// accepts the exact wrapper `rtk <original>`. It never forwards arbitrary stdout, and skips
// inputs another handler already froze before invoking rtk.
//
// Exit code contract:
//   0 + stdout  Rewrite found → mutate command
//   1           No RTK equivalent → pass through unchanged
//   3 + stdout  Rewrite (advisory) → mutate command

import type {
	BashToolCallEvent,
	ExtensionAPI,
	ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

const REWRITE_TIMEOUT_MS = 2_000;
const MIN_SUPPORTED_RTK_MINOR = 25;

// Exact literal commands only — never arbitrary arguments, shell syntax, or
// inferred variants.
const ALLOWED_COMMANDS = new Set([
	"git status",
	"git status -sb",
	"git status --short",
	"git diff",
	"git diff --stat",
	"git diff --cached",
	"git log",
	"git log --oneline",
	"ls",
	"ls -la",
]);

// Local type guard avoids a value import of the package barrel at extension
// load time; BashToolCallEvent/ToolCallEvent are type-only imports.
function isBashToolCallEvent(event: ToolCallEvent): event is BashToolCallEvent {
	return event.toolName === "bash";
}

// Parse "X.Y.Z" semver, return [major, minor, patch] or null.
function parseSemver(raw: string): [number, number, number] | null {
	const match = raw.trim().match(/(\d+)\.(\d+)\.(\d+)/);
	if (!match) return null;
	return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
}

function isFrozenInvocation(event: ToolCallEvent): boolean {
	if (Object.isFrozen(event)) return true;
	const input = event.input;
	if (!input || typeof input !== "object") return false;
	if (Object.isFrozen(input)) return true;
	const descriptor = Object.getOwnPropertyDescriptor(input, "command");
	return !!descriptor && "writable" in descriptor && descriptor.writable === false;
}

function isAllowedSimpleReadOnlyCommand(cmd: string): boolean {
	return ALLOWED_COMMANDS.has(cmd);
}

// Calls `rtk rewrite`; returns the rewritten command or null (pass through).
// Only accepts the exact wrapper `rtk <original>` — never arbitrary stdout.
async function rewriteCommand(
	pi: ExtensionAPI,
	cmd: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const result = await pi.exec("rtk", ["rewrite", "--", cmd], {
		timeout: REWRITE_TIMEOUT_MS,
		signal,
	});
	if (result.killed) return null;
	if (result.code !== 0 && result.code !== 3) return null;
	const expected = `rtk ${cmd}`;
	return result.stdout.trim() === expected ? expected : null;
}

type StatusContext = {
	ui?: {
		setStatus?: (key: string, text: string) => void;
	};
};

// Register before the async version probe so a host cannot miss the handler
// while the probe is in flight. If session_start happens first, retain its
// context and apply the status as soon as the probe reports a failure.
// pi.notify is intentionally not used — OMP wipes it on the initial render.
function registerRtkUnavailableNotice(pi: ExtensionAPI) {
	let reason: string | undefined;
	let sessionContext: StatusContext | undefined;

	const applyStatus = () => {
		if (!reason || !sessionContext) return;
		try {
			sessionContext.ui?.setStatus?.("rtk", `RTK disabled: ${reason}`);
		} catch {
			// Status reporting must never affect the extension's fail-open behavior.
		}
	};

	try {
		pi.on("session_start", (_event: unknown, ctx: unknown) => {
			sessionContext = ctx as StatusContext;
			applyStatus();
		});
	} catch {
		// Runtimes without a session_start event: nothing to report.
		return (_reason: string) => {};
	}

	return (nextReason: string) => {
		reason = nextReason;
		applyStatus();
	};
}

export default async function (pi: ExtensionAPI) {
	const reportRtkUnavailable = registerRtkUnavailableNotice(pi);

	// Probe rtk version at load time; disables the extension if missing or too old.
	let ver;
	try {
		ver = await pi.exec("rtk", ["--version"], { timeout: REWRITE_TIMEOUT_MS });
	} catch {
		reportRtkUnavailable("rtk binary not found in PATH");
		console.warn("[rtk] rtk binary not found in PATH — extension disabled");
		return;
	}
	if (ver.killed || ver.code !== 0) {
		reportRtkUnavailable("rtk binary not found in PATH");
		console.warn("[rtk] rtk binary not found in PATH — extension disabled");
		return;
	}

	// Warn and bail if rtk predates 0.25.0 (when `rtk rewrite` was introduced).
	const parsed = parseSemver(ver.stdout.replace(/^rtk\s+/, ""));
	if (parsed) {
		const [major, minor] = parsed;
		if (major === 0 && minor < MIN_SUPPORTED_RTK_MINOR) {
			const version = parsed.join(".");
			reportRtkUnavailable(`rtk ${version} is too old (need >= 0.25.0)`);
			console.warn(`[rtk] rtk ${version} is too old (need >= 0.25.0) — extension disabled`);
			return;
		}
	}

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (!isBashToolCallEvent(event)) return;

			const cmd = event.input.command;
			if (typeof cmd !== "string" || cmd.trim() === "") return;

			if (cmd.startsWith("rtk ")) return;
			if (process.env.RTK_DISABLED === "1") return;
			// A frozen input was already authorized/immutably bound by an earlier
			// handler (for example the orchestrator policy). Never unfreeze or
			// mutate it, and do not invoke rtk for it.
			if (isFrozenInvocation(event)) return;
			if (!isAllowedSimpleReadOnlyCommand(cmd)) return;

			// Delegate to RTK.
			const rewritten = await rewriteCommand(pi, cmd, ctx.signal);
			if (rewritten && rewritten !== cmd && !isFrozenInvocation(event)) {
				event.input.command = rewritten;
			}
		} catch {
			// Fail open: never block execution on an unexpected error, and never
			// log command contents or subprocess diagnostics.
			console.warn("[rtk] unexpected error in tool_call handler; passing through command");
			return;
		}
	});
}
