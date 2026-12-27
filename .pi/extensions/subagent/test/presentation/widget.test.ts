// Unit tests for the live widget's rendering (local patch 14 + TUI redesign).
//
// Risk covered: the widget is a fixed-height strip above the editor. A row that
// is too wide pushes the editor around, too many rows crowd out the prompt, and
// a row that says the wrong thing is worse than no widget — the user trusts it
// instead of subagent_status.

import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { SPINNER_FRAMES } from "../../tui-format.ts";
import { createStatusWidget, MAX_WIDGET_ROWS, renderStatusRows, type StatusRow } from "../../widget.ts";

function row(overrides: Partial<StatusRow> = {}): StatusRow {
	return {
		runId: "1a2b3c4d-0000-4000-8000-000000000000",
		id: "1a2b3c4d",
		task: "investigate the flaky test",
		kind: "active",
		elapsedText: "2m",
		detail: "active (bash 45s)",
		...overrides,
	};
}

/** A normalised mouse event, as pi's fullscreen dispatcher builds it. */
function mouse(type: TuiMouseEvent["type"], y: number, button: TuiMouseEvent["button"] = "left"): TuiMouseEvent {
	return { type, button, x: 0, y, screenX: 0, screenY: y, width: 80, height: 5, shift: false, alt: false, ctrl: false };
}

/** The installed component for a clickable widget over `rows`. */
function clickable(
	rows: StatusRow[],
	onRowClick: (row: StatusRow) => void,
	maxRows?: number,
	onOverflowClick?: () => void,
) {
	return createStatusWidget({ getRows: () => rows, onRowClick, onOverflowClick, maxRows })(
		{ requestRender: () => undefined } as never,
		theme,
	);
}

/** A stand-in for pi's Theme: `fg` returns the text unchanged. */
const theme = { fg: (_color: string, text: string) => text } as never;

test("a row reads as glyph, role#4char, activity, elapsed time and task in aligned columns", () => {
	assert.deepEqual(renderStatusRows([row()]), ["⠋ agent#1a2b  active (bash 45s)  2m  investigate the flaky test"]);
	assert.deepEqual(renderStatusRows([row({ role: "explore" })]), [
		"⠋ explore#1a2b  active (bash 45s)  2m  investigate the flaky test",
	]);
});

test("every kind gets its own marker, and active/starting animate with spinner frames", () => {
	const staticKinds = [
		["queued", "◦"],
		["waiting", "◌"],
		["stalled", "⏳"],
		["interrupted", "‖"],
		["question", "?"],
		["completed", "✓"],
		["failed", "✗"],
		["cancelled", "⊘"],
	] as const;
	const seen = new Set<string>();
	for (const [kind, icon] of staticKinds) {
		const [line] = renderStatusRows([row({ kind, detail: kind })]);
		assert.equal(line?.startsWith(`${icon} `), true, `${kind} must render as ${icon}, got: ${line}`);
		assert.equal(seen.has(icon), false, `${icon} is used for two states`);
		seen.add(icon);
	}

	for (const kind of ["active", "starting"] as const) {
		const [tick0] = renderStatusRows([row({ kind, detail: kind })], { spinnerTick: 0 });
		const [tick1] = renderStatusRows([row({ kind, detail: kind })], { spinnerTick: 1 });
		assert.equal(tick0?.startsWith(`${SPINNER_FRAMES[0]} `), true, `${kind} tick 0`);
		assert.equal(tick1?.startsWith(`${SPINNER_FRAMES[1]} `), true, `${kind} tick 1`);
	}
});

test("rows use semantic per-column colors when a theme is supplied, plain when it is not", () => {
	const marking = { fg: (color: string, text: string) => `<${color}>${text}</>` } as never;
	const [coloured] = renderStatusRows([row({ kind: "stalled", role: "coder" })], 4, marking);
	assert.equal(
		coloured,
		"<error>⏳</> <accent>coder#1a2b</>  <muted>active (bash 45s)</>  <muted>2m</>  investigate the flaky test",
	);
	// Overflow line is muted.
	assert.equal(renderStatusRows([row(), row({ runId: "bbbbbbbb", id: "bbbbbbbb" })], 1, marking)[1], "<muted>  +1 more</>");
	// No theme -> no markup.
	assert.equal(
		renderStatusRows([row({ kind: "stalled" })])[0],
		"⏳ agent#1a2b  active (bash 45s)  2m  investigate the flaky test",
		"no theme, no markup",
	);
});

test("columns align across rows with different role, activity, and elapsed widths", () => {
	const rows = [
		row({ runId: "11110000", role: "coder", detail: "active 5s (bash)", elapsedText: "5s", task: "first" }),
		row({ runId: "22220000", role: "researcher", detail: "starting", elapsedText: "1m 20s", task: "second" }),
	];
	const lines = renderStatusRows(rows);
	assert.equal(lines.length, 2);
	const taskCol0 = lines[0]!.indexOf("first");
	const taskCol1 = lines[1]!.indexOf("second");
	assert.equal(taskCol0, taskCol1, `tasks must align vertically:\n${lines.join("\n")}`);
});

test("a row without a detail still names its kind", () => {
	const [line] = renderStatusRows([row({ kind: "interrupted", detail: "" })]);
	assert.equal(line, "‖ agent#1a2b  interrupted  2m  investigate the flaky test");
});

test("rows are capped, with a count of what was hidden", () => {
	const rows = Array.from({ length: MAX_WIDGET_ROWS + 3 }, (_value, index) =>
		row({ runId: `000${index}0000`, id: `000${index}0000`, task: `task ${index}` }),
	);
	const lines = renderStatusRows(rows);
	assert.equal(lines.length, MAX_WIDGET_ROWS + 1, "the overflow line is extra, not a replacement");
	assert.match(lines.at(-1) as string, /\+3 more$/);
	assert.match(lines[0] as string, /agent#0000/);
});

test("the cap is configurable and a zero cap still explains itself", () => {
	const rows = [row({ runId: "aaaaaaaa", id: "aaaaaaaa" }), row({ runId: "bbbbbbbb", id: "bbbbbbbb" })];
	assert.equal(renderStatusRows(rows, 1).length, 2);
	assert.deepEqual(renderStatusRows(rows, 0), ["  +2 more"]);
	assert.deepEqual(renderStatusRows([], 3), []);
});

test("the component honours its own row cap, not just the function's", () => {
	const rows = Array.from({ length: 6 }, (_value, index) =>
		row({ runId: `000${index}0000`, id: `000${index}0000`, task: `task ${index}` }),
	);
	const capped = createStatusWidget({ getRows: () => rows, maxRows: 2 })({ requestRender: () => undefined }, theme).render(200);
	assert.equal(capped.length, 3, "two rows plus the overflow line");
	assert.match(capped.at(-1) as string, /\+4 more/);
});

test("tasks expand beyond 60 chars on wide terminals and truncate cleanly with ellipsis at width", () => {
	const long = "x".repeat(95);
	const [unclipped] = renderStatusRows([row({ task: long })], { width: 180 });
	assert.equal(unclipped?.includes("…"), false, "wide terminal must not clip at 60 chars");
	assert.equal(unclipped?.includes(long), true, "full 95-char task appears on wide terminal");

	const [clipped] = renderStatusRows([row({ task: long })], { width: 65 });
	assert.match(clipped ?? "", /…(?:\x1b\[0m)*$/, `narrower width must truncate with ellipsis: ${clipped}`);
	assert.equal(visibleWidth(clipped!) <= 65, true, `must fit within width 65, got ${visibleWidth(clipped!)}`);

	// Whitespace is collapsed so the row stays one line regardless of the task.
	const [collapsed] = renderStatusRows([row({ task: "a\n\n  b\tc" })]);
	assert.equal(collapsed, "⠋ agent#1a2b  active (bash 45s)  2m  a b c");
	assert.deepEqual(renderStatusRows([row({ task: "   " })]), ["⠋ agent#1a2b  active (bash 45s)  2m"]);
});

test("plan header rows and indented child rows render cleanly", () => {
	const rows: StatusRow[] = [
		{
			runId: "child1111",
			id: "plan1234",
			planId: "plan1234-0000-4000-8000-000000000000",
			task: "",
			kind: "active",
			elapsedText: "",
			detail: "",
			planHeader: {
				planId: "plan1234-0000-4000-8000-000000000000",
				done: 2,
				total: 5,
				active: 1,
				queued: 1,
				failed: 1,
			},
		},
		row({
			runId: "child1111",
			id: "child111",
			role: "coder",
			indent: true,
			kind: "active",
			detail: "active 3s (edit)",
			elapsedText: "10s",
			task: "implement feature",
		}),
	];
	const lines = renderStatusRows(rows);
	assert.equal(lines.length, 2);
	assert.equal(lines[0], "Plan #plan  2/5 done · 1 active · 1 queued · 1 failed");
	assert.equal(lines[1], "  ⠋ coder#chil  active 3s (edit)  10s  implement feature");
});

test("the component renders through getRows and truncates to width", () => {
	let rows = [row()];
	const renders: number[] = [];
	const component = createStatusWidget({ getRows: () => rows, onCreate: (tui) => renders.push(tui.marker ?? 0) })(
		{ marker: 1 } as never,
		theme,
	);
	assert.deepEqual(renders, [1], "the TUI is handed over exactly once, at install");

	assert.deepEqual(component.render(200), ["⠋ agent#1a2b  active (bash 45s)  2m  investigate the flaky test"]);
	const wide = component.render(400)[0] as string;
	assert.equal(wide.includes("…"), false, "a wide terminal gets the whole row");

	// Nothing is cached: a later render must reflect later state.
	rows = [row({ kind: "stalled", detail: "stalled 3m" })];
	assert.match(component.render(200)[0] as string, /stalled 3m/);

	const narrow = component.render(12)[0] as string;
	assert.equal(visibleWidth(narrow) <= 12, true, `row must fit the viewport, got ${visibleWidth(narrow)} cells: ${narrow}`);
	component.invalidate();
});

test("a left press then click invokes onRowClick with the row under the pointer", () => {
	const rows = [row({ runId: "aaaa", id: "aaaaaaaa" }), row({ runId: "bbbb", id: "bbbbbbbb" })];
	const picked: string[] = [];
	const component = clickable(rows, (r) => picked.push(r.runId));

	assert.equal(component.handleMouse?.(mouse("press", 1))?.handled, true, "the press over a row is consumed");
	component.handleMouse?.(mouse("release", 1));
	component.handleMouse?.(mouse("click", 1));

	assert.deepEqual(picked, ["bbbb"]);
});

test("a click with no press of ours behind it does not fire", () => {
	const picked: string[] = [];
	const component = clickable([row()], (r) => picked.push(r.runId));

	assert.equal(component.handleMouse?.(mouse("click", 0)), undefined);
	assert.deepEqual(picked, []);
});

test("the overflow line is inert without onOverflowClick and fires onOverflowClick when supplied", () => {
	const rows = Array.from({ length: MAX_WIDGET_ROWS + 2 }, (_value, index) =>
		row({ runId: `r${index}`, id: `0000000${index}` }),
	);
	const picked: string[] = [];
	const inertOverflow = clickable(rows, (r) => picked.push(r.runId));

	const overflowY = MAX_WIDGET_ROWS;
	assert.equal(inertOverflow.handleMouse?.(mouse("press", overflowY)), undefined, "without onOverflowClick, press is not consumed");
	inertOverflow.handleMouse?.(mouse("release", overflowY));
	inertOverflow.handleMouse?.(mouse("click", overflowY));
	assert.deepEqual(picked, []);

	let overflowClicked = 0;
	const activeOverflow = clickable(rows, (r) => picked.push(r.runId), undefined, () => {
		overflowClicked += 1;
	});
	assert.equal(activeOverflow.handleMouse?.(mouse("press", overflowY))?.handled, true, "with onOverflowClick, press is consumed");
	activeOverflow.handleMouse?.(mouse("release", overflowY));
	activeOverflow.handleMouse?.(mouse("click", overflowY));
	assert.equal(overflowClicked, 1);
	assert.deepEqual(picked, []);
});

test("wheel, right, middle, move and drag are ignored", () => {
	const picked: string[] = [];
	const component = clickable([row()], (r) => picked.push(r.runId));

	for (const event of [mouse("wheel", 0), mouse("press", 0, "right"), mouse("click", 0, "middle"), mouse("move", 0), mouse("drag", 0)]) {
		assert.equal(component.handleMouse?.(event), undefined, `${event.type}/${event.button} must not be consumed`);
	}
	assert.deepEqual(picked, []);
});

test("an unhandled press clears a row captured by an earlier handled press", () => {
	const rows = [row({ runId: "aaaa", id: "aaaaaaaa" }), ...Array.from({ length: MAX_WIDGET_ROWS }, () => row())];
	const picked: string[] = [];
	const component = clickable(rows, (r) => picked.push(r.runId));

	component.handleMouse?.(mouse("press", 0));
	component.handleMouse?.(mouse("release", 0));
	component.handleMouse?.(mouse("press", MAX_WIDGET_ROWS));
	component.handleMouse?.(mouse("release", MAX_WIDGET_ROWS));
	component.handleMouse?.(mouse("click", MAX_WIDGET_ROWS));

	assert.deepEqual(picked, []);
});

test("without onRowClick or onOverflowClick the component renders identically and has no mouse handler", () => {
	const rows = [row(), row({ runId: "bbbbbbbb", id: "bbbbbbbb" })];
	const plain = createStatusWidget({ getRows: () => rows, maxRows: 2 })({ requestRender: () => undefined } as never, theme);
	const wired = createStatusWidget({ getRows: () => rows, maxRows: 2, onRowClick: () => undefined })(
		{ requestRender: () => undefined } as never,
		theme,
	);

	assert.equal(plain.handleMouse, undefined, "the default widget must stay input-inert");
	assert.equal(typeof wired.handleMouse, "function");
	assert.deepEqual(plain.render(200), wired.render(200), "wrapping in MouseRegion must not change a single byte");
});

test("a click whose y does not match the press does not fire (the strip moved)", () => {
	const rows = [row({ runId: "aaaa", id: "aaaaaaaa" }), row({ runId: "bbbb", id: "bbbbbbbb" })];
	const picked: string[] = [];
	const component = clickable(rows, (r) => picked.push(r.runId));

	component.handleMouse?.(mouse("press", 0));
	component.handleMouse?.(mouse("release", 0));
	component.handleMouse?.(mouse("click", 1));

	assert.deepEqual(picked, [], "the press y is part of the gesture identity, not just 'a click happened'");
});

test("a drag fires nothing", () => {
	const picked: string[] = [];
	const component = clickable([row()], (r) => picked.push(r.runId));

	component.handleMouse?.(mouse("press", 0));
	assert.equal(component.handleMouse?.(mouse("drag", 0)), undefined);
	assert.deepEqual(picked, []);
});

test("an empty strip has nothing to press", () => {
	const picked: string[] = [];
	const component = clickable([], (r) => picked.push(r.runId));

	assert.equal(component.handleMouse?.(mouse("press", 0)), undefined);
	component.handleMouse?.(mouse("click", 0));
	assert.deepEqual(picked, []);
});

test("a cap of zero leaves no clickable row", () => {
	const rows = [row({ runId: "aaaa", id: "aaaaaaaa" }), row({ runId: "bbbb", id: "bbbbbbbb" })];
	const picked: string[] = [];
	const component = clickable(rows, (r) => picked.push(r.runId), 0);

	assert.deepEqual(component.render(200), ["  +2 more"]);
	assert.equal(component.handleMouse?.(mouse("press", 0)), undefined);
	component.handleMouse?.(mouse("click", 0));
	assert.deepEqual(picked, []);
});

test("a fractional cap cannot make the overflow line clickable without onOverflowClick", () => {
	const rows = [row({ runId: "aaaa", id: "aaaaaaaa" }), row({ runId: "bbbb" }), row({ runId: "cccc" })];
	const picked: string[] = [];
	const component = clickable(rows, (r) => picked.push(r.runId), 1.9);

	const lines = component.render(200);
	assert.equal(lines.length, 2, "one visible row plus the overflow line");
	assert.match(lines[1] as string, /\+2 more/);

	assert.equal(component.handleMouse?.(mouse("press", 1)), undefined);
	component.handleMouse?.(mouse("release", 1));
	component.handleMouse?.(mouse("click", 1));
	assert.deepEqual(picked, []);
});

test("plan header displays cancelled count when cancelled > 0", () => {
	const [line] = renderStatusRows([
		row({
			runId: "",
			id: "abcd1234",
			task: "",
			kind: "cancelled",
			elapsedText: "",
			detail: "",
			planId: "abcd1234-0000",
			planHeader: {
				planId: "abcd1234-0000",
				done: 1,
				total: 3,
				active: 0,
				queued: 0,
				failed: 0,
				cancelled: 2,
			},
		}),
	]);
	assert.equal(line, "Plan #abcd  1/3 done · 2 cancelled");
});

test("renderStatusRows sanitizes ANSI and control characters in task previews", () => {
	const [line] = renderStatusRows([
		row({ task: "fix\x1b]0;evil\x07 \x1b[>4;2m\x1b[2Jbug\r\x08now" }),
	]);
	assert.equal(line?.includes("\x1b]"), false);
	assert.equal(line?.includes("\x1b[>4;2m"), false);
	assert.equal(line?.includes("\x1b[2J"), false);
	assert.equal(line?.includes("\r"), false);
	assert.equal(line?.includes("\x08"), false);
	assert.match(line!, /fix bugnow/);
});

test("renderStatusRows truncates SGR-styled task previews without malformed CSI or leaking SGR", () => {
	const task = "abc\x1b[38;2;255;0;0mdefghijklmnop\x1b[0m";
	const width = 46;
	const [line] = renderStatusRows([row({ task })], { width });
	assert.ok(line !== undefined);
	assert.ok(visibleWidth(line) <= width, `expected visibleWidth <= ${width}, got ${visibleWidth(line)}`);
	assert.ok(line.includes("…"), "expected ellipsis truncation");
	// Every ESC sequence in the rendered line must be a complete SGR sequence (\x1b[...m).
	const escMatches = line.match(/\x1b[^\x1b]*/g) ?? [];
	for (const seq of escMatches) {
		assert.match(seq, /^\x1b\[[0-9;:]*m/, `malformed or non-SGR escape sequence: ${JSON.stringify(seq)}`);
	}
	// If the red SGR sequence was opened before truncation, a reset must close it.
	if (line.includes("\x1b[38;2;255;0;0m")) {
		assert.ok(line.includes("\x1b[0m"), "open SGR must be closed before truncation ends");
	}
});
