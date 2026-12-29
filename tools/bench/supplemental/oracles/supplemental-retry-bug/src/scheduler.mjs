import { normalizeRetryConfig } from "./config.mjs";
import { nextAttemptAt } from "./backoff.mjs";

export function createJob(id) {
  if (typeof id !== "string" || id.trim() === "") throw new TypeError("id must be a non-empty string");
  return { id, attempts: 0, status: "pending", nextAttemptAt: null };
}

export function recordFailure(job, nowMs, rawConfig = {}) {
  if (!job || job.status !== "pending") throw new Error("job must be pending");
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite number");
  const config = normalizeRetryConfig(rawConfig);
  const attempts = job.attempts + 1;
  if (attempts >= config.maxAttempts) {
    return { ...job, attempts, status: "dead", nextAttemptAt: null };
  }
  return {
    ...job,
    attempts,
    status: "pending",
    nextAttemptAt: nextAttemptAt(nowMs, attempts, config),
  };
}

export function dueJobs(jobs, nowMs) {
  if (!Array.isArray(jobs)) throw new TypeError("jobs must be an array");
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite number");
  return jobs
    .filter((job) => job.status === "pending" && (job.nextAttemptAt === null || job.nextAttemptAt <= nowMs))
    .sort((a, b) => {
      if (a.nextAttemptAt === null && b.nextAttemptAt !== null) return -1;
      if (a.nextAttemptAt !== null && b.nextAttemptAt === null) return 1;
      return (a.nextAttemptAt ?? 0) - (b.nextAttemptAt ?? 0) || a.id.localeCompare(b.id);
    });
}
