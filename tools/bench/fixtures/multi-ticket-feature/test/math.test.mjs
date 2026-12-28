import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/math.mjs";

test("clamp bounds values", () => {
  assert.equal(clamp(12, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
});
