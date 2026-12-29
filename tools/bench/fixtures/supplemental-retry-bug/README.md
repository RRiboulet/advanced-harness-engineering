# Retry scheduler fixture

`src/config.mjs` normalizes retry settings (`baseDelayMs`, `maxDelayMs`,
`factor`, `maxAttempts`) with defaults `200`, `2000`, `2`, `3`. Explicit
overrides must be honored.

`src/backoff.mjs` computes the delay for a job that has already failed
`failedAttempts` times (1 for the first failure) as
`min(baseDelayMs * factor ** (failedAttempts - 1), maxDelayMs)`, and
`nextAttemptAt(nowMs, failedAttempts, config)` adds that delay to `nowMs`.

`src/scheduler.mjs` provides:

- `createJob(id)` returns a pending job with `attempts: 0` and
  `nextAttemptAt: null` (due immediately).
- `recordFailure(job, nowMs, config)` increments `attempts`; at
  `attempts >= maxAttempts` the job becomes `dead` with `nextAttemptAt: null`;
  otherwise it schedules the next attempt with the documented retry delay.
- `dueJobs(jobs, nowMs)` returns pending jobs whose `nextAttemptAt` is `null`
  or `<= nowMs`, sorted by `nextAttemptAt` (null first) then `id`.
