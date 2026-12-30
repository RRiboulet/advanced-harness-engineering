// Guards for the coding skill stack, the
// skills ported straight from mattpocock/skills, and this repository's own
// prevent-recurrence skill.
//
// Risk covered: the adapted skills are local copies now, edited by hand. Three
// things break silently as they change: a name that stops matching its folder
// (pi tolerates it; other harnesses do not), an entry point that loses
// `disable-model-invocation` and gets started by the model unasked, and a script
// that loses its executable bit. Those assertions are about shape, not wording,
// so a reworded skill still passes.
//
// The description and split contract tests below come from ticket 05, Move 2:
// every description is on the always-on surface, so it has a byte cap by class,
// a trigger marker on the model-invoked ones, and no routing to another skill; every
// `references/*.md` is reachable from its `SKILL.md` by link; and the two split
// bodies stay in their line budget. They report every offender at once rather
// than the first, because a cap that is over in one skill is usually over in
// ten.

import assert from "node:assert/strict";
import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULT_USER_ONLY_SKILLS } from "../../orchestrator/policy.ts";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const SKILLS_ROOT = path.join(REPO_ROOT, "skills");

// The adapted coding skill stack. Kept as a list so the
// per-stack rules below do not silently apply to this repo's own skills.
const ADAPTED = [
	"architect",
	"benchmark-checklist",
	"blast-radius",
	"diagnosing-bugs",
	"handoff",
	"idempotent-operations",
	"implement",
	"implement-spec",
	"in-your-own-words",
	"interrogate",
	"prove-it-works",
	"recall",
	"retro",
	"review-change",
	"show-me-your-work",
	"tdd",
	"to-spec",
	"to-tickets",
	"verify-app",
];

// Ported straight from mattpocock/skills rather than through that stack, so they
// are classified separately in licenses/NOTICE.md while getting the same shape
// checks.
const PORTED = ["grilling", "writing-for-agents"];

// This repository's own skills. They carry no upstream classification, but a
// missing description or a dead reference breaks them the same way.
const OURS = ["arena", "prevent-recurrence"];

const ALL = [...ADAPTED, ...PORTED, ...OURS];

// Remaining canonical skills outside the three lists above.
const EXTRA_CANONICAL = [
	"commit",
	"delegation-playbook",
	"devcontainer",
	"github",
	"librarian",
	"tmux",
	"update-changelog",
	"worktree",
];

const CANONICAL = [...ALL, ...EXTRA_CANONICAL];

// The 14 adapted pstack skills reused by name: nine model-invoked and five
// user-only locked.
const PSTACK_ADAPTED = [
	"architect",
	"benchmark-checklist",
	"blast-radius",
	"diagnosing-bugs",
	"in-your-own-words",
	"idempotent-operations",
	"interrogate",
	"prevent-recurrence",
	"prove-it-works",
	"recall",
	"review-change",
	"show-me-your-work",
	"tdd",
	"verify-app",
];

// pi honors `disable-model-invocation`; these fifteen are entry points only the
// user starts, and AGENTS.md says so.
const USER_INVOKED = [
	"arena",
	"handoff",
	"implement",
	"implement-spec",
	"recall",
	"to-spec",
	"to-tickets",
	"verify-app",
];

// Meta/ops skills that set `disable-model-invocation: true` so they only run
// when the user invokes `/skill:<name>` directly (not auto-selected by the model).
const META_USER_ONLY = new Set([
	"benchmark-checklist",
	"devcontainer",
	"prevent-recurrence",
	"retro",
	"show-me-your-work",
	"update-changelog",
	"writing-for-agents",
]);

const DISABLE_MODEL_INVOCATION = new Set([...USER_INVOKED, ...META_USER_ONLY]);

function skillDirs(): string[] {
	return readdirSync(SKILLS_ROOT)
		.filter((name) => statSync(path.join(SKILLS_ROOT, name)).isDirectory())
		.sort();
}

function frontmatter(dir: string): Record<string, string> {
	const text = readFileSync(path.join(SKILLS_ROOT, dir, "SKILL.md"), "utf8");
	const lines = text.split("\n");
	assert.equal(lines[0].trim(), "---", `${dir}/SKILL.md has no frontmatter`);
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	assert.notEqual(end, -1, `${dir}/SKILL.md has unterminated frontmatter`);
	const meta: Record<string, string> = {};
	for (const line of lines.slice(1, end)) {
		const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (match) meta[match[1]] = match[2].replace(/^"|"$/g, "");
	}
	return meta;
}

test("every skill is classified in this test", () => {
	// A new skill added to the tree without updating this test would otherwise
	// escape the frontmatter assertions below.
	const known = new Set(CANONICAL);
	for (const dir of skillDirs()) {
		assert.ok(known.has(dir), `unclassified skill skills/${dir}: add it to this test`);
	}
});

test("every adapted, ported or local skill declares a name equal to its folder", () => {
	for (const dir of ALL) {
		const meta = frontmatter(dir);
		assert.equal(meta.name, dir, `skills/${dir}/SKILL.md name must equal the folder`);
		assert.ok(meta.description?.trim(), `skills/${dir}/SKILL.md needs a description`);
		assert.ok(
			(meta.description ?? "").length <= 1024,
			`skills/${dir}/SKILL.md description exceeds pi's 1024-character limit`,
		);
	}
});

test("skill names are unique across the tree", () => {
	// pi keeps the first skill it finds for a duplicate name and warns; the other
	// one becomes unreachable without saying so.
	const names = skillDirs().map((dir) => frontmatter(dir).name);
	assert.equal(new Set(names).size, names.length, `duplicate skill names: ${names}`);
});

test("the user-invoked entry points are hidden from model selection", () => {
	for (const dir of DISABLE_MODEL_INVOCATION) {
		assert.equal(
			frontmatter(dir)["disable-model-invocation"],
			"true",
			`skills/${dir}/SKILL.md must set disable-model-invocation: true`,
		);
	}
	for (const dir of ALL.filter((name) => !DISABLE_MODEL_INVOCATION.has(name))) {
		assert.equal(
			frontmatter(dir)["disable-model-invocation"],
			undefined,
			`skills/${dir}/SKILL.md is model-invoked and must not set disable-model-invocation`,
		);
	}
});

test("adapted scripts stay executable", () => {
	// Upstream commits both scripts mode 100644 while requiring +x, so its own
	// gate fails on a clone. A refresh must not bring that back.
	for (const dir of ALL) {
		const scripts = path.join(SKILLS_ROOT, dir, "scripts");
		let entries: string[];
		try {
			entries = readdirSync(scripts);
		} catch {
			continue;
		}
		for (const entry of entries.filter((name) => name.endsWith(".sh"))) {
			assert.doesNotThrow(
				() => accessSync(path.join(scripts, entry), constants.X_OK),
				`skills/${dir}/scripts/${entry} must be executable`,
			);
		}
	}
});

test("every relative link in an adapted, ported or local skill resolves", () => {
	// A refresh that moves references/ but leaves a link behind is invisible
	// until an agent tries to read the file. `teach` depends on it most: its four
	// *-FORMAT.md files are reached by link, not by name.
	for (const dir of ALL) {
		const root = path.join(SKILLS_ROOT, dir);
		const files: string[] = [];
		const walk = (current: string) => {
			for (const entry of readdirSync(current)) {
				const full = path.join(current, entry);
				if (statSync(full).isDirectory()) walk(full);
				else if (entry.endsWith(".md")) files.push(full);
			}
		};
		walk(root);
		for (const file of files) {
			const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
			for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
				if (/^[a-z]+:/.test(target) || target.startsWith("#")) continue;
				const resolved = path.resolve(path.dirname(file), target.split("#")[0]);
				assert.ok(
					statSync(resolved, { throwIfNoEntry: false }),
					`${path.relative(REPO_ROOT, file)} links to missing ${target}`,
				);
			}
		}
	}
});

// --- The description and split contract (ticket 05, Move 2) ---------------
//
// Every description is always-on surface: it is on the request whether or not
// the skill loads, so its cost is paid 100% of the time. The caps are small on
// purpose and the saving is small too (~2 KB of a 6.5 KB surface); the point is
// that a description stays a trigger line instead of growing into an abstract.

const MODEL_INVOKED_CAP = 150;
const USER_INVOKED_CAP = 150;

// How many lines a body that was split for size may keep. `worktree` was 630
// lines / 32 KB before its split.
const BODY_BUDGET: Record<string, number> = { worktree: 150 };

function descriptionOf(dir: string): string {
	return rawDescriptionLine(dir)
		.replace(/^description:\s*/, "")
		.replace(/^"|"$/g, "")
		// `\"` is one quote in the value the model sees; counting the two bytes
		// of its escape would push a 150-byte description over the cap.
		.replace(/\\"/g, '"');
}

// The raw frontmatter line, not the parsed value: frontmatter() reads one line
// only, so a wrapped YAML value would be truncated and slip under the byte cap
// without failing. The cap test below holds the description to the
// single-double-quoted-line form Move 2 fixes, which is what makes the byte
// count the whole value.
function rawDescriptionLine(dir: string): string {
	const lines = readFileSync(path.join(SKILLS_ROOT, dir, "SKILL.md"), "utf8").split("\n");
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	return lines.slice(1, end).find((line) => line.startsWith("description:")) ?? "";
}

// A `description: "…"` line followed by an indented line keeps its YAML
// meaning and hides the rest of the value from every one-line reader, so the
// cap would measure a fragment. Reject the shape, not just the fragment.
function hasContinuationLine(dir: string): boolean {
	const lines = readFileSync(path.join(SKILLS_ROOT, dir, "SKILL.md"), "utf8").split("\n");
	const start = lines.findIndex((line) => line.startsWith("description:"));
	if (start === -1) return false;
	const next = lines[start + 1] ?? "";
	return /^\s+\S/.test(next) && next.trim() !== "---";
}

// Whole-file lines, frontmatter included: the budget is the spec's hard ceiling
// on what a split body may keep (`docs/tickets/harness-advancements/05-skills-prune.md`),
// and counting the file keeps a frontmatter-grown skill from dodging it.
function skillFileLines(dir: string): number {
	const text = readFileSync(path.join(SKILLS_ROOT, dir, "SKILL.md"), "utf8");
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

// JSON rather than a bare join, so a violation list reads as a list in the
// failure output instead of one long line.
function report(violations: string[]): string {
	return `\n${JSON.stringify(violations, null, 2)}`;
}

test("every description fits the byte cap of its class", () => {
	// Bytes, not characters: the descriptions use UTF-8 punctuation, and the
	// 150 B cap is a budget of what the request carries.
	const violations: string[] = [];
	for (const dir of skillDirs()) {
		const cap = USER_INVOKED.includes(dir) ? USER_INVOKED_CAP : MODEL_INVOKED_CAP;
		const raw = rawDescriptionLine(dir);
		if (!/^description: ".*"$/.test(raw) || hasContinuationLine(dir)) {
			violations.push(`skills/${dir}: description is not one double-quoted line`);
			continue;
		}
		const bytes = Buffer.byteLength(descriptionOf(dir), "utf8");
		if (bytes > cap) violations.push(`skills/${dir}: ${bytes} B > ${cap} B`);
	}
	assert.deepEqual(violations, [], `descriptions that are over the cap or not one double-quoted line:${report(violations)}`);
});

test("every model-invoked description says when to use it", () => {
	// `Use when:` is the marker the routing surfaces key off, and the shape AGENTS.md
	// documents: the broadest true trigger first, then narrower ones. A
	// description without it reads as a summary, which is not what the model
	// selects on.
	const missing: string[] = [];
	for (const dir of skillDirs()) {
		if (DISABLE_MODEL_INVOCATION.has(dir)) continue;
		if (!descriptionOf(dir).includes("Use when:")) missing.push(`skills/${dir}`);
	}
	assert.deepEqual(missing, [], `model-invoked descriptions with no "Use when:":${report(missing)}`);
});

// One-word skill names that are also ordinary English or program names here, so a
// token match on them flags prose that routes nowhere ("never commit, push",
// "devc ... tmux"). Every other name is checked as a token, one word or not;
// `tdd` is the reason this list exists rather than a blanket exemption.
const HOMOGRAPHS = new Set([
	"architect",
	"commit",
	"devcontainer",
	"github",
	"grilling",
	"handoff",
	"implement",
	"librarian",
	"recall",
	"teach",
	"tmux",
	"worktree",
]);

test("no description names another skill", () => {
	// A description that routes to another skill competes with it: two skills
	// then load, or the wrong one does, and neither surface says why.
	const violations: string[] = [];
	const dirs = skillDirs();
	for (const dir of dirs) {
		const text = descriptionOf(dir);
		for (const other of dirs) {
			if (other === dir) continue;
			const homograph = !other.includes("-") && HOMOGRAPHS.has(other);
			const named = homograph
				? text.includes(`\`${other}\``) || new RegExp(`/skill:${other}(?![A-Za-z0-9-])`).test(text)
				: new RegExp(`(?<![A-Za-z0-9-])${other}(?![A-Za-z0-9-])`, "i").test(text);
			if (named) violations.push(`skills/${dir} names ${other}`);
		}
	}
	assert.deepEqual(violations, [], `descriptions naming another skill:${report(violations)}`);
});

test("every user-invoked description has the entry-point shape", () => {
	// User-invoked skills are hidden from model selection, so their description
	// is read by the human as a menu line. The shape is what makes the menu
	// consistent, and without an assertion a rewrite can leave one as a bare label.
	const wrong: string[] = [];
	for (const dir of USER_INVOKED) {
		if (!descriptionOf(dir).startsWith(`User-invoked /${dir} (pi: /skill:${dir}): `)) wrong.push(`skills/${dir}`);
	}
	assert.deepEqual(wrong, [], `user-invoked descriptions not in "User-invoked /<name> (pi: /skill:<name>): ..." form:${report(wrong)}`);
});

test("DEFAULT_USER_ONLY_SKILLS includes every user-invoked skill", () => {
	const locked = new Set<string>(DEFAULT_USER_ONLY_SKILLS);
	const missing = USER_INVOKED.filter((name) => !locked.has(name));
	assert.deepEqual(missing, [], `DEFAULT_USER_ONLY_SKILLS is missing user-invoked skills:${report(missing)}`);
});

// Relative to `dir`, so a reference in a subdirectory is reported and matched by
// the same path the link would use.
function markdownFilesUnder(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) return markdownFilesUnder(path.join(dir, entry.name), rel);
		return entry.name.endsWith(".md") ? [rel] : [];
	});
}

test("every references/*.md is reachable from its SKILL.md", () => {
	// The link walk above catches a link to nowhere. This catches the opposite,
	// which is silent: a reference file nobody links, so no agent ever finds it.
	// `teach` shipped an orphaned `GLOSSARY-FORMAT.md` that way.
	const orphans: string[] = [];
	for (const dir of skillDirs()) {
		const skillRoot = path.join(SKILLS_ROOT, dir);
		const refRoot = path.join(skillRoot, "references");
		if (!statSync(refRoot, { throwIfNoEntry: false })) continue;
		// Reachable, not merely linked: SKILL.md may point at one reference that
		// points at the next, and the file is still one an agent can find. Walk the
		// closure, fenced code stripped, from SKILL.md through every markdown file.
		const seen = new Set<string>();
		const queue = ["SKILL.md"];
		while (queue.length > 0) {
			const rel = queue.shift() as string;
			if (seen.has(rel)) continue;
			seen.add(rel);
			const file = path.join(skillRoot, rel);
			if (!statSync(file, { throwIfNoEntry: false })) continue;
			const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
			for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
				const clean = target.split("#")[0].replace(/^\.\//, "");
				if (clean.endsWith(".md") && !clean.includes("://")) queue.push(path.posix.normalize(path.posix.join(path.dirname(rel), clean)));
			}
		}
		for (const entry of markdownFilesUnder(refRoot)) {
			if (!seen.has(`references/${entry}`)) orphans.push(`skills/${dir}/references/${entry}`);
		}
	}
	assert.deepEqual(orphans, [], `reference files no SKILL.md links to:${report(orphans)}`);
});

test("the split skill bodies stay within their line budget", () => {
	// The budget is the point of the split: a body that grows back to its old size
	// has not been split, and the always-on cost of loading it returns with it.
	const over: string[] = [];
	for (const [dir, budget] of Object.entries(BODY_BUDGET)) {
		if (!statSync(path.join(SKILLS_ROOT, dir), { throwIfNoEntry: false })) {
			over.push(`skills/${dir}: in the budget map but no longer exists`);
			continue;
		}
		const lines = skillFileLines(dir);
		if (lines > budget) over.push(`skills/${dir}/SKILL.md: ${lines} lines > ${budget}`);
	}
	assert.deepEqual(over, [], `split bodies over budget:${report(over)}`);
});

// --- The implementation loop, and the size of the skill that owns it --------
//
// The loop lives in two files on purpose. `tdd` owns it, and `implement` is
// always in context while a unit is built, so putting the loop there means the
// agent has it without loading anything. Two copies drift, so they are compared
// here byte for byte - markers included, which also catches one copy being
// edited without the other.

const LOOP_BEGIN = "<!-- tdd-loop:begin";
const LOOP_END = "<!-- tdd-loop:end -->";

function loopBlock(dir: string): string {
	const text = readFileSync(path.join(SKILLS_ROOT, dir, "SKILL.md"), "utf8");
	const start = text.indexOf(LOOP_BEGIN);
	const end = text.indexOf(LOOP_END);
	assert.notEqual(start, -1, `${dir}/SKILL.md has no tdd-loop block`);
	assert.notEqual(end, -1, `${dir}/SKILL.md has an unterminated tdd-loop block`);
	assert.equal(text.split(LOOP_BEGIN).length - 1, 1, `${dir}/SKILL.md has one loop block`);
	return text.slice(start, end + LOOP_END.length);
}

test("the implementation loop is identical in tdd and implement", () => {
	const inTdd = loopBlock("tdd");
	const inImplement = loopBlock("implement");
	assert.equal(inImplement, inTdd, "edit both copies: skills/tdd/SKILL.md and skills/implement/SKILL.md");
	// A block that lost its steps would still be "identical".
	for (const step of ["**Red.**", "**Watch it fail for the right reason.**", "**Green.**", "**Widen.**", "**Tidy.**"]) {
		assert.ok(inTdd.includes(step), `the loop must keep its ${step} step`);
	}
});

test("tdd's own body stays small enough to load on a whim", () => {
	// Measured 2026-11-21: 4,607 B before the split, 2,864 after moving the seams
	// and anti-pattern detail into references. The cap keeps a future edit from
	// growing it back - loading a method is only worth it while it is cheap.
	const bytes = readFileSync(path.join(SKILLS_ROOT, "tdd", "SKILL.md")).length;
	assert.ok(bytes <= 3000, `skills/tdd/SKILL.md is ${bytes} B; the cap is 3000 - move detail to references/`);
});

test("idempotent-operations defines the read-only deploy pre-flight checklist", () => {
	const text = readFileSync(path.join(SKILLS_ROOT, "idempotent-operations", "SKILL.md"), "utf8");
	assert.match(text, /pre-flight/i);
	assert.match(text, /-x|executable/i);
	assert.match(text, /bash\s/i);
	assert.match(text, /PYTHONPATH|environment variable/i);
	assert.match(text, /HTTP_PROXY|\.docker\/config\.json|proxy/i);
	assert.match(text, /:latest/);
	assert.match(text, /digest/i);
});

test("instructions/AGENTS.md retires mandatory prose permission preambles", () => {
	const text = readFileSync(path.join(REPO_ROOT, "instructions", "AGENTS.md"), "utf8");
	assert.doesNotMatch(text, /## Explaining permission requests/);
	assert.doesNotMatch(text, /\*\*About to run:\*\*/);
});

test("canonical skill inventory keeps 31 total, 15/16 invocation split, and 9/5 adapted split", () => {
	assert.equal(new Set(CANONICAL).size, 31);
	assert.equal(skillDirs().length, 31);
	const locked = CANONICAL.filter((name) => DISABLE_MODEL_INVOCATION.has(name));
	const modelInvoked = CANONICAL.filter((name) => !DISABLE_MODEL_INVOCATION.has(name));
	assert.equal(locked.length, 15, "15 user-invoked locked skills");
	assert.equal(modelInvoked.length, 16, "16 model-invoked skills");
	assert.equal(PSTACK_ADAPTED.length, 14, "14 adapted pstack skills");
	for (const name of PSTACK_ADAPTED) {
		assert.ok(CANONICAL.includes(name), `adapted pstack skill ${name} is canonical`);
	}
	assert.deepEqual(
		PSTACK_ADAPTED.filter((name) => DISABLE_MODEL_INVOCATION.has(name)).sort(),
		["benchmark-checklist", "prevent-recurrence", "recall", "show-me-your-work", "verify-app"],
		"five adapted user-only locks",
	);
	assert.equal(PSTACK_ADAPTED.filter((name) => !DISABLE_MODEL_INVOCATION.has(name)).length, 9);
});

test("docs lock and invocation prose matches real locks and counts", () => {
	const skillsDoc = readFileSync(path.join(REPO_ROOT, "docs", "harness", "skills.md"), "utf8");
	assert.match(skillsDoc, /31 canonical skills/i);
	assert.match(skillsDoc, /15 user-invoked/i);
	assert.match(skillsDoc, /16 model-invoked/i);
	assert.match(skillsDoc, /14 adapted/i);
	for (const name of ["writing-for-agents", "prevent-recurrence"]) {
		const lines = skillsDoc.split("\n").filter((line) => line.includes(`\`${name}\``));
		assert.ok(lines.length > 0, `skills.md mentions ${name}`);
		const calledModel = lines.some((line) =>
			new RegExp(`\`${name}\`[^\\n]*model-invoked`, "i").test(line),
		);
		assert.equal(calledModel, false, `skills.md must not call locked ${name} model-invoked`);
		assert.ok(
			lines.some((line) =>
				new RegExp(`/skill:${name}(?![A-Za-z0-9-])`).test(line) && /user-invoked|user-only/i.test(line),
			),
			`skills.md routes ${name} through its user-only /skill:<name> entry point`,
		);
	}
});

test("workflow-schema review thresholds match enforce-mode defaults", () => {
	const schema = readFileSync(path.join(REPO_ROOT, "docs", "harness", "workflow-schema.md"), "utf8");
	assert.doesNotMatch(schema, /`>=\s*2`\s*files/i, "stale 2-file review threshold");
	assert.doesNotMatch(schema, /`>=\s*50`\s*lines/i, "stale 50-line review threshold");
	assert.match(schema, /`>=\s*3`\s*files/i);
	assert.match(schema, /`>=\s*80`\s*lines/i);
	const autoGateLines = schema
		.split("\n")
		.filter((line) => /auto-gated|delegation-gated review|automatic `reviewer` gate/i.test(line));
	assert.ok(autoGateLines.length >= 3, "workflow-schema documents automatic review gates");
	for (const line of autoGateLines) {
		assert.match(line, /enforce/, `automatic review gate must be enforce-mode only: ${line}`);
		assert.match(line, /`>=\s*3`\s*files/i, `automatic review gate needs 3-file threshold: ${line}`);
		assert.match(line, /`>=\s*80`\s*lines/i, `automatic review gate needs 80-line threshold: ${line}`);
	}
});

test("workflow-schema skill map keeps locked skills out of model-invoked disciplines", () => {
	const schema = readFileSync(path.join(REPO_ROOT, "docs", "harness", "workflow-schema.md"), "utf8");
	const locked = CANONICAL.filter((name) => DISABLE_MODEL_INVOCATION.has(name));
	const modelInvoked = CANONICAL.filter((name) => !DISABLE_MODEL_INVOCATION.has(name));
	const userStart = schema.indexOf("### User-invoked entry points");
	const modelStart = schema.indexOf("### Model-invoked disciplines");
	const nextSection = schema.indexOf("## 8.");
	assert.ok(userStart !== -1 && modelStart > userStart && nextSection > modelStart, "skill map sections exist");
	const userSection = schema.slice(userStart, modelStart);
	const modelSection = schema.slice(modelStart, nextSection);
	for (const name of locked) {
		assert.ok(userSection.includes(`/skill:${name}`), `user-invoked map must route /skill:${name}`);
		const inModel = new RegExp(`(?<![A-Za-z0-9-])${name}(?![A-Za-z0-9-])`).test(modelSection);
		assert.equal(inModel, false, `locked ${name} must not be listed as model-invoked`);
	}
	for (const name of modelInvoked) {
		assert.ok(modelSection.includes(`\`${name}\``), `model-invoked map must list ${name}`);
	}
	assert.doesNotMatch(schema, /six user-invoked/i, "stale six user-invoked count");
	assert.match(schema, /15 user-invoked/i);
	assert.match(schema, /16 model-invoked/i);
});

// --- Wave 5 native engineering workflows (R2, R3, R7) ----------------------
//
// These checks are class-level invariants, not wording snapshots for one
// incident: every model-invoked skill and injected guidance source must keep
// the evidence-first, design, and recurrence contracts, and the repository's
// own rule-table checks must stay configured.

function repoText(...parts: string[]): string {
	return readFileSync(path.join(REPO_ROOT, ...parts), "utf8");
}

test("evidence-first guidance keeps red repro, recorded evidence, and proportional checks", () => {
	const bugs = repoText("skills", "diagnosing-bugs", "SKILL.md");
	const tdd = repoText("skills", "tdd", "SKILL.md");
	const proof = repoText("skills", "prove-it-works", "SKILL.md");

	for (const [name, text] of [["diagnosing-bugs", bugs], ["tdd", tdd], ["prove-it-works", proof]] as const) {
		assert.match(text, /revision/i, `${name} records the revision`);
		assert.match(text, /command\/observation/i, `${name} records command/observation`);
		assert.match(text, /failing-before/i, `${name} records failing-before`);
		assert.match(text, /passing-after/i, `${name} records passing-after`);
		assert.match(text, /redact/i, `${name} requires secret redaction`);
		assert.match(text, /proportional/i, `${name} keeps trivial edits proportional`);
	}

	assert.match(bugs, /observe[^\n]*before editing|pre-edit observation/i);
	assert.match(bugs, /red-capable/i);
	assert.match(bugs, /deterministic/i);
	assert.match(bugs, /minimi[sz]e/i);
	assert.match(bugs, /falsifiable/i);
	assert.match(bugs, /real seam/i);
	assert.match(bugs, /stop and (say so|report)|stop\. report/i);
	assert.match(bugs, /prevent-recurrence/i);

	assert.match(tdd, /\*\*Red\.\*\*/);
	assert.match(tdd, /Watch it fail for the right reason/i);
	assert.match(tdd, /fail for the asserted reason/i);
	assert.match(tdd, /\*\*Green\.\*\*/);
	assert.match(tdd, /\*\*Widen\.\*\*/);
	assert.match(tdd, /unavoidable/i);
	assert.match(tdd, /trivial|non-behavioral|no behavior change/i);

	assert.match(proof, /revert/i);
	assert.match(proof, /`not_run`/);
	assert.match(proof, /reason/i);
	assert.match(proof, /already-passing/i);
	assert.match(proof, /unrelated/i);
	assert.match(proof, /weak/i);
	assert.match(proof, /truncated/i);
	assert.match(proof, /timed-out|timeout/i);
	assert.match(proof, /unavailable/i);
	assert.match(proof, /pre-existing/i);
	assert.match(proof, /never (green|`passed`)/i);
	assert.match(proof, /prevent-recurrence/i);

	for (const file of [["AGENTS.md"], ["instructions", "AGENTS.md"]] as const) {
		const guidance = repoText(...file);
		const label = file.join("/");
		for (const skill of ["diagnosing-bugs", "tdd", "prove-it-works"]) {
			assert.ok(guidance.includes(skill), `${label} routes ${skill}`);
		}
		assert.match(guidance, /red (repro|loop)|red-for/i, `${label} states the red loop`);
		assert.match(guidance, /revert/i, `${label} states revert proof`);
		assert.match(guidance, /`not_run`/, `${label} states not_run + reason`);
		assert.match(guidance, /revision/i, `${label} records revision`);
		assert.match(guidance, /command\/observation/i, `${label} records command/observation`);
		assert.match(guidance, /failing-before/i, `${label} records failing-before`);
		assert.match(guidance, /passing-after/i, `${label} records passing-after`);
		assert.match(guidance, /redact/i, `${label} redacts secrets`);
		assert.match(guidance, /trivial/i, `${label} names trivial edits`);
		assert.match(guidance, /proportional/i, `${label} keeps checks proportional`);
		assert.match(guidance, /no (design or )?red-test ceremony|without (forced )?ceremony/i, `${label} forbids ceremony`);
		assert.match(guidance, /prevent-recurrence/i, `${label} points at /skill:prevent-recurrence`);
	}
});

test("design guidance records playback, blast radius, boundary shapes, and consumer proof", () => {
	const playback = repoText("skills", "in-your-own-words", "SKILL.md");
	const blast = repoText("skills", "blast-radius", "SKILL.md");
	const architect = repoText("skills", "architect", "SKILL.md");

	for (const [name, text] of [["in-your-own-words", playback], ["blast-radius", blast], ["architect", architect]] as const) {
		assert.match(text, /trivial/i, `${name} skips trivial edits`);
		assert.match(text, /existing[^\n]*(conversation|spec|ticket|record)|conversation[^\n]*record/i, `${name} uses existing records`);
	}
	assert.match(playback, /Goal/);
	assert.match(playback, /Done when/);
	assert.match(playback, /Out of scope|scope/i);
	assert.match(playback, /Assumptions/);

	for (const token of [
		/safe-because|safe because/i,
		/evidence-ladder level|ladder level/i,
		/search stops/i,
		/`file:line`|\bfile:line\b/i,
		/cleared/i,
		/likely[^\n]*files|files[^\n]*likely/i,
		/validation/i,
		/consumer\/compat|consumer[^\n]*compat/i,
		/callers alone/i,
		/invented caller/i,
		/schema/i,
		/persistence/i,
		/wire/i,
		/config/i,
		/concurrency/i,
		/migration/i,
	]) {
		assert.match(blast, token, `blast-radius states ${token}`);
	}

	assert.match(architect, /two genuinely different designs|two distinct shapes/i);
	assert.match(architect, /one owner|single owner/i);
	assert.match(architect, /mutable state/i);
	assert.match(architect, /alternative lost|rejected-alt|rejected alternative/i);
	assert.match(architect, /boundary/i);
	assert.match(architect, /bounded/i);
	assert.match(architect, /escalat|grilling/i);

	for (const file of [["AGENTS.md"], ["instructions", "AGENTS.md"]] as const) {
		const guidance = repoText(...file);
		const label = file.join("/");
		for (const skill of ["in-your-own-words", "blast-radius", "architect"]) {
			assert.ok(guidance.includes(skill), `${label} routes ${skill}`);
		}
		assert.match(guidance, /safe-because/i, `${label} states safe-because fact`);
		assert.match(guidance, /ladder level/i, `${label} states evidence-ladder level`);
		assert.match(guidance, /file:line/i, `${label} names file:line risks`);
		assert.match(guidance, /cleared/i, `${label} names cleared search stops`);
		assert.match(guidance, /consumer\/compat|consumer[^\n]*compat/i, `${label} requires consumer/compat proof`);
		assert.match(guidance, /not callers alone|callers alone/i, `${label} rejects callers alone`);
		assert.match(guidance, /two distinct shapes|two genuinely different/i, `${label} requires two shapes`);
		assert.match(guidance, /one owner|single owner/i, `${label} requires one state owner`);
		assert.match(guidance, /mutable state/i, `${label} names mutable state`);
		assert.match(guidance, /rejected-alt|rejected alternative/i, `${label} requires rejected-alt reason`);
		assert.match(guidance, /trivial/i, `${label} skips trivial design`);
		assert.match(guidance, /existing[^\n]*(conversation|spec|ticket|record)/i, `${label} records in existing records`);
		assert.match(guidance, /escalat/i, `${label} escalates ambiguous/irreversible tradeoffs`);
	}

	const schema = repoText("docs", "harness", "workflow-schema.md");
	assert.match(schema, /descriptive/i);
	assert.match(schema, /not auto-loaded|does not replace/i);
	assert.match(schema, /no edit-before-red-test blocker or classifier/i);
});

test("recurrence guidance keeps prevent-recurrence locked, user-suggested, and rule-table enforced", () => {
	assert.equal(frontmatter("prevent-recurrence")["disable-model-invocation"], "true");
	const defaults = new Set<string>(DEFAULT_USER_ONLY_SKILLS);
	assert.equal(defaults.has("prevent-recurrence"), false, "prevent-recurrence relies on frontmatter discovery, not defaults");

	const guidanceFiles: readonly (readonly string[])[] = [
		["AGENTS.md"],
		["instructions", "AGENTS.md"],
		["skills", "diagnosing-bugs", "SKILL.md"],
		["skills", "prove-it-works", "SKILL.md"],
	];
	for (const file of guidanceFiles) {
		const text = repoText(...file);
		const label = file.join("/");
		assert.ok(text.includes("/skill:prevent-recurrence"), `${label} suggests /skill:prevent-recurrence`);
		assert.doesNotMatch(text, /Load the `prevent-recurrence` skill/i, `${label} must not load locked skill`);
		assert.doesNotMatch(text, /read `prevent-recurrence`|auto-invoke `prevent-recurrence`/i, `${label} must not read or auto-invoke`);
	}

	for (const file of [["AGENTS.md"], ["instructions", "AGENTS.md"]] as const) {
		const text = repoText(...file);
		const label = file.join("/");
		assert.match(text, /highest[^\n]*(durable|effective)[^\n]*check/i, `${label} prefers highest durable check`);
		for (const layer of ["architecture", "type", "lint", "test", "prose"]) {
			assert.match(text, new RegExp(`\\b${layer}\\b`, "i"), `${label} names the ${layer} layer`);
		}
		assert.match(text, /fail[-\s]?then[-\s]?pass|fail[^\n]*pass/i, `${label} requires fail-then-pass proof`);
		assert.match(text, /rule row|rule-table/i, `${label} requires rule ownership when enforced`);
		assert.match(text, /checker/i, `${label} runs configured checker`);
		assert.match(text, /no extra review|stop[^\n]*review|without[^\n]*review/i, `${label} stops without extra review/commit`);
		assert.match(text, /twice|recurring/i, `${label} triggers on repeated class/finding`);
	}

	const agents = repoText("AGENTS.md");
	assert.match(
		agents,
		/\| Skills and guidance follow naming, invocation, evidence and design contracts, byte-cap, and reference-link contracts \| test \| `node --test \.pi\/extensions\/subagent\/test\/coding-skills\.test\.ts` \|/,
		"AGENTS.md rule row owns the enforced coding-skills contract",
	);
	const quality = repoText(".agent", "quality.yaml");
	assert.match(quality, /name:\s*"rule-table"/);
	assert.match(quality, /rule-table\.mjs check AGENTS\.md/);
	assert.match(quality, /name:\s*"rule-table-tests"/);
	assert.match(quality, /skills\/prevent-recurrence\/scripts\/test\/\*\.test\.mjs/);
});
