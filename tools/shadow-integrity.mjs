// Trusted storage, authenticated receipt integrity, and shadow write-boundary
// primitives for wave4-04 (W4-R5). No production cache integration and no
// reuse authorization are provided here.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const RECEIPT_SCHEMA = "shadow-integrity-receipt-v1";
export const STORE_SCHEMA = "shadow-integrity-store-v1";
export const RECEIPTS_FILENAME = "receipts.json";
export const KEY_BYTES = 32;
export const MAX_RECEIPTS = 64;
export const MAX_RECEIPT_FILE_BYTES = 64 * 1024;
export const MAX_STORE_BYTES = 1024 * 1024;
export const REUSE_ENABLED = false;

const LOCK_TIMEOUT_MS = 2000;
const LOCK_RETRY_MS = 10;
const SENSITIVE_KEY_PATTERN =
	/secret|password|passwd|token|credential|authorization|cookie|api[-_]?key|private[-_]?key|access[-_]?key/i;

function codedError(code, message) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isInsideOrEqual(parent, child) {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function canonicalPath(target) {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

function currentUid() {
	return typeof process.getuid === "function" ? process.getuid() : null;
}

function currentIdentity() {
	if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return null;
	let uid;
	let gid;
	try {
		uid = process.getuid();
		gid = process.getgid();
	} catch {
		return null;
	}
	if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return null;
	const gids = new Set([gid]);
	if (typeof process.getgroups === "function") {
		try {
			for (const group of process.getgroups()) {
				if (Number.isInteger(group) && group >= 0) gids.add(group);
			}
		} catch {
			return null;
		}
	}
	return { uid, gids: [...gids] };
}

// ---------------------------------------------------------------------------
// Trusted storage boundary
//
// Trust is evaluated over every path component (leaf and all ancestors),
// including the root. A private leaf beneath a replaceable or redirectable
// path is not a trust boundary. Sticky directory protection is modeled
// explicitly: a sticky directory entry owned by a different uid than the
// candidate cannot be renamed/removed by the candidate unless the candidate
// also owns the directory. Sticky paths are accepted only when that ownership
// protection is proven; otherwise they fail closed.
//
// PLATFORM/RACE LIMITS (documented, not claimed as solved):
// - This is a snapshot of POSIX DAC metadata (uid, gid, mode, sticky bit).
//   POSIX ACLs, capabilities (CAP_FOWNER/CAP_DAC_OVERRIDE), uid 0 semantics,
//   mount options, network/FUSE/overlay filesystems, and group-membership
//   changes are not modeled beyond the current process identity. The observed
//   leaf W_OK probe catches some ACL grants but is not a general ACL model.
// - Metadata can change between inspection and use (TOCTOU), including a
//   component being replaced by a symlink or directory. The lexical component
//   walk plus realpath stability check rejects observed substitution but
//   cannot prove future safety.
// - A permission snapshot is eligibility for storage validation only. It is
//   never reuse authorization; reuse stays disabled pending separate explicit
//   approval, and any future reuse must revalidate the trust boundary at use
//   (for example with openat/O_NOFOLLOW directory handles) before trusting
//   keys or receipts.
// - Modeled metadata evaluation is deterministic test input, not a production
//   trust override. Production inspection always re-reads filesystem metadata.
// ---------------------------------------------------------------------------

function splitAbsolutePath(target) {
	const normalized = path.resolve(target);
	const root = path.parse(normalized).root;
	const components = [root];
	let current = root;
	for (const part of normalized.slice(root.length).split(path.sep)) {
		if (!part) continue;
		current = path.join(current, part);
		components.push(current);
	}
	return components;
}

function isValidModeledMetadata(entry) {
	return (
		Number.isInteger(entry.uid) &&
		entry.uid >= 0 &&
		Number.isInteger(entry.gid) &&
		entry.gid >= 0 &&
		Number.isInteger(entry.mode) &&
		entry.mode >= 0 &&
		entry.mode <= 0o7777
	);
}

function evaluateStorageChain({ candidateUid, candidateGids, chain } = {}) {
	if (!Number.isInteger(candidateUid) || candidateUid < 0) {
		return { trusted: false, code: "identity-unverifiable" };
	}
	if (!Array.isArray(candidateGids) || candidateGids.some((gid) => !Number.isInteger(gid) || gid < 0)) {
		return { trusted: false, code: "identity-unverifiable" };
	}
	if (!Array.isArray(chain) || chain.length === 0) {
		return { trusted: false, code: "trusted-dir-required" };
	}
	const gids = new Set(candidateGids);
	const leaf = chain[chain.length - 1];
	if (!isPlainObject(leaf)) return { trusted: false, code: "trusted-dir-unreadable" };
	if (leaf.type === "missing") return { trusted: false, code: "trusted-dir-missing" };
	if (leaf.type === "unreadable") return { trusted: false, code: "trusted-dir-unreadable" };
	if (leaf.type === "symlink") return { trusted: false, code: "trusted-dir-symlink" };
	if (leaf.type !== "dir") return { trusted: false, code: "trusted-dir-not-directory" };
	if (!isValidModeledMetadata(leaf)) return { trusted: false, code: "trusted-dir-unreadable" };
	if ((leaf.mode & 0o077) !== 0) return { trusted: false, code: "trusted-dir-permissions-too-open" };
	if (leaf.uid === candidateUid) return { trusted: false, code: "trusted-dir-same-uid" };

	for (let index = chain.length - 2; index >= 0; index--) {
		const entry = chain[index];
		const child = chain[index + 1];
		if (!isPlainObject(entry)) return { trusted: false, code: "trusted-dir-ancestor-unreadable" };
		if (entry.type === "symlink") return { trusted: false, code: "trusted-dir-ancestor-symlink" };
		if (entry.type === "missing" || entry.type === "unreadable") {
			return { trusted: false, code: "trusted-dir-ancestor-unreadable" };
		}
		if (entry.type !== "dir") return { trusted: false, code: "trusted-dir-ancestor-unsafe" };
		if (!isValidModeledMetadata(entry) || !isPlainObject(child) || !isValidModeledMetadata(child)) {
			return { trusted: false, code: "trusted-dir-ancestor-unreadable" };
		}
		if (entry.uid === candidateUid) {
			return { trusted: false, code: "trusted-dir-ancestor-candidate-owned" };
		}
		const mode = entry.mode;
		const candidateWritable =
			((mode & 0o200) !== 0 && entry.uid === candidateUid) ||
			((mode & 0o020) !== 0 && gids.has(entry.gid)) ||
			(mode & 0o002) !== 0;
		const groupOrOtherWritable = (mode & 0o022) !== 0;
		if (candidateWritable || groupOrOtherWritable) {
			const sticky = (mode & 0o1000) !== 0;
			if (!sticky) return { trusted: false, code: "trusted-dir-ancestor-writable" };
			// Sticky parent: only the directory owner or the child owner can
			// replace/remove the child. The directory owner is not the candidate
			// (rejected above); a candidate-owned child remains replaceable.
			if (child.uid === candidateUid) {
				return { trusted: false, code: "trusted-dir-ancestor-child-owned" };
			}
		}
	}
	return { trusted: true };
}

// NONPRODUCTION TEST SEAM: evaluates deterministic modeled metadata only. It
// touches no filesystem, cannot authorize reuse, and is never consulted by
// production storage functions with caller-supplied data.
export function evaluateModeledStorageChainForTests(options = {}) {
	return evaluateStorageChain(options);
}

function observeDirectoryChain(trustedDir) {
	const normalized = path.resolve(trustedDir);
	const components = splitAbsolutePath(normalized);
	const entries = [];
	for (let index = 0; index < components.length; index++) {
		const component = components[index];
		const isLeaf = index === components.length - 1;
		let st;
		try {
			st = fs.lstatSync(component);
		} catch (err) {
			if (err && err.code === "ENOENT") return { status: "missing", realPath: normalized };
			return {
				status: "rejected",
				code: isLeaf ? "trusted-dir-unreadable" : "trusted-dir-ancestor-unreadable",
			};
		}
		if (st.isSymbolicLink()) {
			return {
				status: "rejected",
				code: isLeaf ? "trusted-dir-symlink" : "trusted-dir-ancestor-symlink",
			};
		}
		if (!st.isDirectory()) {
			return {
				status: "rejected",
				code: isLeaf ? "trusted-dir-not-directory" : "trusted-dir-ancestor-unsafe",
			};
		}
		if (!Number.isInteger(st.uid) || !Number.isInteger(st.gid) || !Number.isInteger(st.mode)) {
			return {
				status: "rejected",
				code: isLeaf ? "trusted-dir-unreadable" : "trusted-dir-ancestor-unreadable",
			};
		}
		entries.push({ type: "dir", uid: st.uid, gid: st.gid, mode: st.mode & 0o7777 });
	}
	let realPath;
	try {
		realPath = fs.realpathSync(normalized);
	} catch {
		return { status: "rejected", code: "trusted-dir-unreadable" };
	}
	if (realPath !== normalized) {
		// A lexical path with no observed symlinks resolved elsewhere; fail closed
		// rather than trusting an unstable path.
		return { status: "rejected", code: "trusted-dir-path-unstable" };
	}
	return { status: "ok", entries, realPath };
}

function inspectDirectoryChain(trustedDir) {
	const observed = observeDirectoryChain(trustedDir);
	if (observed.status === "missing") return { trusted: false, code: "trusted-dir-missing" };
	if (observed.status === "rejected") return { trusted: false, code: observed.code };
	const identity = currentIdentity();
	if (!identity) return { trusted: false, code: "trusted-dir-owner-unverifiable" };
	const evaluated = evaluateStorageChain({
		candidateUid: identity.uid,
		candidateGids: identity.gids,
		chain: observed.entries,
	});
	if (!evaluated.trusted) return evaluated;
	return { trusted: true, realPath: observed.realPath };
}

export function inspectTrustedStorage({ candidateRoot, candidateGitDir, trustedDir, strictEvidenceDir } = {}) {
	if (typeof trustedDir !== "string" || trustedDir.length === 0) {
		return { trusted: false, code: "trusted-dir-required" };
	}
	if (!path.isAbsolute(trustedDir)) return { trusted: false, code: "trusted-dir-relative" };
	if (
		typeof candidateRoot !== "string" ||
		candidateRoot.length === 0 ||
		typeof candidateGitDir !== "string" ||
		candidateGitDir.length === 0
	) {
		return { trusted: false, code: "candidate-boundary-required" };
	}
	const observed = observeDirectoryChain(trustedDir);
	if (observed.status === "rejected") return { trusted: false, code: observed.code };
	const missing = observed.status === "missing";
	const realTrusted = missing ? canonicalPath(trustedDir) : observed.realPath;
	for (const boundary of [candidateRoot, candidateGitDir]) {
		const realBoundary = canonicalPath(boundary);
		if (isInsideOrEqual(realBoundary, realTrusted)) {
			return { trusted: false, code: "candidate-controlled-storage" };
		}
	}
	if (typeof strictEvidenceDir === "string" && strictEvidenceDir.length > 0) {
		const realEvidence = canonicalPath(strictEvidenceDir);
		if (
			isInsideOrEqual(realEvidence, realTrusted) ||
			isInsideOrEqual(realTrusted, realEvidence)
		) {
			return { trusted: false, code: "strict-evidence-overlap" };
		}
	}
	if (missing) return { trusted: false, code: "trusted-dir-missing" };
	const identity = currentIdentity();
	if (!identity) return { trusted: false, code: "trusted-dir-owner-unverifiable" };
	const evaluated = evaluateStorageChain({
		candidateUid: identity.uid,
		candidateGids: identity.gids,
		chain: observed.entries,
	});
	if (!evaluated.trusted) return evaluated;
	try {
		fs.accessSync(realTrusted, fs.constants.W_OK);
		return { trusted: false, code: "trusted-dir-writable" };
	} catch {
		// Not writable by this uid according to the observed access check.
	}
	return { trusted: true, realPath: realTrusted };
}

function validateProtectedDirectory(trustedDir) {
	if (typeof trustedDir !== "string" || trustedDir.length === 0) {
		throw codedError("trusted-dir-required", "trusted storage directory is required");
	}
	if (!path.isAbsolute(trustedDir)) throw codedError("trusted-dir-relative", "trusted storage directory must be absolute");
	const result = inspectDirectoryChain(trustedDir);
	if (!result.trusted) {
		throw codedError(result.code || "trusted-dir-unverifiable", "trusted storage directory is not protected");
	}
	return result.realPath;
}

export function createKeyMaterial() {
	return crypto.randomBytes(KEY_BYTES);
}

export function loadKeyFile(keyPath, { trustedDir } = {}) {
	if (typeof keyPath !== "string" || keyPath.length === 0) {
		throw codedError("key-file-required", "key file path is required");
	}
	if (typeof trustedDir !== "string" || trustedDir.length === 0) {
		throw codedError("trusted-dir-required", "trusted storage directory is required");
	}
	if (!path.isAbsolute(trustedDir)) throw codedError("trusted-dir-relative", "trusted storage directory must be absolute");
	const realTrusted = canonicalPath(trustedDir);
	let st;
	try {
		st = fs.lstatSync(keyPath);
	} catch (err) {
		if (err && err.code === "ENOENT") throw codedError("key-file-missing", "key file is missing");
		throw codedError("key-file-unreadable", "key file is unreadable");
	}
	if (st.isSymbolicLink()) throw codedError("key-file-symlink", "key file must not be a symlink");
	if (!st.isFile()) throw codedError("key-file-not-regular", "key file must be a regular file");
	const uid = currentUid();
	if (uid !== null && st.uid !== uid) throw codedError("key-file-owner-mismatch", "key file owner mismatch");
	if ((st.mode & 0o077) !== 0) throw codedError("key-file-permissions-too-open", "key file permissions are too open");
	const realKey = fs.realpathSync(keyPath);
	if (!isInsideOrEqual(realTrusted, realKey)) {
		throw codedError("key-file-outside-trusted-dir", "key file must reside in trusted storage");
	}
	let key;
	let fd;
	try {
		fd = fs.openSync(keyPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) throw codedError("key-file-not-regular", "key file must be a regular file");
		const bytes = fs.readFileSync(fd);
		if (bytes.length !== KEY_BYTES) throw codedError("key-file-invalid-length", "key file must contain 32 bytes");
		key = bytes;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	validateProtectedDirectory(trustedDir);
	return key;
}

// ---------------------------------------------------------------------------
// Authenticated receipts
// ---------------------------------------------------------------------------

function canonicalize(value, seen = new Set()) {
	if (value === null) return "null";
	const kind = typeof value;
	if (kind === "string") return JSON.stringify(value);
	if (kind === "boolean") return value ? "true" : "false";
	if (kind === "number") {
		if (!Number.isFinite(value)) throw codedError("invalid-payload", "payload contains a non-finite number");
		return JSON.stringify(value);
	}
	if (kind !== "object") throw codedError("invalid-payload", "payload must contain only JSON values");
	if (seen.has(value)) throw codedError("invalid-payload", "payload contains a cycle");
	seen.add(value);
	let out;
	if (Array.isArray(value)) {
		out = `[${value.map((item) => canonicalize(item, seen)).join(",")}]`;
	} else {
		if (!isPlainObject(value)) throw codedError("invalid-payload", "payload must contain only plain objects");
		const parts = [];
		for (const key of Object.keys(value).sort()) {
			if (value[key] === undefined) throw codedError("invalid-payload", "payload contains an undefined value");
			parts.push(`${JSON.stringify(key)}:${canonicalize(value[key], seen)}`);
		}
		out = `{${parts.join(",")}}`;
	}
	seen.delete(value);
	return out;
}

function findSensitiveKey(value, seen = new Set()) {
	if (!value || typeof value !== "object" || seen.has(value)) return null;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findSensitiveKey(item, seen);
			if (found) return found;
		}
		return null;
	}
	for (const [key, child] of Object.entries(value)) {
		if (key.toLowerCase() === "key" || SENSITIVE_KEY_PATTERN.test(key)) return key;
		const found = findSensitiveKey(child, seen);
		if (found) return found;
	}
	return null;
}

function keyForms(key) {
	return [key.toString("hex"), key.toString("base64"), key.toString("base64url")].filter((form) => form.length >= 16);
}

function assertKeyNotPresent(text, key) {
	for (const form of keyForms(key)) {
		if (text.includes(form)) throw codedError("sensitive-payload", "payload must not contain key material");
	}
}

function validateKey(key) {
	if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
		throw codedError("invalid-key", "receipt key must be a 32-byte Buffer");
	}
}

function validateScope(scope) {
	if (typeof scope !== "string" || scope.length === 0 || scope.length > 1024) {
		throw codedError("invalid-scope", "receipt scope must be a non-empty string");
	}
}

const ALLOWED_RECEIPT_FIELDS = Object.freeze(["envHash", "fingerprint", "group", "policyVersion"]);
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:@/-]+$/;
const SAFE_HEX = /^[A-Fa-f0-9]{4,128}$/;
const SAFE_VERSION = /^[A-Za-z0-9._-]{1,64}$/;
const SENSITIVE_VALUE_PATTERN =
	/secret|password|passwd|token|credential|authorization|cookie|api[-_]?key|private[-_]?key|access[-_]?key|:\/\/|@/i;

function validateReceiptPayloadFields(payload) {
	if (!isPlainObject(payload)) throw codedError("invalid-payload", "receipt payload must be a plain object");
	for (const field of Object.keys(payload)) {
		if (!ALLOWED_RECEIPT_FIELDS.includes(field)) {
			throw codedError("invalid-payload", `receipt payload field is not allowed: ${field}`);
		}
	}
	for (const [field, value] of Object.entries(payload)) {
		if (field === "group") {
			if (typeof value !== "string" || value.length === 0 || value.length > 256 || !SAFE_IDENTIFIER.test(value)) {
				throw codedError("invalid-payload", "receipt group must be a safe identifier");
			}
			continue;
		}
		if (field === "fingerprint" || field === "envHash") {
			if (typeof value !== "string" || !SAFE_HEX.test(value)) {
				throw codedError("invalid-payload", `receipt ${field} must be a hex digest`);
			}
			continue;
		}
		if (field === "policyVersion") {
			const validNumber = typeof value === "number" && Number.isInteger(value) && value >= 0;
			const validString = typeof value === "string" && SAFE_VERSION.test(value);
			if (!validNumber && !validString) {
				throw codedError("invalid-payload", "receipt policyVersion must be a safe version value");
			}
		}
	}
	for (const [field, value] of Object.entries(payload)) {
		if (typeof value === "string" && SENSITIVE_VALUE_PATTERN.test(value)) {
			throw codedError("sensitive-payload", `receipt ${field} contains sensitive data`);
		}
	}
}

function assertSafePayload(payload, key) {
	if (!isPlainObject(payload)) throw codedError("invalid-payload", "receipt payload must be a plain object");
	if (findSensitiveKey(payload)) throw codedError("sensitive-payload", "receipt payload contains sensitive fields");
	validateReceiptPayloadFields(payload);
	const canonical = canonicalize(payload);
	assertKeyNotPresent(canonical, key);
	if (Buffer.byteLength(canonical, "utf8") > MAX_RECEIPT_FILE_BYTES) {
		throw codedError("payload-too-large", "receipt payload is too large");
	}
	return canonical;
}

function computeMac(key, scope, canonicalPayload) {
	return crypto
		.createHmac("sha256", key)
		.update(RECEIPT_SCHEMA)
		.update("\0")
		.update(scope)
		.update("\0")
		.update(canonicalPayload)
		.digest("hex");
}

export function signReceipt(payload, key, { scope } = {}) {
	validateKey(key);
	validateScope(scope);
	const canonical = assertSafePayload(payload, key);
	return {
		schema: RECEIPT_SCHEMA,
		scope,
		payload: JSON.parse(canonical),
		mac: computeMac(key, scope, canonical),
	};
}

export function verifyReceipt(envelope, key, { scope } = {}) {
	try {
		validateKey(key);
		validateScope(scope);
	} catch (err) {
		return { valid: false, code: err.code || "invalid-key" };
	}
	if (!isPlainObject(envelope)) return { valid: false, code: "invalid-envelope" };
	if (envelope.schema !== RECEIPT_SCHEMA) return { valid: false, code: "legacy-or-unsupported-version" };
	if (
		typeof envelope.scope !== "string" ||
		envelope.payload === undefined ||
		typeof envelope.mac !== "string"
	) {
		return { valid: false, code: "incomplete-receipt" };
	}
	const allowed = ["schema", "scope", "payload", "mac"];
	if (Object.keys(envelope).some((keyName) => !allowed.includes(keyName))) {
		return { valid: false, code: "invalid-envelope" };
	}
	if (envelope.scope !== scope) return { valid: false, code: "foreign-scope" };
	if (!isPlainObject(envelope.payload)) return { valid: false, code: "invalid-payload" };
	let canonical;
	try {
		canonical = canonicalize(envelope.payload);
	} catch (err) {
		return { valid: false, code: err.code || "invalid-payload" };
	}
	const expected = computeMac(key, scope, canonical);
	const providedBuf = Buffer.from(envelope.mac, "hex");
	const expectedBuf = Buffer.from(expected, "hex");
	if (
		envelope.mac.length !== expected.length ||
		providedBuf.length !== expectedBuf.length ||
		!crypto.timingSafeEqual(providedBuf, expectedBuf)
	) {
		return { valid: false, code: "invalid-mac" };
	}
	if (findSensitiveKey(envelope.payload)) return { valid: false, code: "sensitive-payload" };
	try {
		validateReceiptPayloadFields(envelope.payload);
		assertKeyNotPresent(canonical, key);
	} catch (err) {
		return { valid: false, code: err.code || "invalid-payload" };
	}
	return { valid: true, payload: JSON.parse(canonical) };
}

// ---------------------------------------------------------------------------
// Trusted receipt storage
// ---------------------------------------------------------------------------

function trustedFile(trustedDir) {
	return path.join(trustedDir, RECEIPTS_FILENAME);
}

function quarantineStoreFile(trustedDir, filePath) {
	const quarantineDir = path.join(trustedDir, "quarantine");
	try {
		let st;
		try {
			st = fs.lstatSync(quarantineDir);
		} catch (err) {
			if (!err || err.code !== "ENOENT") throw err;
			fs.mkdirSync(quarantineDir, { mode: 0o700 });
			st = fs.lstatSync(quarantineDir);
		}
		if (st.isSymbolicLink() || !st.isDirectory()) return { quarantined: false };
		const name = `receipts-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.rejected`;
		fs.renameSync(filePath, path.join(quarantineDir, name));
		return { quarantined: true, name };
	} catch {
		return { quarantined: false };
	}
}

function readStoreFile(filePath) {
	let lst;
	try {
		lst = fs.lstatSync(filePath);
	} catch (err) {
		if (err && err.code === "ENOENT") return { status: "missing" };
		return { status: "rejected", code: "store-unreadable" };
	}
	if (lst.isSymbolicLink()) return { status: "rejected", code: "unsafe-store-file" };
	if (!lst.isFile()) return { status: "rejected", code: "unsafe-store-file" };
	if (lst.size > MAX_STORE_BYTES) return { status: "rejected", code: "store-too-large" };
	let fd;
	try {
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.ino !== lst.ino || fst.dev !== lst.dev) {
			return { status: "rejected", code: "unsafe-store-file" };
		}
		if (fst.size > MAX_STORE_BYTES) return { status: "rejected", code: "store-too-large" };
		const raw = fs.readFileSync(fd);
		if (raw.length > MAX_STORE_BYTES) return { status: "rejected", code: "store-too-large" };
		return { status: "ok", raw: raw.toString("utf8") };
	} catch (err) {
		if (err && err.code === "ENOENT") return { status: "missing" };
		if (err && err.code === "ELOOP") return { status: "rejected", code: "unsafe-store-file" };
		return { status: "rejected", code: "store-unreadable" };
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function readStore(trustedDir, key, scope, { quarantine = true } = {}) {
	const filePath = trustedFile(trustedDir);
	const file = readStoreFile(filePath);
	const reject = (rejected) => {
		let quarantineResult = { quarantined: false };
		if (quarantine) quarantineResult = quarantineStoreFile(trustedDir, filePath);
		return {
			status: "rejected",
			receipts: [],
			envelopes: [],
			rejected,
			quarantined: quarantineResult.quarantined,
			...(quarantineResult.name ? { quarantineName: quarantineResult.name } : {}),
		};
	};
	if (file.status === "missing") {
		return { status: "missing", receipts: [], envelopes: [], rejected: [], quarantined: false };
	}
	if (file.status === "rejected") return reject([{ code: file.code }]);
	let data;
	try {
		data = JSON.parse(file.raw);
	} catch {
		return reject([{ code: "corrupt-json" }]);
	}
	if (!isPlainObject(data)) return reject([{ code: "invalid-store" }]);
	if (data.schema !== STORE_SCHEMA) return reject([{ code: "legacy-or-unsupported-store" }]);
	if (!Array.isArray(data.receipts)) return reject([{ code: "invalid-store" }]);
	const extraKeys = Object.keys(data).filter((name) => name !== "schema" && name !== "receipts");
	if (extraKeys.length > 0) return reject([{ code: "invalid-store" }]);
	if (data.receipts.length > MAX_RECEIPTS) return reject([{ code: "store-exceeds-bound" }]);
	const enrolled = [];
	const payloads = [];
	const rejected = [];
	for (let index = 0; index < data.receipts.length; index++) {
		const checked = verifyReceipt(data.receipts[index], key, { scope });
		if (!checked.valid) {
			rejected.push({ index, code: checked.code });
		} else {
			enrolled.push(data.receipts[index]);
			payloads.push(checked.payload);
		}
	}
	if (rejected.length > 0) return reject(rejected);
	return {
		status: "ok",
		receipts: payloads,
		envelopes: enrolled,
		rejected: [],
		quarantined: false,
	};
}

export function readTrustedReceipts(options = {}) {
	const storage = inspectTrustedStorage(options);
	if (!storage.trusted) {
		return { status: "untrusted", code: storage.code, receipts: [], rejected: [] };
	}
	try {
		validateKey(options.key);
		validateScope(options.scope);
	} catch (err) {
		return {
			status: "rejected",
			code: err.code || "invalid-key",
			receipts: [],
			rejected: [{ code: err.code || "invalid-key" }],
			quarantined: false,
		};
	}
	return readStore(storage.realPath, options.key, options.scope, { quarantine: true });
}

async function acquireStoreLock(trustedDir) {
	const lockPath = path.join(trustedDir, "receipts.lock");
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			fs.mkdirSync(lockPath, { mode: 0o700 });
			return lockPath;
		} catch (err) {
			if (!err || err.code !== "EEXIST") return null;
		}
		if (Date.now() >= deadline) return null;
		await sleep(LOCK_RETRY_MS);
	}
}

function releaseStoreLock(lockPath) {
	if (!lockPath) return;
	try {
		fs.rmdirSync(lockPath);
	} catch {
		// Fail closed: an unreleased lock only disables later writes.
	}
}

function writeStoreAtomic(trustedDir, envelopes) {
	const filePath = trustedFile(trustedDir);
	const content = `${JSON.stringify({ schema: STORE_SCHEMA, receipts: envelopes }, null, 2)}\n`;
	if (Buffer.byteLength(content, "utf8") > MAX_STORE_BYTES) return { written: false, code: "store-too-large" };
	const tmpPath = path.join(trustedDir, `${RECEIPTS_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
	let fd;
	try {
		fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		fs.writeFileSync(fd, content, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(tmpPath, filePath);
		return { written: true };
	} catch {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close error
			}
		}
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			// ignore cleanup error
		}
		return { written: false, code: "store-write-failed" };
	}
}

async function recordReceiptIntoPrivateStore(trustedDir, { key, scope, maxEntries }, payload) {
	let envelope;
	try {
		envelope = signReceipt(payload, key, { scope });
	} catch (err) {
		return { written: false, code: err.code || "invalid-receipt" };
	}
	const boundedMax =
		Number.isInteger(maxEntries) && maxEntries > 0 ? Math.min(maxEntries, MAX_RECEIPTS) : MAX_RECEIPTS;
	const lockPath = await acquireStoreLock(trustedDir);
	if (!lockPath) return { written: false, code: "lock-unavailable" };
	try {
		const existing = readStore(trustedDir, key, scope, { quarantine: true });
		if (existing.status === "untrusted") return { written: false, code: existing.code || "untrusted" };
		if (existing.status === "rejected" && existing.quarantined === false) {
			return { written: false, code: "existing-store-rejected" };
		}
		const envelopes = existing.status === "ok" ? [...existing.envelopes, envelope] : [envelope];
		const bounded = envelopes.slice(-boundedMax);
		const written = writeStoreAtomic(trustedDir, bounded);
		if (!written.written) return written;
		return { written: true, count: bounded.length };
	} finally {
		releaseStoreLock(lockPath);
	}
}

export async function recordTrustedReceipt(options = {}, payload) {
	const storage = inspectTrustedStorage(options);
	if (!storage.trusted) return { written: false, code: storage.code };
	if (!REUSE_ENABLED) return { written: false, code: "reuse-disabled" };
	const authorization = evaluateReuseAuthorization(options.reuseAuthorization);
	if (!authorization.writesAllowed) {
		return { written: false, code: "reuse-not-authorized", denials: authorization.denials };
	}
	return recordReceiptIntoPrivateStore(storage.realPath, options, payload);
}

// NONPRODUCTION TEST HELPER: synthetic receipt-store operations run only in a
// private temporary directory created here. It accepts no caller filesystem
// path, never reports trusted storage, writes no candidate bytes, and grants
// no reuse authorization.
export function createSyntheticReceiptStoreForTests({ key, scope, maxEntries = MAX_RECEIPTS } = {}) {
	validateKey(key);
	validateScope(scope);
	if (!Number.isInteger(maxEntries) || maxEntries <= 0 || maxEntries > MAX_RECEIPTS) {
		throw codedError("invalid-max-entries", "maxEntries must be a positive integer within the receipt bound");
	}
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-integrity-synthetic-"));
	fs.chmodSync(root, 0o700);
	let disposed = false;
	const ensureOpen = () => {
		if (disposed) throw codedError("store-disposed", "synthetic receipt store is disposed");
	};
	return {
		async record(payload) {
			ensureOpen();
			return recordReceiptIntoPrivateStore(root, { key, scope, maxEntries }, payload);
		},
		read() {
			ensureOpen();
			return readStore(root, key, scope, { quarantine: true });
		},
		seedRaw(content) {
			ensureOpen();
			fs.writeFileSync(path.join(root, RECEIPTS_FILENAME), content, { mode: 0o600 });
		},
		seedSymlink(content) {
			ensureOpen();
			const targetDir = path.join(root, "symlink-target");
			fs.mkdirSync(targetDir, { mode: 0o700 });
			const target = path.join(targetDir, RECEIPTS_FILENAME);
			fs.writeFileSync(target, content, { mode: 0o600 });
			fs.symlinkSync(target, path.join(root, RECEIPTS_FILENAME));
		},
		storeExists() {
			ensureOpen();
			return fs.existsSync(path.join(root, RECEIPTS_FILENAME));
		},
		raw() {
			ensureOpen();
			const file = path.join(root, RECEIPTS_FILENAME);
			return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
		},
		entryNames() {
			ensureOpen();
			return fs.readdirSync(root).sort();
		},
		quarantineEntries() {
			ensureOpen();
			const dir = path.join(root, "quarantine");
			if (!fs.existsSync(dir)) return [];
			return fs.readdirSync(dir).sort().map((name) => {
				const entry = path.join(dir, name);
				const st = fs.lstatSync(entry);
				return {
					name,
					isSymbolicLink: st.isSymbolicLink(),
					content: st.isSymbolicLink() ? null : fs.readFileSync(entry, "utf8"),
				};
			});
		},
		symlinkTargetContent() {
			ensureOpen();
			const target = path.join(root, "symlink-target", RECEIPTS_FILENAME);
			return fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
}

// ---------------------------------------------------------------------------
// Shadow write-free boundary
// ---------------------------------------------------------------------------

function sha256File(bytes) {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function snapshotDirectoryState(root) {
	if (typeof root !== "string" || root.length === 0) {
		throw codedError("invalid-path", "snapshot path is required");
	}
	const entries = [];
	const walk = (abs, rel) => {
		let st;
		try {
			st = fs.lstatSync(abs);
		} catch (err) {
			if (err && err.code === "ENOENT") {
				entries.push({ path: rel, type: "absent" });
				return;
			}
			throw err;
		}
		const mode = st.mode & 0o7777;
		if (st.isSymbolicLink()) {
			throw codedError("symlink-not-allowed", `snapshot path must not contain symlinks: ${rel || "<root>"}`);
		}
		if (st.isDirectory()) {
			entries.push({ path: rel, type: "dir", mode });
			for (const name of fs.readdirSync(abs).sort()) {
				walk(path.join(abs, name), rel ? `${rel}/${name}` : name);
			}
			return;
		}
		if (st.isFile()) {
			entries.push({ path: rel, type: "file", mode, size: st.size, sha256: sha256File(fs.readFileSync(abs)) });
			return;
		}
		entries.push({ path: rel, type: "other", mode });
	};
	walk(root, "");
	return entries;
}

function diffSnapshots(before, after) {
	const beforeMap = new Map(before.map((entry) => [entry.path, entry]));
	const afterMap = new Map(after.map((entry) => [entry.path, entry]));
	const paths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
	return paths.filter(
		(entryPath) => JSON.stringify(beforeMap.get(entryPath)) !== JSON.stringify(afterMap.get(entryPath)),
	);
}

function inspectReusableCache(cacheDir) {
	let st;
	try {
		st = fs.lstatSync(cacheDir);
	} catch (err) {
		if (err && err.code === "ENOENT") return { exists: false, empty: true };
		return { exists: true, empty: false, code: "reusable-cache-unreadable" };
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		return { exists: true, empty: false, code: "reusable-cache-unsafe" };
	}
	const entries = fs.readdirSync(cacheDir);
	return { exists: true, empty: entries.length === 0, entries };
}

export async function runShadowBoundary({ candidateGitDir, reusableCacheDir } = {}, fn) {
	if (
		typeof candidateGitDir !== "string" ||
		candidateGitDir.length === 0 ||
		typeof reusableCacheDir !== "string" ||
		reusableCacheDir.length === 0
	) {
		throw codedError("shadow-boundary-config-required", "candidateGitDir and reusableCacheDir are required");
	}
	if (typeof fn !== "function") throw codedError("shadow-boundary-config-required", "shadow callback is required");
	const beforeCache = inspectReusableCache(reusableCacheDir);
	if (!beforeCache.empty) {
		throw codedError(
			"shadow-boundary-violation",
			`Shadow boundary violation: reusable cache must be empty before shadow run (${beforeCache.code || "entries present"})`,
		);
	}
	let before;
	try {
		before = snapshotDirectoryState(candidateGitDir);
	} catch (err) {
		const boundaryError = codedError(
			"shadow-boundary-violation",
			`Shadow boundary violation: ${err.message}`,
		);
		boundaryError.cause = err;
		throw boundaryError;
	}
	let result;
	let thrown;
	try {
		result = await fn();
	} catch (err) {
		thrown = err;
	}
	let after;
	try {
		after = snapshotDirectoryState(candidateGitDir);
	} catch (err) {
		const boundaryError = codedError(
			"shadow-boundary-violation",
			`Shadow boundary violation: ${err.message}`,
		);
		boundaryError.cause = thrown ?? err;
		throw boundaryError;
	}
	const afterCache = inspectReusableCache(reusableCacheDir);
	const changedPaths = diffSnapshots(before, after);
	const violations = [];
	if (changedPaths.length > 0) {
		const shown = changedPaths.map((entryPath) => entryPath || "<gitDir>").join(", ");
		violations.push(`candidate gitDir changed (${shown})`);
	}
	if (!afterCache.empty) {
		violations.push(`reusable cache not empty (${afterCache.code || "entries present"})`);
	}
	if (violations.length > 0) {
		const err = codedError("shadow-boundary-violation", `Shadow boundary violation: ${violations.join("; ")}`);
		err.changed = changedPaths;
		if (thrown) err.cause = thrown;
		throw err;
	}
	if (thrown) throw thrown;
	return {
		result,
		boundary: { candidateGitDirUnchanged: true, reusableCacheEmpty: true },
	};
}

// ---------------------------------------------------------------------------
// Reuse authorization (intentionally closed in this ticket)
// ---------------------------------------------------------------------------

export function evaluateReuseAuthorization(context = {}) {
	const denials = [];
	if (!context || context.r5IntegrityVerified !== true) denials.push("r5-integrity-unverified");
	if (!context || context.r6IsolationVerified !== true) denials.push("r6-isolation-unverified");
	denials.push("separate-explicit-approval-required");
	denials.push("reuse-disabled");
	return Object.freeze({
		allowed: false,
		reuseAllowed: false,
		writesAllowed: false,
		enabled: false,
		denials: Object.freeze(denials),
	});
}
