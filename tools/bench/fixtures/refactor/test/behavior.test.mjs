import test from "node:test";
import assert from "node:assert/strict";
import { normalizeNameA } from "../src/validate-a.mjs";
import { normalizeNameB } from "../src/validate-b.mjs";

test("name normalizers keep behavior", () => {
  assert.equal(normalizeNameA("  alice "), "ALICE");
  assert.equal(normalizeNameA("   "), "");
  assert.equal(normalizeNameB("  ALICE "), "alice");
  assert.equal(normalizeNameB(null), "");
});
