// Compatibility export surface preserved from index.ts for existing tests.
// Defines the __test__ object only; production code never calls these helpers.

import { readBooleanEnv, readIntEnv, readNonNegativeIntEnv, resolveModel } from "../configuration.ts";
import { holdsChild, isTerminal } from "../domain/run.ts";
import { isReadOnlySubagentRole, textFromAssistant, truncateToolText } from "../domain/run-text.ts";
import { formatDuration, listRow, runSummary } from "../presentation/run-view.ts";
import {
	isSameOrDescendant,
	resolveManagementExposure,
	startRepeatingRefresh,
	validateCwd,
} from "../runtime/helpers.ts";
import { shellQuote } from "../shell.ts";
import { showsPane, statusDetail } from "../status.ts";
import { runDirOwnsLiveTranscript } from "../worker-owner.ts";

export const __test__ = {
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
	runDirOwnsLiveTranscript,
	runSummary,
	shellQuote,
	startRepeatingRefresh,
	statusDetail,
	showsPane,
	textFromAssistant,
	truncateToolText,
	validateCwd,
};
