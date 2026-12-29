export const DEFAULT_RETRY = Object.freeze({
  baseDelayMs: 200,
  maxDelayMs: 2000,
  factor: 2,
  maxAttempts: 3,
});

function positiveNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function normalizeRetryConfig(raw = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const baseDelayMs = positiveNumber(input.baseDelayMs, DEFAULT_RETRY.baseDelayMs);
  const maxDelayMs = positiveNumber(input.maxDelayMs, DEFAULT_RETRY.maxDelayMs);
  const factor = positiveNumber(input.factor, DEFAULT_RETRY.factor);
  const maxAttempts = Number.isInteger(input.maxAttempts) && input.maxAttempts > 0
    ? input.maxAttempts
    : DEFAULT_RETRY.maxAttempts;
  return {
    baseDelayMs,
    maxDelayMs: Math.max(maxDelayMs, baseDelayMs),
    factor,
    maxAttempts,
  };
}
