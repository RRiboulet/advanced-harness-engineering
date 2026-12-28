import { DEFAULT_TIMEOUT_MS } from "./config.mjs";

export function timeoutFor(options = {}) {
  return options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}
