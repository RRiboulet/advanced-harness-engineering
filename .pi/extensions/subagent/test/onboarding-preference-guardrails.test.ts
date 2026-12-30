// Wave 6 preference-safety, active-route, and host-evidence regression
// guardrails (ticket wave6-07). Checks only: no behavior, schema, route, or
// promotion changes. Runtime checks use isolated temporary homes/agent dirs
// and never read or write a real profile or use the network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import onboardingExtension from "../../onboarding/index.ts";
import {
	PREFERENCE_DEFINITIONS,
	PREFERENCE_INFO_ITEMS,
} from "../../onboarding/constants.ts";
import { restoreBackup } from "../../onboarding/fs-safe.ts";
import {
	ADAPTIVE_PREFERENCES_ENV,
	isAdaptivePreferencesEnabled,
	proposePreferences,
} from "../../onboarding/preferences.ts";
import {
	createOnboardingHost,
	createTempWorkspace,
	writeJson,
} from "./onboarding-harness.ts";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);

function makeOnboardingHost(
	ws: ReturnType<typeof createTempWorkspace>,
	env: NodeJS.ProcessEnv = {},
	overrides: Record<string, unknown> = {},
) {
	const host = createOnboardingHost({
		cwd: ws.cwd,
		trusted: true,
		modelRegistry: { getAvailable: () => [] },
		...overrides,
	});
	onboardingExtension(host.host.pi, {
		agentDir: () => ws.agentDir,
		env,
		now: () => new Date("2026-01-01T00:00:00.000Z"),
	});
	return host;
}

test("preference registry stays one inspectable source with safe info items and exact opt-in", () => {
	assert.ok(PREFERENCE_DEFINITIONS.length > 0, "supported preference registry exists");
	const ids = PREFERENCE_DEFINITIONS.map((definition) => definition.id);
	assert.equal(new Set(ids).size, ids.length, "preference ids are unique");
	for (const definition of PREFERENCE_DEFINITIONS) {
		assert.ok(
			definition.owner === "settings" || definition.owner === "delegation",
			`${definition.id} has a real owner`,
		);
		assert.ok(definition.path.length > 0, `${definition.id} has an owner path`);
		assert.ok(definition.values.length > 0, `${definition.id} has validated values`);
		assert.ok(definition.description.trim().length > 0, `${definition.id} has a description`);
		assert.ok(definition.nativeControl.trim().length > 0, `${definition.id} names its native control`);
		assert.ok(
			definition.aliases.length > 0 && definition.aliases.every((alias) => alias.trim().length > 0),
			`${definition.id} has opt-in natural-language aliases`,
		);
		assert.ok(
			definition.scope === "global" || definition.scope === "project" || definition.scope === "both",
			`${definition.id} declares a real scope`,
		);
	}
	for (const requiredId of ["codemode.mode", "delegation.mode", "cacheWarming"]) {
		assert.ok(ids.includes(requiredId), `registry still covers ${requiredId}`);
	}

	const infoIds = PREFERENCE_INFO_ITEMS.map((item) => item.id);
	assert.equal(new Set(infoIds).size, infoIds.length, "informational preference ids are unique");
	for (const item of PREFERENCE_INFO_ITEMS) {
		assert.ok(item.label.trim().length > 0, `${item.id} has a label`);
		assert.ok(item.description.trim().length > 0, `${item.id} has a description`);
		assert.ok(item.tradeoff.trim().length > 0, `${item.id} shows a tradeoff`);
		assert.ok(item.nativeControl.trim().length > 0, `${item.id} names its native control`);
	}
	const trustInfo = PREFERENCE_INFO_ITEMS.find((item) => item.id === "security-trust");
	assert.ok(trustInfo, "security/trust informational area is present");
	assert.match(trustInfo.description, /onboarding never changes them/);
	assert.match(trustInfo.nativeControl, /not edited by onboarding/);
	assert.match(trustInfo.tradeoff, /trust|policy/i);

	assert.equal(isAdaptivePreferencesEnabled({ [ADAPTIVE_PREFERENCES_ENV]: "1" }), true);
	for (const value of [undefined, "", "0", "true", "yes", "01", "on"]) {
		const env = value === undefined ? {} : { [ADAPTIVE_PREFERENCES_ENV]: value };
		assert.equal(
			isAdaptivePreferencesEnabled(env),
			false,
			`PI_HARNESS_ADAPTIVE=${String(value)} must not opt in`,
		);
	}
});

test("preference proposals map supported keys and refuse ambiguous, unsupported, and secret-shaped input", () => {
	const supported = proposePreferences("disable cache miss notices");
	assert.equal(supported.status, "proposal");
	if (supported.status === "proposal") {
		assert.deepEqual(
			supported.assignments.map((assignment) => ({ id: assignment.id, value: assignment.value })),
			[{ id: "notices.cacheMisses", value: false }],
		);
		assert.ok(
			supported.lines.some((line) => line.includes("settings.json") && line.includes("notices.cacheMisses")),
		);
	}

	const delegation = proposePreferences("set delegation mode to enforce");
	assert.equal(delegation.status, "proposal");
	if (delegation.status === "proposal") {
		assert.deepEqual(
			delegation.assignments.map((assignment) => ({ id: assignment.id, value: assignment.value })),
			[{ id: "delegation.mode", value: "enforce" }],
		);
		assert.ok(delegation.lines.some((line) => /delegation config|orchestrator-delegation\.json/.test(line)));
	}

	const ambiguous = proposePreferences("disable notices");
	assert.equal(ambiguous.status, "ambiguous");
	if (ambiguous.status === "ambiguous") {
		assert.deepEqual([...ambiguous.candidates].sort(), [
			"notices.cacheMisses",
			"notices.compactionCosts",
		]);
		assert.match(ambiguous.reason, /multiple supported preferences/i);
		assert.match(ambiguous.nativeControl, /notices\.cacheMisses/);
		assert.match(ambiguous.nativeControl, /notices\.compactionCosts/);
	}

	const ambiguousCache = proposePreferences("enable cache warming");
	assert.equal(ambiguousCache.status, "ambiguous");
	if (ambiguousCache.status === "ambiguous") {
		assert.deepEqual(ambiguousCache.candidates, ["cacheWarming"]);
		assert.match(ambiguousCache.reason, /idle or streaming/);
	}

	const trust = proposePreferences("disable project trust");
	assert.equal(trust.status, "unsupported");
	if (trust.status === "unsupported") {
		assert.match(trust.reason, /outside supported onboarding preferences/i);
		assert.match(trust.nativeControl, /project trust prompts|not edited by onboarding/i);
	}

	const skill = proposePreferences("unlock skill");
	assert.equal(skill.status, "unsupported");
	if (skill.status === "unsupported") {
		assert.match(skill.nativeControl, /skills stay locked by default/);
	}

	const badValue = proposePreferences("set delegation mode to sometimes");
	assert.equal(badValue.status, "unsupported");
	if (badValue.status === "unsupported") {
		assert.match(badValue.nativeControl, /\/delegation/);
		assert.match(badValue.reason, /warn, enforce or off/);
	}

	const unmapped = proposePreferences("make coffee");
	assert.equal(unmapped.status, "unsupported");
	if (unmapped.status === "unsupported") {
		assert.match(unmapped.reason, /unsupported or ambiguous text/);
		assert.match(unmapped.nativeControl, /\/onboarding preferences/);
	}

	const noMatch = proposePreferences("please");
	assert.equal(noMatch.status, "unsupported");
	if (noMatch.status === "unsupported") {
		assert.match(noMatch.reason, /No supported preference matches/);
		assert.match(noMatch.nativeControl, /\/onboarding preferences/);
	}

	assert.equal(proposePreferences("   ").status, "empty");

	const secret = "sk-live-secret-should-not-echo";
	const secretProposal = proposePreferences(`disable cache miss notices ${secret}`);
	assert.equal(secretProposal.status, "unsupported");
	if (secretProposal.status === "unsupported") {
		assert.match(secretProposal.reason, /secret-shaped text/);
		assert.match(secretProposal.reason, /never echoed, stored or mapped/);
		assert.match(secretProposal.nativeControl, /\/login or provider environment variables/);
		assert.ok(!JSON.stringify(secretProposal).includes(secret), "secret is never echoed in refusals");
	}

	const inlineToken = "token=super-secret-value-123456";
	const tokenProposal = proposePreferences(`disable cache miss notices ${inlineToken}`);
	assert.equal(tokenProposal.status, "unsupported");
	assert.ok(
		!JSON.stringify(tokenProposal).includes("super-secret-value-123456"),
		"credential-shaped request text is not echoed",
	);
});

test("preference flow refuses unsafe requests, writes nothing on skip/cancel/non-interactive, and keeps shared confirm/backup/reversal", async () => {
	const ws = createTempWorkspace();
	try {
		const settingsPath = path.join(ws.agentDir, "settings.json");
		const delegationPath = path.join(ws.agentDir, "orchestrator-delegation.json");
		writeJson(settingsPath, { theme: "dark", codemode: { mode: "on" }, keep: { nested: true } });
		writeJson(delegationPath, { mode: "warn", keepDelegation: true });
		const initialSettings = readFileSync(settingsPath, "utf8");
		const initialDelegation = readFileSync(delegationPath, "utf8");
		const backupDir = path.join(ws.agentDir, "onboarding-backups");
		const scopeGlobal = `Global agent dir — ${ws.agentDir}`;
		const assertUnchanged = (label: string) => {
			assert.equal(readFileSync(settingsPath, "utf8"), initialSettings, `${label}: settings bytes`);
			assert.equal(readFileSync(delegationPath, "utf8"), initialDelegation, `${label}: delegation bytes`);
			assert.equal(existsSync(backupDir), false, `${label}: no backups created`);
		};

		// Natural-language preferences stay opt-in on exact PI_HARNESS_ADAPTIVE=1.
		for (const env of [{}, { [ADAPTIVE_PREFERENCES_ENV]: "true" }, { [ADAPTIVE_PREFERENCES_ENV]: "0" }]) {
			const gated = makeOnboardingHost(ws, env);
			await gated.host.runCommand("onboarding", "preferences disable cache miss notices");
			assert.equal(gated.selectCalls.length, 0, "gated request prompts for no scope");
			assert.equal(gated.confirmCalls.length, 0, "gated request never confirms");
			assert.ok(
				gated.host.notifications.some(
					(notification) =>
						/PI_HARNESS_ADAPTIVE=1/.test(notification.message) &&
						/No changes were written/.test(notification.message),
				),
				`gated refusal names exact opt-in for ${JSON.stringify(env)}`,
			);
			assertUnchanged(`gated ${JSON.stringify(env)}`);
		}

		// Non-interactive mode only previews or refuses; it never writes or prompts.
		const nonInteractive = makeOnboardingHost(
			ws,
			{ [ADAPTIVE_PREFERENCES_ENV]: "1" },
			{ mode: "print", hasUI: false },
		);
		await nonInteractive.host.runCommand("onboarding", "preferences enable cache miss notices");
		assert.equal(nonInteractive.selectCalls.length, 0);
		assert.equal(nonInteractive.confirmCalls.length, 0);
		assert.ok(
			nonInteractive.host.notifications.some(
				(notification) =>
					/Validated preference proposal preview/.test(notification.message) &&
					/no changes were written/i.test(notification.message),
			),
		);
		await nonInteractive.host.runCommand("onboarding", "preferences");
		assert.ok(
			nonInteractive.host.notifications.some((notification) =>
				/requires interactive TUI mode/.test(notification.message),
			),
		);
		assertUnchanged("non-interactive");

		// Ambiguous, unsupported, and secret-shaped requests refuse before scope/confirm.
		const setup = makeOnboardingHost(ws, { [ADAPTIVE_PREFERENCES_ENV]: "1" });
		const secret = "sk-live-secret-should-not-echo";
		await setup.host.runCommand("onboarding", "preferences disable notices");
		await setup.host.runCommand("onboarding", "preferences disable project trust");
		await setup.host.runCommand("onboarding", `preferences disable cache miss notices ${secret}`);
		assert.equal(setup.selectCalls.length, 0, "refusals never prompt for scope");
		assert.equal(setup.confirmCalls.length, 0, "refusals never reach confirmation");
		const refusalNotes = setup.host.notifications.map((notification) => notification.message).join("\n");
		assert.match(refusalNotes, /ambiguous/i);
		assert.match(refusalNotes, /notices\.cacheMisses/);
		assert.match(refusalNotes, /notices\.compactionCosts/);
		assert.match(refusalNotes, /unsupported/i);
		assert.match(refusalNotes, /project trust prompts|not edited by onboarding/i);
		assert.match(refusalNotes, /No changes were written/);
		assert.ok(!refusalNotes.includes(secret), "refusal notifications never echo the secret");
		assertUnchanged("refusals");

		// Skip/cancel at scope: no scope choice, no prompts beyond the declined scope, no write.
		await setup.host.runCommand("onboarding", "preferences disable cache miss notices");
		assert.equal(setup.selectCalls.length, 1);
		assert.equal(setup.confirmCalls.length, 0);
		assert.ok(
			setup.host.notifications.some((notification) =>
				/Preference request cancelled; nothing was written/.test(notification.message),
			),
		);
		assertUnchanged("scope cancel");

		// Cancel at confirmation: no write and no new backup.
		setup.selectAnswers.push(scopeGlobal);
		setup.confirmAnswers.push(false);
		await setup.host.runCommand("onboarding", "preferences enable cache miss notices");
		assert.equal(setup.confirmCalls.length, 1);
		assert.match(setup.confirmCalls[0]!.message, /Cache miss notices/);
		assert.match(setup.confirmCalls[0]!.message, /settings\.json/);
		assert.ok(
			setup.host.notifications.some((notification) =>
				/Onboarding apply cancelled; nothing was written/.test(notification.message),
			),
		);
		assertUnchanged("confirm cancel");

		// Informational areas show tradeoff/native control and never write.
		const trustInfo = PREFERENCE_INFO_ITEMS.find((item) => item.id === "security-trust")!;
		const infoHost = makeOnboardingHost(ws);
		infoHost.selectAnswers.push(
			scopeGlobal,
			`Info: ${trustInfo.label} — ${trustInfo.nativeControl}`,
			"Cancel",
		);
		await infoHost.host.runCommand("onboarding", "preferences");
		assert.equal(infoHost.confirmCalls.length, 0);
		const infoNotes = infoHost.host.notifications.map((notification) => notification.message).join("\n");
		assert.match(
			infoNotes,
			/Security, trust and authorization \(informational only; no setting changed\)/,
		);
		assert.ok(infoNotes.includes(trustInfo.tradeoff));
		assert.ok(infoNotes.includes(trustInfo.nativeControl));
		assertUnchanged("info item");

		// Confirmed apply uses the shared preview/confirm/backup path and is reversible.
		setup.selectAnswers.push(scopeGlobal);
		setup.confirmAnswers.push(true);
		await setup.host.runCommand("onboarding", "preferences enable cache miss notices");
		assert.equal(setup.confirmCalls.length, 2);
		const confirmation = setup.confirmCalls.at(-1)!;
		assert.match(confirmation.message, /Cache miss notices/);
		assert.match(confirmation.message, /settings\.json/);
		assert.match(
			confirmation.message,
			/Apply these changes\? Existing files are backed up before writing\./,
		);
		const applied = JSON.parse(readFileSync(settingsPath, "utf8")) as {
			theme?: string;
			keep?: unknown;
			codemode?: unknown;
			notices?: { cacheMisses?: boolean };
		};
		assert.equal(applied.notices?.cacheMisses, true);
		assert.equal(applied.theme, "dark");
		assert.deepEqual(applied.keep, { nested: true });
		assert.deepEqual(applied.codemode, { mode: "on" });
		assert.equal("defaultProjectTrust" in applied, false, "trust settings are never weakened");
		assert.equal(readFileSync(delegationPath, "utf8"), initialDelegation);
		assert.ok(existsSync(backupDir), "existing settings were backed up");
		const appliedNote = setup.host.notifications.find((notification) =>
			/Onboarding changes applied/.test(notification.message),
		)!;
		const backupMatch = /Backups: ([^\n]+)/.exec(appliedNote.message);
		assert.ok(backupMatch && backupMatch[1] !== "none (no existing files replaced)");
		const backupPath = backupMatch[1]!.trim();
		assert.equal(statSync(backupPath).mode & 0o777, 0o600);
		assert.equal(readFileSync(backupPath, "utf8"), initialSettings);
		restoreBackup(backupPath, settingsPath, { root: ws.agentDir });
		assert.equal(readFileSync(settingsPath, "utf8"), initialSettings);
		assert.equal(readFileSync(delegationPath, "utf8"), initialDelegation);
	} finally {
		ws.cleanup();
	}
});

test("active install route stays local-checkout with wave2-13 staged, unapplied, and unpromoted", () => {
	const read = (relativePath: string) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

	const readme = read("README.md");
	assert.ok(readme.includes("bash scripts/bootstrap.sh --check"));
	assert.ok(readme.includes("bash scripts/bootstrap.sh"));
	assert.ok(readme.includes('pi install "$PWD"'));
	assert.ok(readme.includes("pi install git:github.com/RRiboulet/advanced-harness-engineering"));
	assert.ok(readme.includes("pi install -l git:github.com/RRiboulet/advanced-harness-engineering"));
	assert.match(readme, /only after a verified fresh harness install from this checkout/);
	assert.ok(readme.includes("Existing installations without that file stay silent and are never backfilled."));
	for (const candidatePhrase of [
		"Start here: first five minutes",
		"Install the harness once for all repositories (recommended)",
		"Intentional variants (choose one, never mix)",
	]) {
		assert.ok(!readme.includes(candidatePhrase), `README is not promoted to: ${candidatePhrase}`);
	}
	assert.doesNotMatch(
		readme,
		/global[^\n.]{0,120}(?:creates|offers|shows)[^\n.]{0,80}(?:onboarding\.json|onboarding marker|invitation marker)/i,
		"README does not claim global installs create an onboarding marker/invitation",
	);

	const onboardingDoc = read("docs/harness/onboarding.md");
	assert.ok(onboardingDoc.includes("scripts/bootstrap.sh"));
	assert.ok(onboardingDoc.includes("never `git:` or a remote copy for the same checkout"));
	assert.match(
		onboardingDoc,
		/Fresh-install marker:\*\* only after a harness installation was actually performed and verified/,
	);
	assert.ok(
		onboardingDoc.includes(
			"Existing installations without `onboarding.json` are existing users: no marker is synthesized",
		),
	);
	assert.ok(!onboardingDoc.includes("Recommended consumer route (global install)"));
	assert.ok(!onboardingDoc.includes("The recommended consumer route is the global package install"));
	assert.ok(!onboardingDoc.includes("A global `git:` install does not create an onboarding marker"));

	const piLocal = read("docs/harness/pi-local-setup.md");
	assert.ok(piLocal.includes("## 0. Optional: guided onboarding (`/onboarding`)"));
	assert.match(piLocal, /On a fresh install, `bash scripts\/bootstrap\.sh` can create the pending onboarding marker/);
	assert.ok(!piLocal.includes("## 0. Guided onboarding (`/onboarding`)"));
	assert.ok(!piLocal.includes("The recommended consumer route is `pi install git:"));

	const bootstrapPath = path.join(REPO_ROOT, "scripts/bootstrap.sh");
	const bootstrap = read("scripts/bootstrap.sh");
	assert.match(bootstrap, /Assisted bootstrap for advanced-harness-engineering from this local checkout/);
	assert.match(bootstrap, /never git: for this\s+checkout/);
	assert.ok(!bootstrap.includes("intentional local-checkout/contributor variant"));
	const syntax = spawnSync("bash", ["-n", bootstrapPath], { encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
	const help = spawnSync("bash", [bootstrapPath, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	const helpText = `${help.stdout}\n${help.stderr}`.replace(/\s+/g, " ");
	assert.ok(helpText.includes("from this local checkout"));
	assert.ok(helpText.includes("never git: for this checkout"));
	assert.ok(!helpText.includes("intentional local-checkout/contributor variant"));

	// Isolated check: read-only, no marker, no agent dir creation, local-path install route.
	const sandbox = mkdtempSync(path.join(tmpdir(), "preference-guardrails-bootstrap-"));
	try {
		const home = path.join(sandbox, "home");
		const agentDir = path.join(sandbox, "agent");
		mkdirSync(home, { recursive: true });
		const check = spawnSync("bash", [bootstrapPath, "--check", "--json"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
				PI_OFFLINE: "1",
				SHELL: "/bin/bash",
				LC_ALL: "C",
				TZ: "UTC",
			},
		});
		assert.equal(check.error, undefined);
		assert.equal(check.status, 0, check.stderr);
		const report = JSON.parse(check.stdout) as {
			agentDir?: { exists?: boolean };
			onboarding?: {
				exists?: boolean;
				createdThisRun?: boolean;
				preservedThisRun?: boolean;
			};
			actions?: { harness?: { command?: string } };
		};
		assert.equal(report.agentDir?.exists, false, "bootstrap --check does not create the agent dir");
		assert.equal(report.onboarding?.exists, false, "bootstrap --check creates no marker");
		assert.equal(report.onboarding?.createdThisRun, false);
		assert.equal(report.onboarding?.preservedThisRun, false);
		assert.equal(existsSync(agentDir), false, "isolated agent dir stays absent");
		assert.ok(
			!report.onboarding || !("status" in report.onboarding) || report.onboarding.status === null,
			"no onboarding progress is invented",
		);
		const harnessCommand = report.actions?.harness?.command;
		if (typeof harnessCommand === "string" && harnessCommand.includes("pi install")) {
			assert.ok(harnessCommand.includes(REPO_ROOT), "bootstrap route installs from this local checkout");
			assert.ok(!harnessCommand.includes("git:"), "bootstrap never installs this checkout via git:");
		}
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}

	const patchRelative = "docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch";
	const patch = read(patchRelative);
	const touchedFiles = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm)].map(
		(match) => match[1],
	);
	assert.deepEqual(
		[...touchedFiles].sort(),
		[
			"README.md",
			"docs/harness/onboarding.md",
			"docs/harness/pi-local-setup.md",
			"scripts/bootstrap.sh",
		].sort(),
		"candidate patch touches only the documented route-alignment files",
	);
	const applyCheck = spawnSync("git", ["apply", "--check", patchRelative], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	assert.equal(applyCheck.status, 0, `wave2-13 candidate must remain unapplied and applicable: ${applyCheck.stderr}`);
	const fixtureReadme = read("docs/specs/fixtures/wave2-13-install-route-candidate/README.md");
	assert.match(fixtureReadme, /unpromoted, reversible candidate patch/);
	assert.match(fixtureReadme, /no approval is claimed/i);
	const ticket13 = read(
		"docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md",
	);
	assert.match(ticket13, /Decision status:\*\* pending approval/);
	assert.match(ticket13, /no approval was invented/i);

	const roadmap = read("ROADMAP.md");
	const roadmapRow = (id: string) =>
		roadmap.split("\n").find((line) => line.startsWith(`| ${id} |`)) ?? "";
	assert.match(roadmapRow("ONB-01"), /\| Done(?: \([^|]+\))? \|\s*$/);
	for (const id of ["ONB-02", "ONB-03", "ONB-04", "ONB-05"]) {
		assert.match(roadmapRow(id), /\| Planned \|\s*$/, `${id} remains Planned in ROADMAP.md`);
	}
});

test("ONB-05 host evidence keeps unrun hosts open and separate from simulation", () => {
	const onb15Path = path.join(REPO_ROOT, "docs/specs/tickets/onb-15-journeys.md");
	const onb15 = readFileSync(onb15Path, "utf8");
	assert.match(onb15, /^id: "onb-15"$/m);
	assert.match(onb15, /^status: blocked$/m, "onb-15 stays historical blocked/mixed evidence, not Done");

	const matrixLines = onb15
		.split("\n")
		.filter((line) => /^\| (Platform|Linux|macOS|WSL2|Devcontainer) /.test(line));
	const header = matrixLines[0];
	assert.ok(header, "platform matrix header exists");
	for (const column of [
		"Native status",
		"Fresh profile",
		"Unmarked existing profile",
		"Rerun / restart",
		"Simulated evidence",
		"Blocker / missing evidence",
	]) {
		assert.ok(header.includes(column), `matrix separates ${column}`);
	}
	const row = (platform: string) => {
		const found = matrixLines.find((line) => line.startsWith(`| ${platform} `));
		assert.ok(found, `${platform} row exists`);
		return found;
	};
	assert.match(row("Linux"), /\*\*Verified native\*\*/);
	for (const unrun of ["macOS", "WSL2"]) {
		const entry = row(unrun);
		assert.match(entry, /Not run natively/, `${unrun} remains not run natively`);
		assert.doesNotMatch(entry, /\*\*Verified native\*\*/, `${unrun} is never reported as native pass`);
	}
	const devcontainer = row("Devcontainer");
	assert.match(devcontainer, /not run/i);
	assert.doesNotMatch(devcontainer, /\*\*Verified native\*\*/, "full devcontainer is not reported as native pass");

	assert.match(onb15, /### Linux bootstrap checks/);
	assert.match(onb15, /### Isolated Linux TUI journeys \(real Pi PTY\)/);
	assert.match(onb15, /Simulation-only completion fixture \(not a provider or credential\)/);
	assert.match(onb15, /simulation-only evidence, \*\*not\*\* an authenticated real-provider completion/);
	assert.match(onb15, /macOS, WSL2 and full devcontainer native fresh\/existing\/rerun journeys remain \*\*not run\*\*/);
	assert.match(onb15, /Real provider-authenticated[^\n]*remain \*\*unverified\*\* offline/);
	assert.match(onb15, /live Jira HTTPS responses remain unverified natively/);
	assert.match(onb15, /No real profile files were modified/);
	assert.match(onb15, /- \[ \] A real TUI session covers invitation/, "unresolved native journey remains open");
});
