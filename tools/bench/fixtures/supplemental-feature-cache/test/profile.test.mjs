import test from "node:test";
import assert from "node:assert/strict";
import { createProfileClient } from "../src/profile.mjs";

test("profile client forwards requests", async () => {
  const client = createProfileClient({ fetchProfile: async (id) => ({ id, name: "Ada" }) });
  assert.deepEqual(await client.getProfile("u1"), { id: "u1", name: "Ada" });
});

test("profile client validates arguments and propagates failures", async () => {
  assert.throws(() => createProfileClient({ fetchProfile: null }), TypeError);
  const client = createProfileClient({
    fetchProfile: async () => {
      throw new Error("boom");
    },
  });
  await assert.rejects(() => client.getProfile(""), TypeError);
  await assert.rejects(() => client.getProfile("u1"), /boom/);
});
