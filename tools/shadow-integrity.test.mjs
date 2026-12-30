import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
	MAX_RECEIPTS,
	REUSE_ENABLED,
	createKeyMaterial,
	createSyntheticReceiptStoreForTests,
	evaluateModeledStorageChainForTests,
	evaluateReuseAuthorization,
	inspectTrustedStorage,
	loadKeyFile,
	recordTrustedReceipt,
	runShadowBoundary,
	signReceipt,
	snapshotDirectoryState,
	verifyReceipt,
	readTrustedReceipts,
} from "./shadow-integrity.mjs";

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix = "shadow-integrity") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
	SCRATCH.push(dir);
	return dir;
}

function fixture() {
	const root = scratch();
	const candidateRoot = path.join(root, "candidate");
	const candidateGitDir = path.join(candidateRoot, ".git");
	const trustedDir = path.join(root, "trusted");
	const strictEvidenceDir = path.join(root, "strict-evidence");
	fs.mkdirSync(candidateGitDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(trustedDir, { mode: 0o700 });
	return { root, candidateRoot, candidateGitDir, trustedDir, strictEvidenceDir };
}

function storageArgs(fx, extra = {}) {
	return {
		candidateRoot: fx.candidateRoot,
		candidateGitDir: fx.candidateGitDir,
		trustedDir: fx.trustedDir,
		strictEvidenceDir: fx.strictEvidenceDir,
		...extra,
	};
}

function writeStore(trustedDir, content) {
	fs.writeFileSync(path.join(trustedDir, "receipts.json"), content, { mode: 0o600 });
}

test("R5: same-uid storage is never trusted; external/protected/evidence checks remain fail-closed", () => {
	const fx = fixture();
	const result = inspectTrustedStorage(storageArgs(fx));
	assert.equal(result.trusted, false);
	assert.equal(result.code, "trusted-dir-same-uid");

	const insideCandidate = path.join(fx.candidateRoot, "trusted-cache");
	fs.mkdirSync(insideCandidate, { mode: 0o700 });
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: insideCandidate })).code,
		"candidate-controlled-storage",
	);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: fx.candidateGitDir })).code,
		"candidate-controlled-storage",
	);

	// Symlink alias of the candidate root must not bypass containment.
	const candidateAlias = path.join(fx.root, "candidate-alias");
	fs.symlinkSync(fx.candidateRoot, candidateAlias);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { candidateRoot: candidateAlias, trustedDir: insideCandidate })).code,
		"candidate-controlled-storage",
	);

	const trustedAlias = path.join(fx.root, "trusted-alias");
	fs.symlinkSync(fx.trustedDir, trustedAlias);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: trustedAlias })).code,
		"trusted-dir-symlink",
	);

	fs.chmodSync(fx.trustedDir, 0o775);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx)).code,
		"trusted-dir-permissions-too-open",
	);
	fs.chmodSync(fx.trustedDir, 0o700);

	fs.mkdirSync(fx.strictEvidenceDir, { mode: 0o700 });
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: fx.strictEvidenceDir })).code,
		"strict-evidence-overlap",
	);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: path.join(fx.strictEvidenceDir, "cache") })).code,
		"strict-evidence-overlap",
	);
	assert.equal(
		inspectTrustedStorage(storageArgs(fx, { trustedDir: path.join(fx.root, "missing") })).code,
		"trusted-dir-missing",
	);
	assert.equal(inspectTrustedStorage(storageArgs(fx, { trustedDir: "relative/trusted" })).code, "trusted-dir-relative");
	assert.equal(inspectTrustedStorage({ ...storageArgs(fx), trustedDir: undefined }).code, "trusted-dir-required");
	assert.equal(
		inspectTrustedStorage({ trustedDir: fx.trustedDir }).code,
		"candidate-boundary-required",
	);
});

test("R5: key files require protected regular non-symlink storage and exact key length", () => {
	const fx = fixture();
	const key = createKeyMaterial();
	assert.equal(key.length, 32);
	const keyPath = path.join(fx.trustedDir, "cache.key");
	fs.writeFileSync(keyPath, key, { mode: 0o600 });
	assert.throws(() => loadKeyFile(keyPath, { trustedDir: fx.trustedDir }), { code: "trusted-dir-same-uid" });

	fs.chmodSync(keyPath, 0o644);
	assert.throws(() => loadKeyFile(keyPath, { trustedDir: fx.trustedDir }), { code: "key-file-permissions-too-open" });
	fs.chmodSync(keyPath, 0o600);

	fs.writeFileSync(keyPath, key.subarray(0, 16), { mode: 0o600 });
	assert.throws(() => loadKeyFile(keyPath, { trustedDir: fx.trustedDir }), { code: "key-file-invalid-length" });
	fs.writeFileSync(keyPath, key, { mode: 0o600 });

	const keyLink = path.join(fx.trustedDir, "cache-link.key");
	fs.symlinkSync(keyPath, keyLink);
	assert.throws(() => loadKeyFile(keyLink, { trustedDir: fx.trustedDir }), { code: "key-file-symlink" });

	const outside = path.join(fx.root, "outside.key");
	fs.writeFileSync(outside, key, { mode: 0o600 });
	assert.throws(() => loadKeyFile(outside, { trustedDir: fx.trustedDir }), { code: "key-file-outside-trusted-dir" });
});

test("R5: authenticated receipts reject tamper, forgery, foreign scope, legacy, incomplete, secrets, and non-allowlisted payloads", () => {
	const key = createKeyMaterial();
	const otherKey = createKeyMaterial();
	const payload = { group: "g1", fingerprint: "abc123", policyVersion: 1, envHash: "deadbeef" };
	const envelope = signReceipt(payload, key, { scope: "repo-a" });
	assert.deepEqual(verifyReceipt(envelope, key, { scope: "repo-a" }), { valid: true, payload });

	const tampered = { ...envelope, payload: { ...envelope.payload, fingerprint: "tampered" } };
	assert.deepEqual(verifyReceipt(tampered, key, { scope: "repo-a" }), { valid: false, code: "invalid-mac" });

	assert.deepEqual(verifyReceipt(envelope, otherKey, { scope: "repo-a" }), { valid: false, code: "invalid-mac" });
	assert.deepEqual(verifyReceipt(envelope, key, { scope: "repo-b" }), { valid: false, code: "foreign-scope" });
	assert.deepEqual(
		verifyReceipt({ ...envelope, schema: "shadow-integrity-receipt-v0" }, key, { scope: "repo-a" }),
		{ valid: false, code: "legacy-or-unsupported-version" },
	);
	const { mac: _mac, ...incomplete } = envelope;
	assert.deepEqual(verifyReceipt(incomplete, key, { scope: "repo-a" }), { valid: false, code: "incomplete-receipt" });
	assert.deepEqual(verifyReceipt("not-an-envelope", key, { scope: "repo-a" }), { valid: false, code: "invalid-envelope" });

	const serialized = JSON.stringify(envelope);
	const keyForms = [key.toString("hex"), key.toString("base64"), key.toString("base64url")];
	for (const form of keyForms) assert.equal(serialized.includes(form), false, "receipt must not contain key material");

	assert.throws(
		() => signReceipt({ group: "g1", apiToken: "secret-value" }, key, { scope: "repo-a" }),
		{ code: "sensitive-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: key.toString("hex") }, key, { scope: "repo-a" }),
		{ code: "sensitive-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "deadbeef", note: "super-secret-token-value" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "deadbeef", extra: "benign" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "postgres://user:pass@db/app" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "super-secret-token-value" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1\n", fingerprint: "deadbeef" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "deadbeef", policyVersion: "https://user:pass@example.test" }, key, { scope: "repo-a" }),
		{ code: "invalid-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "g1", fingerprint: "deadbeef", policyVersion: "super-secret-token-value" }, key, { scope: "repo-a" }),
		{ code: "sensitive-payload" },
	);
	assert.throws(
		() => signReceipt({ group: "postgres://user:pass@db/app", fingerprint: "deadbeef" }, key, { scope: "repo-a" }),
		{ code: "sensitive-payload" },
	);

	// Even a valid MAC must not admit a non-allowlisted payload.
	const canonical = '{"note":"super-secret-token-value"}';
	const mac = crypto
		.createHmac("sha256", key)
		.update("shadow-integrity-receipt-v1\0repo-a\0")
		.update(canonical)
		.digest("hex");
	const validMacDisallowedPayload = {
		schema: "shadow-integrity-receipt-v1",
		scope: "repo-a",
		payload: { note: "super-secret-token-value" },
		mac,
	};
	assert.deepEqual(verifyReceipt(validMacDisallowedPayload, key, { scope: "repo-a" }), {
		valid: false,
		code: "invalid-payload",
	});
});

test("R5: synthetic private stores reject tampered, forged, corrupt, symlinked, legacy, and incomplete entries without trusting intent", () => {
	const key = createKeyMaterial();
	const otherKey = createKeyMaterial();
	const scope = "repo-a";
	const validEnvelope = signReceipt({ group: "g1", fingerprint: "deadbeef" }, key, { scope });
	const store = (receipts) =>
		JSON.stringify({ schema: "shadow-integrity-store-v1", receipts }, null, 2) + "\n";

	const helper = createSyntheticReceiptStoreForTests({ key, scope });
	try {
		helper.seedRaw(store([validEnvelope]));
		const ok = helper.read();
		assert.equal(ok.status, "ok");
		assert.deepEqual(ok.receipts, [{ group: "g1", fingerprint: "deadbeef" }]);
		assert.deepEqual(ok.rejected, []);
	} finally {
		helper.dispose();
	}

	const cases = [
		["tampered", store([{ ...validEnvelope, payload: { ...validEnvelope.payload, fingerprint: "bad" } }]), "invalid-mac"],
		["forged", store([signReceipt({ group: "g1", fingerprint: "deadbeef" }, otherKey, { scope })]), "invalid-mac"],
		["corrupt", "{not-json", "corrupt-json"],
		["legacy", JSON.stringify({ schema: "quality-gate-receipts-v1", receipts: [validEnvelope] }), "legacy-or-unsupported-store"],
		["incomplete", store([{ ...validEnvelope, mac: undefined }]), "incomplete-receipt"],
		["oversized", "x".repeat(2 * 1024 * 1024), "store-too-large"],
	];
	for (const [name, content, expectedCode] of cases) {
		const caseStore = createSyntheticReceiptStoreForTests({ key, scope });
		try {
			caseStore.seedRaw(content);
			const result = caseStore.read();
			assert.equal(result.status, "rejected", name);
			assert.deepEqual(result.receipts, [], name);
			assert.equal(result.rejected.some((entry) => entry.code === expectedCode), true, `${name}: ${JSON.stringify(result)}`);
			assert.equal(result.quarantined, true, name);
			assert.equal(caseStore.storeExists(), false, `${name} original removed`);
			const quarantine = caseStore.quarantineEntries();
			assert.equal(quarantine.length >= 1, true, name);
			assert.equal(quarantine[0].content, content, `${name} bytes preserved`);
			const report = JSON.stringify(result) + quarantine[0].content;
			for (const form of [key.toString("hex"), key.toString("base64")]) {
				assert.equal(JSON.stringify(result).includes(form), false, `${name} report leaks key`);
				assert.equal(report.includes(form), false, `${name} leaks key`);
			}
		} finally {
			caseStore.dispose();
		}
	}

	// Symlink-replaced receipt must never be read as proof; move the link only.
	const symlinkStore = createSyntheticReceiptStoreForTests({ key, scope });
	try {
		const content = store([validEnvelope]);
		symlinkStore.seedSymlink(content);
		const result = symlinkStore.read();
		assert.equal(result.status, "rejected");
		assert.deepEqual(result.receipts, []);
		assert.equal(result.rejected[0].code, "unsafe-store-file");
		assert.equal(result.quarantined, true);
		const quarantine = symlinkStore.quarantineEntries();
		assert.equal(quarantine.length, 1);
		assert.equal(quarantine[0].isSymbolicLink, true);
		assert.equal(symlinkStore.symlinkTargetContent(), content, "symlink target must be untouched");
	} finally {
		symlinkStore.dispose();
	}
});

test("R5: same-uid and candidate-controlled directories are reported untrusted without reads, quarantine, or writes", async () => {
	const fx = fixture();
	const key = createKeyMaterial();
	const scope = "repo-a";
	const validEnvelope = signReceipt({ group: "g1", fingerprint: "deadbeef" }, key, { scope });
	const store =
		JSON.stringify({ schema: "shadow-integrity-store-v1", receipts: [validEnvelope] }, null, 2) + "\n";
	writeStore(fx.trustedDir, store);
	const before = fs.readFileSync(path.join(fx.trustedDir, "receipts.json"));

	const sameUidRead = readTrustedReceipts(storageArgs(fx, { key, scope }));
	assert.equal(sameUidRead.status, "untrusted");
	assert.equal(sameUidRead.code, "trusted-dir-same-uid");
	assert.deepEqual(sameUidRead.receipts, []);
	assert.deepEqual(fs.readFileSync(path.join(fx.trustedDir, "receipts.json")), before);
	assert.equal(fs.existsSync(path.join(fx.trustedDir, "quarantine")), false);

	const sameUidWrite = await recordTrustedReceipt(storageArgs(fx, { key, scope }), {
		group: "g2",
		fingerprint: "abcdef",
	});
	assert.equal(sameUidWrite.written, false);
	assert.equal(sameUidWrite.code, "trusted-dir-same-uid");
	assert.deepEqual(fs.readdirSync(fx.trustedDir), ["receipts.json"]);
	assert.deepEqual(fs.readFileSync(path.join(fx.trustedDir, "receipts.json")), before);

	const emptyFx = fixture();
	const emptyWrite = await recordTrustedReceipt(storageArgs(emptyFx, { key, scope }), {
		group: "g2",
		fingerprint: "abcdef",
	});
	assert.equal(emptyWrite.written, false);
	assert.equal(emptyWrite.code, "trusted-dir-same-uid");
	assert.deepEqual(fs.readdirSync(emptyFx.trustedDir), []);

	const untrustedDir = path.join(fx.candidateGitDir, "cache");
	fs.mkdirSync(untrustedDir, { mode: 0o700 });
	writeStore(untrustedDir, store);
	const untrusted = readTrustedReceipts(storageArgs(fx, { trustedDir: untrustedDir, key, scope }));
	assert.equal(untrusted.status, "untrusted");
	assert.equal(untrusted.code, "candidate-controlled-storage");
	assert.deepEqual(untrusted.receipts, []);
	assert.equal(fs.existsSync(path.join(untrustedDir, "quarantine")), false);
	assert.equal(fs.existsSync(path.join(untrustedDir, "receipts.json")), true);

	const candidateWrite = await recordTrustedReceipt(
		storageArgs(fx, { key, scope, trustedDir: path.join(fx.candidateRoot, "cache") }),
		{ group: "bad", fingerprint: "abcdef" },
	);
	assert.equal(candidateWrite.written, false);
	assert.equal(candidateWrite.code, "candidate-controlled-storage");
	assert.equal(fs.existsSync(path.join(fx.candidateRoot, "cache")), false);
});

test("R5: synthetic concurrent writers serialize and remain atomic and bounded using private temp storage only", async () => {
	const key = createKeyMaterial();
	const scope = "repo-a";
	const synthetic = createSyntheticReceiptStoreForTests({ key, scope });
	try {
		const results = await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				synthetic.record({ group: `g${index}`, fingerprint: `0000000${index}` }),
			),
		);
		assert.equal(results.every((r) => r.written === true), true, JSON.stringify(results));
		const raw = synthetic.raw();
		const state = JSON.parse(raw);
		assert.equal(state.receipts.length, 8);
		for (const form of [key.toString("hex"), key.toString("base64"), key.toString("base64url")]) {
			assert.equal(raw.includes(form), false, "store must not contain key material");
			assert.equal(JSON.stringify(results).includes(form), false, "result must not contain key material");
		}
		assert.deepEqual(synthetic.entryNames(), ["receipts.json"], "no lock or temp files left behind");
		const loaded = synthetic.read();
		assert.equal(loaded.status, "ok");
		assert.equal(loaded.receipts.length, 8);
	} finally {
		synthetic.dispose();
	}

	const bounded = createSyntheticReceiptStoreForTests({ key, scope, maxEntries: 4 });
	try {
		for (let i = 0; i < 6; i++) {
			const result = await bounded.record({ group: `b${i}`, fingerprint: `0000000${i}` });
			assert.equal(result.written, true);
		}
		const loaded = bounded.read();
		assert.equal(loaded.status, "ok");
		assert.deepEqual(
			loaded.receipts.map((r) => r.group),
			["b2", "b3", "b4", "b5"],
			"store remains bounded and retains newest entries",
		);
	} finally {
		bounded.dispose();
	}
	assert.equal(MAX_RECEIPTS >= 64, true);
});

test("R5: shadow boundary preserves absent and preseeded candidate gitDir bytes and requires empty reusable cache", async () => {
	const fx = fixture();
	const cacheDir = path.join(fx.root, "reusable-cache");
	const absentGitDir = path.join(fx.root, "absent-gitdir");

	const absent = await runShadowBoundary({ candidateGitDir: absentGitDir, reusableCacheDir: cacheDir }, () => {});
	assert.equal(absent.boundary.candidateGitDirUnchanged, true);
	assert.equal(absent.boundary.reusableCacheEmpty, true);
	assert.equal(fs.existsSync(absentGitDir), false);
	assert.equal(fs.existsSync(cacheDir), false);

	fs.writeFileSync(path.join(fx.candidateGitDir, "quality-gate-env-key"), "env-key-bytes\n", { mode: 0o600 });
	fs.writeFileSync(path.join(fx.candidateGitDir, "quality-gate-receipts.json"), '{"receipts":[]}\n', {
		mode: 0o600,
	});
	fs.writeFileSync(path.join(fx.candidateGitDir, "quality-gate-receipts.lock"), "lock-bytes\n", { mode: 0o600 });
	fs.mkdirSync(path.join(fx.candidateGitDir, "quarantine"), { mode: 0o700 });
	fs.writeFileSync(path.join(fx.candidateGitDir, "quarantine", "old.bad"), "bad-bytes\n", { mode: 0o600 });
	const before = new Map();
	for (const name of fs.readdirSync(fx.candidateGitDir).sort()) {
		const p = path.join(fx.candidateGitDir, name);
		if (fs.lstatSync(p).isFile()) before.set(name, fs.readFileSync(p));
	}
	fs.mkdirSync(cacheDir, { mode: 0o700 });

	const preseeded = await runShadowBoundary(
		{ candidateGitDir: fx.candidateGitDir, reusableCacheDir: cacheDir },
		() => fs.writeFileSync(path.join(fx.root, "shadow-report.json"), "{}\n"),
	);
	assert.equal(preseeded.boundary.candidateGitDirUnchanged, true);
	for (const [name, bytes] of before) {
		assert.deepEqual(fs.readFileSync(path.join(fx.candidateGitDir, name)), bytes, `${name} bytes unchanged`);
	}
	assert.deepEqual(fs.readFileSync(path.join(fx.candidateGitDir, "quarantine", "old.bad")), Buffer.from("bad-bytes\n"));
	assert.deepEqual(fs.readdirSync(cacheDir), []);

	await assert.rejects(
		runShadowBoundary({ candidateGitDir: fx.candidateGitDir, reusableCacheDir: cacheDir }, () => {
			fs.writeFileSync(path.join(fx.candidateGitDir, "quality-gate-env-key"), "MUTATED\n");
		}),
		(err) => err.code === "shadow-boundary-violation" && /quality-gate-env-key/.test(err.message),
	);
	await assert.rejects(
		runShadowBoundary({ candidateGitDir: absentGitDir, reusableCacheDir: cacheDir }, () => {
			fs.mkdirSync(absentGitDir);
			fs.writeFileSync(path.join(absentGitDir, "receipts.json"), "{}");
		}),
		{ code: "shadow-boundary-violation" },
	);
	await assert.rejects(
		runShadowBoundary({ candidateGitDir: fx.candidateGitDir, reusableCacheDir: cacheDir }, () => {
			fs.writeFileSync(path.join(cacheDir, "receipt"), "x");
		}),
		{ code: "shadow-boundary-violation" },
	);

	const nonEmptyCache = path.join(fx.root, "non-empty-cache");
	fs.mkdirSync(nonEmptyCache, { mode: 0o700 });
	fs.writeFileSync(path.join(nonEmptyCache, "receipt"), "x");
	let invoked = false;
	await assert.rejects(
		runShadowBoundary({ candidateGitDir: fx.candidateGitDir, reusableCacheDir: nonEmptyCache }, () => {
			invoked = true;
		}),
		{ code: "shadow-boundary-violation" },
	);
	assert.equal(invoked, false, "shadow run must not start with non-empty reusable cache");
});

test("R5: shadow boundary rejects symlinks in the candidate gitDir and writes through pre-seeded links", async () => {
	const fx = fixture();
	const cacheDir = path.join(fx.root, "reusable-cache");
	fs.mkdirSync(cacheDir, { mode: 0o700 });
	const outside = path.join(fx.root, "outside-receipts.json");
	fs.writeFileSync(outside, '{"receipts":[]}\n', { mode: 0o600 });
	fs.symlinkSync(outside, path.join(fx.candidateGitDir, "quality-gate-receipts.json"));

	assert.throws(() => snapshotDirectoryState(fx.candidateGitDir), { code: "symlink-not-allowed" });
	let invoked = false;
	await assert.rejects(
		runShadowBoundary({ candidateGitDir: fx.candidateGitDir, reusableCacheDir: cacheDir }, () => {
			invoked = true;
			fs.writeFileSync(path.join(fx.candidateGitDir, "quality-gate-receipts.json"), "MUTATED\n");
		}),
		{ code: "shadow-boundary-violation" },
	);
	assert.equal(invoked, false, "callback must not run when candidate gitDir contains a symlink");
	assert.equal(fs.readFileSync(outside, "utf8"), '{"receipts":[]}\n');

	const cleanGitDir = path.join(fx.root, "clean-gitdir");
	fs.mkdirSync(cleanGitDir, { mode: 0o700 });
	await assert.rejects(
		runShadowBoundary({ candidateGitDir: cleanGitDir, reusableCacheDir: cacheDir }, () => {
			fs.symlinkSync(outside, path.join(cleanGitDir, "new-link"));
		}),
		{ code: "shadow-boundary-violation" },
	);
});

function modeledDir(uid, gid, mode, extra = {}) {
	return { type: "dir", uid, gid, mode, ...extra };
}

function evaluateModeled(chain, identity = {}) {
	return evaluateModeledStorageChainForTests({
		candidateUid: identity.candidateUid ?? 1000,
		candidateGids: identity.candidateGids ?? [1000],
		chain,
	});
}

function assertSanitizedUntrusted(result, expectedCode) {
	assert.equal(result.trusted, false);
	assert.equal(result.code, expectedCode);
	assert.match(result.code, /^[a-z0-9-]+$/);
	assert.equal(JSON.stringify(result).includes("/"), false);
}

test("W4-F3: modeled protected and sticky-protected chains remain trusted for validation only", () => {
	const protectedChains = [
		[modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o700)],
		// Sticky parent (such as /tmp) protecting a foreign-owned directory entry.
		[modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o1777), modeledDir(0, 0, 0o700)],
		[
			modeledDir(0, 0, 0o755),
			modeledDir(0, 0, 0o1777),
			modeledDir(0, 0, 0o755),
			modeledDir(0, 0, 0o700),
		],
	];
	for (const chain of protectedChains) {
		const result = evaluateModeled(chain);
		assert.deepEqual(result, { trusted: true });
		assert.equal("reuseAllowed" in result, false);
		assert.equal("writesAllowed" in result, false);
	}
});

test("W4-F3: modeled chains reject replaceable, candidate-controlled, and unsafe ancestors", () => {
	const cases = [
		[
			"foreign-owned non-sticky 0777 parent",
			[modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o777), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-writable",
		],
		[
			"candidate group-writable parent",
			[modeledDir(0, 0, 0o755), modeledDir(0, 1234, 0o775), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-writable",
		],
		[
			"group-writable parent without candidate group membership",
			[modeledDir(0, 0, 0o755), modeledDir(0, 4321, 0o775), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-writable",
		],
		[
			"candidate-controlled intermediate",
			[modeledDir(0, 0, 0o755), modeledDir(1000, 1000, 0o700), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-candidate-owned",
		],
		[
			"candidate-owned intermediate without write bits",
			[modeledDir(0, 0, 0o755), modeledDir(1000, 1000, 0o500), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-candidate-owned",
		],
		[
			"unsafe non-sticky ancestor above immediate parent",
			[
				modeledDir(0, 0, 0o755),
				modeledDir(0, 0, 0o777),
				modeledDir(0, 0, 0o755),
				modeledDir(0, 0, 0o700),
			],
			"trusted-dir-ancestor-writable",
		],
		[
			"candidate-owned ancestor above immediate parent",
			[
				modeledDir(0, 0, 0o755),
				modeledDir(1000, 1000, 0o700),
				modeledDir(0, 0, 0o755),
				modeledDir(0, 0, 0o700),
			],
			"trusted-dir-ancestor-candidate-owned",
		],
		[
			"candidate-owned leaf under sticky parent",
			[modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o1777), modeledDir(1000, 1000, 0o700)],
			"trusted-dir-same-uid",
		],
		[
			"candidate-owned child under sticky parent",
			[
				modeledDir(0, 0, 0o755),
				modeledDir(0, 0, 0o1777),
				modeledDir(1000, 1000, 0o700),
				modeledDir(0, 0, 0o700),
			],
			"trusted-dir-ancestor-candidate-owned",
		],
		[
			"sticky parent owned by candidate",
			[modeledDir(0, 0, 0o755), modeledDir(1000, 1000, 0o1777), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-candidate-owned",
		],
		[
			"unsafe ancestor above sticky parent",
			[
				modeledDir(0, 0, 0o755),
				modeledDir(0, 0, 0o777),
				modeledDir(0, 0, 0o1777),
				modeledDir(0, 0, 0o700),
			],
			"trusted-dir-ancestor-writable",
		],
	];
	for (const [, chain, expectedCode] of cases) {
		assertSanitizedUntrusted(evaluateModeled(chain), expectedCode);
	}
	assertSanitizedUntrusted(
		evaluateModeled(
			[modeledDir(0, 0, 0o755), modeledDir(0, 1234, 0o775), modeledDir(0, 0, 0o700)],
			{ candidateGids: [1000, 1234] },
		),
		"trusted-dir-ancestor-writable",
	);
});

test("W4-F3: modeled symlinks, unreadable metadata, missing entries, and invalid identity fail closed", () => {
	const cases = [
		[
			"symlink ancestor",
			[modeledDir(0, 0, 0o755), { type: "symlink", uid: 0, gid: 0, mode: 0o777 }, modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-symlink",
		],
		[
			"symlink leaf",
			[modeledDir(0, 0, 0o755), { type: "symlink", uid: 0, gid: 0, mode: 0o777 }],
			"trusted-dir-symlink",
		],
		[
			"unreadable ancestor",
			[modeledDir(0, 0, 0o755), { type: "unreadable" }, modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-unreadable",
		],
		[
			"unreadable leaf",
			[modeledDir(0, 0, 0o755), { type: "unreadable" }],
			"trusted-dir-unreadable",
		],
		[
			"missing ancestor",
			[modeledDir(0, 0, 0o755), { type: "missing" }, modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-unreadable",
		],
		[
			"missing leaf",
			[modeledDir(0, 0, 0o755), { type: "missing" }],
			"trusted-dir-missing",
		],
		[
			"non-directory ancestor",
			[modeledDir(0, 0, 0o755), { type: "other", uid: 0, gid: 0, mode: 0o644 }, modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-unsafe",
		],
		[
			"invalid ancestor metadata",
			[modeledDir(0, 0, 0o755), modeledDir(-1, 0, 0o755), modeledDir(0, 0, 0o700)],
			"trusted-dir-ancestor-unreadable",
		],
		[
			"invalid leaf metadata",
			[modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o10000)],
			"trusted-dir-unreadable",
		],
	];
	for (const [, chain, expectedCode] of cases) {
		assertSanitizedUntrusted(evaluateModeled(chain), expectedCode);
	}
	assertSanitizedUntrusted(
		evaluateModeledStorageChainForTests({ candidateUid: null, candidateGids: [], chain: [modeledDir(0, 0, 0o700)] }),
		"identity-unverifiable",
	);
	assert.equal(evaluateModeledStorageChainForTests({ candidateUid: 1000, chain: [] }).trusted, false);
});

test("W4-F3: observed symlink ancestors fail closed before trusting keys, receipts, or writes", async () => {
	const fx = fixture();
	const realParent = path.join(fx.root, "real-parent");
	fs.mkdirSync(realParent, { mode: 0o700 });
	const realTrusted = path.join(realParent, "trusted");
	fs.mkdirSync(realTrusted, { mode: 0o700 });
	const aliasParent = path.join(fx.root, "alias-parent");
	fs.symlinkSync(realParent, aliasParent);
	const viaAlias = path.join(aliasParent, "trusted");

	const observed = inspectTrustedStorage(storageArgs(fx, { trustedDir: viaAlias }));
	assertSanitizedUntrusted(observed, "trusted-dir-ancestor-symlink");
	assert.equal(JSON.stringify(observed).includes(aliasParent), false);

	const key = createKeyMaterial();
	const keyPath = path.join(viaAlias, "cache.key");
	fs.writeFileSync(keyPath, key, { mode: 0o600 });
	assert.throws(() => loadKeyFile(keyPath, { trustedDir: viaAlias }), {
		code: "trusted-dir-ancestor-symlink",
	});

	const scope = "repo-a";
	const envelope = signReceipt({ group: "g1", fingerprint: "deadbeef" }, key, { scope });
	writeStore(realTrusted, JSON.stringify({ schema: "shadow-integrity-store-v1", receipts: [envelope] }));
	const before = fs.readFileSync(path.join(realTrusted, "receipts.json"));
	const read = readTrustedReceipts(storageArgs(fx, { trustedDir: viaAlias, key, scope }));
	assert.equal(read.status, "untrusted");
	assert.equal(read.code, "trusted-dir-ancestor-symlink");
	assert.deepEqual(read.receipts, []);
	assert.deepEqual(fs.readFileSync(path.join(realTrusted, "receipts.json")), before);
	assert.equal(fs.existsSync(path.join(realTrusted, "quarantine")), false);

	const write = await recordTrustedReceipt(storageArgs(fx, { trustedDir: viaAlias, key, scope }), {
		group: "g2",
		fingerprint: "abcdef",
	});
	assert.equal(write.written, false);
	assert.equal(write.code, "trusted-dir-ancestor-symlink");
	assert.deepEqual(fs.readFileSync(path.join(realTrusted, "receipts.json")), before);
});

test("W4-F3: caller-supplied modeled metadata cannot override observed storage trust", () => {
	const fx = fixture();
	const protectedChain = [modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o755), modeledDir(0, 0, 0o700)];
	const result = inspectTrustedStorage({
		...storageArgs(fx),
		chain: protectedChain,
		entries: protectedChain,
		candidateUid: 0,
		candidateGids: [],
		identity: { uid: 0, gids: [] },
	});
	assert.equal(result.trusted, false);
	assert.equal(result.code, "trusted-dir-same-uid");
	assert.equal(REUSE_ENABLED, false);
});

test("R5: actual reuse stays disabled without separate explicit approval", () => {
	assert.equal(REUSE_ENABLED, false);
	const contexts = [
		undefined,
		{},
		{ r5IntegrityVerified: true },
		{ r6IsolationVerified: true },
		{
			r5IntegrityVerified: true,
			r6IsolationVerified: true,
			separateApproval: true,
			ticket: "wave4-04",
			strictEvidence: true,
			wave3StrictReady: true,
		},
	];
	for (const context of contexts) {
		const decision = evaluateReuseAuthorization(context);
		assert.equal(decision.allowed, false);
		assert.equal(decision.reuseAllowed, false);
		assert.equal(decision.writesAllowed, false);
		assert.equal(decision.enabled, false);
		assert.equal(decision.denials.includes("separate-explicit-approval-required"), true);
	}
});
