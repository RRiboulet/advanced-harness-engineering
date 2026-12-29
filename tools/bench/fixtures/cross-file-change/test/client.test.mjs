import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TIMEOUT_MS } from "../src/config.mjs";
import { timeoutFor } from "../src/client.mjs";

test("client uses the configured default timeout", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 1000);
  assert.equal(timeoutFor({}), 1000);
});
