import { normalizeRetryConfig } from "./config.mjs";

export function retryDelayMs(failedAttempts, rawConfig = {}) {
  const { baseDelayMs, maxDelayMs, factor } = normalizeRetryConfig(rawConfig);
  const attempt = Number.isInteger(failedAttempts) && failedAttempts > 0 ? failedAttempts : 1;
  return Math.min(baseDelayMs * factor ** (attempt - 1), maxDelayMs);
}

export function nextAttemptAt(nowMs, failedAttempts, rawConfig = {}) {
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite number");
  return nowMs + retryDelayMs(failedAttempts, rawConfig);
}
