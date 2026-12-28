// Non-protected worker UI prompt bridge: clamps prompts, fails closed without
// a UI or while shutting down/cancelled, and writes extension_ui_response
// through the JSONL transport. Protected authorization/policy flows are routed
// before this bridge.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RpcWorkerUiHooks } from "./messages.ts";

const UI_PROMPT_TRUNCATE_SUFFIX = "… (truncated)";

export function clampUiPromptText(
	text: string,
	opts?: { maxLines?: number; maxChars?: number },
): string {
	const maxLines = Math.max(1, Math.floor(opts?.maxLines ?? 6));
	const maxChars = Math.max(1, Math.floor(opts?.maxChars ?? 400));
	const lines = text.split(/\r?\n/);
	if (lines.length <= maxLines && text.length <= maxChars) {
		return text;
	}
	if (maxChars <= UI_PROMPT_TRUNCATE_SUFFIX.length) {
		return UI_PROMPT_TRUNCATE_SUFFIX.slice(0, maxChars);
	}
	const charBudget = maxChars - UI_PROMPT_TRUNCATE_SUFFIX.length;
	let clipped = lines.slice(0, maxLines).join("\n");
	if (clipped.length > charBudget) {
		clipped = clipped.slice(0, charBudget);
	}
	clipped = clipped.replace(/[\s\n]+$/, "");
	if (!clipped) {
		return UI_PROMPT_TRUNCATE_SUFFIX;
	}
	const clippedLineCount = clipped.split("\n").length;
	const separator =
		clippedLineCount < maxLines && clipped.length + 1 + UI_PROMPT_TRUNCATE_SUFFIX.length <= maxChars
			? "\n"
			: " ";
	if (clipped.length + separator.length + UI_PROMPT_TRUNCATE_SUFFIX.length <= maxChars) {
		return `${clipped}${separator}${UI_PROMPT_TRUNCATE_SUFFIX}`;
	}
	const trimmed = clipped
		.slice(0, Math.max(0, maxChars - separator.length - UI_PROMPT_TRUNCATE_SUFFIX.length))
		.replace(/[\s\n]+$/, "");
	return trimmed ? `${trimmed}${separator}${UI_PROMPT_TRUNCATE_SUFFIX}` : UI_PROMPT_TRUNCATE_SUFFIX;
}

export interface UiPromptBridge {
	handle(record: Record<string, unknown>): Promise<void>;
}

export function createUiPromptBridge(input: {
	runId: string;
	getCtx?: () => ExtensionContext | undefined;
	isShuttingDown?: () => boolean;
	isCancelled: () => boolean;
	uiHooks?: RpcWorkerUiHooks;
	writeStdin: (payload: Record<string, unknown>) => boolean | void;
}): UiPromptBridge {
	const options = input;
	const writeStdin = (payload: Record<string, unknown>): void => {
		input.writeStdin(payload);
	};
	const handle = async (record: Record<string, unknown>): Promise<void> => {
		const id = typeof record.id === "string" ? record.id : "";
		const method = typeof record.method === "string" ? record.method : "";
		if (!method) return;
		const ctx = options.getCtx?.();
		const hasUI = Boolean(ctx?.hasUI && ctx.ui) && !input.isCancelled() && !(options.isShuttingDown?.() ?? false);

		// Fire-and-forget UI methods never expect extension_ui_response
		if (method === "notify") {
			if (hasUI && typeof ctx?.ui?.notify === "function") {
				const msg = typeof record.message === "string" ? record.message : "";
				const notifyType =
					record.notifyType === "warning" || record.notifyType === "error" || record.notifyType === "info"
						? record.notifyType
						: "info";
				ctx.ui.notify(msg, notifyType);
			}
			return;
		}
		if (method === "setStatus" || method === "setWidget" || method === "setTitle" || method === "set_editor_text") {
			return;
		}

		if (!id) return;

		// Fail closed when headless or shutting down / cancelled
		if (!hasUI || !ctx?.ui) {
			if (method === "confirm") {
				writeStdin({ type: "extension_ui_response", id, confirmed: false });
			} else {
				writeStdin({ type: "extension_ui_response", id, cancelled: true });
			}
			return;
		}

		const title = typeof record.title === "string" ? record.title : undefined;
		const timeout = typeof record.timeout === "number" && Number.isFinite(record.timeout) ? record.timeout : undefined;
		const dialogOpts = timeout !== undefined ? { timeout } : undefined;

		await Promise.resolve(
			options.uiHooks?.onWorkerUiPromptStart?.({ runId: options.runId, requestId: id, method, title }),
		).catch(() => undefined);

		let responsePayload: Record<string, unknown> =
			method === "confirm"
				? { type: "extension_ui_response", id, confirmed: false }
				: { type: "extension_ui_response", id, cancelled: true };

		try {
			if (method === "confirm") {
				const safeTitle = clampUiPromptText(title ?? "Confirm");
				const message = typeof record.message === "string" ? record.message : "";
				const safeMessage = clampUiPromptText(message, { maxLines: 4, maxChars: 240 });
				const confirmed = await ctx.ui.confirm(safeTitle, safeMessage, dialogOpts);
				responsePayload = { type: "extension_ui_response", id, confirmed: Boolean(confirmed) };
			} else if (method === "select") {
				const safeTitle = clampUiPromptText(title ?? "Select");
				const opts = Array.isArray(record.options)
					? record.options.filter((o): o is string => typeof o === "string")
					: [];
				const selected = await ctx.ui.select(safeTitle, opts, dialogOpts);
				if (typeof selected === "string") {
					responsePayload = { type: "extension_ui_response", id, value: selected };
				}
			} else if (method === "input") {
				const placeholder = typeof record.placeholder === "string" ? record.placeholder : undefined;
				const value = await ctx.ui.input(title ?? "Input", placeholder, dialogOpts);
				if (typeof value === "string") {
					responsePayload = { type: "extension_ui_response", id, value };
				}
			} else if (method === "editor") {
				const prefill = typeof record.prefill === "string" ? record.prefill : undefined;
				const value = await ctx.ui.editor(title ?? "Edit", prefill);
				if (typeof value === "string") {
					responsePayload = { type: "extension_ui_response", id, value };
				}
			}
		} catch {
			// Fail closed with default responsePayload
		} finally {
			await Promise.resolve(
				options.uiHooks?.onWorkerUiPromptEnd?.({ runId: options.runId, requestId: id, method }),
			).catch(() => undefined);
			writeStdin(responsePayload);
		}
	};
	return { handle };
}
