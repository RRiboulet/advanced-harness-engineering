---
id: "p1rel-04"
status: done
blocked-by: []
---

# p1rel-04: Replace a todo file atomically and hide torn JSON

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R4, Docs (atomic-replace header bullet and `readOpenTodos` comment)
**Blocked by:** None
**Status:** done

## What to build

`writeTodoFile` writes a sibling temp file whose name does not end in `.md`, `fsync`s it, renames it over the live `*.md`, then `fsync`s the directory. A crash before rename leaves the previous file byte-for-byte. `orchestrator:todo-changed` is published only after the rename.

A `*.md` file whose leading `{` is not a complete JSON object is not an open todo. `list` skips it. `get` returns an error and does not invent a title or `status: "open"`. `readOpenTodos` skips it too. A file that does not start with `{` stays an open untitled todo. An unreadable file stays skipped. Update the `readOpenTodos` comment so it no longer says a torn leading `{` is an open todo.

## Scope

- `.pi/extensions/todos.ts` `writeTodoFile`, `parseFrontMatter` / `splitFrontMatter` consumers used by `list` and `get`.
- `.pi/extensions/orchestrator/todo-state.ts` `parseTodo` and its comment.
- `.pi/extensions/subagent/test/todos-tool.test.ts` and the orchestrator test that covers `readOpenTodos`.
- Vendored header: one new local-patch bullet for the atomic replace only, numbered after the patches already present. Do not describe the lock token.

## Exclusions

No lock-token or owner-release change (p1rel-03). Do not treat a hand-edited file that does not start with `{` as corrupt. Do not close #15. Do not move todo storage out of the vendored file.

## Acceptance criteria

- [ ] After a writer stops once the temp file exists and before rename, the live file still has its previous bytes, and `list` does not show the temp name.
- [ ] A `*.md` file containing `{ "title": "torn"` is absent from `list` and from `readOpenTodos`, and `get` returns an error.
- [ ] A file whose entire contents are `notes only` is still listed as open and untitled by both readers.
- [ ] Two overlapping updates leave one complete file, either the previous bytes or one writer's full serialize, never a mix.
- [ ] **Failure case:** on `d7efc42`, a truncated leading `{` is listed as an open untitled todo.

## Validation

Confirm the torn-file case fails on `d7efc42` for that reason, then from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/orchestrator-gate.test.ts
```
