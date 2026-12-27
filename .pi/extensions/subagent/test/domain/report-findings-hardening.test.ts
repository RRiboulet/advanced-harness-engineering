// Regression coverage for review finding 4: structured findings and revision
// must be sanitized and bounded at both parsing and boundChildReport, while
// preserving valid review contracts and failing closed when a blocking finding
// would be invalid or truncated.

import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

import {
	CHILD_REPORT_VERSION,
	REPORT_FENCE,
	boundChildReport,
	buildRunReport,
	parseChildReportText,
	validateChildReport,
} from "../../report.ts";

function validReport(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
	return {
		version: CHILD_REPORT_VERSION,
		status: "ok",
		summary: "the task is done",
		files: ["src/thing.ts"],
		commands: ["node --test"],
		unresolved: [],
		...overrides,
	};
}

function withEnvelope(report: unknown): string {
	return `Done.\n\n\`\`\`${REPORT_FENCE}\n${JSON.stringify(report)}\n\`\`\`\n`;
}

test("finding sanitization: validation redacts nested finding fields and revision while preserving review fields", () => {
	const secret = "SYNTHETIC_REPORT_FINDING_SECRET_9f42";
	const report = validReport({
		revision: `rev-1 password=${secret}`,
		findings: [
			`P0: credential password=${secret}`,
			{
				id: "F-1",
				severity: "P1",
				summary: `leaked password=${secret}`,
				evidence: `api_key="${secret}"`,
				revision: `rev-2 password=${secret}`,
				disposition: "open",
				supportingEvidence: { note: `password=${secret}`, safe: "kept" },
				extra: { deep: { value: `access=${secret}`, keep: "ok" } },
			},
		],
	});

	for (const parsed of [validateChildReport(report), parseChildReportText(withEnvelope(report))]) {
		assert.equal(parsed.ok, true);
		if (!parsed.ok) continue;
		const serialized = JSON.stringify(parsed.report);
		assert.equal(serialized.includes(secret), false, "a structured finding or revision leaked the synthetic secret");
		assert.equal(Array.isArray(parsed.report.findings), true);
		const finding = parsed.report.findings![1] as Record<string, any>;
		assert.equal(finding.id, "F-1");
		assert.equal(finding.severity, "P1");
		assert.equal(finding.disposition, "open");
		assert.equal(finding.supportingEvidence.safe, "kept");
		assert.equal(finding.extra.deep.keep, "ok");
	}
});

test("finding sanitization: a clean valid review finding contract parses unchanged", () => {
	const findings = [
		{
			id: "R2",
			severity: "P1",
			summary: "Null check missing",
			evidence: "src/app.ts:10",
			revision: "rev-1",
			disposition: "open",
			supportingEvidence: "verified by node --test",
			custom: { count: 1, ok: true, list: ["a", "b"] },
		},
		"P2: documentation mismatch",
	];
	const report = validReport({ revision: "rev-1", findings });
	const parsed = validateChildReport(report);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.deepEqual(parsed.report.findings, findings);
	assert.equal(parsed.report.revision, "rev-1");
});

test("finding sanitization: invalid structured finding entries are rejected fail-closed", () => {
	const deep: unknown = (() => {
		let value: unknown = "deep";
		for (let i = 0; i < 40; i += 1) value = [value];
		return value;
	})();
	const invalidCases: unknown[] = [
		[42],
		[null],
		[[{ summary: "nested array entry" }]],
		[{ summary: "undefined is not JSON", value: undefined }],
		[{ summary: "too deep", nested: deep }],
	];
	for (const findings of invalidCases) {
		const parsed = validateChildReport(validReport({ findings }));
		assert.equal(parsed.ok, false, `expected rejection for ${String(JSON.stringify(findings))}`);
		if (!parsed.ok) assert.equal(parsed.reason, "malformed");
	}
});

test("finding sanitization: oversized blocking findings fail closed instead of being truncated", () => {
	const huge = "B".repeat(DEFAULT_MAX_BYTES * 2);
	const cases = [
		{ id: "B1", severity: "P1", summary: huge, evidence: "src/app.ts:1", disposition: "open" },
		{ id: "B2", severity: "P1", summary: "still blocking", evidence: huge, disposition: "open" },
		{ id: "B3", summary: "implicit P1", evidence: huge, disposition: "open" },
	];
	for (const finding of cases) {
		const parsed = validateChildReport(validReport({ status: "ok", findings: [finding] }));
		assert.equal(parsed.ok, false, `blocking finding ${finding.id} should fail closed when truncated`);
		if (!parsed.ok) {
			assert.equal(parsed.reason, "malformed");
			assert.match(parsed.error, /findings|blocking|truncat|bound/i);
		}
	}
});

test("finding sanitization: non-blocking findings and revision are bounded before publication", () => {
	const huge = "N".repeat(DEFAULT_MAX_BYTES * 2);
	const parsed = validateChildReport(
		validReport({
			revision: `r-${huge}`,
			findings: [
				{
					id: "P3-1",
					severity: "P3",
					summary: huge,
					evidence: "docs/notes.md",
					disposition: "open",
					extra: { note: huge },
				},
			],
		}),
	);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.truncated, true);
	assert.ok(Buffer.byteLength(JSON.stringify(parsed.report.findings), "utf8") <= DEFAULT_MAX_BYTES);
	assert.ok(Buffer.byteLength(parsed.report.revision ?? "", "utf8") <= DEFAULT_MAX_BYTES);
	const finding = parsed.report.findings![0] as Record<string, any>;
	assert.equal(finding.id, "P3-1");
	assert.equal(finding.severity, "P3");

	const built = buildRunReport({
		artifactPath: "/run/report.md",
		head: { head: "", bytes: 0, truncated: false },
		parsed,
	});
	assert.equal(built.truncated, true);
	assert.ok(Buffer.byteLength(JSON.stringify(built.findings), "utf8") <= DEFAULT_MAX_BYTES);
});

test("finding sanitization: boundChildReport sanitizes nested findings and revision", () => {
	const secret = "SYNTHETIC_BOUND_FINDING_SECRET_a17c";
	const bounded = boundChildReport({
		version: CHILD_REPORT_VERSION,
		status: "ok",
		summary: "done",
		revision: `rev password=${secret}`,
		findings: [
			{
				id: "F-3",
				severity: "P3",
				summary: `note password=${secret}`,
				evidence: `src/app.ts api_key="${secret}"`,
				disposition: "open",
				nested: { token: secret, safe: "keep" },
			},
		],
	});
	assert.equal(JSON.stringify(bounded).includes(secret), false);
	const finding = bounded.findings![0] as Record<string, any>;
	assert.equal(finding.id, "F-3");
	assert.equal(finding.severity, "P3");
	assert.equal(finding.disposition, "open");
	assert.equal(finding.nested.safe, "keep");
});

test("finding sanitization: boundChildReport fails closed when a blocking finding is truncated or invalid", () => {
	const huge = "Z".repeat(DEFAULT_MAX_BYTES * 2);
	const bounded = boundChildReport({
		version: CHILD_REPORT_VERSION,
		status: "ok",
		summary: "done",
		findings: [{ id: "F-1", severity: "P1", summary: huge, evidence: "src/app.ts", disposition: "open" }],
	});
	assert.equal(bounded.truncated, true);
	assert.notEqual(bounded.status, "ok");
	assert.ok(Buffer.byteLength(JSON.stringify(bounded.findings), "utf8") <= DEFAULT_MAX_BYTES);

	const invalid = boundChildReport({
		version: CHILD_REPORT_VERSION,
		status: "ok",
		summary: "done",
		findings: [42],
	});
	assert.notEqual(invalid.status, "ok");
});
