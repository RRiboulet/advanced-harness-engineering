// Compatibility export surface preserved from index.ts for existing tests.
// Defines the __test__ object only; production code never calls these helpers.

import { readBooleanEnv, readIntEnv, readNonNegativeIntEnv, resolveModel } from "../configuration.ts";
import { holdsChild, isTerminal } from "../domain/run.ts";
import { isReadOnlySubagentRole, textFromAssistant } from "../domain/run-text.ts";
import { writeJsonAtomic } from "../persistence/coordinator.ts";
import { formatDuration, listRow, runSummary, truncateToolText } from "../presentation/run-view.ts";
import {
	abortableDelay,
	attachFlagValue,
	isSameOrDescendant,
	resolveManagementExposure,
	resolveWaitTimeout,
	startRepeatingRefresh,
	tmuxSessionName,
	updateAttachCommand,
	validateCwd,
} from "../runtime/helpers.ts";
import { shellQuote } from "../shell.ts";
import { showsPane, statusDetail } from "../status.ts";
import { runDirOwnsLiveTranscript } from "../worker-owner.ts";

export const __test__ = {
	abortableDelay,
	attachFlagValue,
	formatDuration,
	holdsChild,
	isReadOnlySubagentRole,
	isSameOrDescendant,
	isTerminal,
	listRow,
	readBooleanEnv,
	readIntEnv,
	readNonNegativeIntEnv,
	resolveManagementExposure,
	resolveModel,
	resolveWaitTimeout,
	runDirOwnsLiveTranscript,
	runSummary,
	shellQuote,
	startRepeatingRefresh,
	statusDetail,
	showsPane,
	textFromAssistant,
	tmuxSessionName,
	truncateToolText,
	updateAttachCommand,
	validateCwd,
	writeJsonAtomic,
};
