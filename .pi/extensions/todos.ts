// Vendored from https://github.com/mitsuhiko/agent-stuff (extensions/todos.ts)
// Upstream commit a3f8ab1 (chore(pi): migrate to earendil packages).
//
// Local patches on top of upstream:
//   (1) A successful todo mutation publishes the typed
//       `orchestrator:todo-changed` event (`.pi/extensions/orchestrator/events.ts`).
//       Both the `todo` tool and the `/todos` manager publish; list/get actions
//       do not, because they change nothing. The directory stays the source of
//       truth — a subscriber that misses an event can still read it.
//   (2) A lock file records a random owner token. The complete lock JSON is
//       written and closed in a private unique sibling opened with `wx`, then
//       published atomically without clobbering via hard link to the `.lock`
//       name. A SIGKILL before the link leaves only a harmless orphan temp;
//       the `.lock` is either absent or complete. The releaser, session_shutdown,
//       and process exit unlink only when that token is still present. A live
//       pid cannot be stolen. A dead pid can be reclaimed immediately, including
//       non-interactive, only if the token is unchanged immediately before unlink;
//       stale reclamation, lock creation and owner release are serialized across
//       processes by a per-lock OS guard keyed by the bigint device/inode of the
//       lock's parent directory plus the normalized lock filename; a stat failure
//       fails closed with no lexical fallback. On Linux that process-owned socket
//       guard is paired with a stable hidden per-todo guard file locked by
//       `/usr/bin/flock -n` on an inherited descriptor, so cooperating writers
//       sharing the directory across network namespaces still exclude each other.
//       The guard file is never unlinked and is ignored by the todo list; missing
//       or failing coordination fails closed before changing the lock or todo.
//       The owner keeps its guard from before creation until after release, and
//       the kernel releases it when its holder dies. Locks without a token are not
//       given one; they are reclaimed only when the pid is dead or the existing
//       interactive stale confirm applies.
//   (3) writeTodoFile replaces the live markdown file atomically: it writes a
//       sibling temporary whose name does not end in .md, fsyncs that file,
//       renames it over the live file, then fsyncs the directory. A crash before
//       the rename leaves the previous bytes. On POSIX an existing regular
//       todo's mode is preserved: the stage starts at 0600 intersected with the
//       original rwx bits and receives those original bits before its final
//       sync and rename. The todo-changed event is published only after the rename.
//
// Provides the `todo` tool (list, list-all, get, create, update, append,
// delete, claim, release) and the `/todos` interactive manager. Todos are
// stored as markdown files under <cwd>/.pi/todos, which is /workspace/.pi/todos
// in this setup; set PI_TODO_PATH to override. The todo directory is local
// working state and is gitignored.

/**
 * This extension stores todo items as files under <todo-dir> (defaults to .pi/todos,
 * or the path in PI_TODO_PATH).  Each todo is a standalone markdown file named
 * <id>.md and an optional <id>.lock file is used while a session is editing it.
 *
 * File format in .pi/todos:
 * - The file starts with a JSON object (not YAML) containing the front matter:
 *   { id, title, tags, status, created_at, assigned_to_session }
 * - After the JSON block comes optional markdown body text separated by a blank line.
 * - Example:
 *   {
 *     "id": "deadbeef",
 *     "title": "Add tests",
 *     "tags": ["qa"],
 *     "status": "open",
 *     "created_at": "2026-01-25T17:00:00.000Z",
 *     "assigned_to_session": "session.json"
 *   }
 *
 *   Notes about the work go here.
 *
 * Todo storage settings are kept in <todo-dir>/settings.json.
 * Defaults:
 * {
 *   "gc": true,   // delete closed todos older than gcDays on startup
 *   "gcDays": 7   // age threshold for GC (days since created_at)
 * }
 *
 * Use `/todos` to bring up the visual todo manager or just let the LLM use them
 * naturally.
 */
import { DynamicBorder, copyToClipboard, getMarkdownTheme, keyHint, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { hasAdaptiveToolDiscovery, isAdaptiveContextOptIn } from "./orchestrator/events.ts";
import path from "node:path";
import net from "node:net";
import fs from "node:fs/promises";
import {
	close as closeFd,
	closeSync as closeFdSync,
	constants as fsConstants,
	existsSync,
	fstat as fstatFd,
	open as openFd,
	readFileSync,
	unlinkSync,
	type Stats,
} from "node:fs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { ORCHESTRATION_EVENTS, publishOrchestrationEvent } from "./orchestrator/events.ts";
import {
	Container,
	type Focusable,
	Input,
	Key,
	Markdown,
	SelectList,
	Spacer,
	type SelectItem,
	Text,
	type TUI,
	fuzzyMatch,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

const TODO_DIR_NAME = ".pi/todos";
const TODO_PATH_ENV = "PI_TODO_PATH";
const TODO_SETTINGS_NAME = "settings.json";
const TODO_ID_PREFIX = "TODO-";
const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
const DEFAULT_TODO_SETTINGS = {
	gc: true,
	gcDays: 7,
};
const LOCK_TTL_MS = 30 * 60 * 1000;
const LINUX_FLOCK_PATH = "/usr/bin/flock";
const LINUX_FLOCK_BUSY_CODE = 75;
const LINUX_FLOCK_TIMEOUT_MS = 10_000;

interface TodoFrontMatter {
	id: string;
	title: string;
	tags: string[];
	status: string;
	created_at: string;
	assigned_to_session?: string;
}

interface TodoRecord extends TodoFrontMatter {
	body: string;
}

interface LockInfo {
	id: string;
	pid: number;
	session?: string | null;
	created_at: string;
	/** Absent on locks written before the owner-token patch. Never invented. */
	token?: string;
}

interface TodoSettings {
	gc: boolean;
	gcDays: number;
}

type KeybindingMatcher = {
	matches: (keyData: string, keybindingId: string) => boolean;
};

const TodoParams = Type.Object({
	action: StringEnum([
		"list",
		"list-all",
		"get",
		"create",
		"update",
		"append",
		"delete",
		"claim",
		"release",
	] as const),
	id: Type.Optional(
		Type.String({ description: "Todo id (TODO-<hex> or raw hex filename)" }),
	),
	title: Type.Optional(Type.String({ description: "Short summary shown in lists" })),
	status: Type.Optional(Type.String({ description: "Todo status" })),
	tags: Type.Optional(Type.Array(Type.String({ description: "Todo tag" }))),
	body: Type.Optional(
		Type.String({ description: "Long-form details (markdown). Update replaces; append adds." }),
	),
	force: Type.Optional(Type.Boolean({ description: "Override another session's assignment" })),
});

type TodoAction =
	| "list"
	| "list-all"
	| "get"
	| "create"
	| "update"
	| "append"
	| "delete"
	| "claim"
	| "release";

/** The actions that operate on a single todo; `list`/`list-all` return a list. */
type TodoSingleAction = Exclude<TodoAction, "list" | "list-all">;

type TodoOverlayAction = "back" | "work";

type TodoMenuAction =
	| "work"
	| "refine"
	| "close"
	| "reopen"
	| "release"
	| "delete"
	| "copyPath"
	| "copyText"
	| "view";

type TodoToolDetails =
	| { action: "list" | "list-all"; todos: TodoFrontMatter[]; currentSessionId?: string; error?: string }
	| {
			action: TodoSingleAction;
			todo?: TodoRecord;
			error?: string;
		};

/** Success-verb labels for the tool result renderer; read-only actions have none. */
const TODO_ACTION_LABELS: Partial<Record<TodoToolDetails["action"], string>> = {
	create: "Created",
	update: "Updated",
	append: "Appended to",
	delete: "Deleted",
	claim: "Claimed",
	release: "Released",
};

function formatTodoId(id: string): string {
	return `${TODO_ID_PREFIX}${id}`;
}

function normalizeTodoId(id: string): string {
	let trimmed = id.trim();
	if (trimmed.startsWith("#")) {
		trimmed = trimmed.slice(1);
	}
	if (trimmed.toUpperCase().startsWith(TODO_ID_PREFIX)) {
		trimmed = trimmed.slice(TODO_ID_PREFIX.length);
	}
	return trimmed;
}

function validateTodoId(id: string): { id: string } | { error: string } {
	const normalized = normalizeTodoId(id);
	if (!normalized || !TODO_ID_PATTERN.test(normalized)) {
		return { error: "Invalid todo id. Expected TODO-<hex>." };
	}
	return { id: normalized.toLowerCase() };
}

function displayTodoId(id: string): string {
	return formatTodoId(normalizeTodoId(id));
}

function isTodoClosed(status: string): boolean {
	return ["closed", "done"].includes(status.toLowerCase());
}

function clearAssignmentIfClosed(todo: TodoFrontMatter): void {
	if (isTodoClosed(getTodoStatus(todo))) {
		todo.assigned_to_session = undefined;
	}
}

function sortTodos(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos].sort((a, b) => {
		const aClosed = isTodoClosed(a.status);
		const bClosed = isTodoClosed(b.status);
		if (aClosed !== bClosed) return aClosed ? 1 : -1;
		const aAssigned = !aClosed && Boolean(a.assigned_to_session);
		const bAssigned = !bClosed && Boolean(b.assigned_to_session);
		if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
		return (a.created_at || "").localeCompare(b.created_at || "");
	});
}

function buildTodoSearchText(todo: TodoFrontMatter): string {
	const tags = todo.tags.join(" ");
	const assignment = todo.assigned_to_session ? `assigned:${todo.assigned_to_session}` : "";
	return `${formatTodoId(todo.id)} ${todo.id} ${todo.title} ${tags} ${todo.status} ${assignment}`.trim();
}

function filterTodos(todos: TodoFrontMatter[], query: string): TodoFrontMatter[] {
	const trimmed = query.trim();
	if (!trimmed) return todos;

	const tokens = trimmed
		.split(/\s+/)
		.map((token) => token.trim())
		.filter(Boolean);

	if (tokens.length === 0) return todos;

	const matches: Array<{ todo: TodoFrontMatter; score: number }> = [];
	for (const todo of todos) {
		const text = buildTodoSearchText(todo);
		let totalScore = 0;
		let matched = true;
		for (const token of tokens) {
			const result = fuzzyMatch(token, text);
			if (!result.matches) {
				matched = false;
				break;
			}
			totalScore += result.score;
		}
		if (matched) {
			matches.push({ todo, score: totalScore });
		}
	}

	return matches
		.sort((a, b) => {
			const aClosed = isTodoClosed(a.todo.status);
			const bClosed = isTodoClosed(b.todo.status);
			if (aClosed !== bClosed) return aClosed ? 1 : -1;
			const aAssigned = !aClosed && Boolean(a.todo.assigned_to_session);
			const bAssigned = !bClosed && Boolean(b.todo.assigned_to_session);
			if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
			return a.score - b.score;
		})
		.map((match) => match.todo);
}

class TodoSelectorComponent extends Container implements Focusable {
	private searchInput: Input;
	private listContainer: Container;
	private allTodos: TodoFrontMatter[];
	private filteredTodos: TodoFrontMatter[];
	private selectedIndex = 0;
	private onSelectCallback: (todo: TodoFrontMatter) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private theme: Theme;
	private keybindings: KeybindingMatcher;
	private headerText: Text;
	private hintText: Text;
	private currentSessionId?: string;
	private onQuickAction?: (todo: TodoFrontMatter, action: "work" | "refine") => void;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingMatcher,
		todos: TodoFrontMatter[],
		onSelect: (todo: TodoFrontMatter) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		currentSessionId?: string,
		onQuickAction?: (todo: TodoFrontMatter, action: "work" | "refine") => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.currentSessionId = currentSessionId;
		this.onQuickAction = onQuickAction;
		this.allTodos = todos;
		this.filteredTodos = todos;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));

		this.headerText = new Text("", 1, 0);
		this.addChild(this.headerText);
		this.addChild(new Spacer(1));

		this.searchInput = new Input();
		if (initialSearchInput) {
			this.searchInput.setValue(initialSearchInput);
		}
		this.searchInput.onSubmit = () => {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		};
		this.addChild(this.searchInput);

		this.addChild(new Spacer(1));
		this.listContainer = new Container();
		this.addChild(this.listContainer);

		this.addChild(new Spacer(1));
		this.hintText = new Text("", 1, 0);
		this.addChild(this.hintText);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		this.updateHeader();
		this.updateHints();
		this.applyFilter(this.searchInput.getValue());
	}

	setTodos(todos: TodoFrontMatter[]): void {
		this.allTodos = todos;
		this.updateHeader();
		this.applyFilter(this.searchInput.getValue());
		this.tui.requestRender();
	}

	getSearchValue(): string {
		return this.searchInput.getValue();
	}

	private updateHeader(): void {
		const openCount = this.allTodos.filter((todo) => !isTodoClosed(todo.status)).length;
		const closedCount = this.allTodos.length - openCount;
		const title = `Todos (${openCount} open, ${closedCount} closed)`;
		this.headerText.setText(this.theme.fg("accent", this.theme.bold(title)));
	}

	private updateHints(): void {
		this.hintText.setText(
			this.theme.fg(
				"dim",
				"Type to search • ↑↓ select • Enter actions • Ctrl+Shift+W work • Ctrl+Shift+R refine • Esc close",
			),
		);
	}

	private applyFilter(query: string): void {
		this.filteredTodos = filterTodos(this.allTodos, query);
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredTodos.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		if (this.filteredTodos.length === 0) {
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching todos"), 0, 0));
			return;
		}

		const maxVisible = 10;
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.filteredTodos.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, this.filteredTodos.length);

		for (let i = startIndex; i < endIndex; i += 1) {
			const todo = this.filteredTodos[i];
			if (!todo) continue;
			const isSelected = i === this.selectedIndex;
			const closed = isTodoClosed(todo.status);
			const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			const titleColor = isSelected ? "accent" : closed ? "dim" : "text";
			const statusColor = closed ? "dim" : "success";
			const tagText = todo.tags.length ? ` [${todo.tags.join(", ")}]` : "";
			const assignmentText = renderAssignmentSuffix(this.theme, todo, this.currentSessionId);
			const line =
				prefix +
				this.theme.fg("accent", formatTodoId(todo.id)) +
				" " +
				this.theme.fg(titleColor, todo.title || "(untitled)") +
				this.theme.fg("muted", tagText) +
				assignmentText +
				" " +
				this.theme.fg(statusColor, `(${todo.status || "open"})`);
			this.listContainer.addChild(new Text(line, 0, 0));
		}

		if (startIndex > 0 || endIndex < this.filteredTodos.length) {
			const scrollInfo = this.theme.fg(
				"dim",
				`  (${this.selectedIndex + 1}/${this.filteredTodos.length})`,
			);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.filteredTodos.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredTodos.length - 1 : this.selectedIndex - 1;
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			if (this.filteredTodos.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredTodos.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
			return;
		}
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
			return;
		}
		if (matchesKey(keyData, Key.ctrlShift("r"))) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected && this.onQuickAction) this.onQuickAction(selected, "refine");
			return;
		}
		if (matchesKey(keyData, Key.ctrlShift("w"))) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected && this.onQuickAction) this.onQuickAction(selected, "work");
			return;
		}
		this.searchInput.handleInput(keyData);
		this.applyFilter(this.searchInput.getValue());
	}

	override invalidate(): void {
		super.invalidate();
		this.updateHeader();
		this.updateHints();
		this.updateList();
	}
}

class TodoActionMenuComponent extends Container {
	private selectList: SelectList;
	private onSelectCallback: (action: TodoMenuAction) => void;
	private onCancelCallback: () => void;

	constructor(
		theme: Theme,
		todo: TodoRecord,
		onSelect: (action: TodoMenuAction) => void,
		onCancel: () => void,
	) {
		super();
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		const closed = isTodoClosed(todo.status);
		const title = todo.title || "(untitled)";
		const options: SelectItem[] = [
			{ value: "view", label: "view", description: "View todo" },
			{ value: "work", label: "work", description: "Work on todo" },
			{ value: "refine", label: "refine", description: "Refine task" },
			...(closed
				? [{ value: "reopen", label: "reopen", description: "Reopen todo" }]
				: [{ value: "close", label: "close", description: "Close todo" }]),
			...(todo.assigned_to_session
				? [{ value: "release", label: "release", description: "Release assignment" }]
				: []),
			{ value: "copyPath", label: "copy path", description: "Copy absolute path to clipboard" },
			{ value: "copyText", label: "copy text", description: "Copy title and body to clipboard" },
			{ value: "delete", label: "delete", description: "Delete todo" },
		];

		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(
			new Text(
				theme.fg(
					"accent",
					theme.bold(`Actions for ${formatTodoId(todo.id)} "${title}"`),
				),
			),
		);

		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});

		this.selectList.onSelect = (item) => this.onSelectCallback(item.value as TodoMenuAction);
		this.selectList.onCancel = () => this.onCancelCallback();

		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg("dim", "Enter to confirm • Esc back")));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void {
		this.selectList.handleInput(keyData);
	}

	override invalidate(): void {
		super.invalidate();
	}
}

class TodoDeleteConfirmComponent extends Container {
	private selectList: SelectList;
	private onConfirm: (confirmed: boolean) => void;

	constructor(theme: Theme, message: string, onConfirm: (confirmed: boolean) => void) {
		super();
		this.onConfirm = onConfirm;

		const options: SelectItem[] = [
			{ value: "yes", label: "Yes" },
			{ value: "no", label: "No" },
		];

		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Text(theme.fg("accent", message)));

		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});

		this.selectList.onSelect = (item) => this.onConfirm(item.value === "yes");
		this.selectList.onCancel = () => this.onConfirm(false);

		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg("dim", "Enter to confirm • Esc back")));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void {
		this.selectList.handleInput(keyData);
	}

	override invalidate(): void {
		super.invalidate();
	}
}

class TodoDetailOverlayComponent {
	private todo: TodoRecord;
	private theme: Theme;
	private tui: TUI;
	private markdown: Markdown;
	private scrollOffset = 0;
	private viewHeight = 0;
	private totalLines = 0;
	private onAction: (action: TodoOverlayAction) => void;
	private keybindings: KeybindingMatcher;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingMatcher,
		todo: TodoRecord,
		onAction: (action: TodoOverlayAction) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.todo = todo;
		this.onAction = onAction;
		this.markdown = new Markdown(this.getMarkdownText(), 1, 0, getMarkdownTheme());
	}

	private getMarkdownText(): string {
		const body = this.todo.body?.trim();
		return body ? body : "_No details yet._";
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onAction("back");
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			this.onAction("work");
			return;
		}
		if (kb.matches(keyData, "tui.select.up")) {
			this.scrollBy(-1);
			return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			this.scrollBy(1);
			return;
		}
		if (kb.matches(keyData, "tui.select.pageUp") || matchesKey(keyData, Key.left)) {
			this.scrollBy(-this.viewHeight || -1);
			return;
		}
		if (kb.matches(keyData, "tui.select.pageDown") || matchesKey(keyData, Key.right)) {
			this.scrollBy(this.viewHeight || 1);
			return;
		}
	}

	render(width: number): string[] {
		const maxHeight = this.getMaxHeight();
		const headerLines = 3;
		const footerLines = 3;
		const borderLines = 2;
		const innerWidth = Math.max(10, width - 2);
		const contentHeight = Math.max(1, maxHeight - headerLines - footerLines - borderLines);

		const markdownLines = this.markdown.render(innerWidth);
		this.totalLines = markdownLines.length;
		this.viewHeight = contentHeight;
		const maxScroll = Math.max(0, this.totalLines - contentHeight);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));

		const visibleLines = markdownLines.slice(this.scrollOffset, this.scrollOffset + contentHeight);
		const lines: string[] = [];

		lines.push(this.buildTitleLine(innerWidth));
		lines.push(this.buildMetaLine(innerWidth));
		lines.push("");

		for (const line of visibleLines) {
			lines.push(truncateToWidth(line, innerWidth));
		}
		while (lines.length < headerLines + contentHeight) {
			lines.push("");
		}

		lines.push("");
		lines.push(this.buildActionLine(innerWidth));

		const borderColor = (text: string) => this.theme.fg("borderMuted", text);
		const top = borderColor(`┌${"─".repeat(innerWidth)}┐`);
		const bottom = borderColor(`└${"─".repeat(innerWidth)}┘`);
		const framedLines = lines.map((line) => {
			const truncated = truncateToWidth(line, innerWidth);
			const padding = Math.max(0, innerWidth - visibleWidth(truncated));
			return borderColor("│") + truncated + " ".repeat(padding) + borderColor("│");
		});

		return [top, ...framedLines, bottom].map((line) => truncateToWidth(line, width));
	}

	invalidate(): void {
		this.markdown = new Markdown(this.getMarkdownText(), 1, 0, getMarkdownTheme());
	}

	private getMaxHeight(): number {
		const rows = this.tui.terminal.rows || 24;
		return Math.max(10, Math.floor(rows * 0.8));
	}

	private buildTitleLine(width: number): string {
		const titleText = this.todo.title
			? ` ${this.todo.title} `
			: ` Todo ${formatTodoId(this.todo.id)} `;
		const titleWidth = visibleWidth(titleText);
		if (titleWidth >= width) {
			return truncateToWidth(this.theme.fg("accent", titleText.trim()), width);
		}
		const leftWidth = Math.max(0, Math.floor((width - titleWidth) / 2));
		const rightWidth = Math.max(0, width - titleWidth - leftWidth);
		return (
			this.theme.fg("borderMuted", "─".repeat(leftWidth)) +
			this.theme.fg("accent", titleText) +
			this.theme.fg("borderMuted", "─".repeat(rightWidth))
		);
	}

	private buildMetaLine(width: number): string {
		const status = this.todo.status || "open";
		const statusColor = isTodoClosed(status) ? "dim" : "success";
		const tagText = this.todo.tags.length ? this.todo.tags.join(", ") : "no tags";
		const line =
			this.theme.fg("accent", formatTodoId(this.todo.id)) +
			this.theme.fg("muted", " • ") +
			this.theme.fg(statusColor, status) +
			this.theme.fg("muted", " • ") +
			this.theme.fg("muted", tagText);
		return truncateToWidth(line, width);
	}

	private buildActionLine(width: number): string {
		const work = this.theme.fg("accent", "enter") + this.theme.fg("muted", " work on todo");
		const back = this.theme.fg("dim", "esc back");
		const nav = this.theme.fg("dim", "↑/↓: move. ←/→: page.");
		const pieces = [work, back, nav];

		let line = pieces.join(this.theme.fg("muted", " • "));
		if (this.totalLines > this.viewHeight) {
			const start = Math.min(this.totalLines, this.scrollOffset + 1);
			const end = Math.min(this.totalLines, this.scrollOffset + this.viewHeight);
			const scrollInfo = this.theme.fg("dim", ` ${start}-${end}/${this.totalLines}`);
			line += scrollInfo;
		}

		return truncateToWidth(line, width);
	}

	private scrollBy(delta: number): void {
		const maxScroll = Math.max(0, this.totalLines - this.viewHeight);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, maxScroll));
	}
}

function getTodosDir(cwd: string): string {
	const overridePath = process.env[TODO_PATH_ENV];
	if (overridePath && overridePath.trim()) {
		return path.resolve(cwd, overridePath.trim());
	}
	return path.resolve(cwd, TODO_DIR_NAME);
}

function getTodosDirLabel(cwd: string): string {
	const overridePath = process.env[TODO_PATH_ENV];
	if (overridePath && overridePath.trim()) {
		return path.resolve(cwd, overridePath.trim());
	}
	return TODO_DIR_NAME;
}

function getTodoSettingsPath(todosDir: string): string {
	return path.join(todosDir, TODO_SETTINGS_NAME);
}

function normalizeTodoSettings(raw: Partial<TodoSettings>): TodoSettings {
	const gc = raw.gc ?? DEFAULT_TODO_SETTINGS.gc;
	const gcDays = Number.isFinite(raw.gcDays) ? raw.gcDays : DEFAULT_TODO_SETTINGS.gcDays;
	return {
		gc: Boolean(gc),
		gcDays: Math.max(0, Math.floor(gcDays)),
	};
}

async function readTodoSettings(todosDir: string): Promise<TodoSettings> {
	const settingsPath = getTodoSettingsPath(todosDir);
	let data: Partial<TodoSettings> = {};

	try {
		const raw = await fs.readFile(settingsPath, "utf8");
		data = JSON.parse(raw) as Partial<TodoSettings>;
	} catch {
		data = {};
	}

	return normalizeTodoSettings(data);
}

async function garbageCollectTodos(
	todosDir: string,
	settings: TodoSettings,
	ctx: ExtensionContext,
): Promise<void> {
	if (!settings.gc) return;

	let entries: string[] = [];
	try {
		entries = await fs.readdir(todosDir);
	} catch {
		return;
	}

	const cutoff = Date.now() - settings.gcDays * 24 * 60 * 60 * 1000;
	const candidates: Array<{ id: string; filePath: string }> = [];
	for (const entry of entries) {
		if (!entry.endsWith(".md")) continue;
		const id = entry.slice(0, -3);
		const filePath = path.join(todosDir, entry);
		try {
			const content = await fs.readFile(filePath, "utf8");
			const parsed = readTodoContent(content, id);
			if (!parsed || !isTodoClosed(parsed.status)) continue;
			const createdAt = Date.parse(parsed.created_at);
			if (!Number.isFinite(createdAt) || createdAt >= cutoff) continue;
			candidates.push({ id, filePath });
		} catch {
			// Ignore unreadable todos; GC must not disrupt startup.
		}
	}

	const lockCtx = { ...ctx, hasUI: false } as ExtensionContext;
	for (const candidate of candidates) {
		try {
			if (beforeGcCandidateLock) await beforeGcCandidateLock(candidate);
			await withTodoLock(todosDir, candidate.id, lockCtx, async () => {
				const content = await fs.readFile(candidate.filePath, "utf8");
				const parsed = readTodoContent(content, candidate.id);
				if (!parsed || !isTodoClosed(parsed.status)) return;
				const createdAt = Date.parse(parsed.created_at);
				if (!Number.isFinite(createdAt) || createdAt >= cutoff) return;
				await fs.unlink(candidate.filePath).catch(() => undefined);
			});
		} catch {
			// Busy, unverifiable or disappeared candidates are skipped.
		}
	}
}

function getTodoPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.md`);
}

function getLockPath(todosDir: string, id: string): string {
	return path.join(todosDir, `${id}.lock`);
}

function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = 0; i < content.length; i += 1) {
		const char = content[i];

		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === "\"") {
				inString = false;
			}
			continue;
		}

		if (char === "\"") {
			inString = true;
			continue;
		}

		if (char === "{") {
			depth += 1;
			continue;
		}

		if (char === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}

	return -1;
}

/**
 * A file that does not start with `{` is a hand-edited body: open and untitled.
 * A leading `{` that is not a complete JSON object is a torn write, not a todo.
 */
function readTodoContent(content: string, idFallback: string): TodoRecord | null {
	if (!content.startsWith("{")) {
		return {
			id: idFallback,
			title: "",
			tags: [],
			status: "open",
			created_at: "",
			assigned_to_session: undefined,
			body: content,
		};
	}

	const endIndex = findJsonObjectEnd(content);
	if (endIndex === -1) return null;
	const frontMatter = content.slice(0, endIndex + 1);
	let parsed: unknown;
	try {
		parsed = JSON.parse(frontMatter);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const data = parsed as Partial<TodoFrontMatter>;
	return {
		id: idFallback,
		title: typeof data.title === "string" ? data.title : "",
		tags: Array.isArray(data.tags) ? data.tags.filter((tag): tag is string => typeof tag === "string") : [],
		status: typeof data.status === "string" && data.status ? data.status : "open",
		created_at: typeof data.created_at === "string" ? data.created_at : "",
		assigned_to_session:
			typeof data.assigned_to_session === "string" && data.assigned_to_session.trim()
				? data.assigned_to_session
				: undefined,
		body: content.slice(endIndex + 1).replace(/^\r?\n+/, ""),
	};
}

function serializeTodo(todo: TodoRecord): string {
	const frontMatter = JSON.stringify(
		{
			id: todo.id,
			title: todo.title,
			tags: todo.tags ?? [],
			status: todo.status,
			created_at: todo.created_at,
			assigned_to_session: todo.assigned_to_session || undefined,
		},
		null,
		2,
	);

	const body = todo.body ?? "";
	const trimmedBody = body.replace(/^\n+/, "").replace(/\s+$/, "");
	if (!trimmedBody) return `${frontMatter}\n`;
	return `${frontMatter}\n\n${trimmedBody}\n`;
}

async function ensureTodosDir(todosDir: string) {
	await fs.mkdir(todosDir, { recursive: true });
}

async function readTodoFile(filePath: string, idFallback: string): Promise<TodoRecord | null> {
	const content = await fs.readFile(filePath, "utf8");
	return readTodoContent(content, idFallback);
}

/** Test seam: runs after the temp file is fsynced and before it is renamed. */
let beforeTodoRename: ((tempPath: string, filePath: string) => void | Promise<void>) | undefined;

/** Test seam: runs after a replacement target was read and before its mode is looked up. */
let beforeReplacementModeLookup: ((filePath: string) => void | Promise<void>) | undefined;

/** Test seam: runs after GC candidate discovery and before a candidate is locked. */
let beforeGcCandidateLock:
	| ((candidate: { id: string; filePath: string }) => void | Promise<void>)
	| undefined;

async function fsyncDirectory(dir: string): Promise<void> {
	const handle = await fs.open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Mode to preserve when replacing an existing regular todo. Missing or
 * non-regular targets throw on every platform so replacement fails closed
 * instead of falling back to the new-file path. Windows still validates the
 * target; its preserved mode remains undefined.
 */
async function readExistingReplacementMode(filePath: string): Promise<number | undefined> {
	let stats: Stats;
	try {
		stats = await fs.stat(filePath);
	} catch (error: any) {
		if (error?.code === "ENOENT") {
			throw new Error(`Todo replacement target is missing: ${filePath}`);
		}
		throw error;
	}
	if (!stats.isFile()) {
		throw new Error(`Todo replacement target is not a regular file: ${filePath}`);
	}
	if (process.platform === "win32") return undefined;
	return stats.mode & 0o777;
}

type TodoWriteIntent = "create" | "replace";

async function writeTodoFile(filePath: string, todo: TodoRecord, intent: TodoWriteIntent) {
	const dir = path.dirname(filePath);
	// Sibling of the live file. The suffix must not be `.md` or `list` would show it.
	const tempPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
	if (intent === "replace" && beforeReplacementModeLookup) {
		await beforeReplacementModeLookup(filePath);
	}
	const existingMode = intent === "replace" ? await readExistingReplacementMode(filePath) : undefined;
	// Existing todos start no broader than the original mode before any content
	// is written; the exact original mode is restored on the stage before its
	// final sync and rename. New todos keep the normal umask-based mode.
	const stageMode = existingMode === undefined ? undefined : existingMode & 0o600;
	const handle =
		stageMode === undefined ? await fs.open(tempPath, "wx") : await fs.open(tempPath, "wx", stageMode);
	try {
		await handle.writeFile(serializeTodo(todo), "utf8");
		if (existingMode !== undefined) await fs.chmod(tempPath, existingMode);
		await handle.sync();
		await handle.close();
	} catch (error) {
		await handle.close().catch(() => undefined);
		await fs.unlink(tempPath).catch(() => undefined);
		throw error;
	}
	if (beforeTodoRename) await beforeTodoRename(tempPath, filePath);
	try {
		await fs.rename(tempPath, filePath);
	} catch (error) {
		await fs.unlink(tempPath).catch(() => undefined);
		throw error;
	}
	await fsyncDirectory(dir);
}

async function generateTodoId(todosDir: string): Promise<string> {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = crypto.randomBytes(4).toString("hex");
		const todoPath = getTodoPath(todosDir, id);
		if (!existsSync(todoPath)) return id;
	}
	throw new Error("Failed to generate unique todo id");
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
	try {
		const raw = await fs.readFile(lockPath, "utf8");
		return JSON.parse(raw) as LockInfo;
	} catch {
		return null;
	}
}

/** The failure arm shared by `acquireLock`, `withTodoLock` and the todo mutators. */
interface ErrorResult {
	error: string;
}

/**
 * Narrow a result to its `{ error }` failure arm. The success arm is an
 * arbitrary `T`, so there is no discriminant field to key off. This is the one
 * place the test is written for a lock or mutator result; `validateTodoId`
 * results are a separate union and keep their own `"error" in` check.
 */
function isError<T>(result: T | ErrorResult): result is ErrorResult {
	return typeof result === "object" && result !== null && "error" in result;
}

/**
 * A todo id resolved to a readable file, or the failure to resolve it.
 *
 * `detailsError` is what goes in the tool result's `details.error`, which is not
 * always the message the agent sees: `get`/`update`/`append` keep the terse
 * "not found" there while the text carries `Todo TODO-x not found`, whereas
 * `delete` puts the full message in both. Returning both lets every call site
 * keep its current output byte-for-byte instead of quietly harmonising them.
 */
type ResolvedExistingTodo =
	| { filePath: string; id: string; displayId: string }
	| { error: string; detailsError: string };

/**
 * Validate an id and confirm its file exists, in one step. The single-todo tool
 * actions all need exactly this: `update`/`append` open-coded it, `get` leaned
 * on `ensureTodoExists` for existence, and `delete` delegated to `deleteTodo`.
 */
function resolveExistingTodo(id: string, todosDir: string): ResolvedExistingTodo {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error, detailsError: validated.error };
	}
	const normalizedId = validated.id;
	const displayId = formatTodoId(normalizedId);
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayId} not found`, detailsError: "not found" };
	}
	return { filePath, id: normalizedId, displayId };
}

/** Build a successful tool result for an action that returns one todo. */
function todoToolResult(action: TodoSingleAction, todo: TodoRecord) {
	return {
		content: [{ type: "text" as const, text: serializeTodoForAgent(todo) }],
		details: { action, todo },
	};
}

/**
 * Publish the mutation event after the file write succeeded. A subscriber gets
 * a bounded record, not the body: the todo directory remains the source of
 * truth, and a subscriber that wants the text can read the file. Publication is
 * total (see the events module), so a broken subscriber cannot fail the tool.
 */
function publishTodoChanged(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	action: "create" | "update" | "append" | "delete" | "claim" | "release",
	todo: Pick<TodoRecord, "id" | "title" | "status">,
): void {
	publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.todoChanged, {
		action,
		id: todo.id,
		title: todo.title,
		status: todo.status,
		sessionId: ctx.sessionManager.getSessionId(),
	});
}

/**
 * Build a failed tool result for an action that returns one todo. `text`
 * defaults to `error`; the three paths that differ are the id-required guard
 * (`"Error: id required"` shown, `"id required"` stored), `create`'s
 * title-required guard (`"Error: title required"` vs `"title required"`), and
 * the not-found guard (`Todo TODO-x not found` shown, `"not found"` stored).
 */
function todoToolError(action: TodoSingleAction, error: string, text: string = error) {
	return {
		content: [{ type: "text" as const, text }],
		details: { action, error },
	};
}

interface HeldLock {
	lockPath: string;
	token: string;
	guard: LockGuard;
}

interface LockGuard {
	close: () => Promise<void>;
	closeSync: () => void;
}

const heldLocks = new Map<string, HeldLock>();

type PidLiveness = "alive" | "dead" | "unknown";

/** Test seam for EPERM, which this process cannot force for an arbitrary pid. */
let pidLivenessOverride: ((pid: number) => PidLiveness | undefined) | undefined;

/**
 * Test seam for the window after a dead-pid (or confirmed stale) decision and
 * before the unlink. Production leaves it unset.
 */
let beforeStaleUnlink: ((info: LockInfo | null) => void | Promise<void>) | undefined;

/**
 * Per-lock-file OS guard used to serialize every lock creation and removal
 * transition. On Linux an abstract unix socket has no filesystem entry and the
 * kernel closes it when the owning process dies (including SIGKILL); a hidden
 * per-todo guard file also holds a util-linux flock across network namespaces
 * and is never unlinked. Windows named pipes have the same process-owned
 * lifetime; other POSIX uses a deterministic loopback TCP port. A failed or
 * killed holder therefore never leaves a stale guard.
 */
type LockGuardEndpoint =
	| { kind: "path"; path: string }
	| { kind: "port"; port: number };

/**
 * Identify a lock by its parent directory's filesystem identity plus the lock
 * filename. Device/inode match across symlink and bind-mount aliases; bigint
 * stats keep 64-bit inode values exact. A stat failure propagates so callers
 * fail closed rather than falling back to a lexical path that could diverge.
 */
async function lockGuardKey(lockPath: string): Promise<string> {
	const fileName = path.basename(lockPath);
	const normalizedFileName = process.platform === "win32" ? fileName.toLowerCase() : fileName;
	const stats = await fs.stat(path.dirname(lockPath), { bigint: true });
	return `${stats.dev}:${stats.ino}:${normalizedFileName}`;
}

async function lockGuardEndpoint(lockPath: string): Promise<LockGuardEndpoint> {
	const digest = crypto.createHash("sha256").update(await lockGuardKey(lockPath)).digest("hex");
	if (process.platform === "linux") {
		return { kind: "path", path: `\0pi-todo-lock-guard-${digest.slice(0, 48)}` };
	}
	if (process.platform === "win32") {
		return { kind: "path", path: `\\\\.\\pipe\\pi-todo-lock-guard-${digest.slice(0, 48)}` };
	}
	return { kind: "port", port: 20000 + (Number.parseInt(digest.slice(0, 8), 16) % 45000) };
}

async function bindLockGuard(lockPath: string): Promise<net.Server | null> {
	const endpoint = await lockGuardEndpoint(lockPath);
	const server = net.createServer((socket) => socket.destroy());
	return new Promise((resolve, reject) => {
		let settled = false;
		const onError = (error: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			server.removeListener("listening", onListening);
			if (error.code === "EADDRINUSE") resolve(null);
			else reject(error);
		};
		const onListening = () => {
			if (settled) return;
			settled = true;
			server.removeListener("error", onError);
			server.on("error", () => undefined);
			server.unref();
			resolve(server);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		if (endpoint.kind === "path") server.listen(endpoint.path);
		else server.listen({ host: "127.0.0.1", port: endpoint.port });
	});
}

function closeLockGuard(server: net.Server): Promise<void> {
	return new Promise((resolve) => {
		try {
			server.close(() => resolve());
		} catch {
			resolve();
		}
	});
}

function closeLockGuardSync(server: net.Server): void {
	try {
		server.close();
	} catch {
		// Already closed.
	}
}

async function acquireLegacyLockGuard(lockPath: string): Promise<LockGuard | null> {
	const server = await bindLockGuard(lockPath);
	if (!server) return null;
	return {
		close: () => closeLockGuard(server),
		closeSync: () => closeLockGuardSync(server),
	};
}

/** Stable hidden per-todo coordination file; never unlinked, ignored by listing. */
function lockGuardFilePath(lockPath: string): string {
	return path.join(path.dirname(lockPath), `.${path.basename(lockPath)}.guard`);
}

function openGuardDescriptor(guardPath: string): Promise<number> {
	const flags =
		fsConstants.O_RDWR |
		fsConstants.O_CREAT |
		fsConstants.O_NOFOLLOW |
		fsConstants.O_NONBLOCK |
		(fsConstants.O_CLOEXEC ?? 0);
	return new Promise((resolve, reject) => {
		openFd(guardPath, flags, 0o600, (error, fd) => {
			if (error) reject(error);
			else resolve(fd);
		});
	});
}

function fstatGuardDescriptor(fd: number): Promise<Stats> {
	return new Promise((resolve, reject) => {
		fstatFd(fd, (error, stats) => {
			if (error) reject(error);
			else resolve(stats);
		});
	});
}

function closeGuardDescriptor(fd: number): Promise<void> {
	return new Promise((resolve, reject) => {
		closeFd(fd, (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

/**
 * Lock an inherited guard descriptor with util-linux flock. The flock process
 * exits after acquiring, leaving the lock attached to the shared open file
 * description that this process keeps until release. Exit code 75 means busy;
 * every other non-zero result or spawn failure is a coordination error.
 */
function lockGuardWithFlock(fd: number, guardPath: string): Promise<"acquired" | "busy"> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let timedOut = false;
		let timer: NodeJS.Timeout | undefined;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(LINUX_FLOCK_PATH, ["-n", "-E", String(LINUX_FLOCK_BUSY_CODE), "3"], {
				stdio: ["ignore", "ignore", "pipe", fd],
				env: {},
			});
		} catch (error: any) {
			reject(
				new Error(
					`Failed to coordinate todo lock guard ${guardPath} with ${LINUX_FLOCK_PATH}: ${error?.message ?? "spawn failed"}`,
				),
			);
			return;
		}
		let stderr = "";
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
		});
		const cleanup = () => {
			if (timer) clearTimeout(timer);
		};
		const fail = (message: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(message));
		};
		timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// The close handler reports the timeout.
			}
		}, LINUX_FLOCK_TIMEOUT_MS);
		child.once("error", (error) => {
			fail(
				`Failed to coordinate todo lock guard ${guardPath} with ${LINUX_FLOCK_PATH}: ${error.message}`,
			);
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (timedOut) {
				reject(
					new Error(
						`Failed to coordinate todo lock guard ${guardPath} with ${LINUX_FLOCK_PATH}: timed out after ${LINUX_FLOCK_TIMEOUT_MS}ms`,
					),
				);
			} else if (code === 0) {
				resolve("acquired");
			} else if (code === LINUX_FLOCK_BUSY_CODE) {
				resolve("busy");
			} else {
				const exit = code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
				const detail = stderr.trim();
				reject(
					new Error(
						`Failed to coordinate todo lock guard ${guardPath} with ${LINUX_FLOCK_PATH}: ${exit}${detail ? ` (${detail})` : ""}`,
					),
				);
			}
		});
	});
}

async function acquireLinuxFileGuard(lockPath: string): Promise<LockGuard | null> {
	const guardPath = lockGuardFilePath(lockPath);
	let fd: number;
	try {
		fd = await openGuardDescriptor(guardPath);
	} catch (error: any) {
		throw new Error(`Failed to open todo lock guard ${guardPath}: ${error?.message ?? "unknown error"}`);
	}
	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		try {
			await closeGuardDescriptor(fd);
		} catch (error: any) {
			if (error?.code === "EBADF") return;
			try {
				closeFdSync(fd);
			} catch {
				// Report the original close failure below.
			}
			throw error;
		}
	};
	const closeSync = (): void => {
		if (closed) return;
		closed = true;
		try {
			closeFdSync(fd);
		} catch {
			// Process exit cannot report close failures.
		}
	};
	try {
		const stats = await fstatGuardDescriptor(fd);
		if (!stats.isFile()) {
			throw new Error(`Todo lock guard ${guardPath} is not a regular file`);
		}
		const outcome = await lockGuardWithFlock(fd, guardPath);
		if (outcome === "busy") {
			await close().catch(() => undefined);
			return null;
		}
		return { close, closeSync };
	} catch (error) {
		await close().catch(() => undefined);
		throw error;
	}
}

async function acquireLockGuard(lockPath: string): Promise<LockGuard | null> {
	const legacyGuard = await acquireLegacyLockGuard(lockPath);
	if (!legacyGuard) return null;
	if (process.platform !== "linux") return legacyGuard;
	let fileGuard: LockGuard | null;
	try {
		fileGuard = await acquireLinuxFileGuard(lockPath);
	} catch (error) {
		await legacyGuard.close().catch(() => undefined);
		throw error;
	}
	if (!fileGuard) {
		await legacyGuard.close().catch(() => undefined);
		return null;
	}
	let closed = false;
	return {
		async close() {
			if (closed) return;
			closed = true;
			const outcomes = await Promise.allSettled([fileGuard.close(), legacyGuard.close()]);
			const failed = outcomes.find(
				(outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
			);
			if (failed) throw failed.reason;
		},
		closeSync() {
			if (closed) return;
			closed = true;
			fileGuard.closeSync();
			legacyGuard.closeSync();
		},
	};
}

function lockToken(info: LockInfo | null | undefined): string | undefined {
	if (!info || typeof info.token !== "string" || info.token.length === 0) return undefined;
	return info.token;
}

/**
 * The token judged reclaimable is unchanged. A missing token stays missing —
 * this does not invent one — and a tokenless lock must still be the same pid.
 * Two unreadable reads are the same corrupt file the interactive path may steal.
 */
function sameLockToken(before: LockInfo | null, after: LockInfo | null): boolean {
	const beforeToken = lockToken(before);
	const afterToken = lockToken(after);
	if (beforeToken !== afterToken) return false;
	if (beforeToken !== undefined) return true;
	if (!before && !after) return true;
	return before?.pid === after?.pid;
}

function pidLiveness(pid: unknown): PidLiveness {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return "unknown";
	const overridden = pidLivenessOverride?.(pid);
	if (overridden) return overridden;
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (error: any) {
		if (error?.code === "ESRCH") return "dead";
		return "unknown";
	}
}

function lockedError(id: string, info: LockInfo | null): ErrorResult {
	const owner = info?.session ? ` (session ${info.session})` : "";
	return { error: `Todo ${displayTodoId(id)} is locked${owner}. Try again later.` };
}

async function releaseHeldLock(token: string): Promise<void> {
	const held = heldLocks.get(token);
	if (!held) return;
	heldLocks.delete(token);
	try {
		const info = JSON.parse(await fs.readFile(held.lockPath, "utf8")) as LockInfo;
		if (info.token === token) await fs.unlink(held.lockPath);
	} catch {
		// A missing file is a successful release. Anything we cannot prove we own stays.
	} finally {
		await held.guard.close();
	}
}

async function releaseAllHeldLocks(): Promise<void> {
	await Promise.all([...heldLocks.keys()].map((token) => releaseHeldLock(token)));
}

function releaseAllHeldLocksSync(): void {
	for (const token of [...heldLocks.keys()]) {
		const held = heldLocks.get(token);
		heldLocks.delete(token);
		if (!held) continue;
		try {
			const info = JSON.parse(readFileSync(held.lockPath, "utf8")) as LockInfo;
			if (info.token === token) unlinkSync(held.lockPath);
		} catch {
			// A missing file is a successful release. Anything we cannot prove we own stays.
		}
		held.guard.closeSync();
	}
}

let exitHookInstalled = false;
function installLockExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", releaseAllHeldLocksSync);
}

type RecheckResult = { missing: true } | { missing: false; info: LockInfo | null };

async function recheckLockFile(lockPath: string): Promise<RecheckResult> {
	try {
		return { missing: false, info: JSON.parse(await fs.readFile(lockPath, "utf8")) as LockInfo };
	} catch (error: any) {
		if (error?.code === "ENOENT") return { missing: true };
		return { missing: false, info: null };
	}
}

async function createLockWithGuard(
	lockPath: string,
	id: string,
	session: string | null | undefined,
	guard: LockGuard,
): Promise<(() => Promise<void>) | ErrorResult> {
	const token = crypto.randomBytes(16).toString("hex");
	// Private unique sibling; the lock name is only published by the no-clobber
	// hard link after the complete JSON has been written and closed. A kill
	// before the link leaves this temp orphaned and the `.lock` absent.
	const tempPath = path.join(
		path.dirname(lockPath),
		`.${path.basename(lockPath)}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);
	let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
	let createdTemp = false;
	try {
		handle = await fs.open(tempPath, "wx", 0o600);
		createdTemp = true;
		const info: LockInfo = {
			id,
			pid: process.pid,
			session,
			created_at: new Date().toISOString(),
			token,
		};
		await handle.writeFile(JSON.stringify(info, null, 2), "utf8");
		await handle.close();
		handle = undefined;
		try {
			await fs.link(tempPath, lockPath);
		} catch (linkError: any) {
			if (linkError?.code === "EEXIST") return lockedError(id, await readLockInfo(lockPath));
			return { error: `Failed to acquire lock: ${linkError?.message ?? "unknown error"}` };
		}
		heldLocks.set(token, { lockPath, token, guard });
		return async () => {
			await releaseHeldLock(token);
		};
	} catch (error: any) {
		return { error: `Failed to acquire lock: ${error?.message ?? "unknown error"}` };
	} finally {
		if (handle) await handle.close().catch(() => undefined);
		// Only this call's own temp is ever removed here; a concurrent owner's
		// `.lock` is never touched on failure.
		if (createdTemp) await fs.unlink(tempPath).catch(() => undefined);
	}
}

async function acquireLock(
	todosDir: string,
	id: string,
	ctx: ExtensionContext,
): Promise<(() => Promise<void>) | ErrorResult> {
	installLockExitHook();
	const lockPath = getLockPath(todosDir, id);
	const session = ctx.sessionManager.getSessionFile();
	let pendingConfirmed: { info: LockInfo | null } | null = null;

	for (let attempt = 0; attempt < 2; attempt += 1) {
		const guard = await acquireLockGuard(lockPath);
		if (!guard) return lockedError(id, await readLockInfo(lockPath));
		let guardClosed = false;
		let guardHandedOff = false;
		try {
			const finishCreate = async () => {
				const created = await createLockWithGuard(lockPath, id, session, guard);
				if (!isError(created)) guardHandedOff = true;
				return created;
			};

			if (pendingConfirmed) {
				if (beforeStaleUnlink) await beforeStaleUnlink(pendingConfirmed.info);
				const again = await recheckLockFile(lockPath);
				if (again.missing) return await finishCreate();
				if (!sameLockToken(pendingConfirmed.info, again.info)) {
					return lockedError(id, again.info);
				}
				await fs.unlink(lockPath).catch(() => undefined);
				return await finishCreate();
			}

			let stats: { mtimeMs: number } | null = null;
			let missing = false;
			try {
				stats = await fs.stat(lockPath);
			} catch (error: any) {
				if (error?.code === "ENOENT") missing = true;
				stats = null;
			}
			if (missing) return await finishCreate();
			const lockAge = stats ? Date.now() - stats.mtimeMs : LOCK_TTL_MS + 1;
			const info = await readLockInfo(lockPath);
			const liveness = pidLiveness(info?.pid);

			// A live pid cannot be stolen at any age, token or not.
			if (liveness === "alive") return lockedError(id, info);

			let needsConfirm = false;
			if (liveness !== "dead") {
				// EPERM, an unreadable lock, or a lock with no pid. Dead is the only
				// immediate reclaim. Younger than the TTL is refused in both modes.
				if (lockAge <= LOCK_TTL_MS) return lockedError(id, info);
				if (!ctx.hasUI) {
					return { error: `Todo ${displayTodoId(id)} lock is stale; rerun in interactive mode to steal it.` };
				}
				needsConfirm = true;
			}

			if (needsConfirm) {
				// Never hold the guard across an interactive wait.
				await guard.close();
				guardClosed = true;
				const ok = await ctx.ui.confirm(
					"Todo locked",
					`Todo ${displayTodoId(id)} appears locked. Steal the lock?`,
				);
				if (!ok) return { error: `Todo ${displayTodoId(id)} remains locked.` };
				pendingConfirmed = { info };
				continue;
			}

			if (beforeStaleUnlink) await beforeStaleUnlink(info);
			const again = await recheckLockFile(lockPath);
			if (again.missing) return await finishCreate();
			if (!sameLockToken(info, again.info)) return lockedError(id, again.info);
			await fs.unlink(lockPath).catch(() => undefined);
			return await finishCreate();
		} finally {
			if (!guardHandedOff && !guardClosed) await guard.close();
		}
	}

	return { error: `Todo ${displayTodoId(id)} is locked. Try again later.` };
}

async function withTodoLock<T>(
	todosDir: string,
	id: string,
	ctx: ExtensionContext,
	fn: () => Promise<T>,
): Promise<T | ErrorResult> {
	const lock = await acquireLock(todosDir, id, ctx);
	if (isError(lock)) return lock;
	try {
		return await fn();
	} finally {
		await lock();
	}
}

async function listTodos(todosDir: string): Promise<TodoFrontMatter[]> {
	let entries: string[] = [];
	try {
		entries = await fs.readdir(todosDir);
	} catch {
		return [];
	}

	const todos: TodoFrontMatter[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".md")) continue;
		const id = entry.slice(0, -3);
		const filePath = path.join(todosDir, entry);
		try {
			const content = await fs.readFile(filePath, "utf8");
			const parsed = readTodoContent(content, id);
			if (!parsed) continue;
			todos.push({
				id,
				title: parsed.title,
				tags: parsed.tags ?? [],
				status: parsed.status,
				created_at: parsed.created_at,
				assigned_to_session: parsed.assigned_to_session,
			});
		} catch {
			// ignore unreadable todo
		}
	}

	return sortTodos(todos);
}

function getTodoTitle(todo: TodoFrontMatter): string {
	return todo.title || "(untitled)";
}

function getTodoStatus(todo: TodoFrontMatter): string {
	return todo.status || "open";
}

function formatAssignmentSuffix(todo: TodoFrontMatter): string {
	return todo.assigned_to_session ? ` (assigned: ${todo.assigned_to_session})` : "";
}

function renderAssignmentSuffix(
	theme: Theme,
	todo: TodoFrontMatter,
	currentSessionId?: string,
): string {
	if (!todo.assigned_to_session) return "";
	const isCurrent = todo.assigned_to_session === currentSessionId;
	const color = isCurrent ? "success" : "dim";
	const suffix = isCurrent ? ", current" : "";
	return theme.fg(color, ` (assigned: ${todo.assigned_to_session}${suffix})`);
}

function formatTodoHeading(todo: TodoFrontMatter): string {
	const tagText = todo.tags.length ? ` [${todo.tags.join(", ")}]` : "";
	return `${formatTodoId(todo.id)} ${getTodoTitle(todo)}${tagText}${formatAssignmentSuffix(todo)}`;
}

function buildRefinePrompt(todoId: string, title: string): string {
	return (
		`let's refine task ${formatTodoId(todoId)} "${title}": ` +
		"Ask me for the missing details needed to refine the todo together. Do not rewrite the todo yet and do not make assumptions. " +
		"Ask clear, concrete questions and wait for my answers before drafting any structured description.\n\n"
	);
}

function splitTodosByAssignment(todos: TodoFrontMatter[]): {
	assignedTodos: TodoFrontMatter[];
	openTodos: TodoFrontMatter[];
	closedTodos: TodoFrontMatter[];
} {
	const assignedTodos: TodoFrontMatter[] = [];
	const openTodos: TodoFrontMatter[] = [];
	const closedTodos: TodoFrontMatter[] = [];
	for (const todo of todos) {
		if (isTodoClosed(getTodoStatus(todo))) {
			closedTodos.push(todo);
			continue;
		}
		if (todo.assigned_to_session) {
			assignedTodos.push(todo);
		} else {
			openTodos.push(todo);
		}
	}
	return { assignedTodos, openTodos, closedTodos };
}

/** The three list sections, in display order, shared by the text and TUI renderers. */
function todoSections(todos: TodoFrontMatter[]): Array<{ label: string; todos: TodoFrontMatter[] }> {
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	return [
		{ label: "Assigned todos", todos: assignedTodos },
		{ label: "Open todos", todos: openTodos },
		{ label: "Closed todos", todos: closedTodos },
	];
}

function formatTodoList(todos: TodoFrontMatter[]): string {
	if (!todos.length) return "No todos.";

	const lines: string[] = [];
	const pushSection = (label: string, sectionTodos: TodoFrontMatter[]) => {
		lines.push(`${label} (${sectionTodos.length}):`);
		if (!sectionTodos.length) {
			lines.push("  none");
			return;
		}
		for (const todo of sectionTodos) {
			lines.push(`  ${formatTodoHeading(todo)}`);
		}
	};

	for (const section of todoSections(todos)) pushSection(section.label, section.todos);
	return lines.join("\n");
}

function serializeTodoForAgent(todo: TodoRecord): string {
	const payload = { ...todo, id: formatTodoId(todo.id) };
	return JSON.stringify(payload, null, 2);
}

function serializeTodoListForAgent(todos: TodoFrontMatter[]): string {
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const mapTodo = (todo: TodoFrontMatter) => ({ ...todo, id: formatTodoId(todo.id) });
	return JSON.stringify(
		{
			assigned: assignedTodos.map(mapTodo),
			open: openTodos.map(mapTodo),
			closed: closedTodos.map(mapTodo),
		},
		null,
		2,
	);
}

function renderTodoHeading(theme: Theme, todo: TodoFrontMatter, currentSessionId?: string): string {
	const closed = isTodoClosed(getTodoStatus(todo));
	const titleColor = closed ? "dim" : "text";
	const tagText = todo.tags.length ? theme.fg("dim", ` [${todo.tags.join(", ")}]`) : "";
	const assignmentText = renderAssignmentSuffix(theme, todo, currentSessionId);
	return (
		theme.fg("accent", formatTodoId(todo.id)) +
		" " +
		theme.fg(titleColor, getTodoTitle(todo)) +
		tagText +
		assignmentText
	);
}

function renderTodoList(
	theme: Theme,
	todos: TodoFrontMatter[],
	expanded: boolean,
	currentSessionId?: string,
): string {
	if (!todos.length) return theme.fg("dim", "No todos");

	const lines: string[] = [];
	const pushSection = (label: string, sectionTodos: TodoFrontMatter[]) => {
		lines.push(theme.fg("muted", `${label} (${sectionTodos.length})`));
		if (!sectionTodos.length) {
			lines.push(theme.fg("dim", "  none"));
			return;
		}
		const maxItems = expanded ? sectionTodos.length : Math.min(sectionTodos.length, 3);
		for (let i = 0; i < maxItems; i++) {
			lines.push(`  ${renderTodoHeading(theme, sectionTodos[i], currentSessionId)}`);
		}
		if (!expanded && sectionTodos.length > maxItems) {
			lines.push(theme.fg("dim", `  ... ${sectionTodos.length - maxItems} more`));
		}
	};

	const sections = todoSections(todos);

	sections.forEach((section, index) => {
		if (index > 0) lines.push("");
		pushSection(section.label, section.todos);
	});

	return lines.join("\n");
}

function renderTodoDetail(theme: Theme, todo: TodoRecord, expanded: boolean): string {
	const summary = renderTodoHeading(theme, todo);
	if (!expanded) return summary;

	const tags = todo.tags.length ? todo.tags.join(", ") : "none";
	const createdAt = todo.created_at || "unknown";
	const bodyText = todo.body?.trim() ? todo.body.trim() : "No details yet.";
	const bodyLines = bodyText.split("\n");

	const lines = [
		summary,
		theme.fg("muted", `Status: ${getTodoStatus(todo)}`),
		theme.fg("muted", `Tags: ${tags}`),
		theme.fg("muted", `Created: ${createdAt}`),
		"",
		theme.fg("muted", "Body:"),
		...bodyLines.map((line) => theme.fg("text", `  ${line}`)),
	];

	return lines.join("\n");
}

function appendExpandHint(theme: Theme, text: string): string {
	return `${text}\n${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`;
}

async function ensureTodoExists(filePath: string, id: string): Promise<TodoRecord | null> {
	if (!existsSync(filePath)) return null;
	return readTodoFile(filePath, id);
}

async function appendTodoBody(filePath: string, todo: TodoRecord, text: string): Promise<TodoRecord> {
	const spacer = todo.body.trim().length ? "\n\n" : "";
	todo.body = `${todo.body.replace(/\s+$/, "")}${spacer}${text.trim()}\n`;
	await writeTodoFile(filePath, todo, "replace");
	return todo;
}

async function updateTodoStatus(
	todosDir: string,
	id: string,
	status: string,
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}

	const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
		const existing = await ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		existing.status = status;
		clearAssignmentIfClosed(existing);
		await writeTodoFile(filePath, existing, "replace");
		return existing;
	});

	if (isError(result)) {
		return { error: result.error };
	}

	return result;
}

async function claimTodoAssignment(
	todosDir: string,
	id: string,
	ctx: ExtensionContext,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
		const existing = await ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		if (isTodoClosed(existing.status)) {
			return { error: `Todo ${displayTodoId(id)} is closed` } as const;
		}
		const assigned = existing.assigned_to_session;
		if (assigned && assigned !== sessionId && !force) {
			return {
				error: `Todo ${displayTodoId(id)} is already assigned to session ${assigned}. Use force to override.`,
			} as const;
		}
		if (assigned !== sessionId) {
			existing.assigned_to_session = sessionId;
			await writeTodoFile(filePath, existing, "replace");
		}
		return existing;
	});

	if (isError(result)) {
		return { error: result.error };
	}

	return result;
}

async function releaseTodoAssignment(
	todosDir: string,
	id: string,
	ctx: ExtensionContext,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
		const existing = await ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		const assigned = existing.assigned_to_session;
		if (!assigned) {
			return existing;
		}
		if (assigned !== sessionId && !force) {
			return {
				error: `Todo ${displayTodoId(id)} is assigned to session ${assigned}. Use force to release.`,
			} as const;
		}
		existing.assigned_to_session = undefined;
		await writeTodoFile(filePath, existing, "replace");
		return existing;
	});

	if (isError(result)) {
		return { error: result.error };
	}

	return result;
}

async function deleteTodo(
	todosDir: string,
	id: string,
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	const validated = validateTodoId(id);
	if ("error" in validated) {
		return { error: validated.error };
	}
	const normalizedId = validated.id;
	const filePath = getTodoPath(todosDir, normalizedId);
	if (!existsSync(filePath)) {
		return { error: `Todo ${displayTodoId(id)} not found` };
	}

	const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
		const existing = await ensureTodoExists(filePath, normalizedId);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` } as const;
		await fs.unlink(filePath);
		return existing;
	});

	if (isError(result)) {
		return { error: result.error };
	}

	return result;
}

export default function todosExtension(pi: ExtensionAPI) {
	installLockExitHook();
	pi.on("session_start", async (_event, ctx) => {
		const todosDir = getTodosDir(ctx.cwd);
		await ensureTodosDir(todosDir);
		const settings = await readTodoSettings(todosDir);
		await garbageCollectTodos(todosDir, settings, ctx);
	});

	pi.on("session_shutdown", async () => {
		await releaseAllHeldLocks();
	});

	const todosDirLabel = getTodosDirLabel(process.cwd());
	const adaptiveContext = isAdaptiveContextOptIn();
	const defaultTodoDescription =
		`Manage file-based todos in ${todosDirLabel} (list, list-all, get, create, update, append, delete, claim, release). ` +
		"Title is the short summary; body is long-form markdown notes (update replaces, append adds). " +
		"Todo ids are shown as TODO-<hex>; id parameters accept TODO-<hex> or the raw hex filename. " +
		"When a todo points at code, name the file or the symbol, not a `file:line` number: lines drift as the code moves and go stale. " +
		"Claim tasks before working on them to avoid conflicts, and close them when complete.";
	const compactTodoDescription =
		"Manage .pi/todos (list, list-all, get, create, update, append, delete, claim, release); id accepts TODO-<hex> or raw hex. " +
		"Name files/symbols, not file:line. Claim before work; close when complete.";
	const todoTool = {
		name: "todo",
		label: "Todo",
		description: adaptiveContext ? compactTodoDescription : defaultTodoDescription,
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const todosDir = getTodosDir(ctx.cwd);
			const action: TodoAction = params.action;

			switch (action) {
				case "list": {
					const todos = await listTodos(todosDir);
					const { assignedTodos, openTodos } = splitTodosByAssignment(todos);
					const listedTodos = [...assignedTodos, ...openTodos];
					const currentSessionId = ctx.sessionManager.getSessionId();
					return {
						content: [{ type: "text", text: serializeTodoListForAgent(listedTodos) }],
						details: { action: "list", todos: listedTodos, currentSessionId },
					};
				}

				case "list-all": {
					const todos = await listTodos(todosDir);
					const currentSessionId = ctx.sessionManager.getSessionId();
					return {
						content: [{ type: "text", text: serializeTodoListForAgent(todos) }],
						details: { action: "list-all", todos, currentSessionId },
					};
				}

				case "get": {
					if (!params.id) return todoToolError("get", "id required", "Error: id required");
					const resolved = resolveExistingTodo(params.id, todosDir);
					if ("error" in resolved) {
						return todoToolError("get", resolved.detailsError, resolved.error);
					}
					const content = await fs.readFile(resolved.filePath, "utf8");
					const todo = readTodoContent(content, resolved.id);
					if (!todo) {
						return todoToolError(
							"get",
							"corrupt",
							`Todo ${resolved.displayId} has incomplete front matter`,
						);
					}
					return todoToolResult("get", todo);
				}

				case "create": {
					if (!params.title) return todoToolError("create", "title required", "Error: title required");
					await ensureTodosDir(todosDir);
					const id = await generateTodoId(todosDir);
					const filePath = getTodoPath(todosDir, id);
					const todo: TodoRecord = {
						id,
						title: params.title,
						tags: params.tags ?? [],
						status: params.status ?? "open",
						created_at: new Date().toISOString(),
						body: params.body ?? "",
					};

					const result = await withTodoLock(todosDir, id, ctx, async () => {
						await writeTodoFile(filePath, todo, "create");
						return todo;
					});

					if (isError(result)) return todoToolError("create", result.error);
					publishTodoChanged(pi, ctx, "create", todo);
					return todoToolResult("create", todo);
				}

				case "update": {
					if (!params.id) return todoToolError("update", "id required", "Error: id required");
					const resolved = resolveExistingTodo(params.id, todosDir);
					if ("error" in resolved) {
						return todoToolError("update", resolved.detailsError, resolved.error);
					}
					const { filePath, id: normalizedId, displayId } = resolved;
					const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
						const existing = await ensureTodoExists(filePath, normalizedId);
						if (!existing) return { error: `Todo ${displayId} not found` } as const;

						existing.id = normalizedId;
						if (params.title !== undefined) existing.title = params.title;
						if (params.status !== undefined) existing.status = params.status;
						if (params.tags !== undefined) existing.tags = params.tags;
						if (params.body !== undefined) existing.body = params.body;
						if (!existing.created_at) existing.created_at = new Date().toISOString();
						clearAssignmentIfClosed(existing);

						await writeTodoFile(filePath, existing, "replace");
						return existing;
					});

					if (isError(result)) return todoToolError("update", result.error);

					const updatedTodo = result as TodoRecord;
					publishTodoChanged(pi, ctx, "update", updatedTodo);
					return todoToolResult("update", updatedTodo);
				}

				case "append": {
					if (!params.id) return todoToolError("append", "id required", "Error: id required");
					const resolved = resolveExistingTodo(params.id, todosDir);
					if ("error" in resolved) {
						return todoToolError("append", resolved.detailsError, resolved.error);
					}
					const { filePath, id: normalizedId, displayId } = resolved;
					const result = await withTodoLock(todosDir, normalizedId, ctx, async () => {
						const existing = await ensureTodoExists(filePath, normalizedId);
						if (!existing) return { error: `Todo ${displayId} not found` } as const;
						if (!params.body || !params.body.trim()) {
							return existing;
						}
						const updated = await appendTodoBody(filePath, existing, params.body);
						return updated;
					});

					if (isError(result)) return todoToolError("append", result.error);

					const updatedTodo = result as TodoRecord;
					publishTodoChanged(pi, ctx, "append", updatedTodo);
					return todoToolResult("append", updatedTodo);
				}

				case "claim": {
					if (!params.id) return todoToolError("claim", "id required", "Error: id required");
					const result = await claimTodoAssignment(todosDir, params.id, ctx, Boolean(params.force));
					if (isError(result)) return todoToolError("claim", result.error);
					const updatedTodo = result as TodoRecord;
					publishTodoChanged(pi, ctx, "claim", updatedTodo);
					return todoToolResult("claim", updatedTodo);
				}

				case "release": {
					if (!params.id) return todoToolError("release", "id required", "Error: id required");
					const result = await releaseTodoAssignment(todosDir, params.id, ctx, Boolean(params.force));
					if (isError(result)) return todoToolError("release", result.error);
					const updatedTodo = result as TodoRecord;
					publishTodoChanged(pi, ctx, "release", updatedTodo);
					return todoToolResult("release", updatedTodo);
				}

				case "delete": {
					if (!params.id) return todoToolError("delete", "id required", "Error: id required");
					const resolved = resolveExistingTodo(params.id, todosDir);
					if ("error" in resolved) return todoToolError("delete", resolved.error);
					const result = await deleteTodo(todosDir, resolved.id, ctx);
					if (isError(result)) return todoToolError("delete", result.error);
					const deletedTodo = result as TodoRecord;
					publishTodoChanged(pi, ctx, "delete", deletedTodo);
					return todoToolResult("delete", deletedTodo);
				}
			}
		},


		renderCall(args, theme) {
			const action = typeof args.action === "string" ? args.action : "";
			const id = typeof args.id === "string" ? args.id : "";
			const normalizedId = id ? normalizeTodoId(id) : "";
			const title = typeof args.title === "string" ? args.title : "";
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", action);
			if (normalizedId) {
				text += " " + theme.fg("accent", formatTodoId(normalizedId));
			}
			if (title) {
				text += " " + theme.fg("dim", `"${title}"`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as TodoToolDetails | undefined;
			if (isPartial) {
				return new Text(theme.fg("warning", "Processing..."), 0, 0);
			}
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if (details.error) {
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			if (details.action === "list" || details.action === "list-all") {
				let text = renderTodoList(theme, details.todos, expanded, details.currentSessionId);
				if (!expanded) {
					const { closedTodos } = splitTodosByAssignment(details.todos);
					if (closedTodos.length) {
						text = appendExpandHint(theme, text);
					}
				}
				return new Text(text, 0, 0);
			}

			if (!("todo" in details)) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			let text = renderTodoDetail(theme, details.todo, expanded);
			const actionLabel = TODO_ACTION_LABELS[details.action] ?? null;
			if (actionLabel) {
				const lines = text.split("\n");
				lines[0] = theme.fg("success", "✓ ") + theme.fg("muted", `${actionLabel} `) + lines[0];
				text = lines.join("\n");
			}
			if (!expanded) {
				text = appendExpandHint(theme, text);
			}
			return new Text(text, 0, 0);
		},
	};
	const todoExposure = hasAdaptiveToolDiscovery(pi) ? "codemode" as const : undefined;
	pi.registerTool(todoExposure ? { ...todoTool, exposure: todoExposure } : todoTool);
	pi.on("session_start", () => {
		if (adaptiveContext && hasAdaptiveToolDiscovery(pi)) {
			pi.registerTool({ ...todoTool, exposure: "codemode" });
		}
	});

	pi.registerCommand("todos", {
		description: "List todos from .pi/todos",
		handler: async (args, ctx) => {
			const todosDir = getTodosDir(ctx.cwd);
			const todos = await listTodos(todosDir);
			const currentSessionId = ctx.sessionManager.getSessionId();
			const searchTerm = (args ?? "").trim();

			if (!ctx.hasUI) {
				const text = formatTodoList(todos);
				console.log(text);
				return;
			}

			let nextPrompt: string | null = null;
			let rootTui: TUI | null = null;
			await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
				rootTui = tui;
				let selector: TodoSelectorComponent | null = null;
				let actionMenu: TodoActionMenuComponent | null = null;
				let deleteConfirm: TodoDeleteConfirmComponent | null = null;
				let activeComponent:
					| {
							render: (width: number) => string[];
							invalidate: () => void;
							handleInput?: (data: string) => void;
							focused?: boolean;
						}
					| null = null;
				let wrapperFocused = false;

				const setActiveComponent = (
					component:
						| {
								render: (width: number) => string[];
								invalidate: () => void;
								handleInput?: (data: string) => void;
								focused?: boolean;
							}
						| null,
				) => {
					if (activeComponent && "focused" in activeComponent) {
						activeComponent.focused = false;
					}
					activeComponent = component;
					if (activeComponent && "focused" in activeComponent) {
						activeComponent.focused = wrapperFocused;
					}
					tui.requestRender();
				};

				const copyTodoPathToClipboard = (todoId: string) => {
					const filePath = getTodoPath(todosDir, todoId);
					const absolutePath = path.resolve(filePath);
					try {
						copyToClipboard(absolutePath);
						ctx.ui.notify(`Copied ${absolutePath} to clipboard`, "info");
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						ctx.ui.notify(message, "error");
					}
				};

				const copyTodoTextToClipboard = (record: TodoRecord) => {
					const title = record.title || "(untitled)";
					const body = record.body?.trim() || "";
					const text = body ? `# ${title}\n\n${body}` : `# ${title}`;
					try {
						copyToClipboard(text);
						ctx.ui.notify("Copied todo text to clipboard", "info");
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						ctx.ui.notify(message, "error");
					}
				};

				const resolveTodoRecord = async (todo: TodoFrontMatter): Promise<TodoRecord | null> => {
					const filePath = getTodoPath(todosDir, todo.id);
					const record = await ensureTodoExists(filePath, todo.id);
					if (!record) {
						ctx.ui.notify(`Todo ${formatTodoId(todo.id)} not found`, "error");
						return null;
					}
					return record;
				};

				const openTodoOverlay = async (record: TodoRecord): Promise<TodoOverlayAction> => {
					const action = await ctx.ui.custom<TodoOverlayAction>(
						(overlayTui, overlayTheme, overlayKeybindings, overlayDone) =>
							new TodoDetailOverlayComponent(
								overlayTui,
								overlayTheme,
								overlayKeybindings,
								record,
								overlayDone,
							),
						{
							overlay: true,
							overlayOptions: { width: "80%", maxHeight: "80%", anchor: "center" },
						},
					);

					return action ?? "back";
				};

				const applyTodoAction = async (
					record: TodoRecord,
					action: TodoMenuAction,
				): Promise<"stay" | "exit"> => {
					if (action === "refine") {
						const title = record.title || "(untitled)";
						nextPrompt = buildRefinePrompt(record.id, title);
						done();
						return "exit";
					}
					if (action === "work") {
						const title = record.title || "(untitled)";
						nextPrompt = `work on todo ${formatTodoId(record.id)} "${title}"`;
						done();
						return "exit";
					}
					if (action === "view") {
						return "stay";
					}
					if (action === "copyPath") {
						copyTodoPathToClipboard(record.id);
						return "stay";
					}
					if (action === "copyText") {
						copyTodoTextToClipboard(record);
						return "stay";
					}

					if (action === "release") {
						const result = await releaseTodoAssignment(todosDir, record.id, ctx, true);
						if (isError(result)) {
							ctx.ui.notify(result.error, "error");
							return "stay";
						}
						const updatedTodos = await listTodos(todosDir);
						selector?.setTodos(updatedTodos);
						publishTodoChanged(pi, ctx, "release", record);
						ctx.ui.notify(`Released todo ${formatTodoId(record.id)}`, "info");
						return "stay";
					}

					if (action === "delete") {
						const result = await deleteTodo(todosDir, record.id, ctx);
						if (isError(result)) {
							ctx.ui.notify(result.error, "error");
							return "stay";
						}
						const updatedTodos = await listTodos(todosDir);
						selector?.setTodos(updatedTodos);
						publishTodoChanged(pi, ctx, "delete", record);
						ctx.ui.notify(`Deleted todo ${formatTodoId(record.id)}`, "info");
						return "stay";
					}

					const nextStatus = action === "close" ? "closed" : "open";
					const result = await updateTodoStatus(todosDir, record.id, nextStatus, ctx);
					if (isError(result)) {
						ctx.ui.notify(result.error, "error");
						return "stay";
					}

					const updatedTodos = await listTodos(todosDir);
					selector?.setTodos(updatedTodos);
					publishTodoChanged(pi, ctx, "update", { ...record, status: nextStatus });
					ctx.ui.notify(
						`${action === "close" ? "Closed" : "Reopened"} todo ${formatTodoId(record.id)}`,
						"info",
					);
					return "stay";
				};

				const handleActionSelection = async (record: TodoRecord, action: TodoMenuAction) => {
					if (action === "view") {
						const overlayAction = await openTodoOverlay(record);
						if (overlayAction === "work") {
							await applyTodoAction(record, "work");
							return;
						}
						if (actionMenu) {
							setActiveComponent(actionMenu);
						}
						return;
					}

					if (action === "delete") {
						const message = `Delete todo ${formatTodoId(record.id)}? This cannot be undone.`;
						deleteConfirm = new TodoDeleteConfirmComponent(theme, message, (confirmed) => {
							if (!confirmed) {
								setActiveComponent(actionMenu);
								return;
							}
							void (async () => {
								// Caught: withTodoLock re-throws whatever it wraps, and this runs
								// after the render loop has moved on, so an unhandled rejection
								// would surface with the /todos overlay open and no explanation.
								try {
									await applyTodoAction(record, "delete");
									setActiveComponent(selector);
								} catch (error) {
									notify(ctx, `delete failed: ${(error as Error).message}`, "error");
								}
							})();
						});
						setActiveComponent(deleteConfirm);
						return;
					}

					const result = await applyTodoAction(record, action);
					if (result === "stay") {
						setActiveComponent(selector);
					}
				};

				const showActionMenu = async (todo: TodoFrontMatter | TodoRecord) => {
					const record = "body" in todo ? todo : await resolveTodoRecord(todo);
					if (!record) return;
					actionMenu = new TodoActionMenuComponent(
						theme,
						record,
						(action) => {
							// Caught for the same reason as the delete path above: these fire
							// after the overlay's own frame, so a rejection would be unhandled.
							void handleActionSelection(record, action).catch((error: unknown) => {
								ctx.ui.notify(`action failed: ${(error as Error).message}`, "error");
							});
						},
						() => {
							setActiveComponent(selector);
						},
					);
					setActiveComponent(actionMenu);
				};

				const handleSelect = async (todo: TodoFrontMatter) => {
					await showActionMenu(todo);
				};

				selector = new TodoSelectorComponent(
					tui,
					theme,
					keybindings,
					todos,
					(todo) => {
						void handleSelect(todo).catch((error: unknown) => {
							ctx.ui.notify(`open failed: ${(error as Error).message}`, "error");
						});
					},
					() => done(),
					searchTerm || undefined,
					currentSessionId,
					(todo, action) => {
						const title = todo.title || "(untitled)";
						nextPrompt =
							action === "refine"
								? buildRefinePrompt(todo.id, title)
								: `work on todo ${formatTodoId(todo.id)} "${title}"`;
						done();
					},
				);

				setActiveComponent(selector);

				const rootComponent = {
					get focused() {
						return wrapperFocused;
					},
					set focused(value: boolean) {
						wrapperFocused = value;
						if (activeComponent && "focused" in activeComponent) {
							activeComponent.focused = value;
						}
					},
					render(width: number) {
						return activeComponent ? activeComponent.render(width) : [];
					},
					invalidate() {
						activeComponent?.invalidate();
					},
					handleInput(data: string) {
						activeComponent?.handleInput?.(data);
					},
				};

				return rootComponent;
			});

			if (nextPrompt) {
				ctx.ui.setEditorText(nextPrompt);
				rootTui?.requestRender();
			}
		},
	});

}

/** Seams the tool surface cannot stage: a held releaser, a token swap, EPERM. */
export const __test__ = {
	acquireLock,
	withTodoLock,
	releaseAllHeldLocks,
	releaseAllHeldLocksSync,
	setPidLivenessOverride(fn: ((pid: number) => PidLiveness | undefined) | undefined) {
		pidLivenessOverride = fn;
	},
	setBeforeStaleUnlink(fn: ((info: LockInfo | null) => void | Promise<void>) | undefined) {
		beforeStaleUnlink = fn;
	},
	setBeforeTodoRename(fn: ((tempPath: string, filePath: string) => void | Promise<void>) | undefined) {
		beforeTodoRename = fn;
	},
	setBeforeReplacementModeLookup(fn: ((filePath: string) => void | Promise<void>) | undefined) {
		beforeReplacementModeLookup = fn;
	},
	setBeforeGcCandidateLock(
		fn: ((candidate: { id: string; filePath: string }) => void | Promise<void>) | undefined,
	) {
		beforeGcCandidateLock = fn;
	},
	heldTokens(): string[] {
		return [...heldLocks.keys()];
	},
};
