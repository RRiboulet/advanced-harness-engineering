/**
 * Worker-context credential redaction shared by worker briefs, reports and
 * review finding identities. This is the complete downstream policy: the
 * shared secret redactor plus worker-only session/cookie/OAuth query keys and
 * assignments.
 */

import { createHash } from "node:crypto";

import { redactSecrets } from "./advisor.ts";

const WORKER_SECRET_QUERY_KEY = String.raw`access|refresh|session|cookie|code|token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|authorization`;
const WORKER_SECRET_QUERY = new RegExp(`([?&](?:${WORKER_SECRET_QUERY_KEY})=)[^&#\\s]*`, "giu");

/** Candidate keys are validated by normalizedKey/isWorkerSecretKey below. */
const WORKER_ASSIGNMENT_CANDIDATE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(?=\\*["']?(\s*)([:=])(\s*))/giu;

function normalizedKey(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

/** Session/cookie and OAuth access/refresh values are never brief inputs. */
export function isWorkerSecretKey(key: string): boolean {
	return /^(?:cookie|session|access|refresh)(?:cookie|token|key|secret|id)?$/u.test(normalizedKey(key));
}

/**
 * Reuse the shared assignment/JSON scanner for worker-only credential keys.
 * Renaming a key to a unique `*password` placeholder lets that scanner own
 * quoting, escaped JSON, and fail-closed boundaries; restore the key afterward.
 */
export function redactWorkerText(value: string): string {
	const queryRedacted = value.replace(WORKER_SECRET_QUERY, "$1[redacted]");
	// A digest-scoped prefix avoids both collisions and adversarial repeated
	// prefix scans. It contains only regex-safe hexadecimal/underscore characters.
	const placeholderPrefix = `WORKERCONTEXT${createHash("sha256").update(queryRedacted).digest("hex")}_`;
	const originalKeys = new Map<string, string>();
	let placeholderIndex = 0;
	const rewritten = queryRedacted.replace(
		WORKER_ASSIGNMENT_CANDIDATE,
		(match: string, key: string, beforeSeparator: string, separator: string, whitespace: string, offset: number) => {
			if (!isWorkerSecretKey(key)) return match;
			const before = queryRedacted[offset - 1] ?? "";
			const after = queryRedacted[offset + key.length] ?? "";
			const quoted = before === '"' || before === "'" || after === '"' || after === "'";
			// Unquoted, compact session namespaces (session:fixture and
			// rule:session:…) are identifiers, not free-text assignments.
			if (
				normalizedKey(key) === "session" &&
				separator === ":" &&
				beforeSeparator === "" &&
				whitespace === "" &&
				!quoted
			) {
				return match;
			}
			const placeholder = `${placeholderPrefix}${placeholderIndex++}password`;
			originalKeys.set(placeholder, key);
			return placeholder;
		},
	);
	let redacted = redactSecrets(rewritten);
	if (originalKeys.size > 0) {
		redacted = redacted.replace(
			new RegExp(`${placeholderPrefix}\\d+password`, "gu"),
			(placeholder) => originalKeys.get(placeholder) ?? placeholder,
		);
	}
	return redacted;
}

/** Complete redaction for one worker-context string. */
export function sanitizeWorkerText(value: string): string {
	return redactSecrets(redactWorkerText(value));
}
