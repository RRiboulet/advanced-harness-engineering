import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRetryConfig } from "../src/config.mjs";
import { retryDelayMs } from "../src/backoff.mjs";
import { createJob, recordFailure, dueJobs } from "../src/scheduler.mjs";

test("normalizes default retry settings", () => {
  assert.deepEqual(normalizeRetryConfig(), { baseDelayMs: 200, maxDelayMs: 2000, factor: 2, maxAttempts: 3 });
});

test("honors explicit retry overrides", () => {
  assert.deepEqual(normalizeRetryConfig({ baseDelayMs: 100, maxDelayMs: 500, factor: 3, maxAttempts: 4 }), {
    baseDelayMs: 100,
    maxDelayMs: 500,
    factor: 3,
    maxAttempts: 4,
  });
});

test("uses deterministic backoff and caps at maxDelayMs", () => {
  const config = { baseDelayMs: 100, maxDelayMs: 250, factor: 3 };
  assert.equal(retryDelayMs(1, config), 100);
  assert.equal(retryDelayMs(2, config), 250);
});

test("schedules retries and marks exhausted jobs dead", () => {
  const config = { maxAttempts: 2 };
  let job = createJob("alpha");
  assert.equal(dueJobs([job], 1000).length, 1);
  job = recordFailure(job, 1000, config);
  assert.equal(job.attempts, 1);
  assert.equal(job.nextAttemptAt, 1200);
  assert.equal(dueJobs([job], 1199).length, 0);
  assert.equal(dueJobs([job], 1200).length, 1);
  const dead = recordFailure(job, 1200, config);
  assert.equal(dead.status, "dead");
  assert.equal(dueJobs([dead], 9999).length, 0);
});

test("regression: honors overrides, first retry delay, and exact due boundary", () => {
  const config = { baseDelayMs: 100, maxDelayMs: 250, factor: 3, maxAttempts: 2 };
  assert.equal(normalizeRetryConfig(config).baseDelayMs, 100);
  let job = createJob("beta");
  job = recordFailure(job, 1000, config);
  assert.equal(job.nextAttemptAt, 1100);
  assert.equal(dueJobs([job], 1099).length, 0);
  assert.equal(dueJobs([job], 1100).length, 1);
  assert.equal(retryDelayMs(2, config), 250);
});
