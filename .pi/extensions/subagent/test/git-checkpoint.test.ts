import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import gitCheckpointExtension, { __test__ } from "../../git-checkpoint.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;
type CommandHandler = (args: string, ctx: any) => Promise<void> | void;

function createMockPi() {
	const events = new Map<string, Handler[]>();
	const commands = new Map<string, { description?: string; handler: CommandHandler }>();

	const pi = {
		on(event: string, handler: Handler) {
			const list = events.get(event) ?? [];
			list.push(handler);
			events.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: { description?: string; handler: CommandHandler }) {
			commands.set(name, options);
		},
	};

	return {
		pi: pi as any,
		async emit(eventName: string, event: any, ctx: any) {
			for (const handler of events.get(eventName) ?? []) {
				await handler(event, ctx);
			}
		},
		async runCommand(name: string, args: string, ctx: any) {
			const cmd = commands.get(name);
			assert.ok(cmd, `Expected command /${name} to be registered`);
			await cmd.handler(args, ctx);
		},
	};
}

function createMockCtx(options: {
	cwd: string;
	hasUI?: boolean;
	leafId?: string;
	sessionManager?: any;
	confirmResult?: boolean;
	selectResult?: string | undefined;
}) {
	const notifications: Array<{ message: string; level?: string }> = [];
	const confirms: Array<{ title: string; message: string }> = [];
	const selects: Array<{ title: string; options: string[] }> = [];

	const ctx = {
		cwd: options.cwd,
		hasUI: options.hasUI ?? true,
		sessionManager: options.sessionManager ?? {
			getLeafEntry: () => (options.leafId ? { id: options.leafId } : undefined),
		},
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
			async confirm(title: string, message: string) {
				confirms.push({ title, message });
				return options.confirmResult ?? true;
			},
			async select(title: string, opts: string[]) {
				selects.push({ title, options: opts });
				return options.selectResult;
			},
		},
	};

	return { ctx: ctx as any, notifications, confirms, selects };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempGitRepo(t: test.TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-git-checkpoint-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	git(dir, "init");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "user.name", "Test User");
	writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n");
	writeFileSync(path.join(dir, "tracked.txt"), "initial\n");
	git(dir, "add", ".gitignore", "tracked.txt");
	git(dir, "commit", "-m", "initial commit");
	return dir;
}

function sha256File(filePath: string): string {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

test("captures tracked + untracked non-ignored files without modifying stash, HEAD, branches, or .git/index", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);

	const headBefore = git(repo, "rev-parse", "HEAD");
	const branchBefore = git(repo, "branch", "--list");
	const stashBefore = git(repo, "stash", "list");
	const indexHashBefore = sha256File(path.join(repo, ".git", "index"));

	// Modify tracked file, add untracked non-ignored file, add ignored file
	writeFileSync(path.join(repo, "tracked.txt"), "modified-v1\n");
	writeFileSync(path.join(repo, "untracked.txt"), "new-untracked-v1\n");
	writeFileSync(path.join(repo, "ignored.log"), "should-be-ignored\n");

	const { ctx, notifications } = createMockCtx({ cwd: repo, leafId: "entry-1" });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);

	// Verify git repo metadata was untouched
	assert.equal(git(repo, "rev-parse", "HEAD"), headBefore);
	assert.equal(git(repo, "branch", "--list"), branchBefore);
	assert.equal(git(repo, "stash", "list"), stashBefore);
	assert.equal(sha256File(path.join(repo, ".git", "index")), indexHashBefore);
	assert.equal(git(repo, "diff", "--cached", "--name-only"), "");

	// Verify checkpoint was recorded and lists via /checkpoint
	await harness.runCommand("checkpoint", "", ctx);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].message, /\[cp-1\] turn-0/);

	// Verify consecutive identical tree SHA is deduplicated on next turn_start
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 1 }, ctx);
	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(notifications[1].message, /cp-2/);

	// Verify checkpoints survive agent_settled
	await harness.emit("agent_settled", { type: "agent_settled" }, ctx);
	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[2].message, /\[cp-1\] turn-0/);

	// Verify ignored file was NOT captured in the snapshot tree
	const cpShaMatch = /\(([0-9a-f]{7})\)/.exec(notifications[0].message);
	assert.ok(cpShaMatch);
	const filesInSnapshot = git(repo, "ls-tree", "-r", "--name-only", cpShaMatch[1]).split("\n");
	assert.ok(filesInSnapshot.includes("tracked.txt"));
	assert.ok(filesInSnapshot.includes("untracked.txt"));
	assert.ok(!filesInSnapshot.includes("ignored.log"));
});

test("captureShadowSnapshot rehashes same-size edits when the copied index has a newer mtime", async (t) => {
	const repo = createTempGitRepo(t);
	const trackedPath = path.join(repo, "tracked.txt");
	const indexPath = path.join(repo, ".git", "index");
	const indexTime = new Date("2000-01-01T00:00:00Z");
	const fileTime = new Date("2000-01-01T00:00:01Z");
	git(repo, "config", "core.trustctime", "false");

	// Give the cached entry and edited file identical stat data, while keeping
	// the real index older so Git would normally detect the racy entry.
	utimesSync(trackedPath, fileTime, fileTime);
	utimesSync(indexPath, indexTime, indexTime);
	git(repo, "add", "tracked.txt");
	utimesSync(indexPath, indexTime, indexTime);
	writeFileSync(trackedPath, "state-1\n");
	utimesSync(trackedPath, fileTime, fileTime);
	writeFileSync(path.join(repo, "untracked.txt"), "u-state-1\n");
	const indexHashBefore = sha256File(indexPath);

	const result = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "racy-index",
		nextId: () => "cp-1",
	});
	assert.ok(result.status === "created");
	assert.equal(git(repo, "show", `${result.checkpoint.sha}:tracked.txt`), "state-1");
	assert.equal(sha256File(indexPath), indexHashBefore);
});

test("/checkpoint manual save and /undo restore tracked + untracked files with UI confirmation", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);

	writeFileSync(path.join(repo, "tracked.txt"), "state-1\n");
	writeFileSync(path.join(repo, "untracked.txt"), "u-state-1\n");

	const ctx1 = createMockCtx({ cwd: repo, leafId: "e-1", hasUI: true, confirmResult: true });
	await harness.runCommand("checkpoint", "save before-refactor", ctx1.ctx);
	assert.match(ctx1.notifications[0].message, /Checkpoint \[cp-1\] saved: before-refactor/);

	// Create a second checkpoint
	writeFileSync(path.join(repo, "tracked.txt"), "state-2\n");
	await harness.runCommand("checkpoint", "mid-refactor", ctx1.ctx);
	assert.match(ctx1.notifications[1].message, /Checkpoint \[cp-2\] saved: mid-refactor/);

	// Further mutate tracked file, delete captured untracked file, and create a new post-checkpoint untracked file
	writeFileSync(path.join(repo, "tracked.txt"), "broken-state\n");
	rmSync(path.join(repo, "untracked.txt"));
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");

	// When !ctx.hasUI, /undo must never auto-restore
	const nonUi = createMockCtx({ cwd: repo, hasUI: false });
	await harness.runCommand("undo", "", nonUi.ctx);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "broken-state\n");

	// When UI confirm returns false, /undo must not restore
	const cancelled = createMockCtx({ cwd: repo, hasUI: true, confirmResult: false });
	await harness.runCommand("undo", "", cancelled.ctx);
	assert.equal(cancelled.confirms.length, 1);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "broken-state\n");

	// When UI confirm returns true for /undo 1, restores cp-1 (both tracked and previously-captured untracked)
	await harness.runCommand("undo", "1", ctx1.ctx);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "state-1\n");
	assert.equal(readFileSync(path.join(repo, "untracked.txt"), "utf8"), "u-state-1\n");
	// Post-checkpoint untracked file is left untouched
	assert.equal(existsSync(path.join(repo, "post-checkpoint.txt")), true);
});

test("session_before_fork restores on UI confirm and skips when !ctx.hasUI or no matching entry", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);

	writeFileSync(path.join(repo, "tracked.txt"), "fork-point-content\n");
	const { ctx } = createMockCtx({ cwd: repo, leafId: "entry-fork-target", hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);

	// Mutate after turn_start
	writeFileSync(path.join(repo, "tracked.txt"), "later-content\n");

	// Non-matching entryId -> silent no-op
	const unmatched = createMockCtx({ cwd: repo, hasUI: true, selectResult: "Yes, restore code to that point" });
	await harness.emit("session_before_fork", { type: "session_before_fork", entryId: "unknown", position: "at" }, unmatched.ctx);
	assert.equal(unmatched.selects.length, 0);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "later-content\n");

	// !ctx.hasUI -> silent no-op
	const nonUi = createMockCtx({ cwd: repo, hasUI: false, selectResult: "Yes, restore code to that point" });
	await harness.emit("session_before_fork", { type: "session_before_fork", entryId: "entry-fork-target", position: "at" }, nonUi.ctx);
	assert.equal(nonUi.selects.length, 0);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "later-content\n");

	// UI declines -> no restore
	const declined = createMockCtx({ cwd: repo, hasUI: true, selectResult: "No, keep current code" });
	await harness.emit("session_before_fork", { type: "session_before_fork", entryId: "entry-fork-target", position: "at" }, declined.ctx);
	assert.equal(declined.selects.length, 1);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "later-content\n");

	// UI confirms -> restores
	const confirmed = createMockCtx({ cwd: repo, hasUI: true, selectResult: "Yes, restore code to that point" });
	await harness.emit("session_before_fork", { type: "session_before_fork", entryId: "entry-fork-target", position: "at" }, confirmed.ctx);
	assert.equal(confirmed.selects.length, 1);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "fork-point-content\n");
});

test("gracefully no-ops in non-git dir and repo without HEAD", async (t) => {
	const nonGitDir = mkdtempSync(path.join(tmpdir(), "pi-non-git-"));
	t.after(() => rmSync(nonGitDir, { recursive: true, force: true }));

	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);

	// Non-git dir: turn_start and /checkpoint save no-op cleanly
	const nonGitCtx = createMockCtx({ cwd: nonGitDir, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, nonGitCtx.ctx);
	await harness.runCommand("checkpoint", "save test", nonGitCtx.ctx);
	assert.match(nonGitCtx.notifications[0].message, /Not in a git repository/);

	// Empty git repo (no HEAD commit)
	const emptyGitDir = mkdtempSync(path.join(tmpdir(), "pi-empty-git-"));
	t.after(() => rmSync(emptyGitDir, { recursive: true, force: true }));
	git(emptyGitDir, "init");
	const emptyGitCtx = createMockCtx({ cwd: emptyGitDir, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, emptyGitCtx.ctx);
	await harness.runCommand("checkpoint", "save test", emptyGitCtx.ctx);
	assert.match(emptyGitCtx.notifications[0].message, /Not in a git repository with a HEAD commit/);

	// Clean working tree records one baseline; a following manual save is a duplicate, not a clean no-op.
	const cleanRepo = createTempGitRepo(t);
	const cleanCtx = createMockCtx({ cwd: cleanRepo, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, cleanCtx.ctx);
	await harness.runCommand("checkpoint", "save test", cleanCtx.ctx);
	assert.match(cleanCtx.notifications[0].message, /Working tree matches latest checkpoint \[cp-1\]/);
	assert.doesNotMatch(cleanCtx.notifications[0].message, /Working tree is clean/);
});

test("bounded ring caps at 20 checkpoints and session_start/session_shutdown clear state", async (t) => {
	const ring = __test__.createCheckpointRing();
	for (let i = 1; i <= 25; i++) {
		ring.push({
			id: ring.nextId(),
			sha: `sha-${i}`,
			treeSha: `tree-${i}`,
			entryId: `entry-${i}`,
			label: `cp-${i}`,
			createdAt: new Date().toISOString(),
		});
	}
	const list = ring.list();
	assert.equal(list.length, 20);
	assert.equal(list[0].id, "cp-6");
	assert.equal(list[19].id, "cp-25");

	// Also verify session_start / session_shutdown clear checkpoints in the extension
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	writeFileSync(path.join(repo, "tracked.txt"), "dirty\n");
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });
	await harness.runCommand("checkpoint", "save one", ctx);
	await harness.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctx);
	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /No checkpoints recorded/);
});

test("restoreSnapshot reports errors cleanly when git checkout fails", async (t) => {
	const repo = createTempGitRepo(t);
	const res = await __test__.restoreSnapshot(repo, "0000000000000000000000000000000000000000");
	assert.equal(res.ok, false);
	assert.ok(res.error && res.error.length > 0);
});

test("restoreSnapshot removes a tracked file deleted before the checkpoint and keeps post-checkpoint untracked files", async (t) => {
	const repo = createTempGitRepo(t);
	const indexPath = path.join(repo, ".git", "index");

	rmSync(path.join(repo, "tracked.txt"));
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "deleted-before-checkpoint",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "tracked.txt"), "recreated-after\n");
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");
	const indexHashBefore = sha256File(indexPath);

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(existsSync(path.join(repo, "tracked.txt")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");
	assert.equal(sha256File(indexPath), indexHashBefore);
});

test("restoreSnapshot removes a post-checkpoint rename destination and restores the original path", async (t) => {
	const repo = createTempGitRepo(t);
	const indexPath = path.join(repo, ".git", "index");
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-content\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "rename-after-checkpoint",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	git(repo, "mv", "tracked.txt", "renamed.txt");
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");
	const indexHashBefore = sha256File(indexPath);

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-content\n");
	assert.equal(existsSync(path.join(repo, "renamed.txt")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");
	assert.equal(sha256File(indexPath), indexHashBefore);
});

test("restoreSnapshot handles mixed modified, deleted-before-checkpoint, and new untracked files", async (t) => {
	const repo = createTempGitRepo(t);
	writeFileSync(path.join(repo, "extra.txt"), "extra-initial\n");
	git(repo, "add", "extra.txt");
	git(repo, "commit", "-m", "add extra");

	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-tracked\n");
	rmSync(path.join(repo, "extra.txt"));
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "mixed",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "tracked.txt"), "modified-after\n");
	writeFileSync(path.join(repo, "extra.txt"), "recreated-extra\n");
	writeFileSync(path.join(repo, "new-untracked.txt"), "keep-me\n");

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-tracked\n");
	assert.equal(existsSync(path.join(repo, "extra.txt")), false);
	assert.equal(readFileSync(path.join(repo, "new-untracked.txt"), "utf8"), "keep-me\n");
});

test("restoreSnapshot skips an omitted path under a file and keeps the untracked file at the former directory", async (t) => {
	const repo = createTempGitRepo(t);
	mkdirSync(path.join(repo, "dir"));
	writeFileSync(path.join(repo, "dir", "child.txt"), "child\n");
	writeFileSync(path.join(repo, "z.txt"), "z\n");
	git(repo, "add", "dir/child.txt", "z.txt");
	git(repo, "commit", "-m", "add dir/child and z");

	rmSync(path.join(repo, "dir"), { recursive: true, force: true });
	rmSync(path.join(repo, "z.txt"));
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "file-replaces-dir",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "z.txt"), "recreated-z\n");
	writeFileSync(path.join(repo, "dir"), "untracked-file-at-dir\n");

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true, res.error);
	assert.equal(existsSync(path.join(repo, "z.txt")), false);
	assert.equal(readFileSync(path.join(repo, "dir"), "utf8"), "untracked-file-at-dir\n");
});

test("restoreSnapshot deletes earlier omitted files and keeps the captured file at dir", async (t) => {
	const repo = createTempGitRepo(t);
	mkdirSync(path.join(repo, "dir"));
	writeFileSync(path.join(repo, "dir", "child.txt"), "child\n");
	writeFileSync(path.join(repo, "a.txt"), "a\n");
	git(repo, "add", "dir/child.txt", "a.txt");
	git(repo, "commit", "-m", "add dir/child and a");

	rmSync(path.join(repo, "dir"), { recursive: true, force: true });
	rmSync(path.join(repo, "a.txt"));
	writeFileSync(path.join(repo, "dir"), "captured-file-at-dir\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "captured-file-omits-a",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");
	const captured = git(repo, "ls-tree", "-r", "--name-only", cap.checkpoint.sha).split("\n");
	assert.ok(captured.includes("dir"));
	assert.ok(!captured.includes("a.txt"));

	writeFileSync(path.join(repo, "a.txt"), "recreated-a\n");
	writeFileSync(path.join(repo, "dir"), "mutated-after-capture\n");

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true, res.error);
	assert.equal(existsSync(path.join(repo, "a.txt")), false);
	assert.equal(readFileSync(path.join(repo, "dir"), "utf8"), "captured-file-at-dir\n");
});

test("restoreSnapshot with an invalid sha does not delete an existing tracked file", async (t) => {
	const repo = createTempGitRepo(t);
	const res = await __test__.restoreSnapshot(repo, "0".repeat(40));
	assert.equal(res.ok, false);
	assert.ok(res.error && res.error.length > 0);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "initial\n");
});

test("restoreSnapshot restores a checkpoint whose tree has no tracked files without a pathspec failure", async (t) => {
	const repo = createTempGitRepo(t);
	rmSync(path.join(repo, "tracked.txt"));
	rmSync(path.join(repo, ".gitignore"));
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "all-deleted",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");
	assert.equal(git(repo, "ls-tree", "-r", "--name-only", cap.checkpoint.sha), "");

	writeFileSync(path.join(repo, "tracked.txt"), "recreated\n");
	writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n");
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");

	const res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(existsSync(path.join(repo, "tracked.txt")), false);
	assert.equal(existsSync(path.join(repo, ".gitignore")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");
});

test("restoreSnapshot is idempotent and succeeds when run twice", async (t) => {
	const repo = createTempGitRepo(t);
	writeFileSync(path.join(repo, "extra.txt"), "extra-initial\n");
	git(repo, "add", "extra.txt");
	git(repo, "commit", "-m", "add extra");

	rmSync(path.join(repo, "extra.txt"));
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-content\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "idempotent",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "extra.txt"), "recreated-extra\n");
	writeFileSync(path.join(repo, "tracked.txt"), "mutated\n");
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");

	const first = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(first.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-content\n");
	assert.equal(existsSync(path.join(repo, "extra.txt")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");

	const second = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	assert.equal(second.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-content\n");
	assert.equal(existsSync(path.join(repo, "extra.txt")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");
});

test("restoreSnapshot from a nested directory removes a root tracked file deleted before the checkpoint", async (t) => {
	const repo = createTempGitRepo(t);
	const subDir = path.join(repo, "nested", "sub");
	mkdirSync(subDir, { recursive: true });
	const indexPath = path.join(repo, ".git", "index");

	writeFileSync(path.join(repo, "staged-root.txt"), "staged-initial\n");
	git(repo, "add", "staged-root.txt");
	rmSync(path.join(repo, "staged-root.txt"));
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-state\n");
	writeFileSync(path.join(subDir, "sub.txt"), "sub-checkpoint\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "nested-delete",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "staged-root.txt"), "recreated-root\n");
	writeFileSync(path.join(subDir, "post-checkpoint.txt"), "keep-me\n");
	const indexHashBefore = sha256File(indexPath);

	const res = await __test__.restoreSnapshot(subDir, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(existsSync(path.join(repo, "staged-root.txt")), false);
	assert.equal(readFileSync(path.join(subDir, "post-checkpoint.txt"), "utf8"), "keep-me\n");
	assert.equal(readFileSync(path.join(subDir, "sub.txt"), "utf8"), "sub-checkpoint\n");
	assert.equal(sha256File(indexPath), indexHashBefore);
});

test("restoreSnapshot from an empty nested directory keeps checkpoint root files and removes git rm'd root files", async (t) => {
	const repo = createTempGitRepo(t);
	const subDir = path.join(repo, "nested", "sub");
	mkdirSync(subDir, { recursive: true });
	const indexPath = path.join(repo, ".git", "index");

	writeFileSync(path.join(repo, "git-rm-root.txt"), "root-initial\n");
	git(repo, "add", "git-rm-root.txt");
	git(repo, "commit", "-m", "add root file");

	git(repo, "rm", "git-rm-root.txt");
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-root\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "nested-empty-listing",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "git-rm-root.txt"), "recreated-root\n");
	writeFileSync(path.join(repo, "post-checkpoint.txt"), "keep-me\n");
	const indexHashBefore = sha256File(indexPath);

	const res = await __test__.restoreSnapshot(subDir, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-root\n");
	assert.equal(existsSync(path.join(repo, "git-rm-root.txt")), false);
	assert.equal(readFileSync(path.join(repo, "post-checkpoint.txt"), "utf8"), "keep-me\n");
	assert.equal(sha256File(indexPath), indexHashBefore);
});

test("restoreSnapshot deletes nothing when checkout fails", async (t) => {
	const repo = createTempGitRepo(t);

	writeFileSync(path.join(repo, "extra.txt"), "extra-initial\n");
	git(repo, "add", "extra.txt");
	git(repo, "commit", "-m", "add extra");

	git(repo, "rm", "extra.txt");
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-tracked\n");
	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "checkout-fails",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	writeFileSync(path.join(repo, "extra.txt"), "recreated-extra\n");
	rmSync(path.join(repo, "tracked.txt"));
	mkdirSync(path.join(repo, "tracked.txt"));
	writeFileSync(path.join(repo, "tracked.txt", "blocker.txt"), "block checkout\n");
	const blockerDir = path.join(repo, "tracked.txt");
	chmodSync(blockerDir, 0o555);
	let res;
	try {
		res = await __test__.restoreSnapshot(repo, cap.checkpoint.sha);
	} finally {
		chmodSync(blockerDir, 0o755);
	}
	assert.equal(res.ok, false);
	assert.equal(readFileSync(path.join(repo, "extra.txt"), "utf8"), "recreated-extra\n");
});

test("restoreSnapshot preserves .git/index and restores root files from a subdirectory", async (t) => {
	const repo = createTempGitRepo(t);
	const subDir = path.join(repo, "nested", "sub");
	mkdirSync(subDir, { recursive: true });
	writeFileSync(path.join(repo, "tracked.txt"), "checkpoint-root\n");
	writeFileSync(path.join(subDir, "sub.txt"), "checkpoint-sub\n");

	const cap = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "subdir-test",
		nextId: () => "cp-1",
	});
	assert.equal(cap.status, "created");

	// Mutate both root and subdir files, record .git/index hash before restore
	writeFileSync(path.join(repo, "tracked.txt"), "mutated-root\n");
	writeFileSync(path.join(subDir, "sub.txt"), "mutated-sub\n");
	const indexHashBefore = sha256File(path.join(repo, ".git", "index"));

	// Restore from subdirectory
	const res = await __test__.restoreSnapshot(subDir, cap.checkpoint.sha);
	assert.equal(res.ok, true);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "checkpoint-root\n");
	assert.equal(readFileSync(path.join(subDir, "sub.txt"), "utf8"), "checkpoint-sub\n");
	assert.equal(sha256File(path.join(repo, ".git", "index")), indexHashBefore);
	assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
});

function looseObjectCount(cwd: string): number {
	const summary = git(cwd, "count-objects");
	const match = /^(\d+) objects/.exec(summary);
	assert.ok(match, `Unexpected count-objects output: ${summary}`);
	return Number(match[1]);
}

test("clean tree with an empty ring records one commit-tree baseline and a second clean capture is a duplicate", async (t) => {
	const repo = createTempGitRepo(t);
	const headSha = git(repo, "rev-parse", "HEAD");
	const headTree = git(repo, "rev-parse", "HEAD^{tree}");

	const direct = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "clean-direct",
		nextId: () => "cp-direct",
	});
	assert.equal(direct.status, "created");
	assert.equal(direct.checkpoint.treeSha, headTree);
	assert.notEqual(direct.checkpoint.sha, headSha);
	assert.equal(git(repo, "cat-file", "-t", direct.checkpoint.sha), "commit");
	assert.equal(git(repo, "rev-parse", `${direct.checkpoint.sha}^{tree}`), headTree);

	const objectsAfterBaseline = looseObjectCount(repo);
	const duplicate = await __test__.captureShadowSnapshot({
		cwd: repo,
		label: "clean-again",
		lastTreeSha: direct.checkpoint.treeSha,
		lastCheckpoint: direct.checkpoint,
		nextId: () => "cp-should-not-exist",
	});
	assert.equal(duplicate.status, "duplicate");
	assert.equal(duplicate.checkpoint.id, direct.checkpoint.id);
	assert.equal(duplicate.checkpoint.sha, direct.checkpoint.sha);
	assert.equal(looseObjectCount(repo), objectsAfterBaseline);

	writeFileSync(path.join(repo, "tracked.txt"), "edited-after-clean\n");
	const restored = await __test__.restoreSnapshot(repo, direct.checkpoint.sha);
	assert.equal(restored.ok, true, restored.error);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "initial\n");
});

test("turn_start on a clean empty ring records one baseline, does not append a second, and /undo restores the clean bytes", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const { ctx, notifications } = createMockCtx({
		cwd: repo,
		hasUI: true,
		confirmResult: true,
		leafId: "clean-entry",
	});

	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);
	assert.equal(notifications.length, 0);

	writeFileSync(path.join(repo, "tracked.txt"), "edited-after-clean-start\n");
	await harness.runCommand("undo", "", ctx);
	assert.ok(
		!notifications.some((note) => note.message.includes("No checkpoints available")),
		`expected a clean baseline checkpoint, got: ${notifications.map((note) => note.message).join(" | ")}`,
	);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "initial\n");

	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(notifications[1].message, /cp-2/);

	await harness.emit("turn_start", { type: "turn_start", turnIndex: 1 }, ctx);
	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[2].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(notifications[2].message, /cp-2/);
});

test("manual /checkpoint on a clean empty ring reports the saved checkpoint", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });

	await harness.runCommand("checkpoint", "save baseline", ctx);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].message, /Checkpoint \[cp-1\] saved: baseline/);
	assert.doesNotMatch(notifications[0].message, /Working tree is clean/);
	assert.equal(notifications[0].level, "info");
});

test("a dirty baseline restores the dirty bytes, not HEAD", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	writeFileSync(path.join(repo, "tracked.txt"), "dirty-baseline\n");
	const { ctx } = createMockCtx({ cwd: repo, hasUI: true, confirmResult: true });

	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);
	writeFileSync(path.join(repo, "tracked.txt"), "later-edit\n");
	await harness.runCommand("undo", "", ctx);
	assert.equal(readFileSync(path.join(repo, "tracked.txt"), "utf8"), "dirty-baseline\n");
});

function createEmbeddedRepoFault(t: test.TestContext): string {
	const repo = createTempGitRepo(t);
	const nested = path.join(repo, "nested");
	mkdirSync(nested);
	git(nested, "init");
	return repo;
}

test("turn_start on an embedded repo with no commit notifies capture failure, pushes nothing, and fulfills", async (t) => {
	const repo = createEmbeddedRepoFault(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });

	await assert.doesNotReject(() => harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx));
	assert.ok(
		notifications.some((note) => note.message.startsWith("Checkpoint capture failed: ")),
		`expected capture-failure notify, got: ${JSON.stringify(notifications)}`,
	);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].level, "error");
	assert.match(notifications[0].message, /does not have a commit checked out/);

	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /No checkpoints recorded/);
});

test("turn_start does not notify for a non-git directory or a repo without HEAD", async (t) => {
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);

	const nonGitDir = mkdtempSync(path.join(tmpdir(), "pi-non-git-turn-"));
	t.after(() => rmSync(nonGitDir, { recursive: true, force: true }));
	const nonGitCtx = createMockCtx({ cwd: nonGitDir, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, nonGitCtx.ctx);
	assert.equal(nonGitCtx.notifications.length, 0);

	const emptyGitDir = mkdtempSync(path.join(tmpdir(), "pi-empty-git-turn-"));
	t.after(() => rmSync(emptyGitDir, { recursive: true, force: true }));
	git(emptyGitDir, "init");
	const emptyCtx = createMockCtx({ cwd: emptyGitDir, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, emptyCtx.ctx);
	assert.equal(emptyCtx.notifications.length, 0);
});

test("turn_start reports a thrown capture with the capture-failure prefix, pushes nothing, and fulfills", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi, async () => {
		throw new Error("EIO: filesystem failure");
	});
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });

	await assert.doesNotReject(() => harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx));
	assert.ok(
		notifications.some((note) => note.message.startsWith("Checkpoint capture failed: ")),
		`expected capture-failure notify, got: ${JSON.stringify(notifications)}`,
	);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].level, "error");
	assert.match(notifications[0].message, /EIO: filesystem failure/);

	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /No checkpoints recorded/);
});

test("manual /checkpoint reports a thrown capture with the capture-failure prefix and pushes nothing", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi, async () => {
		throw new Error("EIO: filesystem failure");
	});
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });

	await assert.doesNotReject(() => harness.runCommand("checkpoint", "save manual", ctx));
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].message, /^Checkpoint capture failed: /);
	assert.match(notifications[0].message, /EIO: filesystem failure/);
	assert.equal(notifications[0].level, "error");

	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[1].message, /No checkpoints recorded/);
});

test("duplicate clean turns at distinct leaf IDs share one baseline and restore from either fork", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const statuses: string[] = [];
	const checkpointIds: string[] = [];
	gitCheckpointExtension(harness.pi, async (options) => {
		const res = await __test__.captureShadowSnapshot(options);
		statuses.push(res.status);
		if (res.status === "created" || res.status === "duplicate") {
			checkpointIds.push(res.checkpoint.id);
		}
		return res;
	});

	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");
	const ctxA = createMockCtx({ cwd: repo, leafId: "leaf-A" });
	const ctxB = createMockCtx({ cwd: repo, leafId: "leaf-B" });

	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctxA.ctx);
	const objectsAfterBaseline = looseObjectCount(repo);
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 1 }, ctxB.ctx);

	assert.deepEqual(statuses, ["created", "duplicate"]);
	assert.deepEqual(checkpointIds, ["cp-1", "cp-1"]);
	assert.equal(looseObjectCount(repo), objectsAfterBaseline);

	await harness.runCommand("checkpoint", "list", ctxA.ctx);
	assert.match(ctxA.notifications[0].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(ctxA.notifications[0].message, /cp-2/);
	assert.equal(
		ctxA.notifications[0].message.split("\n").filter((line) => /^\d+\./.test(line)).length,
		1,
	);

	// Edit before forking at A: declining keeps the edit, accepting restores clean bytes.
	writeFileSync(trackedPath, "edit-before-fork-a\n");
	const forkADecline = createMockCtx({ cwd: repo, hasUI: true, selectResult: "No, keep current code" });
	await harness.emit(
		"session_before_fork",
		{ type: "session_before_fork", entryId: "leaf-A", position: "at" },
		forkADecline.ctx,
	);
	assert.equal(forkADecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-a\n");

	const forkAAccept = createMockCtx({ cwd: repo, hasUI: true, selectResult: "Yes, restore code to that point" });
	await harness.emit(
		"session_before_fork",
		{ type: "session_before_fork", entryId: "leaf-A", position: "at" },
		forkAAccept.ctx,
	);
	assert.equal(forkAAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);

	// Edit before forking at B: both decline and accept offer the same baseline.
	writeFileSync(trackedPath, "edit-before-fork-b\n");
	const forkBDecline = createMockCtx({ cwd: repo, hasUI: true, selectResult: "No, keep current code" });
	await harness.emit(
		"session_before_fork",
		{ type: "session_before_fork", entryId: "leaf-B", position: "at" },
		forkBDecline.ctx,
	);
	assert.equal(forkBDecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-b\n");

	const forkBAccept = createMockCtx({ cwd: repo, hasUI: true, selectResult: "Yes, restore code to that point" });
	await harness.emit(
		"session_before_fork",
		{ type: "session_before_fork", entryId: "leaf-B", position: "at" },
		forkBAccept.ctx,
	);
	assert.equal(forkBAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("eviction removes duplicate-turn fork associations for original and alias leaf IDs", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");

	await harness.emit(
		"turn_start",
		{ type: "turn_start", turnIndex: 0 },
		createMockCtx({ cwd: repo, leafId: "leaf-A" }).ctx,
	);
	await harness.emit(
		"turn_start",
		{ type: "turn_start", turnIndex: 1 },
		createMockCtx({ cwd: repo, leafId: "leaf-B" }).ctx,
	);

	for (const entryId of ["leaf-A", "leaf-B"]) {
		const fork = createMockCtx({ cwd: repo, hasUI: true, selectResult: "No, keep current code" });
		await harness.emit(
			"session_before_fork",
			{ type: "session_before_fork", entryId, position: "at" },
			fork.ctx,
		);
		assert.equal(fork.selects.length, 1, `expected ${entryId} to resolve before eviction`);
	}

	for (let i = 0; i < 20; i++) {
		writeFileSync(trackedPath, `newer-state-${i}\n`);
		await harness.emit(
			"turn_start",
			{ type: "turn_start", turnIndex: i + 2 },
			createMockCtx({ cwd: repo, leafId: `newer-leaf-${i}` }).ctx,
		);
	}

	const listCtx = createMockCtx({ cwd: repo });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.doesNotMatch(listCtx.notifications[0].message, /\[cp-1\]/);
	assert.match(listCtx.notifications[0].message, /\[cp-21\]/);

	const beforeForks = readFileSync(trackedPath, "utf8");
	for (const entryId of ["leaf-A", "leaf-B"]) {
		const fork = createMockCtx({ cwd: repo, hasUI: true, selectResult: "Yes, restore code to that point" });
		await harness.emit(
			"session_before_fork",
			{ type: "session_before_fork", entryId, position: "at" },
			fork.ctx,
		);
		assert.equal(fork.selects.length, 0, `expected ${entryId} not to resolve after eviction`);
		assert.equal(readFileSync(trackedPath, "utf8"), beforeForks);
	}
});

test("session reset clears duplicate-turn associations without relying on eviction", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	const startCleanTurn = async (leafId: string, turnIndex: number) => {
		const ctx = createMockCtx({ cwd: repo, leafId });
		await harness.emit("turn_start", { type: "turn_start", turnIndex }, ctx.ctx);
	};
	const fork = async (entryId: string, selectResult: string) => {
		const ctx = createMockCtx({ cwd: repo, hasUI: true, selectResult });
		await harness.emit(
			"session_before_fork",
			{ type: "session_before_fork", entryId, position: "at" },
			ctx.ctx,
		);
		return ctx;
	};

	await startCleanTurn("old-A", 0);
	await startCleanTurn("old-B", 1);
	await harness.emit("session_start", { type: "session_start" }, createMockCtx({ cwd: repo }).ctx);

	// Fresh pair shares a retained baseline without any eviction.
	await startCleanTurn("new-C", 0);
	await startCleanTurn("new-D", 1);

	const listCtx = createMockCtx({ cwd: repo });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.match(listCtx.notifications[0].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(listCtx.notifications[0].message, /cp-2/);

	writeFileSync(trackedPath, "edited-after-reset\n");
	for (const oldId of ["old-A", "old-B"]) {
		const oldFork = await fork(oldId, "Yes, restore code to that point");
		assert.equal(oldFork.selects.length, 0, `expected stale ${oldId} association cleared on session reset`);
	}
	for (const newId of ["new-C", "new-D"]) {
		const retainedFork = await fork(newId, "No, keep current code");
		assert.equal(retainedFork.selects.length, 1, `expected ${newId} to resolve after reset`);
	}
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-after-reset\n");

	const accept = await fork("new-D", "Yes, restore code to that point");
	assert.equal(accept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

type RuntimeSessionEntry = {
	type: "message";
	id: string;
	parentId: string | null;
	timestamp: string;
	message: { role: "user" | "assistant" | "system"; content: string; timestamp: number };
};

function createRuntimeSession() {
	const entries = new Map<string, RuntimeSessionEntry>();
	let leafId: string | null = null;

	const append = (role: "user" | "assistant" | "system", id: string, text: string) => {
		const entry: RuntimeSessionEntry = {
			type: "message",
			id,
			parentId: leafId,
			timestamp: new Date().toISOString(),
			message: { role, content: text, timestamp: Date.now() },
		};
		entries.set(id, entry);
		leafId = id;
		return entry;
	};

	return {
		entries,
		getLeafEntry: () => (leafId ? entries.get(leafId) : undefined),
		getLeafId: () => leafId,
		getEntry: (id: string) => entries.get(id),
		appendUser: (id: string, text: string) => append("user", id, text),
		appendAssistant: (id: string, text: string) => append("assistant", id, text),
		appendSystem: (id: string, text: string) => append("system", id, text),
		setLeaf: (id: string | null) => {
			leafId = id;
		},
	};
}

async function emitRuntimePrompt(
	harness: Awaited<ReturnType<typeof createMockPi>>,
	options: {
		cwd: string;
		session: ReturnType<typeof createRuntimeSession>;
		turnIndex: number;
		userId: string;
		assistantId: string;
		text: string;
		postPersistenceEvent?: boolean;
		appendAssistant?: boolean;
	},
) {
	const ctx = createMockCtx({ cwd: options.cwd, hasUI: true, sessionManager: options.session });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: options.turnIndex }, ctx.ctx);
	const userMessage = { role: "user", content: options.text, timestamp: Date.now() };
	await harness.emit("message_start", { type: "message_start", message: userMessage }, ctx.ctx);
	// Pi persists the incoming user message only after dispatching message_end.
	await harness.emit("message_end", { type: "message_end", message: userMessage }, ctx.ctx);
	options.session.appendUser(options.userId, options.text);
	if (options.postPersistenceEvent !== false) {
		await harness.emit(
			"message_start",
			{ type: "message_start", message: { role: "assistant", content: "" } },
			ctx.ctx,
		);
	}
	if (options.appendAssistant !== false) {
		options.session.appendAssistant(options.assistantId, "done");
	}
	return ctx;
}

async function emitRuntimePromptWithSystem(
	harness: Awaited<ReturnType<typeof createMockPi>>,
	options: {
		cwd: string;
		session: ReturnType<typeof createRuntimeSession>;
		turnIndex: number;
		systemId: string;
		userId: string;
		assistantId: string;
		text: string;
	},
) {
	const ctx = createMockCtx({ cwd: options.cwd, hasUI: true, sessionManager: options.session });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: options.turnIndex }, ctx.ctx);
	// Pi persists a system update after turn_start on a first prompt or loadout change,
	// so the user entry is parented to the system entry rather than the pre-turn leaf.
	const systemMessage = { role: "system", content: "updated loadout", timestamp: Date.now() };
	await harness.emit("message_end", { type: "message_end", message: systemMessage }, ctx.ctx);
	options.session.appendSystem(options.systemId, "updated loadout");
	const userMessage = { role: "user", content: options.text, timestamp: Date.now() };
	await harness.emit("message_start", { type: "message_start", message: userMessage }, ctx.ctx);
	await harness.emit("message_end", { type: "message_end", message: userMessage }, ctx.ctx);
	options.session.appendUser(options.userId, options.text);
	options.session.appendAssistant(options.assistantId, "done");
	return ctx;
}

async function emitRuntimeFork(
	harness: Awaited<ReturnType<typeof createMockPi>>,
	options: {
		cwd: string;
		session: ReturnType<typeof createRuntimeSession>;
		entryId: string;
		position?: "before" | "at";
		selectResult: string;
	},
) {
	const ctx = createMockCtx({
		cwd: options.cwd,
		hasUI: true,
		sessionManager: options.session,
		selectResult: options.selectResult,
	});
	await harness.emit(
		"session_before_fork",
		{ type: "session_before_fork", entryId: options.entryId, position: options.position ?? "before" },
		ctx.ctx,
	);
	return ctx;
}

test("real prompts associate first and duplicate clean turns with user message IDs for forks before prompt", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	const statuses: string[] = [];
	const checkpointIds: string[] = [];
	gitCheckpointExtension(harness.pi, async (options) => {
		const res = await __test__.captureShadowSnapshot(options);
		statuses.push(res.status);
		if (res.status === "created" || res.status === "duplicate") checkpointIds.push(res.checkpoint.id);
		return res;
	});

	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	// First prompt: turn_start sees no previous leaf. Second prompt is a clean duplicate.
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		userId: "user-A",
		assistantId: "assistant-A",
		text: "first prompt",
	});
	const objectsAfterBaseline = looseObjectCount(repo);
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 1,
		userId: "user-B",
		assistantId: "assistant-B",
		text: "second prompt",
	});

	assert.deepEqual(statuses, ["created", "duplicate"]);
	assert.deepEqual(checkpointIds, ["cp-1", "cp-1"]);
	assert.equal(looseObjectCount(repo), objectsAfterBaseline);

	const listCtx = createMockCtx({ cwd: repo, sessionManager: session });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.match(listCtx.notifications[0].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(listCtx.notifications[0].message, /cp-2/);

	// Edit before forking at user-A: declining keeps the edit, accepting restores clean bytes.
	writeFileSync(trackedPath, "edit-before-fork-a\n");
	const forkADecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-A",
		selectResult: "No, keep current code",
	});
	assert.equal(forkADecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-a\n");

	const forkAAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-A",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkAAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);

	// Edit before forking at user-B: both IDs share the same baseline.
	writeFileSync(trackedPath, "edit-before-fork-b\n");
	const forkBDecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-B",
		selectResult: "No, keep current code",
	});
	assert.equal(forkBDecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-b\n");

	const forkBAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-B",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkBAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("before fork at an assistant alias from a duplicate clean turn does not prompt or restore", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		userId: "user-A",
		assistantId: "assistant-A",
		text: "first prompt",
	});
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 1,
		userId: "user-B",
		assistantId: "assistant-B",
		text: "second prompt",
	});

	// The duplicate turn associated assistant-A as an alias of the shared baseline.
	writeFileSync(trackedPath, "edited-before-assistant-fork\n");
	const beforeAssistant = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "assistant-A",
		position: "before",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(beforeAssistant.selects.length, 0);
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-before-assistant-fork\n");

	const atAssistant = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "assistant-A",
		position: "at",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(atAssistant.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("real prompt lookup resolves pending user associations without a post-persistence event", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	// First prompt: no leaf at turn_start and no post-persistence event before lookup.
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		userId: "user-lookup-A",
		assistantId: "assistant-lookup-A",
		text: "first prompt",
		postPersistenceEvent: false,
		appendAssistant: false,
	});

	writeFileSync(trackedPath, "edit-before-lookup-a\n");
	const forkADecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-lookup-A",
		selectResult: "No, keep current code",
	});
	assert.equal(forkADecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-lookup-a\n");

	const forkAAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-lookup-A",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkAAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);

	// Second clean turn leaves the previous user entry as leaf; its duplicate also resolves at lookup.
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 1,
		userId: "user-lookup-B",
		assistantId: "assistant-lookup-B",
		text: "second prompt",
		postPersistenceEvent: false,
		appendAssistant: false,
	});
	writeFileSync(trackedPath, "edit-before-lookup-b\n");
	const forkBDecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-lookup-B",
		selectResult: "No, keep current code",
	});
	assert.equal(forkBDecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-lookup-b\n");

	const forkBAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-lookup-B",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkBAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("real prompt does not associate a new checkpoint with the preceding user message", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const initialBytes = readFileSync(trackedPath, "utf8");

	// Leave user-A as the leaf so the next turn_start sees the preceding user entry.
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		userId: "user-A",
		assistantId: "assistant-A",
		text: "first prompt",
		appendAssistant: false,
	});
	assert.equal(session.getLeafEntry()?.id, "user-A");

	writeFileSync(trackedPath, "state-before-b\n");
	const ctxB = createMockCtx({ cwd: repo, hasUI: true, sessionManager: session });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 1 }, ctxB.ctx);
	const userBMessage = { role: "user", content: "second prompt", timestamp: Date.now() };
	await harness.emit("message_start", { type: "message_start", message: userBMessage }, ctxB.ctx);
	// message_end fires before Pi appends user-B and still sees user-A as the leaf.
	await harness.emit("message_end", { type: "message_end", message: userBMessage }, ctxB.ctx);

	// Forking before user-A must still restore the first checkpoint, not state-before-b.
	const forkA = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-A",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkA.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), initialBytes);

	session.appendUser("user-B", "second prompt");
	await harness.emit(
		"message_start",
		{ type: "message_start", message: { role: "assistant", content: "" } },
		ctxB.ctx,
	);
	const forkB = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-B",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkB.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "state-before-b\n");
});

test("real prompt user associations are evicted with their shared baseline", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");

	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		userId: "user-A",
		assistantId: "assistant-A",
		text: "first prompt",
	});
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session,
		turnIndex: 1,
		userId: "user-B",
		assistantId: "assistant-B",
		text: "second prompt",
	});

	for (const entryId of ["user-A", "user-B"]) {
		const fork = await emitRuntimeFork(harness, {
			cwd: repo,
			session,
			entryId,
			selectResult: "No, keep current code",
		});
		assert.equal(fork.selects.length, 1, `expected ${entryId} to resolve before eviction`);
	}

	for (let i = 0; i < 20; i++) {
		writeFileSync(trackedPath, `newer-state-${i}\n`);
		await emitRuntimePrompt(harness, {
			cwd: repo,
			session,
			turnIndex: i + 2,
			userId: `newer-user-${i}`,
			assistantId: `newer-assistant-${i}`,
			text: `newer prompt ${i}`,
		});
	}

	const listCtx = createMockCtx({ cwd: repo, sessionManager: session });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.doesNotMatch(listCtx.notifications[0].message, /\[cp-1\]/);
	assert.match(listCtx.notifications[0].message, /\[cp-21\]/);

	const beforeForks = readFileSync(trackedPath, "utf8");
	for (const entryId of ["user-A", "user-B"]) {
		const fork = await emitRuntimeFork(harness, {
			cwd: repo,
			session,
			entryId,
			selectResult: "Yes, restore code to that point",
		});
		assert.equal(fork.selects.length, 0, `expected ${entryId} not to resolve after eviction`);
		assert.equal(readFileSync(trackedPath, "utf8"), beforeForks);
	}
});

test("fork before a user prompt traverses persisted system updates from the pre-turn anchor", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	const statuses: string[] = [];
	const checkpointIds: string[] = [];
	gitCheckpointExtension(harness.pi, async (options) => {
		const res = await __test__.captureShadowSnapshot(options);
		statuses.push(res.status);
		if (res.status === "created" || res.status === "duplicate") checkpointIds.push(res.checkpoint.id);
		return res;
	});

	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	// First clean prompt: turn_start sees no leaf, then Pi persists a system update before the user.
	await emitRuntimePromptWithSystem(harness, {
		cwd: repo,
		session,
		turnIndex: 0,
		systemId: "system-A",
		userId: "user-A",
		assistantId: "assistant-A",
		text: "first prompt",
	});
	const objectsAfterBaseline = looseObjectCount(repo);

	writeFileSync(trackedPath, "edit-before-fork-a\n");
	const forkADecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-A",
		selectResult: "No, keep current code",
	});
	assert.equal(forkADecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-a\n");

	const forkAAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-A",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkAAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);

	// Duplicate clean turn after a loadout change: system-B sits between assistant-A and user-B.
	await emitRuntimePromptWithSystem(harness, {
		cwd: repo,
		session,
		turnIndex: 1,
		systemId: "system-B",
		userId: "user-B",
		assistantId: "assistant-B",
		text: "second prompt",
	});

	assert.deepEqual(statuses, ["created", "duplicate"]);
	assert.deepEqual(checkpointIds, ["cp-1", "cp-1"]);
	assert.equal(looseObjectCount(repo), objectsAfterBaseline);

	const listCtx = createMockCtx({ cwd: repo, sessionManager: session });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.match(listCtx.notifications[0].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(listCtx.notifications[0].message, /cp-2/);

	writeFileSync(trackedPath, "edit-before-fork-b\n");
	const forkBDecline = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-B",
		selectResult: "No, keep current code",
	});
	assert.equal(forkBDecline.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), "edit-before-fork-b\n");

	const forkBAccept = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-B",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(forkBAccept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("fork before a user entry does not traverse unrelated non-system entries to the pre-turn anchor", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");

	session.appendAssistant("anchor-assistant", "prior assistant");
	await harness.emit(
		"turn_start",
		{ type: "turn_start", turnIndex: 0 },
		createMockCtx({ cwd: repo, hasUI: true, sessionManager: session }).ctx,
	);
	writeFileSync(trackedPath, "edited-before-unrelated-fork\n");
	session.appendSystem("system-update", "updated loadout");
	session.appendAssistant("unrelated-assistant", "unrelated branch");
	session.appendUser("user-after-unrelated-assistant", "prompt");

	const assistantBranch = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-after-unrelated-assistant",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(assistantBranch.selects.length, 0);
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-before-unrelated-fork\n");

	session.appendUser("user-after-unrelated-user", "next prompt");
	const userBranch = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-after-unrelated-user",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(userBranch.selects.length, 0);
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-before-unrelated-fork\n");
});

test("unknown and non-user before-position fork IDs do not consume pending associations or restore", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	const session = createRuntimeSession();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	await harness.emit(
		"turn_start",
		{ type: "turn_start", turnIndex: 0 },
		createMockCtx({ cwd: repo, hasUI: true, sessionManager: session }).ctx,
	);
	session.appendSystem("system-update", "updated loadout");
	writeFileSync(trackedPath, "edited-before-unknown-fork\n");

	const unknownFork = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "missing-user",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(unknownFork.selects.length, 0);
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-before-unknown-fork\n");

	const systemFork = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "system-update",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(systemFork.selects.length, 0);
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-before-unknown-fork\n");

	// The real subsequent user still resolves the pending baseline through the system entry.
	session.appendUser("user-real", "real prompt");
	session.appendAssistant("assistant-real", "done");
	const realFork = await emitRuntimeFork(harness, {
		cwd: repo,
		session,
		entryId: "user-real",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(realFork.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});

test("session reset clears real user-message associations without relying on eviction", async (t) => {
	const repo = createTempGitRepo(t);
	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const trackedPath = path.join(repo, "tracked.txt");
	const cleanBytes = readFileSync(trackedPath, "utf8");

	const oldSession = createRuntimeSession();
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session: oldSession,
		turnIndex: 0,
		userId: "old-A",
		assistantId: "old-assistant-A",
		text: "first old prompt",
	});
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session: oldSession,
		turnIndex: 1,
		userId: "old-B",
		assistantId: "old-assistant-B",
		text: "second old prompt",
	});

	await harness.emit(
		"session_start",
		{ type: "session_start" },
		createMockCtx({ cwd: repo, sessionManager: createRuntimeSession() }).ctx,
	);

	const newSession = createRuntimeSession();
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session: newSession,
		turnIndex: 0,
		userId: "new-C",
		assistantId: "new-assistant-C",
		text: "first new prompt",
	});
	await emitRuntimePrompt(harness, {
		cwd: repo,
		session: newSession,
		turnIndex: 1,
		userId: "new-D",
		assistantId: "new-assistant-D",
		text: "second new prompt",
	});

	const listCtx = createMockCtx({ cwd: repo, sessionManager: newSession });
	await harness.runCommand("checkpoint", "list", listCtx.ctx);
	assert.match(listCtx.notifications[0].message, /\[cp-1\] turn-0/);
	assert.doesNotMatch(listCtx.notifications[0].message, /cp-2/);

	writeFileSync(trackedPath, "edited-after-reset\n");
	for (const [session, entryId] of [
		[oldSession, "old-A"],
		[oldSession, "old-B"],
	] as const) {
		const oldFork = await emitRuntimeFork(harness, {
			cwd: repo,
			session,
			entryId,
			selectResult: "Yes, restore code to that point",
		});
		assert.equal(oldFork.selects.length, 0, `expected stale ${entryId} association cleared on session reset`);
	}

	for (const entryId of ["new-C", "new-D"]) {
		const retainedFork = await emitRuntimeFork(harness, {
			cwd: repo,
			session: newSession,
			entryId,
			selectResult: "No, keep current code",
		});
		assert.equal(retainedFork.selects.length, 1, `expected ${entryId} to resolve after reset`);
	}
	assert.equal(readFileSync(trackedPath, "utf8"), "edited-after-reset\n");

	const accept = await emitRuntimeFork(harness, {
		cwd: repo,
		session: newSession,
		entryId: "new-D",
		selectResult: "Yes, restore code to that point",
	});
	assert.equal(accept.selects.length, 1);
	assert.equal(readFileSync(trackedPath, "utf8"), cleanBytes);
});


function createGitShim(t: test.TestContext, options: { failCommand?: string } = {}) {
	const shimDir = mkdtempSync(path.join(tmpdir(), "pi-git-shim-"));
	t.after(() => rmSync(shimDir, { recursive: true, force: true }));
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const logPath = path.join(shimDir, "git.log");
	const scriptPath = path.join(shimDir, "git");
	const failCommand = options.failCommand ?? "";
	const failCheck = failCommand
		? `if [ "$1" = "${failCommand}" ]; then echo "fatal: simulated $1 failure" >&2; exit 1; fi`
		: "";
	writeFileSync(
		scriptPath,
		`#!/bin/sh
{ printf '%s\\t%s\\t' "\${GIT_INDEX_FILE:-}" "$PWD"; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\n'; } >> "${logPath}"
${failCheck}
exec "${realGit}" "$@"
`,
		{ mode: 0o755 },
	);
	const calls = () => {
		if (!existsSync(logPath)) return [] as Array<{ indexPath: string; cwd: string; args: string[] }>;
		return readFileSync(logPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				// Do not trim the line: an unset GIT_INDEX_FILE leaves a leading tab.
				const firstTab = line.indexOf("\t");
				const secondTab = line.indexOf("\t", firstTab + 1);
				const indexPath = line.slice(0, firstTab);
				const cwd = line.slice(firstTab + 1, secondTab);
				const rawArgs = line.slice(secondTab + 1);
				return {
					indexPath,
					cwd,
					args: rawArgs.split("\x1f").filter((entry, i, arr) => !(i === arr.length - 1 && entry === "")),
				};
			});
	};
	const withPath = async <T>(fn: () => Promise<T> | T): Promise<T> => {
		const previous = process.env.PATH;
		process.env.PATH = `${shimDir}:${previous ?? ""}`;
		try {
			return await fn();
		} finally {
			process.env.PATH = previous;
		}
	};
	return { calls, withPath };
}

test("ordinary successful capture launches one fewer Git process after consolidating HEAD and HEAD tree probes", async (t) => {
	const repo = createTempGitRepo(t);
	const shim = createGitShim(t);
	const result = await shim.withPath(() =>
		__test__.captureShadowSnapshot({ cwd: repo, label: "count", nextId: () => "cp-1" }),
	);
	assert.equal(result.status, "created");
	const calls = shim.calls();
	const revParseCalls = calls.filter((call) => call.args[0] === "rev-parse");
	assert.equal(calls.length, 6, `expected 6 Git launches, got: ${JSON.stringify(calls.map((call) => call.args))}`);
	assert.equal(revParseCalls.length, 3);
	assert.ok(
		!calls.some((call) => call.args.includes("HEAD^{tree}") && !call.args.includes("--revs-only")),
		"HEAD tree must be observed in a combined rev-parse call",
	);
	assert.ok(
		calls.some(
			(call) =>
				call.args[0] === "rev-parse" &&
				call.args.includes("--revs-only") &&
				call.args.includes("HEAD") &&
				call.args.includes("HEAD^{tree}"),
		),
		"combined rev-parse must request both HEAD and HEAD^{tree}",
	);
});

test("capture maps an existing HEAD with an unresolved tree to no-head without notifying", async (t) => {
	const repo = createTempGitRepo(t);
	const badCommit = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
		cwd: repo,
		encoding: "utf8",
		input: `tree ${"1".repeat(40)}\nauthor T <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\nunresolved tree\n`,
	}).trim();
	git(repo, "update-ref", "--no-deref", "HEAD", badCommit);

	const result = await __test__.captureShadowSnapshot({ cwd: repo, label: "unresolved", nextId: () => "cp-1" });
	assert.equal(result.status, "no-head");

	const harness = createMockPi();
	gitCheckpointExtension(harness.pi);
	const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);
	assert.equal(notifications.length, 0);
	await harness.runCommand("checkpoint", "list", ctx);
	assert.match(notifications[0].message, /No checkpoints recorded/);
});

test("failed shadow writes report the error, notify, and clean up the temporary index", async (t) => {
	const repo = createTempGitRepo(t);
	const indexPath = path.join(repo, ".git", "index");
	const indexBefore = sha256File(indexPath);
	for (const failCommand of ["add", "write-tree"]) {
		const shim = createGitShim(t, { failCommand });
		const result = await shim.withPath(() =>
			__test__.captureShadowSnapshot({ cwd: repo, label: `fail-${failCommand}`, nextId: () => "cp-fail" }),
		);
		assert.equal(result.status, "error");
		assert.match(result.message, /simulated/);
		const shadowIndexes = new Set(
			shim
				.calls()
				.map((call) => call.indexPath)
				.filter((entry) => entry.includes("pi-git-checkpoint-")),
		);
		assert.ok(shadowIndexes.size > 0, `expected shadow index env on failed ${failCommand}`);
		for (const shadowIndex of shadowIndexes) {
			assert.equal(existsSync(shadowIndex), false, `temporary index leaked: ${shadowIndex}`);
		}
		assert.equal(sha256File(indexPath), indexBefore);
		const harness = createMockPi();
		gitCheckpointExtension(harness.pi);
		const { ctx, notifications } = createMockCtx({ cwd: repo, hasUI: true });
		await shim.withPath(() => harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx));
		assert.equal(notifications.length, 1);
		assert.match(notifications[0].message, /^Checkpoint capture failed: /);
		assert.match(notifications[0].message, /simulated/);
		assert.equal(notifications[0].level, "error");
	}
});

test("capture and restore in a linked worktree use its own index and leave real indexes untouched", async (t) => {
	const main = createTempGitRepo(t);
	const linked = path.join(path.dirname(main), `pi-linked-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	t.after(() => rmSync(linked, { recursive: true, force: true }));
	git(main, "worktree", "add", "-q", "-b", "linked-branch", linked);

	writeFileSync(path.join(main, "tracked.txt"), "main-change\n");
	writeFileSync(path.join(linked, "tracked.txt"), "linked-change\n");
	writeFileSync(path.join(linked, "linked-only.txt"), "linked-only\n");
	const mainIndex = path.join(main, ".git", "index");
	const linkedIndexRaw = execFileSync("git", ["rev-parse", "--git-path", "index"], {
		cwd: linked,
		encoding: "utf8",
	}).trim();
	const linkedIndex = path.isAbsolute(linkedIndexRaw) ? linkedIndexRaw : path.resolve(linked, linkedIndexRaw);
	const mainBefore = sha256File(mainIndex);
	const linkedBefore = sha256File(linkedIndex);

	const result = await __test__.captureShadowSnapshot({ cwd: linked, label: "linked", nextId: () => "cp-1" });
	assert.equal(result.status, "created");
	assert.equal(git(linked, "show", `${result.checkpoint.sha}:tracked.txt`), "linked-change");
	assert.equal(git(linked, "show", `${result.checkpoint.sha}:linked-only.txt`), "linked-only");
	assert.equal(sha256File(mainIndex), mainBefore);
	assert.equal(sha256File(linkedIndex), linkedBefore);

	writeFileSync(path.join(linked, "tracked.txt"), "mutated\n");
	const restored = await __test__.restoreSnapshot(linked, result.checkpoint.sha);
	assert.equal(restored.ok, true, restored.error);
	assert.equal(readFileSync(path.join(linked, "tracked.txt"), "utf8"), "linked-change\n");
	assert.equal(sha256File(mainIndex), mainBefore);
	assert.equal(sha256File(linkedIndex), linkedBefore);
});

test("capture and review evidence reobserve HEAD and edits after a branch switch", async (t) => {
	const { collectGitReviewEvidence } = await import("../../orchestrator/delegation-runtime.ts");
	const repo = createTempGitRepo(t);
	writeFileSync(path.join(repo, "tracked.txt"), "before-switch\n");
	const first = await __test__.captureShadowSnapshot({ cwd: repo, label: "before-switch", nextId: () => "cp-1" });
	assert.equal(first.status, "created");
	const head1 = git(repo, "rev-parse", "HEAD");
	assert.equal(git(repo, "rev-parse", `${first.checkpoint.sha}^`), head1);
	const evidenceBefore = (await collectGitReviewEvidence(repo)).diffStat;
	assert.match(evidenceBefore, /tracked\.txt/);

	git(repo, "checkout", "-q", "-b", "other");
	writeFileSync(path.join(repo, "branch-added.txt"), "branch\n");
	git(repo, "add", "branch-added.txt");
	git(repo, "commit", "-q", "-m", "branch commit");
	const head2 = git(repo, "rev-parse", "HEAD");
	writeFileSync(path.join(repo, "tracked.txt"), "after-switch\n");
	const evidenceAfter = (await collectGitReviewEvidence(repo)).diffStat;
	assert.match(evidenceAfter, /tracked\.txt/);
	assert.doesNotMatch(evidenceAfter, /branch-added\.txt/);

	const second = await __test__.captureShadowSnapshot({ cwd: repo, label: "after-switch", nextId: () => "cp-2" });
	assert.equal(second.status, "created");
	assert.equal(git(repo, "rev-parse", `${second.checkpoint.sha}^`), head2);
	assert.equal(git(repo, "show", `${second.checkpoint.sha}:tracked.txt`), "after-switch");
	assert.equal(git(repo, "show", `${second.checkpoint.sha}:branch-added.txt`), "branch");
	assert.notEqual(second.checkpoint.treeSha, first.checkpoint.treeSha);
});
