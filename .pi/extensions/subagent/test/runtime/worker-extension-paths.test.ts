// R5: stale optional worker extensions and required-extension diagnostics.
//
// Exercises the production worker-extension resolver with real temporary
// agent/project directories, real Pi extension loading (`discoverAndLoadExtensions`)
// and the production subagent launch path. Standalone, bundled, duplicate and
// removed RTK paths must initialize once (one tool_call handler), while missing
// required extensions, unknown dependencies and inaccessible paths remain
// visible rather than silently ignored.

import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

import { resolveWorkerExtensionPlan } from "../../configuration.ts";
import { withEnv } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";
import { BUNDLED_RTK_PATH, SUBAGENT_EXTENSION_PATH } from "../support/worker-startup-fixture.ts";

async function withTempFixture<T>(
	fn: (fixture: {
		root: string;
		cwd: string;
		agentDir: string;
		binDir: string;
		standaloneRtk: string;
		missingStandaloneRtk: string;
	}) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), "worker-extension-paths-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const binDir = path.join(root, "bin");
	const standaloneRtk = path.join(root, "legacy", "extensions", "rtk.ts");
	const missingStandaloneRtk = path.join(root, "removed", "extensions", "rtk.ts");
	await Promise.all([
		mkdir(cwd, { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(binDir, { recursive: true }),
		mkdir(path.dirname(standaloneRtk), { recursive: true }),
	]);
	await copyFile(BUNDLED_RTK_PATH, standaloneRtk);
	const fakeRtk = path.join(binDir, "rtk");
	await writeFile(
		fakeRtk,
		'#!/bin/sh\nif [ "$1" = "--version" ]; then printf "rtk 0.25.0\\n"; exit 0; fi\nif [ "$1" = "rewrite" ]; then printf "rtk %s\\n" "$3"; exit 0; fi\nexit 1\n',
		"utf8",
	);
	await chmod(fakeRtk, 0o755);
	try {
		return await fn({ root, cwd, agentDir, binDir, standaloneRtk, missingStandaloneRtk });
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

async function rtkHandlerCount(
	extensions: string[],
	cwd: string,
	agentDir: string,
): Promise<{ count: number; errors: string[] }> {
	const loaded = await discoverAndLoadExtensions(extensions, cwd, agentDir);
	const count = loaded.extensions
		.filter((extension) => /(^|[\\/])rtk\.(?:ts|js)$/.test(extension.resolvedPath))
		.reduce((total, extension) => total + (extension.handlers.get("tool_call")?.length ?? 0), 0);
	return { count, errors: loaded.errors.map((entry) => `${entry.path}: ${entry.error}`) };
}

test("standalone, bundled, duplicate and removed optional RTK paths start once with one handler", async () => {
	await withTempFixture(async (fixture) => {
		await withEnv(
			{ PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}` },
			async () => {
				const scenarios: Array<{
					name: string;
					value: string;
					expectChosen: string;
					expectStale?: string;
				}> = [
					{
						name: "standalone",
						value: fixture.standaloneRtk,
						expectChosen: fixture.standaloneRtk,
					},
					{
						name: "bundled",
						value: BUNDLED_RTK_PATH,
						expectChosen: BUNDLED_RTK_PATH,
					},
					{
						name: "duplicate standalone+bundled",
						value: `${fixture.standaloneRtk},${BUNDLED_RTK_PATH}`,
						expectChosen: BUNDLED_RTK_PATH,
					},
					{
						name: "removed standalone while bundled retained",
						value: `${fixture.missingStandaloneRtk},${BUNDLED_RTK_PATH}`,
						expectChosen: BUNDLED_RTK_PATH,
						expectStale: fixture.missingStandaloneRtk,
					},
					{
						name: "removed standalone falls back to bundled",
						value: fixture.missingStandaloneRtk,
						expectChosen: BUNDLED_RTK_PATH,
						expectStale: fixture.missingStandaloneRtk,
					},
				];

				for (const scenario of scenarios) {
					const plan = resolveWorkerExtensionPlan(
						SUBAGENT_EXTENSION_PATH,
						{ PI_SUBAGENT_WORKER_EXTENSIONS: scenario.value },
						{ cwd: fixture.cwd, bundledRtkPath: BUNDLED_RTK_PATH },
					);
					assert.deepEqual(
						plan.extensions,
						[scenario.expectChosen],
						`${scenario.name}: only one RTK extension is passed to the worker`,
					);
					if (scenario.expectStale) {
						assert.ok(
							plan.staleOptional.includes(scenario.expectStale),
							`${scenario.name}: stale optional entry identified`,
						);
						assert.ok(
							plan.diagnostics.some((line) => line.includes(scenario.expectStale)),
							`${scenario.name}: stale entry named in diagnostics`,
						);
					}
					if (scenario.name === "duplicate standalone+bundled") {
						assert.ok(
							plan.diagnostics.some((line) => line.includes(fixture.standaloneRtk) && /duplicate/i.test(line)),
							"duplicate standalone entry identified in diagnostics",
						);
					}
					const handlers = await rtkHandlerCount(
						plan.extensions,
						fixture.cwd,
						fixture.agentDir,
					);
					assert.deepEqual(handlers.errors, [], `${scenario.name}: real Pi loader reports no errors`);
					assert.equal(handlers.count, 1, `${scenario.name}: exactly one RTK tool_call handler registered`);
				}
			},
		);
	});
});

test("missing required extension, unknown dependency, unknown builtin and inaccessible path are not silently ignored", async () => {
	await withTempFixture(async (fixture) => {
		await withEnv(
			{ PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}` },
			async () => {
				const missingPolicyExtension = path.join(fixture.root, "required", "subagent-index.ts");
				assert.throws(
					() =>
						resolveWorkerExtensionPlan(
							missingPolicyExtension,
							{ PI_SUBAGENT_WORKER_EXTENSIONS: undefined },
							{ cwd: fixture.cwd, bundledRtkPath: BUNDLED_RTK_PATH },
						),
					/missing.*worker launch blocked/i,
					"a missing required policy extension blocks worker launch",
				);
				const missingRequired = path.join(fixture.root, "required", "missing-policy.ts");
				const missingPlan = resolveWorkerExtensionPlan(
					SUBAGENT_EXTENSION_PATH,
					{
						PI_SUBAGENT_WORKER_EXTENSIONS: `${missingRequired},builtin:not-a-builtin`,
					},
					{ cwd: fixture.cwd, bundledRtkPath: BUNDLED_RTK_PATH },
				);
				assert.deepEqual(missingPlan.missingRequired, [missingRequired]);
				assert.ok(missingPlan.extensions.includes(missingRequired), "missing required path is forwarded so Pi fails loudly");
				assert.ok(
					missingPlan.diagnostics.some((line) => line.includes(missingRequired) && /required/i.test(line)),
					"missing required entry diagnosed",
				);
				assert.ok(
					missingPlan.diagnostics.some((line) => line.includes("builtin:not-a-builtin") && /unknown/i.test(line)),
					"unknown builtin dependency diagnosed",
				);
				const missingLoad = await discoverAndLoadExtensions(
					[missingRequired],
					fixture.cwd,
					fixture.agentDir,
				);
				assert.ok(missingLoad.errors.length > 0, "Pi loader fails on the missing required extension");

				const brokenDependency = path.join(fixture.root, "broken-dependency.ts");
				await writeFile(
					brokenDependency,
					'import { missing } from "./does-not-exist-dependency.ts";\nexport default function () { void missing; }\n',
					"utf8",
				);
				const brokenPlan = resolveWorkerExtensionPlan(
					SUBAGENT_EXTENSION_PATH,
					{ PI_SUBAGENT_WORKER_EXTENSIONS: brokenDependency },
					{ cwd: fixture.cwd, bundledRtkPath: BUNDLED_RTK_PATH },
				);
				assert.deepEqual(brokenPlan.extensions, [brokenDependency]);
				const brokenLoad = await discoverAndLoadExtensions(
					brokenPlan.extensions,
					fixture.cwd,
					fixture.agentDir,
				);
				assert.ok(
					brokenLoad.errors.some((entry) => /Failed to load extension/.test(entry.error)),
					"unknown dependency produces a loud Pi load error",
				);

				if (process.getuid?.() !== 0) {
					const lockedDir = path.join(fixture.root, "locked");
					const lockedExtension = path.join(lockedDir, "policy.ts");
					await mkdir(lockedDir, { recursive: true });
					await writeFile(lockedExtension, "export default function () {}\n", "utf8");
					await chmod(lockedDir, 0o000);
					try {
						assert.throws(
							() =>
								resolveWorkerExtensionPlan(
									SUBAGENT_EXTENSION_PATH,
									{ PI_SUBAGENT_WORKER_EXTENSIONS: lockedExtension },
									{ cwd: fixture.cwd, bundledRtkPath: BUNDLED_RTK_PATH },
								),
							/not accessible|EACCES|permission denied/i,
							"inaccessible extension blocks resolution with an authorization/access diagnostic",
						);
					} finally {
						await chmod(lockedDir, 0o700);
					}
				}
			},
		);
	});
});

test("worker launch replaces a stale RTK path with one bundled copy and surfaces the diagnostic", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "worker-extension-launch-"));
	const staleRtk = path.join(root, "removed-profile", "extensions", "rtk.ts");
	try {
		await withHarness({}, async (harness) => {
			await withEnv(
				{ PI_SUBAGENT_WORKER_EXTENSIONS: staleRtk },
				async () => {
					await harness.call("subagent", { task: "diagnose stale optional extension" });
				},
			);
			const args = harness.spawnedRpc.at(-1)?.options.args ?? [];
			const extensions = args.flatMap((arg, index, all) =>
				arg === "--extension" && all[index + 1] ? [all[index + 1]!] : [],
			);
			assert.deepEqual(
				extensions.filter((entry) => /(^|[\\/])rtk\.ts$/.test(entry)),
				[BUNDLED_RTK_PATH],
				"worker receives exactly one bundled RTK extension",
			);
			assert.equal(extensions.includes(staleRtk), false, "stale path is not forwarded");
			assert.ok(
				harness.notifications.some(
					(entry) => entry.message.includes(staleRtk) && /stale/i.test(entry.message),
				),
				`stale optional path surfaced in diagnostics: ${JSON.stringify(harness.notifications)}`,
			);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
