#!/usr/bin/env node
// Offline deterministic preregistration plan for the 29 existing benchmark tasks.
// Reads tasks/catalog/manifest/supplemental timeout protocol only: no execution,
// no model/provider/network calls, no results or live authorization are created.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFixtureManifest } from "./lib/fixtures.mjs";
import { loadTasks, REPO_ROOT, REQUIRED_CATEGORIES } from "./lib/tasks.mjs";
const VERSION = 1;
const ARMS = ["vanilla", "current-warn", "candidate"];
const EXPECTED_LEGACY = ("benchmark-number blast-radius-schema count-extensions devc-doctor devc-ls find-poll-interval " +
	"full-suite head-hash idempotent-retry one-test-file recurrence-timeout subagent-alpha tdd-cli-flag trivial-rename").split(" ");
const EXPECTED_SUPPLEMENTAL = ["supplemental-retry-bug", "supplemental-feature-cache", "supplemental-audit-redaction"];
const EVIDENCE_TYPES = {
	"ungraded-diagnostic": { graded: false, eligibleForCodingOutcome: false }, answer: { graded: true, eligibleForCodingOutcome: false },
	command: { graded: true, eligibleForCodingOutcome: true },
};
const DEVC = "devc";
const fail = (message) => { throw new Error(message); };
const assert = (condition, message) => { if (!condition) fail(message); };
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isAbsoluteHostPath = (value) => typeof value === "string" && (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value));
function canonical(value) {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	return value === undefined ? "null" : JSON.stringify(value);
}
function readJson(file, label) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (err) {
		const kind = err instanceof SyntaxError ? "is invalid JSON" : "cannot be read";
		fail(`${label} ${kind}`);
	}
}
function safeEqual(left, right) {
	try { return canonical(left) === canonical(right); } catch { return false; }
}
function plural(count, singular, pluralForm = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}
function expectIdSet(actual, expected, label) {
	const [a, b] = [[...actual].sort(), [...expected].sort()];
	assert(JSON.stringify(a) === JSON.stringify(b), `${label}: expected ${b.join(", ")}, got ${a.join(", ")}`);
}
function readManifest(root) {
	if (root === REPO_ROOT) return loadFixtureManifest();
	const manifest = readJson(path.join(root, "tools", "bench", "fixtures", "manifest.json"), "fixture manifest");
	assert(isObject(manifest) && isObject(manifest.fixtures), "fixture manifest is invalid");
	return manifest;
}
function evidenceTypeOf(task) {
	if (task.check === undefined) return "ungraded-diagnostic";
	const hasCommand = typeof task.check?.command === "string" && task.check.command.trim().length > 0;
	const hasAnswer = Array.isArray(task.check?.expectAnswerContains) && task.check.expectAnswerContains.length > 0;
	assert(hasCommand !== hasAnswer, `${task.id}: check must define exactly one of command or expectAnswerContains`);
	return hasCommand ? "command" : "answer";
}
const hostRequirementsOf = (task) => (/^devc-/.test(task.id) ? [DEVC] : []);
const taskDefinitionSha256 = (task) => {
	const { file: _hostPath, ...definition } = task;
	return sha256(canonical(definition));
};
export function buildBaseline({ root = REPO_ROOT } = {}) {
	const rootDir = path.resolve(root);
	const benchDir = path.join(rootDir, "tools", "bench");
	const mainTasks = loadTasks(path.join(benchDir, "tasks"));
	const supplementalTasks = loadTasks(path.join(benchDir, "supplemental", "tasks"));
	const catalog = readJson(path.join(benchDir, "catalog.json"), "catalog");
	const protocol = readJson(path.join(benchDir, "supplemental", "task-protocol.json"), "supplemental timeout protocol");
	const manifest = readManifest(rootDir);
	const allTasks = [...mainTasks, ...supplementalTasks];
	const seenIds = new Set();
	for (const task of allTasks) {
		assert(!seenIds.has(task.id), `duplicate task id "${task.id}" across benchmark groups`);
		seenIds.add(task.id);
		assert(typeof task.prompt === "string" && task.prompt.length > 0, `${task.id}: prompt must be a non-empty string`);
	}
	const categoryTasks = mainTasks.filter((task) => task.category !== undefined);
	const legacyTasks = mainTasks.filter((task) => task.category === undefined);
	const categoriesSeen = new Set();
	for (const task of categoryTasks) {
		assert(!categoriesSeen.has(task.category), `duplicate category "${task.category}"`);
		categoriesSeen.add(task.category);
		assert(task.id === task.category, `${task.id}: category task id must match its category "${task.category}"`);
	}
	for (const task of supplementalTasks) assert(task.category === undefined, `${task.id}: supplemental task must not declare a category`);
	expectIdSet(categoryTasks.map((task) => task.id), REQUIRED_CATEGORIES, "BENCH-02 category tasks");
	expectIdSet(legacyTasks.map((task) => task.id), EXPECTED_LEGACY, "legacy tasks");
	expectIdSet(supplementalTasks.map((task) => task.id), EXPECTED_SUPPLEMENTAL, "supplemental tasks");
	assert(isObject(catalog), "catalog is invalid");
	assert(catalog.schemaVersion === 1 && catalog.benchmark === "BENCH-02", "catalog schemaVersion/benchmark pin drift");
	assert(isObject(catalog.categories), "catalog categories are invalid");
	expectIdSet(Object.keys(catalog.categories), REQUIRED_CATEGORIES, "catalog categories");
	assert(isObject(catalog.protocol), "catalog protocol is missing");
	assert(catalog.protocol.offlineOnly === true, "catalog protocol must be offlineOnly");
	assert(JSON.stringify(catalog.protocol.arms) === JSON.stringify(ARMS), `catalog protocol arms must be ${ARMS.join(", ")}`);
	for (const category of REQUIRED_CATEGORIES) {
		const entry = catalog.categories[category];
		const task = categoryTasks.find((candidate) => candidate.category === category);
		assert(isObject(entry), `catalog category "${category}" is invalid`);
		assert(entry.task === task.id, `catalog task pin drifted for ${category}`);
		assert(entry.fixture === task.fixture, `catalog fixture pin drifted for ${category}`);
		assert(entry.snapshotTreeHash === task.snapshotTreeHash, `catalog snapshotTreeHash pin drifted for ${category}`);
		assert(entry.prompt === task.prompt, `catalog prompt pin drifted for ${category}`);
		assert(canonical(entry.check) === canonical(task.check), `catalog check pin drifted for ${category}`);
	}
	assert(isObject(manifest.fixtures), "fixture manifest fixtures are invalid");
	const fixtureNames = Object.keys(manifest.fixtures);
	for (const name of fixtureNames) {
		const spec = manifest.fixtures[name];
		assert(isObject(spec) && typeof spec.path === "string" && spec.path.length > 0, `manifest fixture ${name} missing path`);
		assert(!isAbsoluteHostPath(spec.path), `manifest fixture ${name} path must be relative; host-specific absolute path rejected`);
		assert(/^[0-9a-f]{40}$/.test(String(spec.treeHash)), `manifest fixture ${name} treeHash must be a 40-character lowercase Git tree hash`);
	}
	const usedFixtures = new Set();
	for (const task of allTasks) {
		assert(typeof task.repo === "string" && task.repo.length > 0, `${task.id}: repo must be non-empty`);
		assert(!isAbsoluteHostPath(task.repo), `${task.id}: repo must be relative; host-specific absolute path rejected`);
		const hostRequirements = hostRequirementsOf(task);
		if (task.fixture === undefined) {
			assert(hostRequirements.includes(DEVC), `${task.id}: missing fixture/snapshotTreeHash pin (only devc tasks may be unpinned)`);
			assert(task.snapshotTreeHash === undefined, `${task.id}: snapshotTreeHash present without a fixture`);
			continue;
		}
		assert(/^[0-9a-f]{40}$/.test(String(task.snapshotTreeHash)), `${task.id}: snapshotTreeHash pin is missing or invalid`);
		const spec = manifest.fixtures[task.fixture];
		assert(spec, `${task.id}: fixture "${task.fixture}" is missing from fixture manifest`);
		usedFixtures.add(task.fixture);
		assert(task.snapshotTreeHash === spec.treeHash && task.repo === spec.path, `${task.id}: snapshotTreeHash pin drift against fixture manifest or repo path`);
	}
	for (const name of fixtureNames) assert(usedFixtures.has(name), `fixture "${name}" is not referenced by any task`);
	assert(isObject(protocol), "supplemental timeout protocol is invalid");
	assert(Number.isInteger(protocol.version) && protocol.version >= 1, "supplemental timeout protocol version must be a positive integer");
	const timeoutMap = protocol.timeoutMsByTask;
	assert(isObject(timeoutMap), "supplemental timeoutMsByTask is invalid");
	expectIdSet(Object.keys(timeoutMap), EXPECTED_SUPPLEMENTAL, "supplemental timeout protocol tasks");
	for (const task of supplementalTasks) {
		const expected = timeoutMap[task.id];
		assert(Number.isFinite(expected) && expected > 0, `${task.id}: supplemental timeout protocol timeout is invalid`);
		assert(task.timeoutMs === expected, `${task.id}: timeout drift (task ${task.timeoutMs} != protocol ${expected})`);
	}
	const groups = {};
	for (const [name, list] of [["legacy", legacyTasks], ["category", categoryTasks], ["supplemental", supplementalTasks]]) {
		groups[name] = [...list].sort((a, b) => a.id.localeCompare(b.id));
	}
	const tasks = [];
	const excluded = [];
	for (const group of ["legacy", "category", "supplemental"]) {
		groups[group].forEach((task, index) => {
			const evidenceType = evidenceTypeOf(task);
			if (evidenceType === "command") {
				assert(task.isolatedWorktree === true, `${task.id}: command-graded task must set isolatedWorktree: true`);
			}
			const hostRequirements = hostRequirementsOf(task);
			const eligibleForCodingOutcome = evidenceType === "command" && hostRequirements.length === 0;
			const exclusionReason = eligibleForCodingOutcome ? null : evidenceType === "ungraded-diagnostic" ? "ungraded-diagnostic" : hostRequirements.length > 0 ? "nonportable-host-requirement" : "answer-only";
			const schedule = ARMS.map((_, offset) => ({ step: offset + 1, arm: ARMS[(offset + index) % ARMS.length] }));
			tasks.push({
				id: task.id, group, category: task.category ?? null, evidenceType, hostRequirements,
				portable: hostRequirements.length === 0, eligibleForCodingOutcome, exclusionReason,
				repo: task.repo, timeoutMs: task.timeoutMs, isolatedWorktree: task.isolatedWorktree,
				expectedSkill: task.expectedSkill ?? null, fixture: task.fixture ?? null,
				snapshotTreeHash: task.snapshotTreeHash ?? null, taskDefinitionSha256: taskDefinitionSha256(task), schedule,
			});
			if (!eligibleForCodingOutcome) excluded.push({ id: task.id, reason: exclusionReason });
		});
	}
	const devcTasks = tasks.filter((task) => task.hostRequirements.includes(DEVC)).map((task) => task.id);
	const schedulePolicy = { mode: "serial", counterbalancedWithinTiers: true, rotation: ARMS, noRepeats: true };
	const protocolFingerprint = sha256(canonical({
		schemaVersion: VERSION, arms: ARMS, evidenceTypes: EVIDENCE_TYPES, schedulePolicy,
		catalogProtocol: catalog.protocol, supplementalProtocol: protocol, hostRequirements: [DEVC],
		fixtureManifest: manifest, tasks,
	}));
	return {
		version: VERSION, kind: "bench-preregistration", offlineOnly: true, liveCalls: false, execution: false, authorizationCreated: false,
		groups: { legacy: legacyTasks.length, category: categoryTasks.length, supplemental: supplementalTasks.length },
		arms: ARMS, evidenceTypes: EVIDENCE_TYPES, hostRequirements: { devc: { tasks: devcTasks, nonportable: true } },
		schedulePolicy, protocolFingerprint,
		protocol: { catalogVersion: catalog.protocol.version, supplementalVersion: protocol.version, supplementalId: protocol.id, arms: catalog.protocol.arms, timingComparableAcrossSupplementalVersions: false },
		codingOutcomeEligibility: { eligibleTaskIds: tasks.filter((task) => task.eligibleForCodingOutcome).map((task) => task.id), excluded },
		tasks,
	};
}
export function renderPlan(data) {
	const lines = [
		`BENCH preregistration v${data.version} (offline, no execution, no authorization)`,
		`tasks: ${data.tasks.length} = legacy ${data.groups.legacy} + category ${data.groups.category} + supplemental ${data.groups.supplemental}`,
		`arms: ${data.arms.join(" -> ")} (${data.schedulePolicy.mode}, counterbalanced within tiers, no repeats)`,
		`protocol fingerprint: ${data.protocolFingerprint}`,
		`host requirements: devc (${data.hostRequirements.devc.tasks.join(", ")}) — nonportable, not eligible for a coding outcome`,
		`eligible for a coding outcome: ${data.codingOutcomeEligibility.eligibleTaskIds.length}; excluded: ${data.codingOutcomeEligibility.excluded.length}`,
		"evidence types: ungraded-diagnostic (ungraded), answer (graded), command (graded code change)",
	];
	for (const group of ["legacy", "category", "supplemental"]) {
		const groupTasks = data.tasks.filter((task) => task.group === group);
		lines.push("", `${group} (${groupTasks.length})`);
		for (const task of groupTasks) {
			const schedule = task.schedule.map((entry) => entry.arm).join(" -> ");
			const host = task.hostRequirements.length > 0 ? ` host=${task.hostRequirements.join(",")}` : "";
			const eligibility = task.eligibleForCodingOutcome ? "yes" : `no (${task.exclusionReason})`;
			lines.push(`  ${task.id} | ${task.evidenceType} | ${task.timeoutMs}ms | snapshot=${task.snapshotTreeHash ?? "-"} | digest=${task.taskDefinitionSha256} | schedule=${schedule} | codingEligible=${eligibility}${host}`);
		}
	}
	return `${lines.join("\n")}\n`;
}
function driftSummary(saved, current) {
	if (safeEqual(saved, current)) return [];
	if (!isObject(saved)) return ["saved plan: expected a JSON object"];
	const diffs = [];
	const currentKeys = Object.keys(current);
	for (const key of currentKeys) {
		if (key === "tasks") continue;
		if (!Object.hasOwn(saved, key)) diffs.push(`${key}: missing`);
		else if (!safeEqual(saved[key], current[key])) diffs.push(`${key}: changed`);
	}
	const extraTop = Object.keys(saved).filter((key) => !currentKeys.includes(key));
	if (extraTop.length > 0) diffs.push(`unexpected top-level field(s): ${extraTop.length}`);
	if (!Object.hasOwn(saved, "tasks")) {
		diffs.push("tasks: missing");
		return diffs;
	}
	if (!Array.isArray(saved.tasks)) {
		diffs.push("tasks: malformed (expected an array)");
		return diffs;
	}
	const currentById = new Map(current.tasks.map((task) => [task.id, task]));
	const savedById = new Map();
	let malformed = 0;
	let unexpected = 0;
	let duplicates = 0;
	for (const entry of saved.tasks) {
		if (!isObject(entry) || typeof entry.id !== "string") { malformed += 1; continue; }
		if (!currentById.has(entry.id)) { unexpected += 1; continue; }
		if (savedById.has(entry.id)) { duplicates += 1; continue; }
		savedById.set(entry.id, entry);
	}
	if (malformed > 0) diffs.push(`tasks: ${plural(malformed, "malformed entry", "malformed entries")}`);
	if (unexpected > 0) diffs.push(`tasks: ${plural(unexpected, "unexpected entry", "unexpected entries")}`);
	if (duplicates > 0) diffs.push(`tasks: ${plural(duplicates, "duplicate entry", "duplicate entries")}`);
	for (const [id, currentTask] of currentById) {
		const savedTask = savedById.get(id);
		if (!savedTask) { diffs.push(`tasks.${id}: missing`); continue; }
		for (const field of Object.keys(currentTask)) {
			if (!Object.hasOwn(savedTask, field)) diffs.push(`tasks.${id}.${field}: missing`);
			else if (!safeEqual(savedTask[field], currentTask[field])) diffs.push(`tasks.${id}.${field}: changed`);
		}
		const extraFields = Object.keys(savedTask).filter((field) => !Object.hasOwn(currentTask, field));
		if (extraFields.length > 0) diffs.push(`tasks.${id}: ${plural(extraFields.length, "unexpected field")}`);
	}
	if (diffs.length === 0) diffs.push("tasks: order or shape changed");
	return diffs;
}
function checkDrift(file, current, asJson) {
	const resolved = path.resolve(file);
	let stat;
	try { stat = fs.lstatSync(resolved); } catch { fail(`check file not found: ${file}`); }
	assert(!stat.isSymbolicLink() && stat.isFile(), "check file must be a regular non-symlink file");
	const differences = driftSummary(readJson(resolved, "check file"), current);
	const drift = differences.length > 0;
	if (asJson) console.log(JSON.stringify({ ok: !drift, drift, protocolFingerprint: current.protocolFingerprint, differences }, null, 2));
	else if (!drift) console.log(`no drift (protocol ${current.protocolFingerprint})`);
	else console.log(`drift detected:\n${differences.map((entry) => `  - ${entry}`).join("\n")}`);
	return drift ? 1 : 0;
}
function parseArgs(argv) {
	const args = { json: false, check: null, root: REPO_ROOT, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => { const value = argv[++i]; if (value === undefined) fail(`${arg} requires a value`); return value; };
		if (arg === "--json") args.json = true;
		else if (arg === "--check") args.check = next();
		else if (arg === "--root") args.root = path.resolve(next());
		else if (arg === "--help" || arg === "-h") args.help = true;
		else fail(`unknown option: ${arg}`);
	}
	return args;
}
function main(argv = process.argv.slice(2)) {
	try {
		const args = parseArgs(argv);
		if (args.help) { console.log("usage: node tools/bench/baseline.mjs [--json] [--check <saved.json>] [--root <dir>]"); return 0; }
		const baseline = buildBaseline({ root: args.root });
		if (args.check) return checkDrift(args.check, baseline, args.json);
		if (args.json) console.log(JSON.stringify(baseline, null, 2));
		else process.stdout.write(renderPlan(baseline));
		return 0;
	} catch (err) {
		console.error(`baseline: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}
const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main();
