// SUB-14 characterization of the composition boundary before parent registration
// moves out of index.ts.
//
// These tests pin the public export surface, import purity, registration
// selection (attach/child/parent) and isolated parent/child instance surfaces.
// They describe observable behavior through index.ts, not its internal layout.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import subagentExtension, {
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	WORKER_RECOVERY_CONTRACT_VERSION,
	MAX_TURNS_ENV,
	SUBAGENT_MAX_TURNS_MARGIN,
	__test__,
	applyMaxTurnsMargin,
	buildParentTakeoverRequest,
	classifyWorkerFailure,
	createSubagentExtension,
	createTurnBudgetGuard,
	formatWorkerAuthorizationPrompt,
	getRoleBaselineSkills,
	normalizeWorkerLaunchRecord,
	parseChildMaxTurnsEnv,
	parseWorkerAuthorizationRequest,
	parseWorkerAuthorizationResponse,
	parseWorkerLaunchRecordEnv,
	resolveSubagentWaitRef,
	serializeWorkerLaunchRecord,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	workerRecoveryIdempotencyKey,
} from "../../index.ts";
import { createFakeHost } from "../fake-pi.ts";
import { withEnv } from "../helpers.ts";

const INDEX_PATH = fileURLToPath(new URL("../../index.ts", import.meta.url));

function createParentHost(sessionId: string): ReturnType<typeof createFakeHost> {
	const host = createFakeHost({ sessionId });
	const pi = host.pi as unknown as Record<string, unknown>;
	pi.registerMessageRenderer = () => undefined;
	pi.registerEntryRenderer = () => undefined;
	return host;
}

test("entry point keeps the compatible default factory, named exports and __test__ surface", () => {
	assert.equal(typeof subagentExtension, "function");
	assert.equal(typeof createSubagentExtension, "function");
	assert.equal(typeof getRoleBaselineSkills, "function");
	assert.equal(typeof resolveSubagentWaitRef, "function");

	// Turn-budget compatibility re-exports.
	assert.equal(MAX_TURNS_ENV, "PI_SUBAGENT_MAX_TURNS");
	assert.equal(typeof SUBAGENT_MAX_TURNS_MARGIN, "number");
	assert.equal(typeof applyMaxTurnsMargin, "function");
	assert.equal(typeof createTurnBudgetGuard, "function");
	assert.equal(typeof parseChildMaxTurnsEnv, "function");

	// Worker authorization compatibility re-exports.
	assert.equal(WORKER_AUTHORIZATION_PREFIX, "UCE_WORKER_AUTHORIZATION_V1\n");
	assert.equal(WORKER_LAUNCH_ENV, "PI_SUBAGENT_LAUNCH_V1");
	assert.ok(Array.isArray(WORKER_AUTHORIZATION_OPTIONS));
	for (const fn of [
		formatWorkerAuthorizationPrompt,
		normalizeWorkerLaunchRecord,
		parseWorkerAuthorizationRequest,
		parseWorkerAuthorizationResponse,
		parseWorkerLaunchRecordEnv,
		serializeWorkerLaunchRecord,
		validateExactWorkerGrant,
		validateWorkerAuthorizationRequest,
	]) {
		assert.equal(typeof fn, "function");
	}

	// Recovery compatibility re-exports.
	assert.equal(typeof WORKER_RECOVERY_CONTRACT_VERSION, "number");
	for (const fn of [
		buildParentTakeoverRequest,
		classifyWorkerFailure,
		workerRecoveryIdempotencyKey,
	]) {
		assert.equal(typeof fn, "function");
	}
	assert.equal(typeof __test__, "object");
	assert.ok(__test__ !== null);
	for (const [name, value] of Object.entries(__test__)) {
		assert.equal(typeof value, "function", `__test__.${name} must stay a function`);
	}
});

test("importing the entry point alone has no registration or process side effects", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "subagent-composition-import-"));
	try {
		const script = [
			`const mod = await import(${JSON.stringify(pathToFileURL(INDEX_PATH).href)});`,
			`console.log(JSON.stringify({`,
			`  defaultType: typeof mod.default,`,
			`  createType: typeof mod.createSubagentExtension,`,
			`  testObject: typeof mod.__test__,`,
			`  childMarker: process.env.PI_SUBAGENT_CHILD ?? null,`,
			`  legacyChildMarker: process.env.PI_TMUX_SUBAGENT_CHILD ?? null,`,
			`  role: process.env.PI_SUBAGENT_ROLE ?? null,`,
			`  rpc: process.env.PI_SUBAGENT_RPC ?? null,`,
			`  exitCode: process.exitCode ?? null,`,
			`}));`,
		].join("\n");
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: process.cwd(),
			encoding: "utf8",
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: root,
				PI_SUBAGENT_CHILD: "1",
				PI_TMUX_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_ROLE: "coder",
				PI_SUBAGENT_RPC: "1",
			},
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "", "import alone must not log diagnostics or errors");
		const observed = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
		assert.equal(observed.defaultType, "function");
		assert.equal(observed.createType, "function");
		assert.equal(observed.testObject, "object");
		assert.equal(observed.childMarker, "1", "import must not consume the child marker");
		assert.equal(observed.legacyChildMarker, "1", "import must not consume the legacy child marker");
		assert.equal(observed.role, "coder", "import must not consume the child role");
		assert.equal(observed.rpc, "1", "import must not consume the RPC marker");
		assert.equal(observed.exitCode, null, "import must not set process.exitCode");
		assert.deepEqual(await readdir(root), [], "import must not create files in the agent dir");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("isolated parent and legacy-child instances expose their original surfaces and cleanup timing", async () => {
	let childHost: ReturnType<typeof createFakeHost> | undefined;
	let parentHost: ReturnType<typeof createFakeHost> | undefined;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: undefined,
			PI_TMUX_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_MAX_CONCURRENT: undefined,
		},
		() => {
			childHost = createFakeHost({ sessionId: "composition-child" });
			createSubagentExtension()(childHost.pi);
			assert.equal(childHost.tools.size, 0, "child registers no parent tools");
			assert.equal(childHost.commands.size, 0, "child registers no parent commands");
			assert.equal(childHost.shortcuts.size, 0, "child registers no parent shortcuts");
			assert.ok(childHost.flags.has("attach-subagent"));
			assert.ok(childHost.handlers.has("before_agent_start"));
			assert.ok(childHost.handlers.has("tool_call"), "child exposes the worker guard surface");
			assert.ok(childHost.handlers.has("tool_result"));
			assert.ok(childHost.handlers.has("session_start"));
			assert.equal(process.env.PI_TMUX_SUBAGENT_CHILD, undefined, "legacy marker scrubbed at construction");
			assert.equal(process.env.PI_SUBAGENT_RPC, undefined, "RPC marker scrubbed at construction");
			assert.equal(process.env.PI_SUBAGENT_ROLE, "coder", "role remains until session_start");
		},
	);
	await withEnv(
		{
			PI_SUBAGENT_CHILD: undefined,
			PI_TMUX_SUBAGENT_CHILD: undefined,
			PI_SUBAGENT_ROLE: undefined,
			PI_SUBAGENT_RPC: undefined,
			PI_SUBAGENT_MAX_CONCURRENT: "3",
		},
		() => {
			parentHost = createParentHost("composition-parent");
			createSubagentExtension()(parentHost.pi);
			assert.ok(parentHost.flags.has("attach-subagent"));
			assert.ok(parentHost.tools.has("subagent"));
			assert.ok(parentHost.commands.has("subagent-inspect"));
			assert.ok(parentHost.shortcuts.has("alt+s"));
			assert.ok(parentHost.handlers.has("before_agent_start"));
			assert.ok(parentHost.handlers.has("agent_start"));
			assert.ok(parentHost.handlers.has("agent_end"));
			assert.ok(parentHost.handlers.has("agent_settled"));
			assert.ok(parentHost.handlers.has("session_switch"));
			assert.ok(parentHost.handlers.has("session_start"));
			assert.ok(parentHost.handlers.has("session_shutdown"));
			assert.equal(parentHost.handlers.has("tool_call"), false, "parent has no worker guard surface");
		},
	);
	assert.equal(childHost?.tools.size, 0, "parent construction does not alter the child instance");
	assert.equal(parentHost?.handlers.has("tool_call"), false);
});

test("attach selection and the default factory keep their registration boundary", async () => {
	const originalArgv = process.argv;
	let attachedTo: string | undefined;
	try {
		process.argv = [originalArgv[0]!, originalArgv[1]!, "--attach-subagent", "abc123"];
		const host = createParentHost("composition-attach");
		createSubagentExtension({
			attachAndExit: (target) => {
				attachedTo = target;
				return undefined as never;
			},
		})(host.pi);
		assert.equal(attachedTo, "abc123");
		assert.ok(host.flags.has("attach-subagent"));
		assert.equal(host.tools.size, 0, "attach selection registers no parent tools");
		assert.equal(host.handlers.size, 0, "attach selection registers no event handlers");
	} finally {
		process.argv = originalArgv;
	}

	await withEnv({ PI_SUBAGENT_CHILD: undefined, PI_TMUX_SUBAGENT_CHILD: undefined }, () => {
		const host = createParentHost("composition-default-factory");
		subagentExtension(host.pi);
		assert.ok(host.tools.has("subagent"), "the default factory delegates to parent registration");
		assert.ok(host.commands.has("subagent-inspect"));
	});
});
