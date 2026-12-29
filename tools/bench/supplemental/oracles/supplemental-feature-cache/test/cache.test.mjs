import test from "node:test";
import assert from "node:assert/strict";
import { createTtlCache } from "../src/cache.mjs";
import { createProfileClient } from "../src/profile.mjs";

test("cache reuses values until expiry and reloads after expiry", async () => {
  let clock = 1000;
  let loads = 0;
  const cache = createTtlCache({ ttlMs: 100, now: () => clock });
  const load = async () => {
    loads += 1;
    return { loads };
  };
  assert.deepEqual(await cache.getOrLoad("a", load), { loads: 1 });
  assert.deepEqual(await cache.getOrLoad("a", load), { loads: 1 });
  clock = 1099;
  assert.deepEqual(await cache.getOrLoad("a", load), { loads: 1 });
  clock = 1100;
  assert.deepEqual(await cache.getOrLoad("a", load), { loads: 2 });
  assert.equal(loads, 2);
});

test("cache coalesces concurrent loads and does not cache rejections", async () => {
  let loads = 0;
  let release;
  const cache = createTtlCache({ ttlMs: 1000, now: () => 0 });
  const first = cache.getOrLoad("k", () => {
    loads += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const second = cache.getOrLoad("k", () => {
    loads += 1;
    return "wrong";
  });
  assert.equal(loads, 1);
  release("ok");
  assert.deepEqual(await Promise.all([first, second]), ["ok", "ok"]);

  let failures = 0;
  await assert.rejects(
    () =>
      cache.getOrLoad("bad", async () => {
        failures += 1;
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(await cache.getOrLoad("bad", async () => "recovered"), "recovered");
  assert.equal(failures, 1);
});

test("cache evicts least recently used entries and detaches invalidated loads", async () => {
  const lru = createTtlCache({ ttlMs: 1000, maxEntries: 2, now: () => 0 });
  const loads = [];
  const load = (label) => async () => {
    loads.push(label);
    return label;
  };
  assert.equal(await lru.getOrLoad("x", load("x1")), "x1");
  assert.equal(await lru.getOrLoad("y", load("y1")), "y1");
  assert.equal(await lru.getOrLoad("x", load("x2")), "x1");
  assert.equal(await lru.getOrLoad("z", load("z1")), "z1");
  assert.equal(await lru.getOrLoad("x", load("x3")), "x1");
  assert.equal(await lru.getOrLoad("y", load("y2")), "y2");
  assert.deepEqual(loads, ["x1", "y1", "z1", "y2"]);

  let releaseOld;
  let loadsAfterInvalidate = 0;
  const cache = createTtlCache({ ttlMs: 1000, now: () => 0 });
  const oldPromise = cache.getOrLoad("k", () => {
    loadsAfterInvalidate += 1;
    return new Promise((resolve) => {
      releaseOld = resolve;
    });
  });
  cache.invalidate("k");
  const newPromise = cache.getOrLoad("k", async () => {
    loadsAfterInvalidate += 1;
    return "new";
  });
  releaseOld("old");
  assert.equal(await oldPromise, "old");
  assert.equal(await newPromise, "new");
  assert.equal(await cache.getOrLoad("k", async () => "bad"), "new");
  assert.equal(loadsAfterInvalidate, 2);
});

test("profile client integrates caching while preserving validation", async () => {
  let clock = 0;
  let fetches = 0;
  const client = createProfileClient({
    ttlMs: 100,
    now: () => clock,
    fetchProfile: async (id) => {
      fetches += 1;
      if (id === "bad") throw new Error("fail");
      return { id, seq: fetches };
    },
  });
  const first = await client.getProfile("u1");
  assert.deepEqual(await client.getProfile("u1"), first);
  assert.equal(fetches, 1);
  await assert.rejects(() => client.getProfile("bad"), /fail/);
  await assert.rejects(() => client.getProfile("  "), TypeError);
  clock = 100;
  assert.notEqual((await client.getProfile("u1")).seq, first.seq);
  const afterReload = fetches;
  client.invalidateProfile("u1");
  await client.getProfile("u1");
  assert.equal(fetches, afterReload + 1);
  client.clearProfiles();
  await client.getProfile("u1");
  assert.equal(fetches, afterReload + 2);
});
