// Shared defaults for status liveness classification.
//
// Kept in the domain layer because the presentation classifier (status.ts) and
// the runtime configuration reader (configuration.ts) both need the same
// numbers without depending on each other.

/** How long a run may go without a usable snapshot before it is called stalled. */
export const DEFAULT_STALL_AFTER_MS = 180_000;

/**
 * The same threshold for a run sitting in a tool call.
 *
 * A tool has no heartbeat by construction: pi only fires `tool_execution_update`
 * when the tool produces OUTPUT (`core/tools/bash.js` skips an update when nothing
 * is dirty), so `npm ci`, `make`, `pytest -k` or a deliberate `sleep` are silent
 * for minutes while working perfectly well. Judging them by the ordinary stall
 * threshold calls a healthy child hung, which is the one mistake a status display
 * must not make. Fifteen minutes is long enough for real builds and short enough
 * that a genuinely wedged tool still shows up.
 */
export const DEFAULT_TOOL_STALL_AFTER_MS = 900_000;
