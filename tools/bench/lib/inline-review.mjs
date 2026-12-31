// Trusted-host inline Grok review for saved, accepted isolated benchmark cells.
//
// Callers invoke this only after an eligible exact isolated result has been
// written and its parent/worker route has passed the authorization checks.
// This module composes the production Grok controller with accounting hooks
// bound to the caller's single pending authorization window. It never creates
// a second pending reservation or a new cell, never writes the verdict into the
// saved result, and never clears caller accounting state on failure.

import fs from "node:fs";
import path from "node:path";
import {
  authorizationCellKey,
  writeAuthorizationLedger,
} from "./authorization.mjs";
import {
  CONTROLLER_RECEIPT_KIND,
  CONTROLLER_REVIEW_DOMAIN,
  CONTROLLER_REVIEW_MODEL,
  createGrokReviewController,
} from "./controller-review.mjs";
import { totalUsageSignal } from "./events.mjs";
import { requiredReviewRole, reviewEligibilityReasons } from "./final-review.mjs";

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RECEIPT_PAYLOAD_KEYS = Object.freeze([
  "schemaVersion",
  "kind",
  "domain",
  "role",
  "model",
  "nonce",
  "sessionId",
  "decision",
  "tokens",
  "task",
  "resultSha256",
  "workspaceDigest",
  "snapshotSha256",
  "promptSha256",
  "keyFingerprint",
]);
const RECEIPT_KEYS = Object.freeze([...RECEIPT_PAYLOAD_KEYS, "signature"]);
const RECEIPT_KEY_SET = new Set(RECEIPT_KEYS);

function inlineError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort(compareNames).filter((key) => value[key] !== undefined);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function readSavedResult(resultPath) {
  if (!isNonEmptyString(resultPath)) {
    throw inlineError("invalid-result-path", "inline review requires a saved result path");
  }
  const absolute = path.resolve(resultPath);
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw inlineError("missing-result", "saved result does not exist");
  }
  if (stat.isSymbolicLink()) throw inlineError("unsafe-result-symlink", "saved result must not be a symlink");
  if (!stat.isFile()) throw inlineError("invalid-result", "saved result must be a regular file");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(absolute, flags);
  } catch {
    throw inlineError("unsafe-result", "saved result cannot be safely opened");
  }
  try {
    const raw = fs.readFileSync(fd, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw inlineError("invalid-result-json", "saved result is not valid JSON");
    }
    if (!isRecord(parsed)) throw inlineError("invalid-result-json", "saved result must be a JSON object");
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

function validateSession(session, record, { allowPendingReview = false } = {}) {
  if (!isRecord(session)) throw inlineError("invalid-session", "inline review requires an authorization session");
  const authorization = session.authorization;
  const ledger = session.ledger;
  if (!isRecord(authorization)) throw inlineError("invalid-authorization", "authorization session has no authorization");
  if (!isRecord(ledger)) throw inlineError("invalid-ledger", "authorization session has no ledger");
  if (
    !isRecord(session.paths) ||
    !isNonEmptyString(session.paths.dir) ||
    !isNonEmptyString(session.paths.ledgerPath)
  ) {
    throw inlineError("invalid-session-paths", "authorization session has no durable ledger paths");
  }
  if (!isRecord(ledger.pending)) {
    throw inlineError("pending-reservation-required", "inline review requires the single pending cell reservation");
  }
  if (authorization.status !== undefined && authorization.status !== "active") {
    throw inlineError("authorization-not-active", "authorization grant is not active");
  }
  if (authorization.reviewerModel !== CONTROLLER_REVIEW_MODEL) {
    throw inlineError("reviewer-model-not-authorized", "authorization grant does not pin the approved reviewer model");
  }
  if (!isNonEmptyString(authorization.id) || !TASK_ID_RE.test(authorization.id)) {
    throw inlineError("invalid-authorization-id", "authorization grant id is invalid");
  }
  const expiresAtMs = typeof authorization.expiresAt === "string" ? Date.parse(authorization.expiresAt) : NaN;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw inlineError("authorization-expired", "authorization grant is expired or has no valid expiry");
  }
  if (ledger.terminalStop || (ledger.lastStop && ledger.lastStop.kind === "model-stop")) {
    throw inlineError("authorization-terminal-stop", "authorization has a terminal model stop");
  }
  if (ledger.version !== undefined && ledger.version !== 1) {
    throw inlineError("invalid-ledger", "authorization ledger version is unsupported");
  }
  if (!isNonEmptyString(ledger.authorizationId) || ledger.authorizationId !== authorization.id) {
    throw inlineError("ledger-identity-mismatch", "authorization ledger does not belong to this grant");
  }
  if (session.recordHash !== undefined || ledger.recordHash !== undefined) {
    if (session.recordHash !== undefined && !isNonEmptyString(session.recordHash)) {
      throw inlineError("invalid-ledger", "authorization record hash is invalid");
    }
    if (ledger.recordHash !== undefined && !isNonEmptyString(ledger.recordHash)) {
      throw inlineError("invalid-ledger", "ledger record hash is invalid");
    }
    if (
      session.recordHash !== undefined &&
      ledger.recordHash !== undefined &&
      session.recordHash !== ledger.recordHash
    ) {
      throw inlineError("ledger-identity-mismatch", "ledger record hash does not match the authorization grant");
    }
  }
  if (!isRecord(record) || !isRecord(record.cell)) {
    throw inlineError("invalid-record", "inline review requires the saved accepted record");
  }
  if (isRecord(authorization.scope) && authorization.scope.runner !== undefined) {
    if (authorization.scope.runner !== record.runner) {
      throw inlineError("grant-record-mismatch", "record runner does not match the authorization grant");
    }
  }
  if (Array.isArray(authorization.arms) && !authorization.arms.includes(record.arm)) {
    throw inlineError("grant-record-mismatch", "record arm is outside the authorization grant");
  }
  if (
    Array.isArray(authorization.models) &&
    !authorization.models.includes(record.cell.model)
  ) {
    throw inlineError("grant-record-mismatch", "record model is outside the authorization grant");
  }
  if (
    Array.isArray(authorization.tasks) &&
    !authorization.tasks.includes(record.cell.task)
  ) {
    throw inlineError("grant-record-mismatch", "record task is outside the authorization grant");
  }
  const pending = ledger.pending;
  if (
    pending.task !== record.cell.task ||
    pending.model !== record.cell.model ||
    pending.state !== record.cell.state ||
    pending.arm !== record.arm
  ) {
    throw inlineError("pending-cell-mismatch", "pending reservation does not match the reviewed cell");
  }
  const runner =
    isRecord(authorization.scope) && isNonEmptyString(authorization.scope.runner)
      ? authorization.scope.runner
      : record.runner;
  if (!isNonEmptyString(runner)) {
    throw inlineError("invalid-record", "inline review requires a record runner");
  }
  const cellKey = authorizationCellKey({
    runner,
    arm: record.arm,
    model: record.cell.model,
    task: record.cell.task,
  });
  if (pending.cellKey !== cellKey) {
    throw inlineError("pending-cell-mismatch", "pending reservation cellKey does not match the reviewed cell");
  }
  if (!allowPendingReview) {
    if (pending.review !== undefined && pending.review !== null) {
      throw inlineError("pending-review-unresolved", "pending reservation already has a review reservation");
    }
  } else if (!isRecord(pending.review)) {
    throw inlineError("review-reservation-lost", "pending review reservation is missing");
  }
  if (Array.isArray(ledger.usedCells) && ledger.usedCells.includes(cellKey)) {
    throw inlineError("cell-already-used", "authorization ledger already records this cell as used");
  }
  if (
    Array.isArray(ledger.committed) &&
    ledger.committed.some((entry) => isRecord(entry) && entry.cellKey === cellKey)
  ) {
    throw inlineError("cell-already-committed", "authorization ledger already committed this cell");
  }
  return { authorization, ledger, pending, cellKey };
}

function validateUsage(usage) {
  if (
    !isRecord(usage) ||
    usage.known !== true ||
    !isNonNegativeFinite(usage.totalTokens) ||
    !Number.isSafeInteger(usage.totalTokens)
  ) {
    throw inlineError("usage-unknown", "inline review requires known cell usage");
  }
  if (usage.unknownReasons !== undefined) {
    if (!Array.isArray(usage.unknownReasons) || usage.unknownReasons.length > 0) {
      throw inlineError("usage-unknown", "inline review requires known cell usage");
    }
  }
}

function validateRecordBudget({ session, record, usage }) {
  const { authorization, ledger } = session;
  const authBudget = authorization.budget;
  if (!isRecord(authBudget)) {
    throw inlineError("invalid-authorization-budget", "authorization grant has no budget");
  }
  if (authBudget.unit !== undefined && authBudget.unit !== "tokens") {
    throw inlineError("invalid-authorization-budget", "authorization budget unit must be tokens");
  }
  const softTargetTokens = authBudget.softTargetTokens;
  const reservationTokens = authBudget.perCellReservationTokens;
  if (
    typeof softTargetTokens !== "number" ||
    !Number.isFinite(softTargetTokens) ||
    softTargetTokens <= 0
  ) {
    throw inlineError("invalid-authorization-budget", "authorization soft token target is invalid");
  }
  if (
    typeof reservationTokens !== "number" ||
    !Number.isFinite(reservationTokens) ||
    reservationTokens <= 0 ||
    !Number.isSafeInteger(reservationTokens)
  ) {
    throw inlineError("invalid-reservation", "authorization per-cell reservation must be a positive integer");
  }
  const pending = ledger.pending;
  if (
    typeof pending.reservationTokens !== "number" ||
    !Number.isFinite(pending.reservationTokens) ||
    pending.reservationTokens <= 0 ||
    pending.reservationTokens !== reservationTokens
  ) {
    throw inlineError("pending-reservation-mismatch", "pending reservation does not match the authorized reservation");
  }
  if (!isRecord(record.budget)) {
    throw inlineError("missing-record-budget", "inline review requires the recorded budget accounting");
  }
  const budget = record.budget;
  if (
    budget.authorizationId !== authorization.id ||
    budget.reservationTokens !== reservationTokens ||
    budget.softTargetTokens !== softTargetTokens
  ) {
    throw inlineError("record-budget-mismatch", "recorded budget does not match the authorization grant");
  }
  if (budget.usageKnown !== true) {
    throw inlineError("usage-unknown", "inline review requires known recorded cell usage");
  }
  if (!Array.isArray(budget.unknownReasons)) {
    throw inlineError("invalid-record-budget", "recorded budget unknown reasons are malformed");
  }
  if (budget.unknownReasons.length > 0) {
    throw inlineError("usage-unknown", "inline review requires known recorded cell usage");
  }
  if (
    typeof budget.tokens !== "number" ||
    !Number.isFinite(budget.tokens) ||
    !Number.isSafeInteger(budget.tokens) ||
    budget.tokens < 0
  ) {
    throw inlineError("usage-unknown", "recorded budget has no known actual cell usage");
  }
  if (
    !isNonNegativeFinite(budget.cumulativeBeforeTokens) ||
    !Number.isSafeInteger(budget.cumulativeBeforeTokens)
  ) {
    throw inlineError("invalid-record-budget", "recorded cumulative budget before the cell is invalid");
  }
  const recordedUsage = totalUsageSignal(record);
  if (
    !recordedUsage.known ||
    recordedUsage.totalTokens !== budget.tokens ||
    budget.tokens !== usage.totalTokens
  ) {
    throw inlineError("usage-mismatch", "passed usage does not match the recorded actual cell usage");
  }

  // Recheck the authorized reservation against the soft target net of actual
  // previously committed known usage. The in-flight cell may still exceed the
  // soft target and is reported via the combined overrun, but a new review may
  // not start without positive headroom for the authorized reservation.
  if (budget.cumulativeBeforeTokens >= softTargetTokens) {
    throw inlineError("budget-exhausted", "authorization soft target is exhausted by prior known usage");
  }
  if (budget.cumulativeBeforeTokens + reservationTokens > softTargetTokens) {
    throw inlineError(
      "reservation-exceeds-soft-target",
      "remaining authorization budget cannot cover the per-cell reservation",
    );
  }

  const cumulativeAfterTokens = budget.cumulativeBeforeTokens + budget.tokens;
  if (cumulativeAfterTokens >= softTargetTokens) {
    throw inlineError("budget-exhausted", "authorization soft target is exhausted by actual known usage");
  }
  if (
    budget.cumulativeAfterTokens !== undefined &&
    budget.cumulativeAfterTokens !== cumulativeAfterTokens
  ) {
    throw inlineError("record-budget-mismatch", "recorded cumulative budget after the cell is inconsistent");
  }
  if (budget.overrun !== undefined) {
    if (!isRecord(budget.overrun)) {
      throw inlineError("record-budget-mismatch", "recorded budget overrun is malformed");
    }
    const over = cumulativeAfterTokens > softTargetTokens;
    const expectedOverrun = {
      flag: over,
      value: over ? cumulativeAfterTokens - softTargetTokens : 0,
      cumulativeTokens: cumulativeAfterTokens,
      softTargetTokens,
      reason: over ? "in-flight-soft-target-overrun" : null,
    };
    for (const key of Object.keys(expectedOverrun)) {
      if (budget.overrun[key] !== expectedOverrun[key]) {
        throw inlineError("record-budget-mismatch", "recorded budget overrun does not match recorded usage");
      }
    }
  }
  return {
    softTargetTokens,
    reservationTokens,
    cumulativeBeforeTokens: budget.cumulativeBeforeTokens,
    cellTokens: budget.tokens,
    cumulativeAfterTokens,
  };
}

function combineAccounting({ budgetData, reviewTokens }) {
  const combinedUsage = {
    known: true,
    totalTokens: budgetData.cellTokens + reviewTokens,
    unknownReasons: [],
  };
  const cumulativeTokens = budgetData.cumulativeBeforeTokens + combinedUsage.totalTokens;
  const over = cumulativeTokens > budgetData.softTargetTokens;
  return {
    usage: combinedUsage,
    overrun: {
      flag: over,
      value: over ? cumulativeTokens - budgetData.softTargetTokens : 0,
      cumulativeTokens,
      softTargetTokens: budgetData.softTargetTokens,
      reason: over ? "in-flight-soft-target-overrun" : null,
    },
  };
}

function validateReceiptAndVerification({ receipt, verification, record }) {
  if (!isRecord(receipt) || Object.keys(receipt).length === 0) {
    throw inlineError("invalid-receipt", "inline review returned no receipt");
  }
  const receiptKeys = Object.keys(receipt);
  if (
    receiptKeys.length !== RECEIPT_KEYS.length ||
    receiptKeys.some((key) => !RECEIPT_KEY_SET.has(key))
  ) {
    throw inlineError("invalid-receipt-fields", "inline review receipt schema is not the controller receipt schema");
  }
  if (
    receipt.schemaVersion !== 1 ||
    receipt.kind !== CONTROLLER_RECEIPT_KIND ||
    receipt.domain !== CONTROLLER_REVIEW_DOMAIN
  ) {
    throw inlineError("invalid-receipt", "inline review receipt schema is invalid");
  }
  if (!isRecord(verification) || Object.keys(verification).length === 0) {
    throw inlineError("invalid-verification", "inline review returned no verification");
  }
  const reviewTokens = receipt.tokens;
  if (!Number.isSafeInteger(reviewTokens) || reviewTokens <= 0) {
    throw inlineError("invalid-review-tokens", "reviewer receipt has invalid token accounting");
  }
  if (verification.tokens !== reviewTokens) {
    throw inlineError("review-token-mismatch", "reviewer verification token count does not match receipt");
  }
  for (const key of [
    "role",
    "model",
    "nonce",
    "sessionId",
    "decision",
    "task",
    "resultSha256",
    "workspaceDigest",
    "snapshotSha256",
    "promptSha256",
    "keyFingerprint",
  ]) {
    if (verification[key] !== receipt[key]) {
      throw inlineError("review-verification-mismatch", "reviewer verification does not match receipt bindings");
    }
  }
  if (receipt.model !== CONTROLLER_REVIEW_MODEL) {
    throw inlineError("reviewer-model-mismatch", "reviewer receipt model is not the pinned model");
  }
  const expectedRole = requiredReviewRole(record);
  if (receipt.role !== expectedRole) {
    throw inlineError("reviewer-role-mismatch", "reviewer receipt role does not match the required role");
  }
  if (receipt.task !== record.cell.task) {
    throw inlineError("review-verification-mismatch", "reviewer receipt task does not match the reviewed record");
  }
  for (const key of [
    "resultSha256",
    "workspaceDigest",
    "snapshotSha256",
    "promptSha256",
    "keyFingerprint",
  ]) {
    if (typeof receipt[key] !== "string" || !SHA256_RE.test(receipt[key])) {
      throw inlineError("invalid-receipt-fields", "inline review receipt digest is malformed");
    }
  }
  if (typeof receipt.signature !== "string" || receipt.signature.length === 0) {
    throw inlineError("invalid-receipt-fields", "inline review receipt signature is missing");
  }
  if (typeof receipt.nonce !== "string" || !/^[0-9a-f]{48}$/.test(receipt.nonce)) {
    throw inlineError("invalid-receipt-fields", "inline review receipt nonce is malformed");
  }
  if (typeof receipt.sessionId !== "string" || receipt.sessionId.length === 0) {
    throw inlineError("invalid-receipt-fields", "inline review receipt session id is missing");
  }
  if (!Array.isArray(verification.reasons)) {
    throw inlineError("invalid-verification", "reviewer verification reasons are malformed");
  }
  const reasons = verification.reasons;
  const approved =
    receipt.decision === "approve" &&
    verification.approved === true &&
    verification.verified === true &&
    verification.authentic === true &&
    verification.status === "approved" &&
    verification.decision === "approve" &&
    reasons.length === 0;
  const rejected =
    receipt.decision === "reject" &&
    verification.approved === false &&
    verification.verified === false &&
    verification.authentic === true &&
    verification.status === "rejected" &&
    verification.decision === "reject" &&
    reasons.length === 1 &&
    reasons[0] === "decision-reject";
  if (!approved && !rejected) {
    const code = typeof reasons[0] === "string" && /^[a-z0-9-]+$/.test(reasons[0]) ? reasons[0] : "verification-failed";
    throw inlineError(
      "review-verification-failed",
      `inline reviewer verification failed: ${code}`,
    );
  }
  if (receipt.decision !== "approve" && receipt.decision !== "reject") {
    throw inlineError("invalid-review-decision", "reviewer receipt has an invalid decision");
  }
  return reviewTokens;
}

/**
 * Run one trusted-host inline Grok review for an exact saved accepted cell.
 *
 * Returns `{receipt, verification, usage, reviewTokens, overrun}` for both
 * `approve` and `reject` decisions. The caller's existing pending reservation
 * gains a durable `review` record in the real authorization ledger before spawn
 * and again before any verdict is released, including failed/unknown-usage
 * dispatches. Throws before returning on any validation, dispatch, accounting,
 * or verification error; the caller's pending reservation and persisted review
 * record are left intact so a restart fails closed rather than spending again.
 */
export async function runInlineReview({ session, resultPath, workspace, record, usage, stateDir } = {}) {
  if (!isNonEmptyString(workspace)) throw inlineError("invalid-workspace", "inline review requires a workspace path");
  if (!isNonEmptyString(stateDir)) throw inlineError("invalid-state-dir", "inline review requires a state directory");
  validateSession(session, record);
  validateUsage(usage);
  const budgetData = validateRecordBudget({ session, record, usage });

  const saved = readSavedResult(resultPath);
  if (canonicalJson(saved) !== canonicalJson(record)) {
    throw inlineError("record-result-mismatch", "passed record does not match the exact saved result bytes");
  }
  const eligibility = reviewEligibilityReasons(record);
  if (eligibility.length > 0) {
    const reason = typeof eligibility[0] === "string" && /^[a-z0-9-]+$/.test(eligibility[0])
      ? eligibility[0]
      : "ineligible";
    throw inlineError("review-ineligible", `saved result is not eligible for inline review: ${eligibility.join(", ")} (${reason})`);
  }

  let reservation = null;
  let requestRole = null;
  let settled = false;
  let reserveFailure = null;
  let settleFailure = null;

  const reserve = async (request) => {
    try {
      if (reservation !== null) {
        throw inlineError("duplicate-review-reserve", "inline review already reserved a dispatch");
      }
      if (!isRecord(request)) throw inlineError("invalid-review-request", "reviewer dispatch request is invalid");
      if (request.model !== CONTROLLER_REVIEW_MODEL) {
        throw inlineError("reviewer-model-not-authorized", "reviewer dispatch model is not the authorized pin");
      }
      if (request.role !== requiredReviewRole(record)) {
        throw inlineError("reviewer-role-mismatch", "reviewer dispatch role does not match the required role");
      }
      if (!isNonEmptyString(request.nonce)) {
        throw inlineError("invalid-review-nonce", "reviewer dispatch nonce is invalid");
      }
      // Recheck expiry, grant/ledger/pending identity, exact cell key, and
      // remaining authorized budget immediately before spawn.
      validateSession(session, record);
      const currentBudget = validateRecordBudget({ session, record, usage });
      if (
        currentBudget.softTargetTokens !== budgetData.softTargetTokens ||
        currentBudget.reservationTokens !== budgetData.reservationTokens ||
        currentBudget.cumulativeBeforeTokens !== budgetData.cumulativeBeforeTokens ||
        currentBudget.cellTokens !== budgetData.cellTokens
      ) {
        throw inlineError("record-budget-mismatch", "recorded budget changed during inline review");
      }
      const reservationId = `inline-review:${session.authorization.id}:${request.nonce}`;
      const pending = session.ledger.pending;
      const previousReview = pending.review;
      pending.review = {
        reservation: reservationId,
        role: request.role,
        model: request.model,
        nonce: request.nonce,
        resultSha256: request.resultSha256,
        workspaceDigest: request.workspaceDigest,
        status: "reserved",
        state: "reserved",
        startedAt: new Date().toISOString(),
      };
      try {
        writeAuthorizationLedger(session.paths, session.ledger);
      } catch {
        pending.review = previousReview;
        throw inlineError("ledger-write-failed", "inline review reservation could not be persisted");
      }
      requestRole = request.role;
      reservation = reservationId;
      return reservation;
    } catch (err) {
      if (!reserveFailure) reserveFailure = err;
      throw err;
    }
  };

  const settle = async (info) => {
    try {
      if (reservation === null) {
        throw inlineError("review-not-reserved", "reviewer dispatch settled without a reservation");
      }
      if (settled) {
        throw inlineError("duplicate-review-settle", "reviewer dispatch settled more than once");
      }
      if (!isRecord(info) || info.reservation !== reservation) {
        throw inlineError("review-reservation-mismatch", "reviewer settlement does not match the active reservation");
      }
      if (info.model !== CONTROLLER_REVIEW_MODEL || info.role !== requestRole) {
        throw inlineError("review-settlement-identity-mismatch", "reviewer settlement identity does not match the dispatch");
      }
      let ok;
      if (info.ok === true) {
        if (!Number.isSafeInteger(info.tokens) || info.tokens <= 0 || !isNonEmptyString(info.sessionId)) {
          throw inlineError("invalid-review-usage", "reviewer settlement has missing or malformed usage");
        }
        ok = true;
      } else if (info.ok === false) {
        ok = false;
      } else {
        throw inlineError("invalid-review-settlement", "reviewer settlement status is invalid");
      }
      const pending = session.ledger.pending;
      if (
        !isRecord(pending) ||
        !isRecord(pending.review) ||
        pending.review.reservation !== reservation
      ) {
        throw inlineError("review-reservation-lost", "pending review reservation is missing from the ledger");
      }
      const previousReview = pending.review;
      pending.review = {
        ...previousReview,
        status: ok ? "settled" : "failed",
        state: ok ? "settled" : "failed",
        ok,
        tokens: ok ? info.tokens : null,
        usageKnown: ok,
        sessionId: isNonEmptyString(info.sessionId) ? info.sessionId : null,
        settledAt: new Date().toISOString(),
        unknownReasons: ok ? [] : ["review-usage-unknown"],
      };
      try {
        writeAuthorizationLedger(session.paths, session.ledger);
      } catch {
        pending.review = previousReview;
        throw inlineError("ledger-write-failed", "inline review settlement could not be persisted");
      }
      settled = true;
      return true;
    } catch (err) {
      if (!settleFailure) settleFailure = err;
      throw err;
    }
  };

  const controller = createGrokReviewController({ stateDir, reserve, settle });
  let receipt;
  try {
    receipt = await controller.review({ resultPath, workspace });
  } catch (err) {
    if (reserveFailure) {
      if (typeof reserveFailure.code === "string") {
        throw inlineError(
          reserveFailure.code,
          `inline review failed: ${reserveFailure.code} (${reserveFailure.message})`,
        );
      }
      throw inlineError("review-reservation-failed", "inline review reservation failed");
    }
    if (settleFailure) {
      if (typeof settleFailure.code === "string") {
        throw inlineError(
          settleFailure.code,
          `inline review failed: ${settleFailure.code} (${settleFailure.message})`,
        );
      }
      throw inlineError("review-settlement-failed", "inline review settlement failed");
    }
    if (err && typeof err.code === "string" && /^[a-z0-9-]+$/.test(err.code)) {
      throw inlineError(err.code, `inline review failed: ${err.code}`);
    }
    throw inlineError("review-dispatch-failed", "inline review dispatch failed");
  }
  if (!settled) {
    throw inlineError("review-not-settled", "inline review returned without settling the attempted dispatch");
  }

  // Recheck live expiry/identity/accounting after the paid dispatch and before
  // releasing any verdict; a failure leaves the settled pending review durable.
  validateSession(session, record, { allowPendingReview: true });
  const persisted = session.ledger.pending.review;
  if (
    !isRecord(persisted) ||
    persisted.reservation !== reservation ||
    persisted.status !== "settled" ||
    persisted.ok !== true ||
    !Number.isSafeInteger(persisted.tokens) ||
    persisted.tokens <= 0
  ) {
    throw inlineError("review-reservation-lost", "settled review reservation is not durable");
  }
  validateRecordBudget({ session, record, usage });

  const verification = controller.verify({ resultPath, workspace, receipt });
  const reviewTokens = validateReceiptAndVerification({ receipt, verification, record });
  if (persisted.tokens !== reviewTokens) {
    throw inlineError("review-token-mismatch", "persisted reviewer tokens do not match the verified receipt");
  }
  const combined = combineAccounting({ budgetData, reviewTokens });
  return {
    receipt,
    verification,
    usage: combined.usage,
    reviewTokens,
    overrun: combined.overrun,
  };
}
