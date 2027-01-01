// Focused offline tests for the deterministic benchmark preregistration CLI.
// No task is executed and no model/provider/network call is made.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const CLI = path.join(HERE, "baseline.mjs");
const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function runCli(args) {
	return spawnSync(process.execPath, [CLI, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env: { ...process.env, PI_OFFLINE: "1" },
	});
}

function tempRoot() {
	const root = mkdtempSync(path.join(os.tmpdir(), "bench-baseline-"));
	SCRATCH.push(root);
	const bench = path.join(root, "tools", "bench");
	cpSync(path.join(REPO_ROOT, "tools", "bench", "tasks"), path.join(bench, "tasks"), { recursive: true });
	cpSync(path.join(REPO_ROOT, "tools", "bench", "supplemental", "tasks"), path.join(bench, "supplemental", "tasks"), {
		recursive: true,
	});
	cpSync(path.join(REPO_ROOT, "tools", "bench", "fixtures", "manifest.json"), path.join(bench, "fixtures", "manifest.json"));
	cpSync(path.join(REPO_ROOT, "tools", "bench", "catalog.json"), path.join(bench, "catalog.json"));
	cpSync(
		path.join(REPO_ROOT, "tools", "bench", "supplemental", "task-protocol.json"),
		path.join(bench, "supplemental", "task-protocol.json"),
	);
	return root;
}

function editJson(file, mutate) {
	const value = JSON.parse(readFileSync(file, "utf8"));
	mutate(value);
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function expectCliFailure(mutate, pattern) {
	const root = tempRoot();
	mutate(root);
	const result = runCli(["--root", root, "--json"]);
	assert.notEqual(result.status, 0, `expected failure; stdout=${result.stdout} stderr=${result.stderr}`);
	assert.match(result.stderr, pattern);
	assert.equal(result.stdout.trim(), "", "failure must not emit partial preregistration JSON");
}

function expectNoRawSavedContent(result, secret = "SECRET_SAVED_RAW") {
	const combined = `${result.stdout}\n${result.stderr}`;
	assert.equal(combined.includes(secret), false, `saved raw content leaked: ${combined}`);
	assert.doesNotMatch(combined, /TypeError|Cannot read propert|Maximum call stack/);
}

test("baseline --json is deterministic, complete, pinned, eligible-labeled, and absolute-path free", () => {
	const first = runCli(["--json"]);
	assert.equal(first.status, 0, first.stderr);
	const second = runCli(["--json"]);
	assert.equal(second.status, 0, second.stderr);
	assert.equal(second.stdout, first.stdout, "JSON output must be byte-for-byte deterministic");
	assert.equal(first.stdout.includes(REPO_ROOT), false, "preregistration must not embed host repository paths");
	assert.doesNotMatch(first.stdout, /\/(?:home|Users|tmp|private|var)\//);
	assert.doesNotMatch(first.stdout, /coding.?wins?|wins earned/i, "preregistration labels must say eligible, not wins");

	const data = JSON.parse(first.stdout);
	assert.equal(data.version, 1);
	assert.equal(data.offlineOnly, true);
	assert.equal(data.liveCalls, false);
	assert.equal(data.execution, false);
	assert.equal(data.authorizationCreated, false);
	assert.deepEqual(data.groups, { legacy: 14, category: 12, supplemental: 3 });
	assert.deepEqual(data.arms, ["vanilla", "current-warn", "candidate"]);
	assert.match(data.protocolFingerprint, /^[0-9a-f]{64}$/);
	assert.deepEqual(Object.keys(data.evidenceTypes).sort(), ["answer", "command", "ungraded-diagnostic"]);
	assert.equal(data.evidenceTypes.command.eligibleForCodingOutcome, true);
	assert.equal(data.evidenceTypes.answer.eligibleForCodingOutcome, false);
	assert.equal("countsAsCodingWin" in data.evidenceTypes.command, false);
	assert.equal("codingWins" in data, false);
	assert.deepEqual(data.hostRequirements.devc.tasks, ["devc-doctor", "devc-ls"]);
	assert.equal(data.schedulePolicy.mode, "serial");
	assert.equal(data.schedulePolicy.noRepeats, true);
	assert.equal(data.tasks.length, 29);
	assert.equal(data.codingOutcomeEligibility.eligibleTaskIds.length, 11);
	assert.equal(data.codingOutcomeEligibility.excluded.length, 18);

	const byId = new Map(data.tasks.map((task) => [task.id, task]));
	assert.equal(byId.get("benchmark-number").evidenceType, "ungraded-diagnostic");
	assert.equal(byId.get("benchmark-number").eligibleForCodingOutcome, false);
	assert.equal(byId.get("benchmark-number").expectedSkill, "benchmark-checklist");
	assert.equal(byId.get("typo").evidenceType, "command");
	assert.equal(byId.get("typo").eligibleForCodingOutcome, true);
	assert.equal(byId.get("typo").isolatedWorktree, true);
	assert.equal(byId.get("typo").snapshotTreeHash, "4e3538d559a5c33a9deed08e32ad92b1605b55fb");
	assert.equal(byId.get("explanation").evidenceType, "answer");
	assert.equal(byId.get("explanation").eligibleForCodingOutcome, false);
	assert.equal(byId.get("devc-ls").evidenceType, "answer");
	assert.deepEqual(byId.get("devc-ls").hostRequirements, ["devc"]);
	assert.equal(byId.get("devc-ls").eligibleForCodingOutcome, false);
	assert.equal(byId.get("devc-ls").snapshotTreeHash, null);
	assert.equal(byId.get("devc-ls").fixture, null);
	assert.ok(data.codingOutcomeEligibility.excluded.some((entry) => entry.id === "devc-ls"));
	assert.ok(data.codingOutcomeEligibility.excluded.some((entry) => entry.id === "benchmark-number"));
	assert.ok(data.codingOutcomeEligibility.eligibleTaskIds.includes("typo"));

	for (const task of data.tasks) {
		assert.ok(task.id && task.group && task.timeoutMs > 0);
		assert.match(task.taskDefinitionSha256, /^[0-9a-f]{64}$/);
		assert.ok(["ungraded-diagnostic", "answer", "command"].includes(task.evidenceType));
		assert.equal(path.isAbsolute(task.repo), false, `${task.id} repo must stay relative`);
		assert.equal(task.schedule.length, 3);
		assert.equal(new Set(task.schedule.map((entry) => entry.arm)).size, 3);
		assert.deepEqual(task.schedule.map((entry) => entry.step), [1, 2, 3]);
		if (task.evidenceType === "command") {
			assert.equal(task.isolatedWorktree, true, `${task.id} command-graded task must be isolated`);
			assert.equal(task.eligibleForCodingOutcome, true, `${task.id} command task is eligible`);
		}
		if (task.hostRequirements.includes("devc")) {
			assert.equal(task.fixture, null);
			assert.equal(task.snapshotTreeHash, null);
		} else {
			assert.ok(task.fixture, `${task.id} must carry a fixture pin`);
			assert.match(task.snapshotTreeHash, /^[0-9a-f]{40}$/, `${task.id} must carry a snapshot pin`);
		}
	}

	for (const group of ["legacy", "category", "supplemental"]) {
		const groupTasks = data.tasks.filter((task) => task.group === group);
		const positionArmCounts = new Map(data.arms.map((arm) => [arm, [0, 0, 0]]));
		for (const task of groupTasks) {
			task.schedule.forEach((entry, position) => positionArmCounts.get(entry.arm)[position] += 1);
		}
		for (const arm of data.arms) {
			const counts = positionArmCounts.get(arm);
			assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `${group} schedule not balanced for ${arm}: ${counts}`);
		}
	}
});

test("baseline default output is a readable plan with groups, evidence types, devc, snapshot, digest, schedule and eligible labels", () => {
	const result = runCli([]);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /coding.?wins?|wins earned/i);
	for (const expected of [
		"BENCH preregistration",
		"legacy (14)",
		"category (12)",
		"supplemental (3)",
		"ungraded-diagnostic",
		"answer",
		"command",
		"host requirements: devc",
		"not eligible for a coding outcome",
		"eligible for a coding outcome: 11; excluded: 18",
		"devc-ls",
		"typo",
		"4e3538d559a5c33a9deed08e32ad92b1605b55fb",
		"vanilla -> current-warn -> candidate",
		"codingEligible=no",
		"codingEligible=yes",
	]) {
		assert.ok(result.stdout.includes(expected), `plan missing ${expected}`);
	}
});

test("baseline --check detects exact match, drift, malformed JSON and malformed plan shapes without writing or leaking saved values", () => {
	const saved = tempRoot();
	const file = path.join(saved, "saved-baseline.json");
	const generated = runCli(["--json"]);
	assert.equal(generated.status, 0, generated.stderr);
	writeFileSync(file, generated.stdout);

	const clean = runCli(["--check", file]);
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, /no drift/i);

	const drifted = JSON.parse(generated.stdout);
	drifted.tasks[0].timeoutMs += 1;
	writeFileSync(file, `${JSON.stringify(drifted, null, 2)}\n`);
	const before = readFileSync(file, "utf8");
	const check = runCli(["--check", file]);
	assert.equal(check.status, 1);
	assert.match(`${check.stdout}\n${check.stderr}`, /drift/i);
	assert.equal(readFileSync(file, "utf8"), before, "--check must be read-only");

	const rawPlan = JSON.parse(generated.stdout);
	const typoTask = rawPlan.tasks.find((task) => task.id === "typo");
	typoTask.timeoutMs = "SECRET_SAVED_RAW_TIMEOUT";
	typoTask.prompt = "SECRET_SAVED_RAW_PROMPT";
	rawPlan.SECRET_SAVED_RAW_EXTRA_FIELD = "SECRET_SAVED_RAW_TOP";
	writeFileSync(file, `${JSON.stringify(rawPlan, null, 2)}\n`);
	const rawCheck = runCli(["--check", file]);
	assert.equal(rawCheck.status, 1);
	assert.match(rawCheck.stdout, /tasks\.typo\.timeoutMs: changed/);
	expectNoRawSavedContent(rawCheck);

	for (const [label, content] of [
		["bare malformed token", "SECRET_SAVED_RAW_BARE_TOKEN"],
		["malformed object", "{not json"],
	]) {
		writeFileSync(file, content);
		const malformed = runCli(["--check", file]);
		assert.equal(malformed.status, 1, label);
		assert.match(malformed.stderr, /invalid.*json/i, label);
		assert.equal(malformed.stdout.trim(), "", `${label} must not emit partial JSON`);
		expectNoRawSavedContent(malformed);
	}

	for (const [label, value] of [
		["null root", "null\n"],
		["array root", "[]\n"],
		["non-array tasks", JSON.stringify({ tasks: "SECRET_SAVED_RAW_TASKS" })],
		["malformed entries", JSON.stringify({
			extra: "SECRET_SAVED_RAW_TOP",
			tasks: [null, 42, { id: { raw: "SECRET_SAVED_RAW_ID" } }, {
				id: "typo",
				timeoutMs: "SECRET_SAVED_RAW_TIMEOUT",
				prompt: "SECRET_SAVED_RAW_PROMPT",
			}],
		})],
		["deeply nested field", `{"tasks":[{"id":"typo","nested":${"[".repeat(5000)}${"]".repeat(5000)}}]}`],
	]) {
		writeFileSync(file, `${value}\n`);
		const malformed = runCli(["--check", file, "--json"]);
		assert.equal(malformed.status, 1, label);
		const parsed = JSON.parse(malformed.stdout);
		assert.equal(parsed.ok, false, label);
		assert.equal(parsed.drift, true, label);
		assert.ok(Array.isArray(parsed.differences) && parsed.differences.length > 0, label);
		expectNoRawSavedContent(malformed);
	}

	const missing = runCli(["--check", path.join(saved, "missing.json")]);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /not found|does not exist/i);
});

test("baseline --check reports drift on isolation, expectedSkill and timeout from task definitions", () => {
	const cases = [
		{
			id: "explanation",
			field: "isolatedWorktree",
			file: ["tasks", "explanation.json"],
			mutate: (task) => { task.isolatedWorktree = true; },
		},
		{
			id: "tdd-cli-flag",
			field: "expectedSkill",
			file: ["tasks", "tdd-cli-flag.json"],
			mutate: (task) => { task.expectedSkill = "different-skill"; },
		},
		{
			id: "head-hash",
			field: "timeoutMs",
			file: ["tasks", "head-hash.json"],
			mutate: (task) => { task.timeoutMs += 1; },
		},
	];
	for (const driftCase of cases) {
		const root = tempRoot();
		const savedFile = path.join(root, "saved-plan.json");
		const initial = runCli(["--root", root, "--json"]);
		assert.equal(initial.status, 0, initial.stderr);
		writeFileSync(savedFile, initial.stdout);
		editJson(path.join(root, "tools", "bench", ...driftCase.file), driftCase.mutate);
		const result = runCli(["--root", root, "--check", savedFile, "--json"]);
		assert.equal(result.status, 1, `${driftCase.field}: ${result.stderr}`);
		const report = JSON.parse(result.stdout);
		assert.equal(report.ok, false);
		assert.equal(report.drift, true);
		assert.ok(
			report.differences.includes(`tasks.${driftCase.id}.${driftCase.field}: changed`),
			`missing ${driftCase.id}.${driftCase.field} in ${report.differences.join("; ")}`,
		);
		assert.ok(report.differences.includes("protocolFingerprint: changed"));
		expectNoRawSavedContent(result);
	}
});

test("task digest covers the whole canonical task definition and protocol fingerprint binds tasks, schedule, fixtures and policy", () => {
	const rootA = tempRoot();
	const rootB = tempRoot();
	const initial = runCli(["--root", rootA, "--json"]);
	assert.equal(initial.status, 0, initial.stderr);
	const otherRoot = runCli(["--root", rootB, "--json"]);
	assert.equal(otherRoot.status, 0, otherRoot.stderr);
	assert.equal(otherRoot.stdout, initial.stdout, "task digests and plan must not depend on the host root");
	const before = JSON.parse(initial.stdout);
	const digestOf = (data, id) => data.tasks.find((task) => task.id === id).taskDefinitionSha256;

	const expectedSkillPath = path.join(rootA, "tools", "bench", "tasks", "tdd-cli-flag.json");
	editJson(expectedSkillPath, (task) => { task.expectedSkill = "different-skill"; });
	const afterSkill = JSON.parse(runCli(["--root", rootA, "--json"]).stdout);
	assert.notEqual(digestOf(afterSkill, "tdd-cli-flag"), digestOf(before, "tdd-cli-flag"));
	assert.equal(digestOf(afterSkill, "head-hash"), digestOf(before, "head-hash"));
	assert.notEqual(afterSkill.protocolFingerprint, before.protocolFingerprint);

	const typoPath = path.join(rootA, "tools", "bench", "tasks", "typo.json");
	editJson(typoPath, (task) => {
		task.oracleCheck = { targetRef: "HEAD", overlayPaths: ["docs/guide.md"], command: "true", expectExit: 0 };
	});
	const afterOracle = JSON.parse(runCli(["--root", rootA, "--json"]).stdout);
	assert.notEqual(digestOf(afterOracle, "typo"), digestOf(afterSkill, "typo"));
	assert.notEqual(afterOracle.protocolFingerprint, afterSkill.protocolFingerprint);

	const manifestPath = path.join(rootA, "tools", "bench", "fixtures", "manifest.json");
	editJson(manifestPath, (manifest) => { manifest.fixtures.typo.dir = "typo-metadata-drift"; });
	const afterFixture = JSON.parse(runCli(["--root", rootA, "--json"]).stdout);
	assert.notEqual(afterFixture.protocolFingerprint, afterOracle.protocolFingerprint);
	assert.equal(digestOf(afterFixture, "typo"), digestOf(afterOracle, "typo"));

	const catalogPath = path.join(rootA, "tools", "bench", "catalog.json");
	editJson(catalogPath, (catalog) => { catalog.protocol.efficiencyScope += " (drift probe)"; });
	const afterPolicy = JSON.parse(runCli(["--root", rootA, "--json"]).stdout);
	assert.notEqual(afterPolicy.protocolFingerprint, afterFixture.protocolFingerprint);

	editJson(typoPath, (task) => { task.check.command += " && true"; });
	editJson(catalogPath, (catalog) => { catalog.categories.typo.check.command += " && true"; });
	const afterCheck = JSON.parse(runCli(["--root", rootA, "--json"]).stdout);
	assert.notEqual(digestOf(afterCheck, "typo"), digestOf(afterPolicy, "typo"));
	assert.notEqual(afterCheck.protocolFingerprint, afterPolicy.protocolFingerprint);
});

test("baseline fails closed on missing pins, command isolation, and invalid temp data", () => {
	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "supplemental", "tasks", "supplemental-retry-bug.json");
		editJson(file, (task) => {
			task.id = "typo";
		});
	}, /duplicate task id/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "supplemental", "task-protocol.json");
		editJson(file, (protocol) => {
			protocol.timeoutMsByTask["supplemental-retry-bug"] += 1;
		});
	}, /timeout drift/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "catalog.json");
		editJson(file, (catalog) => {
			catalog.categories.typo.prompt += " drift";
		});
	}, /catalog prompt pin drifted/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "fixtures", "manifest.json");
		editJson(file, (manifest) => {
			manifest.fixtures.typo.treeHash = "0".repeat(40);
		});
	}, /snapshotTreeHash pin drift/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "tasks", "typo.json");
		editJson(file, (task) => {
			task.repo = "/home/example/checkout";
		});
	}, /host-specific absolute path/i);

	expectCliFailure((root) => {
		rmSync(path.join(root, "tools", "bench", "tasks", "trivial-rename.json"));
	}, /legacy tasks/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "tasks", "head-hash.json");
		editJson(file, (task) => {
			delete task.snapshotTreeHash;
		});
	}, /snapshotTreeHash pin is missing/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "tasks", "head-hash.json");
		editJson(file, (task) => {
			delete task.fixture;
			delete task.snapshotTreeHash;
		});
	}, /missing fixture\/snapshotTreeHash pin/i);

	expectCliFailure((root) => {
		const file = path.join(root, "tools", "bench", "tasks", "typo.json");
		editJson(file, (task) => {
			task.isolatedWorktree = false;
		});
	}, /command-graded task must set isolatedWorktree: true/i);
});
