import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	FIXED_SAFE_PATH,
	buildSanitizedEnvironment,
	createIsolationFixture,
	digestEffectiveEnvironment,
	runInIsolation,
} from "./shadow-isolation.mjs";

const KEY = "local-shadow-isolation-key";
const PATHS = {
	home: "/tmp/fixture-root/home",
	temp: "/tmp/fixture-root/tmp",
	cache: "/tmp/fixture-root/cache",
	config: "/tmp/fixture-root/config",
	data: "/tmp/fixture-root/data",
	state: "/tmp/fixture-root/state",
	fixtures: "/tmp/fixture-root/fixtures",
	sockets: "/tmp/fixture-root/sockets",
};

test("wave4-r6 sanitizes ambient env and never forwards or reports secrets", async () => {
	const secret = "ambient-super-secret-value";
	const token = "ghp_test_token_value";
	const fixture = await createIsolationFixture({
		key: KEY,
		ambientEnv: {
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
			LC_ALL: "C.UTF-8",
			AWS_SECRET_ACCESS_KEY: secret,
			GITHUB_TOKEN: token,
			UNRELATED_RUNTIME_FLAG: "must-not-forward",
			NODE_TEST_CONTEXT: "ambient-test-context",
		},
		declared: {
			NODE_ENV: "test",
			SHADOW_FIXTURE_ID: "wave4-r6-case-1",
			NODE_TEST_CONTEXT: "declared-test-context",
		},
		portCount: 1,
	});
	try {
		const env = fixture.env;
		assert.equal(env.PATH, FIXED_SAFE_PATH);
		assert.equal(FIXED_SAFE_PATH, "/usr/local/bin:/usr/bin:/bin");
		assert.equal(env.LANG, "C.UTF-8");
		assert.equal(env.NODE_ENV, "test");
		assert.equal(env.SHADOW_FIXTURE_ID, "wave4-r6-case-1");
		assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
		assert.equal(env.GITHUB_TOKEN, undefined);
		assert.equal(env.UNRELATED_RUNTIME_FLAG, undefined);
		assert.equal(env.NODE_TEST_CONTEXT, undefined);
		assert.equal("NODE_TEST_CONTEXT" in env, false);
		assert.equal(env.HOME, fixture.home);
		assert.equal(env.TMPDIR, fixture.temp);
		assert.equal(env.TMP, fixture.temp);
		assert.equal(env.TEMP, fixture.temp);
		assert.equal(env.SHADOW_FIXTURE_DIR, fixture.fixtures);
		assert.equal(env.SHADOW_SOCKET_DIR, fixture.sockets);
		assert.equal(env.SHADOW_PORT_0, String(fixture.ports[0]));

		const metadata = JSON.stringify({
			environmentDigest: fixture.environmentDigest,
			executionEnvironmentDigest: fixture.executionEnvironmentDigest,
			fingerprint: fixture.fingerprint,
			isolation: fixture.isolation,
		});
		assert.equal(metadata.includes(secret), false);
		assert.equal(metadata.includes(token), false);
		assert.equal(metadata.includes(KEY), false);
		assert.equal(fixture.isolation.sandboxed, false);
		assert.equal(fixture.isolation.available, false);
		assert.equal(fixture.isolation.reuseAllowed, false);
		assert.ok(fixture.isolation.limitations.some((line) => /not an OS sandbox/i.test(line)));

		// Hashing is applied after sanitization; it is not itself the sanitizer.
		assert.equal(fixture.isolation.environmentSanitized, true);
		assert.equal(fixture.isolation.sandboxAvailable, false);

		const run = await runInIsolation(fixture, {
			command: process.execPath,
			args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
			isolation: "environment-only",
		});
		assert.equal(run.status, "passed");
		assert.equal(run.executed, true);
		assert.equal(run.sandboxed, false);
		assert.equal(run.claimsIsolated, false);
		assert.equal(run.stdout.includes(secret), false);
		assert.equal(run.stdout.includes(token), false);
		assert.equal(run.stdout.includes("NODE_TEST_CONTEXT"), false);
		const childEnv = JSON.parse(run.stdout);
		assert.equal(childEnv.HOME, fixture.home);
		assert.equal(childEnv.TMPDIR, fixture.temp);
		assert.equal(childEnv.NODE_ENV, "test");
		assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
		assert.equal(childEnv.UNRELATED_RUNTIME_FLAG, undefined);

		const root = fixture.root;
		fixture.cleanup();
		assert.equal(fs.existsSync(root), false);
	} finally {
		fixture.cleanup();
	}
});

test("wave4-r6 effective environment digest is keyed and invalidates group identity", async () => {
	const fixtures = [];
	const make = async (overrides = {}) => {
		const fixture = await createIsolationFixture({
			key: KEY,
			ambientEnv: { PATH: "/bin", LANG: "C", IGNORED_AMBIENT: "ignored" },
			declared: { MODE: "one" },
			...overrides,
		});
		fixtures.push(fixture);
		return fixture;
	};
	try {
		const base = await make();
		const same = await make();
		assert.notEqual(base.root, same.root);
		assert.equal(base.environmentDigest, same.environmentDigest);
		assert.equal(base.fingerprint, same.fingerprint);
		assert.equal(base.environmentDigest, same.environmentDigest);

		const declaredChanged = await make({ declared: { MODE: "two" } });
		assert.notEqual(declaredChanged.environmentDigest, base.environmentDigest);
		assert.notEqual(declaredChanged.fingerprint, base.fingerprint);

		const allowlistedAmbientChanged = await make({
			ambientEnv: { PATH: "/bin", LANG: "POSIX", IGNORED_AMBIENT: "ignored" },
		});
		assert.notEqual(allowlistedAmbientChanged.environmentDigest, base.environmentDigest);
		assert.notEqual(allowlistedAmbientChanged.fingerprint, base.fingerprint);

		const ambientPathChanged = await make({
			ambientEnv: { PATH: "/tmp/attacker-bin", LANG: "C", IGNORED_AMBIENT: "ignored" },
		});
		assert.equal(ambientPathChanged.env.PATH, FIXED_SAFE_PATH);
		assert.equal(ambientPathChanged.environmentDigest, base.environmentDigest);
		assert.equal(ambientPathChanged.fingerprint, base.fingerprint);

		const filteredAmbientChanged = await make({
			ambientEnv: {
				PATH: "/bin",
				LANG: "C",
				IGNORED_AMBIENT: "different",
				SERVICE_SECRET: "not-forwarded",
			},
		});
		assert.equal(filteredAmbientChanged.fingerprint, base.fingerprint);

		const keyChanged = await make({ key: "different-local-key" });
		assert.notEqual(keyChanged.environmentDigest, base.environmentDigest);
		assert.notEqual(keyChanged.fingerprint, base.fingerprint);

		const policyChanged = await make({ policyVersion: "wave4-shadow-isolation-v2" });
		assert.notEqual(policyChanged.fingerprint, base.fingerprint);

		const versionChanged = await make({ runtimeVersions: { node: "v99.0.0" } });
		assert.notEqual(versionChanged.fingerprint, base.fingerprint);

		const planChanged = await make({
			isolationPlan: { statefulness: "grouped-shared-module-graph" },
		});
		assert.notEqual(planChanged.fingerprint, base.fingerprint);

		// Direct digest helper is deterministic, keyed, and requires a non-empty key.
		assert.equal(
			digestEffectiveEnvironment({ B: "2", A: "1" }, KEY),
			digestEffectiveEnvironment({ A: "1", B: "2" }, KEY),
		);
		assert.notEqual(digestEffectiveEnvironment({ A: "1" }, KEY), digestEffectiveEnvironment({ A: "1" }, "other-key"));
		const metadata = JSON.stringify({ d: base.environmentDigest, f: base.fingerprint });
		assert.equal(metadata.includes(KEY), false);
		assert.equal(metadata.includes("one"), false);
		assert.throws(() => digestEffectiveEnvironment({ A: "1" }, ""));
	} finally {
		for (const fixture of fixtures) fixture.cleanup();
	}
});

test("wave4-r6 builds distinct per-execution home/temp/fixture/socket dirs and ports", async () => {
	const first = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: "/bin" },
		portCount: 2,
	});
	const second = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: "/bin" },
		portCount: 2,
	});
	try {
		for (const fixture of [first, second]) {
			for (const dir of [fixture.home, fixture.temp, fixture.fixtures, fixture.sockets]) {
				assert.equal(fs.existsSync(dir), true);
				assert.equal(fs.statSync(dir).isDirectory(), true);
			}
			assert.equal(fixture.ports.length, 2);
			assert.equal(first.env.SHADOW_PORT_0, String(first.ports[0]));
		}
		const dirs = [
			first.home,
			first.temp,
			first.fixtures,
			first.sockets,
			second.home,
			second.temp,
			second.fixtures,
			second.sockets,
		];
		assert.equal(new Set(dirs).size, dirs.length);
		const ports = [...first.ports, ...second.ports];
		assert.equal(new Set(ports).size, ports.length);
		assert.equal(ports.every((port) => Number.isInteger(port) && port > 0 && port < 65536), true);

		const run = await runInIsolation(first, {
			command: process.execPath,
			args: [
				"-e",
				"const fs=require('node:fs');fs.writeFileSync(process.env.HOME+'/h','home');fs.writeFileSync(process.env.TMPDIR+'/t','tmp');process.stdout.write(process.env.SHADOW_PORT_0)",
			],
			isolation: "environment-only",
		});
		assert.equal(run.status, "passed");
		assert.equal(run.stdout, String(first.ports[0]));
		assert.equal(fs.existsSync(path.join(first.home, "h")), true);
		assert.equal(fs.existsSync(path.join(first.temp, "t")), true);
		assert.equal(fs.existsSync(path.join(second.home, "h")), false);
		assert.equal(fs.existsSync(path.join(second.temp, "t")), false);

		const firstRoot = first.root;
		first.cleanup();
		assert.equal(fs.existsSync(firstRoot), false);
		assert.equal(fs.existsSync(second.root), true);
	} finally {
		first.cleanup();
		second.cleanup();
	}
});

test("wave4-r6 missing isolation vetoes fail-closed and never claims isolation", async () => {
	const fixture = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: "/bin" },
	});
	try {
		const veto = await runInIsolation(fixture, {
			command: process.execPath,
			args: ["-e", "process.stdout.write('must-not-run')"],
		});
		assert.equal(veto.status, "vetoed");
		assert.equal(veto.executed, false);
		assert.equal(veto.reason, "isolation-unavailable");
		assert.equal(veto.claimsIsolated, false);
		assert.equal(veto.sandboxed, false);
		assert.equal(veto.stdout, "");
		assert.equal(veto.reuseAllowed, false);
		assert.equal(veto.proofReusable, false);

		const explicit = await runInIsolation(fixture, {
			command: process.execPath,
			args: ["-e", "process.stdout.write('ran-env-only')"],
			isolation: "environment-only",
		});
		assert.equal(explicit.status, "passed");
		assert.equal(explicit.executed, true);
		assert.equal(explicit.stdout, "ran-env-only");
		assert.equal(explicit.claimsIsolated, false);
		assert.equal(explicit.sandboxed, false);
		assert.equal(explicit.reuseAllowed, false);
		assert.equal(explicit.proofReusable, false);
		assert.equal(explicit.reuseBlockedReason, "reuse-disabled-no-security-closure-approval");
	} finally {
		fixture.cleanup();
	}
});

test("wave4-r6 mid-run tree mutation invalidates pre-mutation proof", async () => {
	const candidate = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-isolation-watch-"));
	const fixture = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
	});
	try {
		const target = path.join(candidate, "source.txt");
		fs.writeFileSync(target, "before");

		const clean = await runInIsolation(fixture, {
			command: process.execPath,
			args: ["-e", "process.exit(0)"],
			isolation: "environment-only",
			watchPaths: [candidate],
		});
		assert.equal(clean.status, "passed");
		assert.equal(clean.treeMutated, false);
		assert.equal(clean.proofReusable, false);
		assert.equal(clean.reuseAllowed, false);
		assert.equal(clean.reuseBlockedReason, "reuse-disabled-no-security-closure-approval");

		const mutate = await runInIsolation(fixture, {
			command: process.execPath,
			args: [
				"-e",
				`require('node:fs').writeFileSync(${JSON.stringify(target)}, 'after')`,
			],
			isolation: "environment-only",
			watchPaths: [candidate],
		});
		assert.equal(mutate.status, "passed");
		assert.equal(mutate.treeMutated, true);
		assert.notEqual(mutate.watchPaths[0].before, mutate.watchPaths[0].after);
		assert.equal(mutate.proofReusable, false);
		assert.equal(mutate.reuseAllowed, false);
		assert.equal(mutate.reuseBlockedReason, "mid-run-tree-mutation");
	} finally {
		fixture.cleanup();
		fs.rmSync(candidate, { recursive: true, force: true });
	}
});

test("wave4-r6 builder rejects isolation-path overrides and missing local keys", async () => {
	assert.throws(() =>
		buildSanitizedEnvironment({
			ambientEnv: { PATH: "/bin" },
			declared: { HOME: "/tmp/escape" },
			paths: PATHS,
		}),
	);
	assert.throws(() =>
		buildSanitizedEnvironment({
			ambientEnv: { PATH: "/bin" },
			declared: { PATH: "/tmp/escape" },
			paths: PATHS,
		}),
	);
	await assert.rejects(() =>
		createIsolationFixture({ key: "", ambientEnv: { PATH: "/bin" } }),
	);
	await assert.rejects(() =>
		createIsolationFixture({ ambientEnv: { PATH: "/bin" } }),
	);
	const fixture = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: "/bin" },
	});
	try {
		await assert.rejects(
			() =>
				runInIsolation(fixture, {
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
					isolation: "sandbox-claimed",
				}),
			/unsupported isolation mode/i,
		);
	} finally {
		fixture.cleanup();
	}
});

test("wave4-r6 fixed safe PATH cannot be overridden by ambient, allowlist, or declared values", async () => {
	const evilDir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-isolation-evil-path-"));
	const marker = path.join(evilDir, "marker");
	const fakeNode = path.join(evilDir, "node");
	fs.writeFileSync(
		fakeNode,
		`#!/bin/sh\nprintf evil > ${JSON.stringify(marker)}\nprintf fake\n`,
		{ mode: 0o755 },
	);
	const fixture = await createIsolationFixture({
		key: KEY,
		ambientEnv: { PATH: evilDir, LANG: "C" },
		allowlist: ["PATH", "LANG"],
		declared: { SAFE_VALUE: "ok" },
	});
	try {
		assert.equal(fixture.env.PATH, FIXED_SAFE_PATH);
		assert.equal(fixture.env.PATH.includes(evilDir), false);
		assert.equal(fixture.env.LANG, "C");
		assert.equal(fixture.env.SAFE_VALUE, "ok");
		assert.throws(() =>
			buildSanitizedEnvironment({
				ambientEnv: { PATH: evilDir },
				allowlist: ["PATH"],
				declared: { PATH: evilDir },
				paths: PATHS,
			}),
		);
		await assert.rejects(() =>
			createIsolationFixture({
				key: KEY,
				ambientEnv: { PATH: evilDir },
				declared: { PATH: evilDir },
			}),
		);

		const run = await runInIsolation(fixture, {
			command: "node",
			args: ["-e", "process.stdout.write('safe')"],
			isolation: "environment-only",
		});
		assert.equal(run.status, "passed", run.stderr);
		assert.equal(run.stdout, "safe");
		assert.equal(fs.existsSync(marker), false, "attacker PATH entry must not be executed");
	} finally {
		fixture.cleanup();
		fs.rmSync(evilDir, { recursive: true, force: true });
	}
});
