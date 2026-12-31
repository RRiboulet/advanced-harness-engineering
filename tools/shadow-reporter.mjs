// Opt-in node:test reporter used only by the shadow launcher count capture.
//
// It emits bounded, sanitized per-file test:summary records as JSON lines over
// an inherited private reporter pipe (fd 3 on the node --test runner process),
// never to a candidate-writable temp file and without forwarding any capture
// descriptor environment variable to test child processes. Regular launcher
// runs do not load this reporter and keep the default spec stdout reporter
// contract.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Gate <-> launcher protocol: tools/quality-gate.mjs sets this env var on the
// launcher process and reads the final launcher capture payload from fd 3.
export const SHADOW_CAPTURE_FD_ENV = "SHADOW_LAUNCHER_CAPTURE_FD";
// Launcher <-> node --test reporter protocol: the launcher maps its private
// reporter socketpair to fd 3 in the node --test runner process. Test child
// processes do not inherit this descriptor.
export const SHADOW_REPORTER_FD = 3;
export const SHADOW_CAPTURE_SCHEMA_VERSION = 1;
export const SHADOW_CAPTURE_KIND = "shadow-launcher-counts";
export const MAX_SHADOW_CAPTURE_BYTES = 256 * 1024;
export const FAILURE_DIAGNOSTIC_PREFIX = "[subagent-test-failure]";
const MAX_FAILURE_DIAGNOSTIC_BYTES = 512;
export const FAILURE_REFERENCE_HEX_LENGTH = 16;
export const FAILURE_ASSERTION_CODES = new Set(["ERR_ASSERTION"]);
export const FAILURE_ASSERTION_OPERATORS = new Set([
	"==", "!=", "===", "!==", "ok", "equal", "notEqual", "strictEqual", "notStrictEqual",
	"deepEqual", "notDeepEqual", "deepStrictEqual", "notDeepStrictEqual", "partialDeepStrictEqual",
	"throws", "doesNotThrow", "rejects", "doesNotReject", "match", "doesNotMatch", "ifError", "fail",
]);

export const SUMMARY_COUNT_FIELDS = [
	"tests",
	"passed",
	"failed",
	"cancelled",
	"skipped",
	"todo",
	"suites",
	"topLevel",
];

function nonNegativeNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function sanitizeSummaryEvent(event) {
	if (!event || event.type !== "test:summary" || !event.data || typeof event.data !== "object") {
		return null;
	}
	const data = event.data;
	const rawCounts = data.counts && typeof data.counts === "object" ? data.counts : null;
	const counts = {};
	for (const field of SUMMARY_COUNT_FIELDS) {
		counts[field] = rawCounts ? nonNegativeNumber(rawCounts[field]) : null;
	}
	return {
		file: typeof data.file === "string" && data.file.length > 0 ? data.file : null,
		entryFile: typeof data.entryFile === "string" && data.entryFile.length > 0 ? data.entryFile : null,
		success: data.success === true,
		counts,
		durationMs: nonNegativeNumber(data.duration_ms),
	};
}

export function formatSummaryRecord(record) {
	return `${JSON.stringify(record)}\n`;
}

function writeAllSync(fd, buffer) {
	let offset = 0;
	const deadline = Date.now() + 2000;
	while (offset < buffer.length) {
		if (Date.now() > deadline) return false;
		try {
			const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
			if (!Number.isFinite(written) || written <= 0) return false;
			offset += written;
		} catch (error) {
			if (error && (error.code === "EAGAIN" || error.code === "EWOULDBLOCK" || error.code === "EINTR")) {
				continue;
			}
			return false;
		}
	}
	return true;
}

export function writeSummaryRecordSync(record, fd = SHADOW_REPORTER_FD) {
	if (!Number.isInteger(fd) || fd < 0) return false;
	let text;
	try {
		text = formatSummaryRecord(record);
	} catch {
		return false;
	}
	return writeAllSync(fd, Buffer.from(text, "utf8"));
}

function safeRelativeSource(raw, cwd) {
	if (typeof raw !== "string") return null;
	let value = raw.trim();
	if (value.startsWith("file://")) {
		try { value = fileURLToPath(value); } catch { return null; }
	}
	if (!path.isAbsolute(value)) return null;
	const relative = path.relative(cwd, value).split(path.sep).join("/");
	if (!/^[A-Za-z0-9._/-]{1,200}$/.test(relative) || relative === "." || relative.split("/").includes("..")) {
		return null;
	}
	return relative;
}

function positivePosition(raw) {
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 && value <= 10_000_000 ? value : null;
}

function sameSourceFrames(stack, sourceFile, cwd) {
	if (typeof stack !== "string") return [];
	const frames = [];
	for (const rawLine of stack.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("at ")) continue;
		const match = /\(?((?:file:\/\/|\/)[^\s()]*):(\d+):(\d+)\)?$/.exec(line);
		if (!match || safeRelativeSource(match[1], cwd) !== sourceFile) continue;
		const lineNumber = positivePosition(match[2]);
		const columnNumber = positivePosition(match[3]);
		if (lineNumber && columnNumber && !frames.includes(`${lineNumber}:${columnNumber}`)) {
			frames.push(`${lineNumber}:${columnNumber}`);
		}
		if (frames.length >= 3) break;
	}
	return frames;
}

export function failureReferenceId(value) {
	return createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, FAILURE_REFERENCE_HEX_LENGTH);
}

function failureDiagnosticFromEvent(event) {
	if (!event || event.type !== "test:fail" || !event.data || typeof event.data !== "object") return null;
	const top = event.data.details?.error;
	if (!top || top.failureType === "subtestsFailed") return null;
	const cwd = process.cwd();
	const file = safeRelativeSource(event.data.file, cwd);
	const testLine = positivePosition(event.data.line);
	const testColumn = positivePosition(event.data.column);
	if (!file || !testLine || !testColumn) return null;
	const name = event.data.name;
	const fileRef = failureReferenceId(file);
	const testRef = typeof name === "string" ? failureReferenceId(name) : "none";
	const cause = top.cause && typeof top.cause === "object" ? top.cause : null;
	const code = FAILURE_ASSERTION_CODES.has(cause?.code) ? cause.code : "none";
	const operator = FAILURE_ASSERTION_OPERATORS.has(cause?.operator) ? cause.operator : "none";
	const frames = sameSourceFrames(cause?.stack ?? top.stack, file, cwd);
	const text = `${FAILURE_DIAGNOSTIC_PREFIX} v=2 order=1 file_ref=${fileRef} test_ref=${testRef} test=${testLine}:${testColumn} code=${code} operator=${operator} frames=${frames.length > 0 ? frames.join(";") : "none"}`;
	return Buffer.byteLength(text, "utf8") + 1 <= MAX_FAILURE_DIAGNOSTIC_BYTES ? `${text}\n` : null;
}

function failureEventDisposition(event) {
	if (!event || event.type !== "test:fail") return { leaf: false, diagnostic: null };
	const top = event.data?.details?.error;
	if (top && typeof top === "object" && top.failureType === "subtestsFailed") {
		return { leaf: false, diagnostic: null };
	}
	let diagnostic = null;
	try {
		diagnostic = failureDiagnosticFromEvent(event);
	} catch {
		diagnostic = null;
	}
	return { leaf: true, diagnostic };
}

export default async function* shadowReporter(source) {
	let writable = true;
	let failureReserved = false;
	let failureDiagnostic = null;
	for await (const event of source) {
		if (!failureReserved) {
			try {
				const disposition = failureEventDisposition(event);
				if (disposition.leaf) {
					failureReserved = true;
					failureDiagnostic = disposition.diagnostic;
				}
			} catch {
				try {
					if (event?.type === "test:fail") failureReserved = true;
				} catch {
					// Ignore malformed event metadata.
				}
			}
		}
		if (!writable) continue;
		let record = null;
		try {
			record = sanitizeSummaryEvent(event);
		} catch {
			record = null;
		}
		if (!record) continue;
		// The reporter writes directly to the private inherited pipe. It never
		// yields to a file destination, so there is no same-uid path to rewrite.
		writable = writeSummaryRecordSync(record, SHADOW_REPORTER_FD);
	}
	if (failureDiagnostic) {
		try {
			fs.writeSync(2, failureDiagnostic);
		} catch {
			// A missing stderr must not disturb the existing count capture.
		}
	}
}
