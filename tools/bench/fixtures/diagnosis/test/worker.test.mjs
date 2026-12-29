import test from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "../src/worker.mjs";

test("worker starts with project config", () => {
  assert.deepEqual(startWorker("config.json"), { timeout: 300 });
});
