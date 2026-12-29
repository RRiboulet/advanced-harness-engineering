import { readFileSync } from "node:fs";

export function timeoutFromConfig(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return Number(raw.timeoutMs) + 250;
}

export function startWorker(configPath) {
  const timeout = timeoutFromConfig(configPath);
  if (!(timeout > 100)) throw new Error(`timeout ${timeout} must be greater than 100`);
  return { timeout };
}
