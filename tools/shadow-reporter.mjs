// Opt-in node:test reporter used only by the shadow launcher count capture.
//
// It emits bounded, sanitized per-file test:summary records as JSON lines over
// an inherited private reporter pipe (fd 3 on the node --test runner process),
// never to a candidate-writable temp file and without forwarding any capture
// descriptor environment variable to test child processes. Regular launcher
// runs do not load this reporter and keep the default spec stdout reporter
// contract.

import fs from "node:fs";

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

export default async function* shadowReporter(source) {
	let writable = true;
	for await (const event of source) {
		if (!writable) continue;
		const record = sanitizeSummaryEvent(event);
		if (!record) continue;
		// The reporter writes directly to the private inherited pipe. It never
		// yields to a file destination, so there is no same-uid path to rewrite.
		writable = writeSummaryRecordSync(record, SHADOW_REPORTER_FD);
	}
}
