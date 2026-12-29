import test from "node:test";
import assert from "node:assert/strict";
import { TodoStore } from "../src/todo.mjs";

test("adds items", () => {
  const store = new TodoStore();
  assert.deepEqual(store.add("a"), { id: 1, text: "a", done: false });
});

test("toggles an item", () => {
  const store = new TodoStore();
  store.add("a");
  assert.equal(store.toggle(1), true);
  assert.equal(store.items[0].done, true);
  assert.equal(store.toggle(99), null);
});

test("removes an item", () => {
  const store = new TodoStore();
  store.add("a");
  assert.equal(store.remove(1), true);
  assert.equal(store.items.length, 0);
  assert.equal(store.remove(1), false);
});
