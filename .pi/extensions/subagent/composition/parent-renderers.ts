// Compatibility message and review-entry renderer registration for the parent.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { RESULT_MESSAGE_TYPE, REVIEW_RESULT_ENTRY_TYPE } from "../notifications.ts";

export function registerParentRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(RESULT_MESSAGE_TYPE, (message, _options, theme) => {
		const details = message.details as { status?: string } | undefined;
		const icon =
			details?.status === "completed"
				? theme.fg("success", "✓")
				: details?.status === "failed"
					? theme.fg("error", "✗")
					: theme.fg("warning", "●");
		return new Text(`${icon} ${String(message.content)}`, 0, 0);
	});

	pi.registerEntryRenderer?.(REVIEW_RESULT_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as { status?: string; content?: string } | undefined;
		const icon =
			data?.status === "completed"
				? theme.fg("success", "✓")
				: data?.status === "failed"
					? theme.fg("error", "✗")
					: theme.fg("warning", "●");
		return new Text(`${icon} ${String(data?.content ?? "")}`, 0, 0);
	});
}
