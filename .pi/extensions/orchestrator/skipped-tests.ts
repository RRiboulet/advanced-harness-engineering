/**
 * Pure anchored skipped-test parser shared between the parent orchestrator
 * (`delegation.ts`) and child RPC supervisor (`rpc-supervisor.ts`).
 */

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const PYTEST_SUMMARY_RE = /^\s*=+.*\b([1-9]\d*)\s+skipped\b.*=+\s*$/i;
const PYTEST_STATUS_TOKEN = "\\d+\\s+(?:passed|failed|skipped|xfailed|xpassed|errors?|deselected|warnings?|rerun)";
const PYTEST_QUIET_SUMMARY_RE = new RegExp(
	`^\\s*(?:${PYTEST_STATUS_TOKEN},\\s+)*([1-9]\\d*)\\s+skipped(?:,\\s+${PYTEST_STATUS_TOKEN})*\\s+in\\s+\\d+(?:\\.\\d+)?s(?:\\s+\\(\\d+:\\d{2}:\\d{2}\\))?\\s*$`,
	"i",
);
const PYTEST_RS_RE = /^\s*SKIPPED\s+\[([1-9]\d*)\]/;
const JEST_VITEST_SUMMARY_RE = /^\s*Tests(?::|\s{2,}).*\b([1-9]\d*)\s+skipped\b/i;
const NODE_TEST_SUMMARY_RE = /^\s*[#ℹ]\s+skipped\s+([1-9]\d*)\b/i;
const GO_TEST_SKIP_RE = /^\s*---\s+SKIP:\s/;
const CARGO_TEST_SUMMARY_RE = /^\s*test result:.*\b([1-9]\d*)\s+ignored\b/i;

/**
 * Extracts text from a string or an array of content blocks, joining blocks
 * with `"\n"` so line-anchored parsers never glue adjacent blocks together.
 */
export function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block !== null && typeof block === "object" && !Array.isArray(block)) {
			const record = block as Record<string, unknown>;
			if (record.type === "text" && typeof record.text === "string") {
				parts.push(record.text);
			}
		}
	}
	return parts.join("\n");
}

/**
 * Extracts a positive skipped-test count from recognized test-runner summary
 * output (pytest standard & `-rs`, jest/vitest, `node:test`, Go `--- SKIP:`,
 * Cargo `ignored`). Returns `null` when zero tests were skipped or when only
 * non-test prose is present.
 */
export function extractNonZeroSkippedTestCount(output: string): number | null {
	if (!output) return null;
	const clean = output.replace(ANSI_ESCAPE_RE, "");
	const lines = clean.split(/\r?\n/);

	let summaryTotal = 0;
	let hasPytestSummary = false;
	let pytestRsTotal = 0;
	let goSkipCount = 0;

	for (const line of lines) {
		const pytestMatch = line.match(PYTEST_SUMMARY_RE) ?? line.match(PYTEST_QUIET_SUMMARY_RE);
		if (pytestMatch?.[1]) {
			hasPytestSummary = true;
			summaryTotal += Number.parseInt(pytestMatch[1], 10);
			continue;
		}
		const pytestRsMatch = line.match(PYTEST_RS_RE);
		if (pytestRsMatch?.[1]) {
			pytestRsTotal += Number.parseInt(pytestRsMatch[1], 10);
			continue;
		}
		const jestMatch = line.match(JEST_VITEST_SUMMARY_RE);
		if (jestMatch?.[1]) {
			summaryTotal += Number.parseInt(jestMatch[1], 10);
			continue;
		}
		const nodeMatch = line.match(NODE_TEST_SUMMARY_RE);
		if (nodeMatch?.[1]) {
			summaryTotal += Number.parseInt(nodeMatch[1], 10);
			continue;
		}
		if (GO_TEST_SKIP_RE.test(line)) {
			goSkipCount += 1;
			continue;
		}
		const cargoMatch = line.match(CARGO_TEST_SUMMARY_RE);
		if (cargoMatch?.[1]) {
			summaryTotal += Number.parseInt(cargoMatch[1], 10);
		}
	}

	const total = summaryTotal + (hasPytestSummary ? 0 : pytestRsTotal) + goSkipCount;
	return total > 0 ? total : null;
}
