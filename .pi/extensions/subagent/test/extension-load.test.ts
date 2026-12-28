// Regression guard: every vendored extension must load under a strict ESM
// loader.
//
// pi loads extensions through jiti, whose CJS interop resolves missing named
// exports lazily — a module importing a symbol that pi 1.0 removed (e.g.
// `complete` from pi-ai) still "loads" through jiti and only fails when the
// code path runs. Importing the modules here with `node --test` uses the real
// ESM linker, so a removed import fails at load time and this test goes red.
//
// Importing these modules has no side effects: each only evaluates its factory
// definition and its constant tables; nothing touches the filesystem, the
// network or pi's session state until the factory is called with an API.
//
// todos.ts was previously deliberately absent: it used a TypeScript parameter
// property, which node's strip-only loader rejects
// (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) even though pi's jiti loader accepts it.
// Removing that property for the todos-tool dedup also uncovered a genuine
// strict-ESM bug the exclusion had been hiding — `TUI` is a type-only export of
// pi-tui and was imported as a value — so todos.ts is listed here now.

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const EXTENSIONS = [
	"../../git-checkpoint.ts",
	"../../jira/index.ts",
	"../../mcp-servers.ts",
	"../../onboarding/index.ts",
	"../../orchestrator/index.ts",
	"../../rtk.ts",
	"../../review.ts",
	"../../session-cost/index.ts",
	"../../todos.ts",
	"../../web-search.ts",
	"../index.ts",
] as const;

// Extension tree files that are not entry points themselves but get imported
// by one at runtime; same rationale, they must link under the real ESM
// loader. The exports an importer will use are named, so an accidental drop
// of one fails here instead of at wiring time.
const MODULES: Record<string, string[]> = {
	"../handoff.ts": [
		"buildChildRpcPiArgs",
		"buildChildSystemPrompt",
		"countSessionLines",
		"forkLiveBranch",
		"getPiInvocationParts",
		"requireExistingSession",
		"resolveChildExtensionPath",
		"seedLineageSession",
		"usesSessionFile",
	],
	"../../onboarding/constants.ts": ["preferenceValueLabel"],
	"../../onboarding/fs-safe.ts": [
		"OnboardingConfigError",
		"assertSafeTargetPath",
		"atomicWriteJson",
		"atomicWriteRaw",
		"createBackup",
		"fileExistsRegular",
		"fileSize",
		"isRecord",
		"readJsonObjectSnapshot",
		"readRawSnapshot",
		"removeFileIfExists",
		"sanitizeTimestamp",
		"serializeJson",
	],
	"../../onboarding/models.ts": [
		"availableModelGroups",
		"flattenProviderModels",
		"formatModelLabel",
		"groupModelsByProvider",
		"isAvailableModel",
		"modelKey",
		"normalizeRegistryModels",
	],
	"../../onboarding/draft.ts": [
		"cloneDraft",
		"createDefaultDraft",
		"hydrateDraft",
		"isRoleName",
		"nextStep",
		"previousStep",
		"resumeStepFor",
		"sanitizeDraft",
		"stepsForMode",
	],
	"../../onboarding/config.ts": [
		"applyOnboardingPlan",
		"buildOnboardingPlan",
		"describeSettingsTarget",
		"formatReloadGuidance",
		"onboardingStatePath",
		"readTargetDelegationBase",
		"readTargetSettingsBase",
		"resolveConfigTarget",
		"validateDelegationDocument",
		"validateDelegationLayer",
		"validateMcpDocument",
		"validateSettingsDocument",
	],
	"../../onboarding/state.ts": [
		"hasConfiguredUserDefaults",
		"initialOnboardingState",
		"isOnboardingExcludedEnvironment",
		"markCompleted",
		"markDismissed",
		"markInProgress",
		"markReminded",
		"onboardingStateFile",
		"readOnboardingState",
		"resolveRemindCooldownMs",
		"shouldPromptOnStartup",
		"updateOnboardingState",
		"validateOnboardingState",
		"writeOnboardingState",
	],
	"../../onboarding/integrations.ts": [
		"checkIntegrationLocally",
		"checkIntegrationsLocally",
		"formatIntegrationGuide",
		"formatIntegrationResults",
		"runIntegrationFlow",
	],
	"../../onboarding/ui.ts": [
		"createOnboardingDashboardComponent",
		"dashboardInitialStep",
		"renderProgressBar",
	],
	"../../onboarding/flow.ts": [
		"handleSessionStart",
		"onboardingStateLocation",
		"runOnboardingCommand",
		"runOnboardingWizard",
		"usageText",
	],
	"../../orchestrator/compact-snapshot.ts": ["buildCompactSnapshot"],
	"../../orchestrator/config.ts": ["gateConfigCanAct", "gateConfigPath", "normalizeGateConfig", "readGateConfig"],
	"../../orchestrator/credentials.ts": ["authSourceFromRegistry", "credentialFix", "providerEnvVar"],
	"../../orchestrator/delegation.ts": [
		"DELEGATION_MODES",
		"DELEGATION_SECTION",
		"DELEGATION_CONFIG_BASENAME",
		"DELEGATION_ENV",
		"DELEGATION_CONFIG_ENV",
		"DEFAULT_ROLES",
		"DEFAULT_DELEGATION_CONFIG",
		"RECORD_REVIEW_TOOL",
		"MAIN_REVIEW_VERDICTS",
		"readDelegationConfig",
		"classifyTurn",
		"createDelegationState",
		"resetTurnState",
		"reclassifyTurn",
		"countChangedLines",
		"extractEditInfo",
		"evaluateDiscovery",
		"evaluateParentWrite",
		"isReadOnlyBashAllowed",
		"explainWorkerReadOnlyBashBlock",
		"isReviewFile",
		"isReviewInspectionBashCommand",
		"isCommitOrPrCommand",
		"isDocOnlyFile",
		"isVerifyCommand",
		"evaluateSubagentCall",
		"recordSteer",
		"recordFileMutation",
		"recordPassedCommand",
		"recordReviewInspection",
		"recordMainModelReview",
		"recordChildSettled",
		"clearDirtyState",
		"evaluateCompletionGate",
		"formatDelegationSection",
		"formatDelegationStatus",
		"formatTurnDirective",
	],
	"../../orchestrator/delegation-runtime.ts": ["DELEGATION_TURN_MESSAGE_TYPE", "registerDelegationRuntime"],
	"../../orchestrator/advisor.ts": [
		"advisorSkipReason",
		"buildAdvisorDigest",
		"consultAdvisor",
		"detectAdvisorTrigger",
		"formatAdvisorRecord",
		"formatAdvisorSection",
		"gateTriggerKey",
		"loopTriggerKey",
		"readAdvisorState",
		"redactSecrets",
		"toPiUsage",
	],
	"../../orchestrator/events.ts": ["ORCHESTRATOR_CUSTOM_TYPES", "publishOrchestrationEvent", "subscribeOrchestrationEvent"],
	"../../orchestrator/gate.ts": [
		"evaluateGate",
		"formatLoopVerdict",
		"formatVerdict",
		"readGateHistory",
		"reconstructGateState",
		"scanEditVerification",
		"scanFailures",
	],
	"../../orchestrator/role.ts": ["ORCHESTRATOR_ROLE", "isWorkerRole", "resolveOrchestratorRole"],
	"../../orchestrator/loop.ts": [
		"createLoopState",
		"evaluateLoop",
		"invocationLabel",
		"loopBlockReason",
		"loopSignature",
		"recordCall",
		"recordResult",
		"resetLoopState",
		"resetLoopTurn",
		"resultSignature",
	],
	"../../orchestrator/todo-state.ts": ["readOpenTodos", "todoDirectory"],
	"../../orchestrator/verify.ts": [
		"boundVerificationOutput",
		"classifyVerification",
		"runVerification",
		"verificationFailedOpen",
		"verificationInvocation",
	],
	"../../orchestrator/workspace.ts": [
		"buildPeerMessage",
		"buildPresence",
		"buildReservationPaths",
		"canonicalPath",
		"formatPeerMessage",
		"globToRegExp",
		"listPresence",
		"liveReservations",
		"markMessageDelivered",
		"presenceHeartbeatMs",
		"presenceIsLive",
		"pruneDeliveredMarkers",
		"readInbox",
		"readPresence",
		"readWorkspaceBranch",
		"readReservations",
		"releaseReservations",
		"reservationPathMatches",
		"reservationPathsOverlap",
		"reservePaths",
		"resolveWorkspaceScope",
		"validatePeerMessage",
		"validatePresence",
		"validateReservation",
		"withWorkspaceLock",
		"writePeerMessage",
		"writePresence",
	],
	"../../orchestrator/workspace-runtime.ts": ["registerWorkspace"],
	"../../orchestrator/worklog.ts": [
		"WORKLOG_VERSION",
		"WORKLOG_DIRNAME",
		"ENTRIES_DIRNAME",
		"CURSORS_DIRNAME",
		"META_FILENAME",
		"DEFAULT_WORKLOG_TTL_MS",
		"DEFAULT_WORKLOG_READ_LIMIT",
		"MAX_WORKLOG_SUMMARY_BYTES",
		"MAX_WORKLOG_WHY_BYTES",
		"MAX_WORKLOG_SCOPE_ITEMS",
		"MAX_WORKLOG_SCOPE_ITEM_BYTES",
		"MAX_WORKLOG_EVIDENCE_ITEMS",
		"MAX_WORKLOG_EVIDENCE_ITEM_BYTES",
		"MAX_WORKLOG_ENTRY_BYTES",
		"WORKLOG_KINDS",
		"worklogRootDir",
		"worklogRunDir",
		"worklogMetaPath",
		"worklogEntriesDir",
		"worklogCursorsDir",
		"worklogCursorPath",
		"resolveWorklogRegistryDir",
		"validateWorklogMeta",
		"validateWorklogEntry",
		"validateWorklogCursor",
		"startWorklogRun",
		"getWorklogMeta",
		"updateWorklogMeta",
		"listWorklogRuns",
		"deleteWorklogRun",
		"postWorklogEntry",
		"advanceWorklogCursor",
		"readWorklogEntries",
		"formatWorklogDigestWithCursor",
		"formatWorklogDigest",
		"sweepExpiredWorklogs",
	],
	"../../orchestrator/worklog-runtime.ts": [
		"WORKLOG_TOOL",
		"WORKLOG_DIGEST_MESSAGE_TYPE",
		"WORKLOG_DIGEST_KINDS",
		"MAX_WORKLOG_DIGEST_ENTRIES",
		"MAX_WORKLOG_DIGEST_BYTES",
		"registerWorklogRuntime",
	],
	"../../session-cost/cost.ts": [
		"createTranscriptCostCache",
		"formatCurrency",
		"formatCwdForFooter",
		"formatSessionCostStatus",
		"formatTokens",
		"readSubagentSessionCost",
		"renderSessionCostFooterLines",
		"sumMainSessionCost",
		"summarizeMainSessionUsage",
	],
	"../plan.ts": [
		"buildPlan",
		"cancelPlan",
		"cancelPlanStep",
		"failPlanStep",
		"markStepLaunched",
		"queuedStopCandidates",
		"readyStepIds",
		"reconcilePlan",
		"resolvePlan",
		"settlePlanStep",
	],
	"../report.ts": [
		"boundChildReport",
		"buildChildTaskPrompt",
		"buildRunReport",
		"parseChildReportText",
		"readReportHead",
		"resolveChildReport",
		"validateChildReport",
		"writeReportArtifact",
	],
	"../../orchestrator/policy.ts": [
		"POLICY_SKILL_WORKFLOW_ENTRY_TYPE",
		"DEFAULT_USER_ONLY_SKILLS",
		"ALL_CAPABILITIES",
		"discoverUserOnlySkills",
		"parseUserSkillSlashCommand",
		"detectLockedSkillAccess",
		"detectHostIntegrityViolation",
		"detectRequiredCapabilities",
		"buildCapabilityPromptTitle",
		"createPolicySession",
	],
	"../../orchestrator/skill-workflow.ts": [
		"SkillWorkflowStore",
		"isExplicitSkillUserSource",
		"parseSkillWorkflowCommand",
		"reconstructSkillWorkflows",
	],
	"../../orchestrator/policy-files.ts": [
		"createPolicyFileLoader",
		"defaultGlobalPolicyFile",
		"resolveRepoPolicyContext",
		"sessionPolicyFile",
		"writePolicyFileAtomic",
	],
	"../attach-cli.ts": [
		"TranscriptAccumulator",
		"loadInitialTranscript",
		"runAttachSubagentCli",
	],
	"../inspector.ts": [
		"TranscriptAccumulator",
		"loadInitialTranscript",
		"createInspectorComponent",
		"openSubagentInspector",
		"runAttachSubagentCli",
	],
	"../rpc-supervisor.ts": ["createChildActivityTracker", "defaultSpawnRpc", "startRpcWorker"],
	"../shell.ts": ["shellQuote"],
};

for (const relative of EXTENSIONS) {
	test(`extension ${relative} loads under strict ESM`, async () => {
		const specifier = new URL(relative, import.meta.url).href;
		const module = (await import(specifier)) as { default?: unknown };
		assert.equal(typeof module.default, "function", `${relative} must export a default extension factory`);
	});
}

// A module may also export a *value* the linker has to resolve, not a function.
// `ORCHESTRATOR_ROLE` is the process role resolved once at module load; an
// importer that got `undefined` instead would treat every process as a parent,
// which is the bug the module exists to fix. Listed separately so every other
// named export stays pinned to a function.
const CONSTANT_EXPORTS: Record<string, string[]> = {
	"../../orchestrator/role.ts": ["ORCHESTRATOR_ROLE"],
	"../../orchestrator/credentials.ts": ["PROVIDER_ENV_VARS"],
	// The entry-type constant is a table, not a function, and `events.ts` is the
	// module both the index and `compact-snapshot.ts` import it from; pinning it
	// here means a dropped export fails at load rather than at send time.
	"../../orchestrator/events.ts": ["ORCHESTRATOR_CUSTOM_TYPES"],
	"../../orchestrator/compact-snapshot.ts": ["MAX_COMPACT_SNAPSHOT_BYTES"],
	"../../orchestrator/delegation.ts": [
		"DELEGATION_MODES",
		"DELEGATION_SECTION",
		"DELEGATION_CONFIG_BASENAME",
		"DELEGATION_ENV",
		"DELEGATION_CONFIG_ENV",
		"DEFAULT_ROLES",
		"DEFAULT_DELEGATION_CONFIG",
		"RECORD_REVIEW_TOOL",
		"MAIN_REVIEW_VERDICTS",
	],
	"../../orchestrator/delegation-runtime.ts": ["DELEGATION_TURN_MESSAGE_TYPE"],
	"../../orchestrator/worklog.ts": [
		"WORKLOG_VERSION",
		"WORKLOG_DIRNAME",
		"ENTRIES_DIRNAME",
		"CURSORS_DIRNAME",
		"META_FILENAME",
		"DEFAULT_WORKLOG_TTL_MS",
		"DEFAULT_WORKLOG_READ_LIMIT",
		"MAX_WORKLOG_SUMMARY_BYTES",
		"MAX_WORKLOG_WHY_BYTES",
		"MAX_WORKLOG_SCOPE_ITEMS",
		"MAX_WORKLOG_SCOPE_ITEM_BYTES",
		"MAX_WORKLOG_EVIDENCE_ITEMS",
		"MAX_WORKLOG_EVIDENCE_ITEM_BYTES",
		"MAX_WORKLOG_ENTRY_BYTES",
		"WORKLOG_KINDS",
	],
	"../../orchestrator/worklog-runtime.ts": [
		"WORKLOG_TOOL",
		"WORKLOG_DIGEST_MESSAGE_TYPE",
		"WORKLOG_DIGEST_KINDS",
		"MAX_WORKLOG_DIGEST_ENTRIES",
		"MAX_WORKLOG_DIGEST_BYTES",
	],
	"../../orchestrator/policy.ts": [
		"POLICY_SKILL_WORKFLOW_ENTRY_TYPE",
		"DEFAULT_USER_ONLY_SKILLS",
		"ALL_CAPABILITIES",
	],
	"../../orchestrator/skill-workflow.ts": [
		"POLICY_SKILL_WORKFLOW_ENTRY_TYPE",
		"SKILL_WORKFLOW_CONTRACT_VERSION",
	],
	"../../orchestrator/policy-files.ts": ["POLICY_FILE_BASENAME", "POLICY_FILE_VERSION"],
};

for (const [relative, exports] of Object.entries(MODULES)) {
	test(`module ${relative} loads under strict ESM`, async () => {
		const specifier = new URL(relative, import.meta.url).href;
		const module = (await import(specifier)) as Record<string, unknown>;
		for (const name of exports) {
			if (CONSTANT_EXPORTS[relative]?.includes(name)) {
				assert.ok(module[name] !== undefined, `${relative} must export the constant ${name}`);
				continue;
			}
			assert.equal(typeof module[name], "function", `${relative} must export ${name}`);
		}
	});
}

test("project settings enable notices.cacheMisses", async () => {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
	const settingsRaw = await readFile(path.join(repoRoot, ".pi/settings.json"), "utf8");
	const settings = JSON.parse(settingsRaw) as { notices?: { cacheMisses?: unknown } };
	assert.equal(settings.notices?.cacheMisses, true);
});

test("extensions use public pi.appendUsage with no private sessionManager cast", async () => {
	const extensionsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
	const files: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "test") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.name.endsWith(".ts")) files.push(full);
		}
	};
	await walk(extensionsRoot);
	assert.ok(files.length > 0, "expected extension TypeScript files");
	for (const file of files) {
		const content = await readFile(file, "utf8");
		assert.equal(
			/sessionManager\s+as\s+unknown\s+as\s*\{[^}]*appendUsage/s.test(content),
			false,
			`${path.relative(extensionsRoot, file)} must not cast sessionManager for appendUsage`,
		);
		assert.equal(
			/\bmanager\.appendUsage\b/.test(content),
			false,
			`${path.relative(extensionsRoot, file)} must not call private sessionManager.appendUsage`,
		);
	}
});
