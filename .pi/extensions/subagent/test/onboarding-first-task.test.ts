// Wave 6 R6 (ticket wave6-08): guided real first task in the user's own
// repository. These fixtures drive the real onboarding extension/command with
// scripted native prompts, a disposable repository, and the owning verification
// command; no live model/provider, network call, or real profile is used.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import onboardingExtension from "../../onboarding/index.ts";
import {
	FIRST_TASK_EXAMPLE_TASK,
	FIRST_TASK_RUN_VERIFICATION_OPTION,
	assessFirstTaskCommandDisplay,
	buildFirstTaskHandoffPrompt,
	formatFirstTaskStrictReadinessLines,
	readFirstTaskVerificationPlan,
	runFirstTaskFlow,
	sanitizeFirstTaskText,
} from "../../onboarding/first-task.ts";
import { createDefaultDraft } from "../../onboarding/draft.ts";
import {
	createOnboardingDashboardComponent,
	type DashboardEnvironment,
} from "../../onboarding/ui.ts";
import {
	createOnboardingHost,
	createTempWorkspace,
	key,
	writeJson,
} from "./onboarding-harness.ts";

const NOW = () => new Date("2026-01-01T00:00:00.000Z");
const RUN_VERIFY = FIRST_TASK_RUN_VERIFICATION_OPTION;
const SECRET_SK = "sk-live-secret-1234567890abcdef";
const SECRET_GH = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
const SECRET_URL = "https://alice:supersecret@example.com/repo.git";
const SECRET_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature";

function setupHost(
	ws: ReturnType<typeof createTempWorkspace>,
	options: {
		env?: NodeJS.ProcessEnv;
		trusted?: boolean;
		selectAnswers?: (string | undefined)[];
		confirmAnswers?: boolean[];
		inputAnswers?: (string | undefined)[];
		deps?: Record<string, unknown>;
	} = {},
) {
	const host = createOnboardingHost({
		cwd: ws.cwd,
		trusted: options.trusted ?? true,
		modelRegistry: { getAvailable: () => [] },
		selectAnswers: options.selectAnswers,
		confirmAnswers: options.confirmAnswers,
		inputAnswers: options.inputAnswers,
	});
	const editorTexts: string[] = [];
	(host.host.ctx.ui as unknown as { setEditorText: (text: string) => void }).setEditorText = (text) => {
		editorTexts.push(text);
	};
	onboardingExtension(host.host.pi, {
		agentDir: () => ws.agentDir,
		env: options.env ?? {},
		now: NOW,
		...(options.deps ?? {}),
	});
	return { host, editorTexts };
}

function initDisposableRepo(ws: ReturnType<typeof createTempWorkspace>, files: Record<string, string> = {}): void {
	const git = spawnSync("git", ["init", "-q"], { cwd: ws.cwd, encoding: "utf8" });
	assert.equal(git.status, 0, `git init failed: ${git.stderr}`);
	for (const [rel, content] of Object.entries(files)) {
		const target = path.join(ws.cwd, rel);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
}

function configureVerification(
	ws: ReturnType<typeof createTempWorkspace>,
	command: string,
	extra: Record<string, unknown> = {},
): void {
	writeJson(path.join(ws.cwd, ".pi", "orchestrator.json"), {
		verification: { command, timeoutMs: 20_000, maxOutputBytes: 4_000, ...extra },
	});
}

function verifiedRepo(ws: ReturnType<typeof createTempWorkspace>): void {
	initDisposableRepo(ws, {
		"note.txt": "hello from the disposable repo\n",
		"verify.mjs": [
			'import { readFileSync } from "node:fs";',
			'const text = readFileSync("note.txt", "utf8");',
			'if (!text.includes("hello")) { console.error("missing greeting"); process.exit(1); }',
			'console.log("verification-ran-ok");',
			"",
		].join("\n"),
	});
	configureVerification(ws, "node verify.mjs");
}

function readAgentFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const target = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...readAgentFiles(target));
		else out.push(`${target}:${readFileSync(target, "utf8")}`);
	}
	return out;
}

function dashboardEnv(ws: ReturnType<typeof createTempWorkspace>, overrides: Partial<DashboardEnvironment> = {}): DashboardEnvironment {
	return {
		draft: createDefaultDraft(),
		startStep: "welcome",
		lastCompletedStep: null,
		trusted: true,
		agentDir: ws.agentDir,
		projectDir: path.join(ws.cwd, ".pi"),
		modelGroups: [],
		availableTools: ["read", "bash", "edit"],
		roleBase: {},
		currentDefaults: {},
		currentEffectiveThinking: "medium",
		currentDelegationMode: "warn",
		integrationResults: {},
		buildPreview: () => ({ ok: true, errors: [], lines: [] }),
		...overrides,
	};
}

function readyReport(candidate: Record<string, unknown>): Record<string, unknown> {
	return {
		version: 1,
		kind: "wave3-r5-strict-readiness-report",
		ready: true,
		status: "ready",
		vetoed: false,
		vetoes: [],
		gates: [
			{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
			{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
			{ id: "review", order: 3, name: "review", passed: true, status: "passed", summary: "review passed", vetoes: [] },
			{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
		],
		candidate,
		profile: { name: "strict", policyVersion: "strict-policy/v1", policyDigest: candidate.policyDigest, optInOnly: true },
		artifactDigest: "d".repeat(64),
		artifact: {
			status: "ok",
			candidateId: candidate.id,
			digest: "d".repeat(64),
			schema: "wave3-r5-strict-evidence-artifact",
			environmentDigest: "1".repeat(64),
			versions: null,
			loadObservations: [],
		},
		commands: [
			{
				id: "focused",
				executable: "node",
				args: ["--test", "focused.test.ts"],
				cwd: ".",
				expectedTests: 1,
				successPattern: null,
				status: "passed",
				exitCode: 0,
				outputDigest: "e".repeat(64),
				summary: "focused passed",
			},
		],
		attestations: [
			{
				check: "focused",
				status: "passed",
				reason: "ok",
				executed: true,
				exitCode: 0,
				timedOut: false,
				truncated: false,
				expectedTests: 1,
				observedTests: 1,
				outputDigest: "e".repeat(64),
				resultDigest: "f".repeat(64),
				configDigest: "2".repeat(64),
				commandDigest: "3".repeat(64),
				envDigest: "4".repeat(64),
				isolation: { available: true, mechanism: "bubblewrap", detail: "ok" },
			},
		],
		coverage: { files: 1, trackedFiles: 1, untrackedFiles: 0, deletedFiles: 0, symlinks: 0, commands: 1, checks: 1 },
		unresolvedP3: [],
		deferredFindings: [],
		limitations: ["Strict profile is opt-in only."],
		progress: {
			status: "active",
			candidateIdentity: candidate.id,
			elapsedMs: 1,
			usage: null,
			overrun: null,
			stop: null,
			lastMilestone: null,
			unknownReasons: [],
			unrunWork: [],
			unrunWorkTruncated: false,
		},
		scope: {
			strictProfile: "opt-in-only",
			readiness: "ready",
			release: { approved: false, status: "not-approved" },
			promotion: { granted: false, status: "not-promoted", defaultMode: "warn", adaptiveGuidance: false },
			note: "Readiness is not release approval or default promotion.",
		},
	};
}

test("first task flow hands off a real repository task only with consent and reports the real configured command outcome", async () => {
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const task = "Add the greeting line to note.txt";
		const { host, editorTexts } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				"Hand off to Pi editor (asks before; nothing auto-sent)",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: [task],
			confirmAnswers: [true, true],
		});

		await host.host.runCommand("onboarding", "first-task");

		assert.equal(editorTexts.length, 1, "handoff placed one prompt in the native editor");
		const prompt = editorTexts[0]!;
		assert.match(prompt, /Add the greeting line to note\.txt/);
		assert.doesNotMatch(prompt, /role|delegation|skill/i, "newcomer path must not require role/skill/delegation knowledge");
		assert.equal(host.host.messages.length, 0, "handoff never auto-sends a model request");

		assert.equal(host.confirmCalls[0]!.title, "Hand off first task to Pi editor?");
		assert.equal(host.confirmCalls[1]!.title, "Run configured verification?");
		const confirmMessage = host.confirmCalls[1]!.message;
		assert.ok(confirmMessage.includes("node verify.mjs"), "confirmation shows the exact command");
		assert.ok(confirmMessage.includes(`Working directory (exact): ${ws.cwd}`), "confirmation binds the exact cwd");
		assert.match(confirmMessage, /timeoutMs=20000/);
		assert.match(confirmMessage, /maxOutputBytes=4000/);
		assert.match(confirmMessage, /successPattern=none/);
		const notifications = host.host.notifications.map((item) => item.message).join("\n");
		assert.match(notifications, /command outcome/i);
		assert.match(notifications, /exited-0/i);
		assert.match(notifications, /evidence: unknown \(not provided\)/i);
		assert.match(notifications, /verification-ran-ok/);
		assert.match(notifications, /nothing was sent|not sent|nothing was sent or executed/i);
		assert.doesNotMatch(notifications, /fresh executed/i);
		assert.doesNotMatch(notifications, /not cached/i);
		assert.doesNotMatch(notifications, /no-cache/i);
		assert.doesNotMatch(notifications, /owning verification: passed/i);
		assert.doesNotMatch(notifications, /Strict readiness/i, "strict readiness stays separate unless explicitly opted in");
		assert.equal(host.host.execCalls.length, 1, "the configured command ran once through the real host exec");
		assert.equal(host.host.execCalls[0]!.options.cwd, ws.cwd, "host exec ran in the exact trusted cwd");
		assert.equal(host.host.execCalls[0]!.command, process.platform === "win32" ? "powershell" : "bash");

		// No onboarding state/config/backup writes from the first-task flow.
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
		assert.equal(existsSync(path.join(ws.agentDir, "settings.json")), false);
		assert.equal(existsSync(path.join(ws.agentDir, "orchestrator-delegation.json")), false);
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding-backups")), false);
		assert.ok(!readAgentFiles(ws.agentDir).some((file) => file.includes(task)), "task text is never persisted");
	} finally {
		ws.cleanup();
	}
});

test("first task failure ends in honest recovery without automatic retry and asks before any rerun", async () => {
	const ws = createTempWorkspace();
	try {
		initDisposableRepo(ws, {
			"fail.mjs": [
				'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
				'const count = existsSync("runs.txt") ? Number(readFileSync("runs.txt", "utf8")) : 0;',
				'appendFileSync("runs.txt", String(count + 1));',
				'console.error("accounted failure for recovery");',
				"process.exit(1);",
				"",
			].join("\n"),
		});
		configureVerification(ws, "node fail.mjs");
		const { host } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Show recovery next steps",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Try the small change"],
			confirmAnswers: [true, false],
		});

		await host.host.runCommand("onboarding", "first-task");

		assert.equal(readFileSync(path.join(ws.cwd, "runs.txt"), "utf8"), "1", "verification ran once; declined rerun did not execute");
		const joined = host.host.notifications.map((item) => item.message).join("\n");
		assert.match(joined, /failed/i);
		assert.match(joined, /no success/i);
		assert.match(joined, /recovery/i);
		assert.match(joined, /\/review/);
		assert.match(joined, /\/undo/);
		assert.match(joined, /\/checkpoint/);
		assert.match(joined, /never retries automatically|not retried|no automatic retry/i);
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
	} finally {
		ws.cleanup();
	}
});

test("declining editor handoff leaves the editor untouched and never executes or persists", async () => {
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const { host, editorTexts } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				"Hand off to Pi editor (asks before; nothing auto-sent)",
				"Exit first task",
			],
			inputAnswers: ["Change note.txt carefully"],
			confirmAnswers: [false],
		});
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.confirmCalls.length, 1);
		assert.equal(host.confirmCalls[0]!.title, "Hand off first task to Pi editor?");
		assert.equal(editorTexts.length, 0, "declined handoff never writes editor text");
		assert.equal(host.host.messages.length, 0, "nothing is auto-sent");
		assert.ok(host.host.notifications.some((n) => /Handoff cancelled; nothing was placed or sent/i.test(n.message)));
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
		assert.equal(existsSync(path.join(ws.agentDir, "settings.json")), false);
		assert.equal(existsSync(path.join(ws.cwd, "runs.txt")), false);
	} finally {
		ws.cleanup();
	}
});

test("first task plan is unavailable for untrusted or unconfigured verification; example task never satisfies ONB-03", async () => {
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const plan = readFirstTaskVerificationPlan(ws.cwd, { trusted: true });
		assert.equal(plan.status, "available");
		assert.match(plan.source, /orchestrator\.json#verification/);
		assert.equal(readFirstTaskVerificationPlan(ws.cwd, { trusted: false }).status, "untrusted");

		// Untrusted repo config is neither read nor run.
		const untrusted = setupHost(ws, {
			trusted: false,
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Try it"],
		});
		await untrusted.host.host.runCommand("onboarding", "first-task");
		assert.equal(untrusted.host.confirmCalls.length, 0, "untrusted verification never prompts to execute");
		assert.ok(untrusted.host.host.notifications.some((n) => /not trusted/i.test(n.message)));
		assert.ok(untrusted.host.host.notifications.some((n) => /no success|unavailable/i.test(n.message)));

		// Verified example task still is labeled example-only and never satisfies ONB-03.
		const example = setupHost(ws, {
			selectAnswers: [
				"Use labeled example task (does not satisfy ONB-03)",
				RUN_VERIFY,
				"Exit first task",
			],
			confirmAnswers: [true],
		});
		const result = await runFirstTaskFlow(example.host.host.pi, example.host.host.ctx, {
			agentDir: () => ws.agentDir,
			env: {},
			now: NOW,
		});
		assert.equal(result.source, "example");
		assert.equal(result.verificationStatus, "exited-0");
		assert.equal(result.verified, false, "command exit 0 alone is not a verification or completion claim");
		assert.equal(result.satisfiesOnb03, false, "example tasks never satisfy ONB-03");
		assert.equal(result.persisted, false);
		const exampleMessages = example.host.host.notifications.map((n) => n.message).join("\n");
		assert.match(exampleMessages, /does not satisfy ONB-03/);
		assert.ok(exampleMessages.includes(FIRST_TASK_EXAMPLE_TASK));
	} finally {
		ws.cleanup();
	}

	// Unconfigured repository shows an honest next step without executing anything.
	const bare = createTempWorkspace();
	try {
		initDisposableRepo(bare, { "note.txt": "hello\n" });
		const plan = readFirstTaskVerificationPlan(bare.cwd, { trusted: true });
		assert.equal(plan.status, "not-configured");
		assert.match(plan.message, /no verification command configured/i);
		const { host } = setupHost(bare, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Small change"],
		});
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.confirmCalls.length, 0, "unconfigured verification asks for no execution");
		const joined = host.host.notifications.map((n) => n.message).join("\n");
		assert.match(joined, /no verification command configured/i);
		assert.match(joined, /orchestrator\.json/);
		assert.match(joined, /no success/i);
	} finally {
		bare.cleanup();
	}
});

test("first task redacts seeded secrets from display, editor handoff, and state; strict readiness is opt-in and separate", async () => {
	const ws = createTempWorkspace();
	try {
		initDisposableRepo(ws, {
			"secret.mjs": `console.log(${JSON.stringify(`output ${SECRET_SK} ${SECRET_GH} ${SECRET_URL} ${SECRET_BEARER}`)});\n`,
		});
		configureVerification(ws, "node secret.mjs");
		const secretTask = `Fix token ${SECRET_SK} from ${SECRET_URL} with ${SECRET_BEARER}`;
		const candidate = {
			id: "candidate-1",
			base: "a".repeat(40),
			head: "b".repeat(40),
			policyDigest: "c".repeat(64),
		};
		const report = readyReport(candidate);

		const hidden = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				"Hand off to Pi editor (asks before; nothing auto-sent)",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: [secretTask],
			confirmAnswers: [true, true],
			deps: { firstTaskStrictReadiness: { enabled: false, report, currentCandidate: candidate } },
		});
		await hidden.host.host.runCommand("onboarding", "first-task");
		const hiddenMessages = hidden.host.host.notifications.map((n) => n.message).join("\n");
		const hiddenEditor = hidden.editorTexts.join("\n");
		assert.match(hiddenMessages, /command outcome/i);
		assert.match(hiddenMessages, /exited-0/i);
		assert.doesNotMatch(hiddenMessages, /fresh executed/i);
		assert.doesNotMatch(hiddenMessages, /not cached/i);
		assert.doesNotMatch(hiddenMessages, /Strict readiness/i);
		for (const secret of [SECRET_SK, SECRET_GH, SECRET_URL, SECRET_BEARER, "supersecret", "secretpayload"]) {
			assert.ok(!hiddenMessages.includes(secret), `notification leaked ${secret}`);
			assert.ok(!hiddenEditor.includes(secret), `editor handoff leaked ${secret}`);
			assert.ok(!readAgentFiles(ws.agentDir).some((file) => file.includes(secret)), `agentDir persisted ${secret}`);
		}
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);

		const optedIn = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Small real change"],
			confirmAnswers: [true],
			deps: { firstTaskStrictReadiness: { enabled: true, report, currentCandidate: candidate } },
		});
		await optedIn.host.host.runCommand("onboarding", "first-task");
		const optedMessages = optedIn.host.host.notifications.map((n) => n.message).join("\n");
		assert.match(optedMessages, /Strict readiness \(explicit opt-in/i);
		assert.match(optedMessages, /Strict readiness: READY/);
		assert.match(optedMessages, /Release approval: not approved/);
		assert.match(optedMessages, /Default promotion: not granted/);
	} finally {
		ws.cleanup();
	}
});

test("first task strict readiness renders the shared veto-first formatter and never echoes forged approval", async () => {
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const candidate = {
			id: "candidate-1",
			base: "a".repeat(40),
			head: "b".repeat(40),
			policyDigest: "c".repeat(64),
		};
		const ready = readyReport(candidate);
		const veto = { gate: "review", code: "blocking-finding-open", summary: "open blocking finding", findingId: "P2-OPEN" };
		const notReady = {
			...ready,
			ready: false,
			status: "not-ready",
			vetoed: true,
			vetoes: [veto],
			gates: [
				{ id: "correctness", order: 1, name: "correctness", passed: true, status: "passed", summary: "acceptance passed", vetoes: [] },
				{ id: "safety", order: 2, name: "safety", passed: true, status: "passed", summary: "safety passed", vetoes: [] },
				{ id: "review", order: 3, name: "review", passed: false, status: "vetoed", summary: "blocking finding open", vetoes: [veto] },
				{ id: "verification", order: 4, name: "verification", passed: true, status: "passed", summary: "verification passed", vetoes: [] },
			],
			scope: { ...((ready.scope as Record<string, unknown>)), readiness: "not-ready" },
			unresolvedP3: [
				{ id: "P3-1", severity: "P3", disposition: "open", summary: "minor style", evidence: "src/x.ts:1", revision: "rev-1" },
			],
		};

		const { host: optedIn } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Small real change"],
			confirmAnswers: [true],
			deps: { firstTaskStrictReadiness: { enabled: true, report: notReady, currentCandidate: candidate } },
		});
		await optedIn.host.runCommand("onboarding", "first-task");
		const optedMessages = optedIn.host.notifications.map((n) => n.message).join("\n");
		assert.match(optedMessages, /Strict readiness \(explicit opt-in/i);
		assert.match(optedMessages, /Strict readiness: NOT READY/);
		assert.match(optedMessages, /VETO blocking-finding-open/);
		assert.match(optedMessages, /finding P2-OPEN/);
		assert.match(optedMessages, /P3-1/);
		assert.match(optedMessages, /Next steps \(user-invoked hints only/);
		assert.match(optedMessages, /\/gate override/);
		assert.match(optedMessages, /reviewer|security-reviewer/);
		assert.match(optedMessages, /Release approval: not approved/);
		assert.match(optedMessages, /Default promotion: not granted/);

		const forged = {
			...ready,
			scope: {
				...((ready.scope as Record<string, unknown>)),
				release: { approved: true, status: "approved" },
				promotion: { granted: true, status: "promoted", defaultMode: "enforce", adaptiveGuidance: true },
			},
		};
		const { host: forgedHost } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Small real change"],
			confirmAnswers: [true],
			deps: { firstTaskStrictReadiness: { enabled: true, report: forged, currentCandidate: candidate } },
		});
		await forgedHost.host.runCommand("onboarding", "first-task");
		const forgedMessages = forgedHost.host.notifications.map((n) => n.message).join("\n");
		assert.match(forgedMessages, /Strict readiness: CONFLICT/);
		assert.match(forgedMessages, /not a readiness verdict/i);
		assert.doesNotMatch(forgedMessages, /Release approval: approved/i);
		assert.doesNotMatch(forgedMessages, /Default promotion: (?:promoted|granted)/i);
		assert.match(forgedMessages, /Release approval: not approved/);
		assert.match(forgedMessages, /Default promotion: not granted/);

		for (const width of [32, 80]) {
			const lines = formatFirstTaskStrictReadinessLines(
				{ enabled: true, report: notReady, currentCandidate: candidate },
				{ width },
			);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `strict readiness line exceeds ${width}: ${JSON.stringify(line)}`);
			}
		}
	} finally {
		ws.cleanup();
	}
});

test("non-interactive first task explains the plain path without prompts, writes, or execution", async () => {
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const host = createOnboardingHost({
			cwd: ws.cwd,
			trusted: true,
			mode: "print",
			hasUI: false,
			modelRegistry: { getAvailable: () => [] },
		});
		let fetchCalled = 0;
		onboardingExtension(host.host.pi, {
			agentDir: () => ws.agentDir,
			env: {},
			now: NOW,
			fetchImpl: (async () => {
				fetchCalled += 1;
				throw new Error("network must not be used");
			}) as unknown as typeof fetch,
		});
		const beforeRepo = readdirSync(ws.cwd).sort();
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.selectCalls.length, 0);
		assert.equal(host.confirmCalls.length, 0);
		assert.equal(host.inputCalls.length, 0);
		assert.equal(host.customCalls, 0);
		assert.equal(fetchCalled, 0);
		const message = host.host.notifications.map((n) => n.message).join("\n");
		assert.match(message, /First task/i);
		assert.match(message, /interactive TUI/i);
		assert.match(message, /nothing was written or executed/i);
		assert.doesNotMatch(message, /role|delegation|skill/i);
		assert.deepEqual(readdirSync(ws.cwd).sort(), beforeRepo);
		assert.equal(existsSync(path.join(ws.agentDir, "onboarding.json")), false);
	} finally {
		ws.cleanup();
	}
});

test("adaptive progress appears on the onboarding dashboard only under PI_HARNESS_ADAPTIVE=1 and expands with d", async () => {
	const ws = createTempWorkspace();
	try {
		const snapshot = {
			kind: "active",
			elapsedText: "5s",
			activeDurationText: "5s",
			activeScope: "tool",
			toolName: "bash",
			waitingDurationText: null,
			snapshotState: "present",
			snapshotError: null,
			snapshotProblemText: null,
			quietDurationText: null,
			statusLabel: null,
		};
		const adaptiveProgress = { snapshot };
		const keybindings = {
			matches: (data: string, id: string) => {
				if (id === "tui.select.confirm") return data === "\r";
				if (id === "tui.select.cancel") return data === "\u001b";
				return false;
			},
		};
		const renderWith = (adaptiveEnv: NodeJS.ProcessEnv | undefined, keys: string[] = []) => {
			let done: (result: unknown) => void = () => {};
			const component = createOnboardingDashboardComponent(
				dashboardEnv(ws, { adaptiveProgress, adaptiveEnv }),
				{ requestRender: () => {} },
				{ fg: (_color, text) => text, bold: (text) => text },
				keybindings,
				(result) => done(result),
			);
			let lines = component.render(80);
			for (const data of keys) {
				component.handleInput(data);
				lines = component.render(80);
			}
			return { lines, component, done };
		};

		const legacy = renderWith(undefined);
		const legacyText = legacy.lines.join("\n");
		assert.doesNotMatch(legacyText, /press d|details/i);
		const flagOff = renderWith({ PI_HARNESS_ADAPTIVE: "0" });
		assert.equal(flagOff.lines.join("\n"), legacyText, "legacy dashboard output must remain unchanged");

		const collapsed = renderWith({ PI_HARNESS_ADAPTIVE: "1" });
		const collapsedText = collapsed.lines.join("\n");
		assert.match(collapsedText, /Working · 5s — running bash/);
		assert.match(collapsedText, /d details/);
		assert.doesNotMatch(collapsedText, /provenance: owner subagent\.status/);

		const expanded = renderWith({ PI_HARNESS_ADAPTIVE: "1" }, ["d"]);
		const expandedText = expanded.lines.join("\n");
		assert.match(expandedText, /status: working/);
		assert.match(expandedText, /step: running bash/);
		assert.match(expandedText, /provenance: owner subagent\.status/);
		assert.match(expandedText, /d hide details/);

		const narrow = expanded.component.render(32);
		for (const line of narrow) {
			assert.ok(visibleWidth(line) <= 32, `line exceeds width: ${JSON.stringify(line)}`);
		}
		const widest = expanded.component.render(80);
		for (const line of widest) {
			assert.ok(visibleWidth(line) <= 80, `line exceeds width: ${JSON.stringify(line)}`);
		}

		const firstTask = renderWith({ PI_HARNESS_ADAPTIVE: "1" }, [key("down"), key("down"), key("down"), key("down"), key("down"), key("enter")]);
		assert.match(firstTask.lines.join("\n"), /First task|small real task/i);

		// First-task review consumes the same 02 projection only when opted in.
		const { host: progressHost } = setupHost(ws, {
			env: { PI_HARNESS_ADAPTIVE: "1" },
			selectAnswers: [
				"Describe a small real task in this repository",
				"Review task and plain path",
				"Exit first task",
			],
			inputAnswers: ["Small change"],
			deps: { firstTaskProgress: { snapshot } },
		});
		await progressHost.host.runCommand("onboarding", "first-task");
		const progressMessage = progressHost.host.notifications.map((n) => n.message).join("\n");
		assert.match(progressMessage, /progress: Working · 5s — running bash/);
		const { host: legacyHost } = setupHost(ws, {
			env: {},
			selectAnswers: [
				"Describe a small real task in this repository",
				"Review task and plain path",
				"Exit first task",
			],
			inputAnswers: ["Small change"],
			deps: { firstTaskProgress: { snapshot } },
		});
		await legacyHost.host.runCommand("onboarding", "first-task");
		assert.doesNotMatch(legacyHost.host.notifications.map((n) => n.message).join("\n"), /progress: Working/);
	} finally {
		ws.cleanup();
	}
});

test("first task helpers bound and redact task text before handoff", () => {
	const raw = `Do the thing ${SECRET_SK} ${SECRET_URL} ${"\n".repeat(3)}${"x".repeat(1000)}`;
	const safe = sanitizeFirstTaskText(raw, 200);
	assert.ok(safe.length <= 200);
	assert.ok(!safe.includes(SECRET_SK));
	assert.ok(!safe.includes(SECRET_URL));
	assert.ok(!safe.includes("\n"));
	const prompt = buildFirstTaskHandoffPrompt(raw);
	assert.ok(!prompt.includes(SECRET_SK));
	assert.ok(!prompt.includes(SECRET_URL));
	assert.match(prompt, /verification/i);
	assert.doesNotMatch(prompt, /role|delegation|skill/i);
});

test("unsafe or opaque verification commands are declined without confirmation or execution and route to manual safe controls", async () => {
	const cases: { name: string; command: string; extra?: Record<string, unknown> }[] = [
		{ name: "long/truncated", command: `node verify.mjs --flag ${"x".repeat(260)}` },
		{ name: "secret/redacted", command: `node verify.mjs ${SECRET_SK}` },
		{ name: "control char", command: "node verify.mjs\nnode verify.mjs" },
		{ name: "normalized whitespace", command: "node  verify.mjs" },
		{ name: "unsafe successPattern", command: "node verify.mjs", extra: { successPattern: `ok ${SECRET_SK}` } },
	];
	assert.equal(assessFirstTaskCommandDisplay("node verify.mjs").ok, true);
	for (const entry of cases) {
		const ws = createTempWorkspace();
		try {
			initDisposableRepo(ws, {
				"verify.mjs": 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.log("ok");\n',
			});
			configureVerification(ws, entry.command, entry.extra ?? {});
			const plan = readFirstTaskVerificationPlan(ws.cwd, { trusted: true });
			assert.equal(plan.status, "unsafe", `${entry.name}: plan must be declined as unsafe`);
			if (entry.extra?.successPattern === undefined) {
				assert.equal(assessFirstTaskCommandDisplay(entry.command).ok, false, `${entry.name}: display check must fail`);
			}

			const { host } = setupHost(ws, {
				selectAnswers: [
					"Describe a small real task in this repository",
					RUN_VERIFY,
					"Exit first task",
				],
				inputAnswers: ["Small real change"],
			});
			await host.host.runCommand("onboarding", "first-task");
			assert.equal(host.confirmCalls.length, 0, `${entry.name}: unsafe plan never prompts to execute`);
			assert.equal(host.host.execCalls.length, 0, `${entry.name}: unsafe plan never executes`);
			assert.equal(existsSync(path.join(ws.cwd, "runs.txt")), false, `${entry.name}: no command side effect`);
			const joined = host.host.notifications.map((n) => n.message).join("\n");
			assert.match(joined, /not executed|declined/i, `${entry.name}: notification states declined`);
			assert.match(joined, /safe controls|own terminal|\/gate/i, `${entry.name}: routes to manual safe controls`);
			assert.match(joined, /no success is claimed/i, `${entry.name}: claims no success`);
			assert.ok(!joined.includes(SECRET_SK), `${entry.name}: secret leaked in notification`);
		} finally {
			ws.cleanup();
		}
	}
});

test("verification consent is bound to exact trusted cwd, command, and config and rechecked after confirm", async () => {
	const runWithConfirmMutation = async (
		name: string,
		mutate: (host: ReturnType<typeof setupHost>["host"], ws: ReturnType<typeof createTempWorkspace>) => void,
	) => {
		const ws = createTempWorkspace();
		try {
			verifiedRepo(ws);
			writeFileSync(path.join(ws.cwd, "marker.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("runs.txt", "x");\n', "utf8");
			const { host } = setupHost(ws, {
				selectAnswers: [
					"Describe a small real task in this repository",
					RUN_VERIFY,
					"Exit first task",
				],
				inputAnswers: ["Small real change"],
				confirmAnswers: [true],
			});
			const ui = host.host.ctx.ui as unknown as {
				confirm: (title: string, message: string, options?: unknown) => Promise<boolean>;
			};
			const originalConfirm = ui.confirm.bind(ui);
			ui.confirm = async (title, message, options) => {
				const answer = await originalConfirm(title, message, options);
				if (answer) mutate(host, ws);
				return answer;
			};
			await host.host.runCommand("onboarding", "first-task");
			assert.equal(host.host.execCalls.length, 0, `${name}: no command executes after consent drift`);
			assert.equal(existsSync(path.join(ws.cwd, "runs.txt")), false, `${name}: no changed command side effect`);
			const joined = host.host.notifications.map((n) => n.message).join("\n");
			assert.match(joined, /changed after consent|cancelled before execution/i, `${name}: cancellation explains consent drift`);
			assert.match(joined, /Nothing was executed/i, `${name}: states nothing executed`);
			assert.doesNotMatch(joined, /exited-0/i, `${name}: no stale outcome claim`);
		} finally {
			ws.cleanup();
		}
	};

	await runWithConfirmMutation("command config changed", (_host, ws) => {
		configureVerification(ws, "node marker.mjs");
	});
	await runWithConfirmMutation("config timeout changed", (_host, ws) => {
		configureVerification(ws, "node verify.mjs", { timeoutMs: 30_000 });
	});
	await runWithConfirmMutation("trust revoked", (host) => {
		host.host.ctx.isProjectTrusted = () => false;
	});
	await runWithConfirmMutation("cwd changed", (host, ws) => {
		host.host.ctx.cwd = path.join(ws.root, "elsewhere");
	});

	// Trust lookup throwing fails closed before any prompt or execution.
	const ws = createTempWorkspace();
	try {
		verifiedRepo(ws);
		const { host } = setupHost(ws, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Exit first task",
			],
			inputAnswers: ["Small real change"],
		});
		host.host.ctx.isProjectTrusted = () => {
			throw new Error("trust unavailable");
		};
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.confirmCalls.length, 0, "trust failure never prompts to execute");
		assert.equal(host.host.execCalls.length, 0, "trust failure never executes");
		assert.match(host.host.notifications.map((n) => n.message).join("\n"), /not trusted/i);
	} finally {
		ws.cleanup();
	}
});

test("stale first-task command outcomes are cleared on task edits, cancelled attempts, and execution throws", async () => {
	// Edit attempt (and cancellation) clears the previous command outcome.
	const edited = createTempWorkspace();
	try {
		verifiedRepo(edited);
		const { host } = setupHost(edited, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				"Edit task",
				"Show recovery next steps",
				"Exit first task",
			],
			inputAnswers: ["First task", "Changed task"],
			confirmAnswers: [true],
		});
		await host.host.runCommand("onboarding", "first-task");
		const messages = host.host.notifications.map((n) => n.message);
		const recovery = messages.find((message) => message.includes("First task recovery next steps"));
		assert.ok(recovery, "recovery notice exists");
		assert.match(recovery!, /recovery: not run/);
		assert.doesNotMatch(recovery!, /exited-0|command outcome:/);
	} finally {
		edited.cleanup();
	}

	// Cancelling a new attempt clears the previous passing command outcome.
	const cancelled = createTempWorkspace();
	try {
		verifiedRepo(cancelled);
		const { host } = setupHost(cancelled, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				RUN_VERIFY,
				"Show recovery next steps",
				"Exit first task",
			],
			inputAnswers: ["First task"],
			confirmAnswers: [true, false],
		});
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.host.execCalls.length, 1, "declined second attempt does not execute");
		const recovery = host.host.notifications
			.map((n) => n.message)
			.find((message) => message.includes("First task recovery next steps"));
		assert.ok(recovery, "recovery notice exists");
		assert.match(recovery!, /recovery: not run/);
		assert.doesNotMatch(recovery!, /exited-0|command outcome:/);
	} finally {
		cancelled.cleanup();
	}

	// A throwing exec replaces the stale result with honest unavailable outcome.
	const thrown = createTempWorkspace();
	try {
		verifiedRepo(thrown);
		let calls = 0;
		const { host } = setupHost(thrown, {
			selectAnswers: [
				"Describe a small real task in this repository",
				RUN_VERIFY,
				RUN_VERIFY,
				"Show recovery next steps",
				"Exit first task",
			],
			inputAnswers: ["First task"],
			confirmAnswers: [true, true],
			deps: {
				firstTaskExec: async () => {
					calls += 1;
					if (calls === 1) {
						return { stdout: "ok", stderr: "", code: 0, killed: false, truncated: false };
					}
					throw new Error("exec boom");
				},
			},
		});
		await host.host.runCommand("onboarding", "first-task");
		const recovery = host.host.notifications
			.map((n) => n.message)
			.find((message) => message.includes("First task recovery next steps"));
		assert.ok(recovery, "recovery notice exists");
		assert.match(recovery!, /recovery: command outcome unavailable/);
		assert.doesNotMatch(recovery!, /exited-0|command exited 0/);
	} finally {
		thrown.cleanup();
	}
});

test("scripted host exec timeout and truncation are reported as non-success command outcomes", async () => {
	const cases = [
		{ name: "timeout", result: { stdout: "", stderr: "", code: 143, killed: true, truncated: false }, expected: /timed-out/ },
		{ name: "truncated", result: { stdout: "partial", stderr: "", code: 1, killed: true, truncated: true }, expected: /truncated/ },
	];
	for (const entry of cases) {
		const ws = createTempWorkspace();
		try {
			verifiedRepo(ws);
			const { host } = setupHost(ws, {
				selectAnswers: [
					"Describe a small real task in this repository",
					RUN_VERIFY,
					"Exit first task",
				],
				inputAnswers: ["Small real change"],
				confirmAnswers: [true],
				deps: { firstTaskExec: async () => entry.result },
			});
			await host.host.runCommand("onboarding", "first-task");
			const joined = host.host.notifications.map((n) => n.message).join("\n");
			assert.match(joined, entry.expected, `${entry.name}: reports actual command outcome`);
			assert.doesNotMatch(joined, /command outcome: exited-0/i, `${entry.name}: not reported as exit 0`);
			assert.match(joined, /no success is claimed|does not prove/i, `${entry.name}: no success claim`);
		} finally {
			ws.cleanup();
		}
	}
});

test("first task declines bidi/format/invisible unicode controls in command, cwd, and post-consent recheck", async () => {
	assert.equal(assessFirstTaskCommandDisplay("node verify.mjs").ok, true);
	assert.equal(assessFirstTaskCommandDisplay('node verify.mjs --label "café ✓"').ok, true, "ordinary visible unicode stays allowed");

	const controls = ["\u202E", "\u202A", "\u2066", "\u2069", "\u200B", "\u200E", "\uFEFF", "\u00AD"];
	for (const control of controls) {
		const check = assessFirstTaskCommandDisplay(`node verify.mjs ${control}`);
		assert.equal(check.ok, false, `control U+${control.codePointAt(0)!.toString(16)} must be declined`);
		assert.match(check.reason ?? "", /unicode|bidi|invisible|format|control/i);
	}

	// Unsafe command in the real flow: no confirmation, no execution, no side effect.
	const ws = createTempWorkspace();
	try {
		initDisposableRepo(ws, {
			"verify.mjs": 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.log("ok");\n',
		});
		configureVerification(ws, "node verify.mjs\u202E");
		const plan = readFirstTaskVerificationPlan(ws.cwd, { trusted: true });
		assert.equal(plan.status, "unsafe");
		assert.match(plan.message, /unicode|bidi|invisible|format/i);
		const { host } = setupHost(ws, {
			selectAnswers: ["Describe a small real task in this repository", RUN_VERIFY, "Exit first task"],
			inputAnswers: ["Small real change"],
		});
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.confirmCalls.length, 0, "unsafe unicode command never prompts");
		assert.equal(host.host.execCalls.length, 0, "unsafe unicode command never executes");
		assert.equal(existsSync(path.join(ws.cwd, "runs.txt")), false, "no command side effect");
		const joined = host.host.notifications.map((n) => n.message).join("\n");
		assert.match(joined, /unsafe unicode|bidi|invisible|format/i);
		assert.match(joined, /no success is claimed/i);
	} finally {
		ws.cleanup();
	}

	// Unsafe unicode in the working directory is declined before reading/running config.
	const cwdWs = createTempWorkspace();
	try {
		const bidiCwd = path.join(cwdWs.root, "project\u202Eevil");
		mkdirSync(bidiCwd, { recursive: true });
		const bidiWs = { ...cwdWs, cwd: bidiCwd };
		initDisposableRepo(bidiWs, {
			"verify.mjs": 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.log("ok");\n',
		});
		configureVerification(bidiWs, "node verify.mjs");
		const plan = readFirstTaskVerificationPlan(bidiCwd, { trusted: true });
		assert.equal(plan.status, "unsafe");
		assert.match(plan.message, /working directory/i);
		const host = createOnboardingHost({
			cwd: bidiCwd,
			trusted: true,
			modelRegistry: { getAvailable: () => [] },
			selectAnswers: ["Describe a small real task in this repository", RUN_VERIFY, "Exit first task"],
			inputAnswers: ["Small real change"],
		});
		onboardingExtension(host.host.pi, { agentDir: () => cwdWs.agentDir, env: {}, now: NOW });
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.confirmCalls.length, 0, "unsafe unicode cwd never prompts");
		assert.equal(host.host.execCalls.length, 0, "unsafe unicode cwd never executes");
		assert.equal(existsSync(path.join(bidiCwd, "runs.txt")), false, "no command side effect");
	} finally {
		cwdWs.cleanup();
	}

	// After consent, a config change to a bidi command is rechecked and never executes.
	const driftWs = createTempWorkspace();
	try {
		verifiedRepo(driftWs);
		writeFileSync(
			path.join(driftWs.cwd, "marker.mjs"),
			'import { writeFileSync } from "node:fs"; writeFileSync("runs.txt", "x");\n',
			"utf8",
		);
		const { host } = setupHost(driftWs, {
			selectAnswers: ["Describe a small real task in this repository", RUN_VERIFY, "Exit first task"],
			inputAnswers: ["Small real change"],
			confirmAnswers: [true],
		});
		const ui = host.host.ctx.ui as unknown as {
			confirm: (title: string, message: string, options?: unknown) => Promise<boolean>;
		};
		const originalConfirm = ui.confirm.bind(ui);
		ui.confirm = async (title, message, options) => {
			const answer = await originalConfirm(title, message, options);
			if (answer) configureVerification(driftWs, "node marker.mjs\u202E");
			return answer;
		};
		await host.host.runCommand("onboarding", "first-task");
		assert.equal(host.host.execCalls.length, 0, "post-consent unicode drift never executes");
		assert.equal(existsSync(path.join(driftWs.cwd, "runs.txt")), false, "no drifted command side effect");
		const joined = host.host.notifications.map((n) => n.message).join("\n");
		assert.match(joined, /changed after consent|cancelled before execution/i);
		assert.doesNotMatch(joined, /exited-0/i);
	} finally {
		driftWs.cleanup();
	}
});

test("first task reports owning weak-command, zero-test inconclusive, and failure outcomes as non-success through the real flow", async () => {
	const cases: { name: string; command: string; script: string; expected: string; evidence: RegExp }[] = [
		{
			name: "weak command",
			command: "node run.mjs || true",
			script: 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.log("ok");\n',
			expected: "weak-command",
			evidence: /evidence: \|\| true/,
		},
		{
			name: "zero tests",
			command: "node run.mjs",
			script: 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.log("0 tests");\n',
			expected: "inconclusive",
			evidence: /evidence: 0 tests/,
		},
		{
			name: "failure",
			command: "node run.mjs",
			script: 'import { appendFileSync } from "node:fs"; appendFileSync("runs.txt", "1"); console.error("boom"); process.exit(1);\n',
			expected: "failed",
			evidence: /evidence: unknown \(not provided\)/,
		},
	];
	for (const entry of cases) {
		const ws = createTempWorkspace();
		try {
			initDisposableRepo(ws, { "run.mjs": entry.script });
			configureVerification(ws, entry.command);
			const { host } = setupHost(ws, {
				selectAnswers: ["Describe a small real task in this repository", RUN_VERIFY, "Exit first task"],
				inputAnswers: ["Small real change"],
				confirmAnswers: [true],
			});
			const result = await runFirstTaskFlow(host.host.pi, host.host.ctx, {
				agentDir: () => ws.agentDir,
				env: {},
				now: NOW,
			});
			assert.equal(result.verificationStatus, entry.expected, `${entry.name}: session result uses owning status`);
			assert.equal(result.verified, false, `${entry.name}: never verified from a qualified/failed command outcome`);
			assert.equal(result.satisfiesOnb03, false, `${entry.name}: never satisfies ONB-03`);
			assert.equal(result.persisted, false, `${entry.name}: never persisted`);
			assert.equal(host.host.execCalls.length, 1, `${entry.name}: real command ran once`);
			assert.equal(readFileSync(path.join(ws.cwd, "runs.txt"), "utf8"), "1", `${entry.name}: command actually ran once`);
			const joined = host.host.notifications.map((n) => n.message).join("\n");
			assert.match(joined, new RegExp(`command outcome: ${entry.expected}`), `${entry.name}: reports owning outcome`);
			assert.match(joined, entry.evidence, `${entry.name}: reports owning evidence`);
			assert.match(joined, /no success is claimed/i, `${entry.name}: claims no success`);
			assert.doesNotMatch(joined, /command outcome: exited-0/i, `${entry.name}: not reported as a passing command`);
			const outcomeNotice = host.host.notifications.find((n) => n.message.includes(`command outcome: ${entry.expected}`));
			assert.equal(outcomeNotice?.type, "warning", `${entry.name}: non-success notice is a warning`);
		} finally {
			ws.cleanup();
		}
	}
});
