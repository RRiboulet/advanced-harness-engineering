// Read-only token-category, cost, route and case-matrix projections for R4.
//
// This module never mutates records, ledgers or reservation units and never
// copies raw prompts, diagnostics, sessions, source or arbitrary labels into
// report fields. Missing token categories stay null; observed lower bounds are
// kept separate from verified totals; incompatible routes/protocols are never
// pooled into a same-model claim.

import crypto from "node:crypto";

import { evaluateReviewedAcceptance } from "./verified-cost.mjs";
import { evaluateModelVerification } from "./events.mjs";
import { projectCaseResults, readEvidenceEnvelope } from "./evidence-envelope.mjs";

const SAFE_CODE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const TOKEN_FIELDS = ["freshInput", "cacheRead", "cacheWrite", "output", "total", "cost"];
const COST_TOLERANCE = 1e-9;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundCost(value) {
  const num = finiteNumber(value);
  return num === null ? null : Number(num.toFixed(12));
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstFinite(...values) {
  for (const value of values) {
    const num = finiteNumber(value);
    if (num !== null) return num;
  }
  return null;
}

function firstNonNegative(...values) {
  for (const value of values) {
    const num = finiteNonNegative(value);
    if (num !== null) return num;
  }
  return null;
}

function safeCode(value, fallback = null) {
  return typeof value === "string" && SAFE_CODE_RE.test(value) ? value : fallback;
}

function uniqueCodes(values) {
  const out = [];
  for (const value of values) {
    const code = safeCode(value);
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

function safeText(value, max = 200) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

function stableStringify(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function addNullable(values) {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) {
    if (finiteNonNegative(value) === null) return null;
    sum += value;
  }
  return sum;
}

function sumLowerBound(values) {
  let sum = 0;
  let any = false;
  for (const value of values) {
    const num = finiteNonNegative(value);
    if (num !== null) {
      sum += num;
      any = true;
    }
  }
  return any ? sum : null;
}

// --- provider usage convention -------------------------------------------------

function parseConventionString(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (
    /inclusive/.test(value) ||
    /input[-_ ]?includes?[-_ ]?cache/.test(value) ||
    /cache[-_ ]?included[-_ ]?in[-_ ]?input/.test(value) ||
    /prompt[-_ ]?tokens?[-_ ]?include/.test(value) ||
    /includes?[-_ ]?cached?[-_ ]?(input|tokens)/.test(value)
  ) {
    return {
      input: "inclusive",
      includesCacheRead: !/(exclude|without|no)[-_ ]?cache[-_ ]?read/.test(value),
      includesCacheWrite: !/(exclude|without|no)[-_ ]?cache[-_ ]?write/.test(value),
      recognized: true,
    };
  }
  if (/disjoint|uncached|exclusive|excludes?[-_ ]?cache|fresh[-_ ]?input|pi[-_ ]?(bucket|usage|convention)/.test(value)) {
    return { input: "disjoint", includesCacheRead: false, includesCacheWrite: false, recognized: true };
  }
  if (/openai/.test(value)) {
    // OpenAI-style prompt tokens include cached input tokens.
    return { input: "inclusive", includesCacheRead: true, includesCacheWrite: false, recognized: true };
  }
  if (/anthropic|claude|google|gemini/.test(value)) {
    return { input: "disjoint", includesCacheRead: false, includesCacheWrite: false, recognized: true };
  }
  return { input: "unknown", includesCacheRead: false, includesCacheWrite: false, recognized: false, rawCategory: value.slice(0, 64) };
}

function parseConventionObject(raw) {
  if (!isPlainObject(raw)) return null;
  const nested = raw.convention ?? raw.mode ?? raw.type ?? raw.value ?? raw.input ?? raw.inputMode;
  const nestedParsed = typeof nested === "string" ? parseConventionString(nested) : null;
  const readExplicit = raw.inputIncludesCacheRead ?? raw.cacheReadIncludedInInput ?? raw.includesCacheRead ?? raw.cacheReadIncluded;
  const writeExplicit = raw.inputIncludesCacheWrite ?? raw.cacheWriteIncludedInInput ?? raw.includesCacheWrite ?? raw.cacheWriteIncluded;
  const explicitSplit = readExplicit !== undefined || writeExplicit !== undefined;
  const inclusiveFlag =
    raw.inclusive === true ||
    raw.inputIncludesCache === true ||
    raw.includesCache === true ||
    raw.promptIncludesCache === true ||
    raw.cacheIncludedInInput === true;
  if (inclusiveFlag || readExplicit === true || writeExplicit === true) {
    return {
      input: "inclusive",
      includesCacheRead: explicitSplit ? readExplicit === true : true,
      includesCacheWrite: explicitSplit ? writeExplicit === true : true,
      recognized: true,
    };
  }
  if (nestedParsed) return nestedParsed;
  if (
    raw.inclusive === false ||
    raw.inputIncludesCache === false ||
    raw.includesCache === false ||
    raw.disjoint === true ||
    raw.exclusive === true
  ) {
    return { input: "disjoint", includesCacheRead: false, includesCacheWrite: false, recognized: true };
  }
  return null;
}

function detectUsageConvention(record) {
  const candidates = [
    ["accounting.usageConvention", record?.accounting?.usageConvention],
    ["accounting.providerConvention", record?.accounting?.providerConvention],
    ["accounting.conventions", record?.accounting?.conventions],
    ["accounting.tokens.convention", record?.accounting?.tokens?.convention],
    ["accounting.tokens.inputConvention", record?.accounting?.tokens?.inputConvention],
    ["accounting.usage.convention", record?.accounting?.usage?.convention],
    ["protocol.usageConvention", record?.protocol?.usageConvention],
    ["protocol.providerConvention", record?.protocol?.providerConvention],
    ["protocol.usage.convention", record?.protocol?.usage?.convention],
    ["protocol.provider.usageConvention", record?.protocol?.provider?.usageConvention],
    ["providerUsageConvention", record?.providerUsageConvention],
    ["usageConvention", record?.usageConvention],
    ["metrics.usageConvention", record?.metrics?.usageConvention],
  ];
  for (const [source, raw] of candidates) {
    if (raw === undefined || raw === null || raw === "") continue;
    const parsed = typeof raw === "string" ? parseConventionString(raw) : parseConventionObject(raw);
    if (parsed) return { ...parsed, source };
    return { input: "unknown", includesCacheRead: false, includesCacheWrite: false, recognized: false, source };
  }
  const flagSources = [
    ["accounting", record?.accounting],
    ["accounting.tokens", record?.accounting?.tokens],
    ["protocol", record?.protocol],
    ["protocol.usage", record?.protocol?.usage],
    ["metrics", record?.metrics],
  ];
  for (const [source, obj] of flagSources) {
    if (!isPlainObject(obj)) continue;
    const parsed = parseConventionObject(obj);
    if (parsed) return { ...parsed, source };
  }
  return {
    input: "disjoint",
    includesCacheRead: false,
    includesCacheWrite: false,
    recognized: true,
    source: "default-pi-disjoint",
  };
}

// --- token extraction/normalization -------------------------------------------

function extractRawTokens(source) {
  const obj = isPlainObject(source) ? source : {};
  const freshRaw = firstNonNegative(
    obj.freshTokens,
    obj.freshInputTokens,
    obj.inputTokens,
    obj.uncachedInputTokens,
    obj.input,
  );
  const cacheRead = firstNonNegative(obj.cachedTokens, obj.cacheReadTokens, obj.cacheRead);
  const cacheWrite = firstNonNegative(obj.cacheWriteTokens, obj.cacheWrite);
  const output = firstNonNegative(obj.outputTokens, obj.output);
  const total = firstNonNegative(obj.totalTokens, obj.total);
  const cost = firstFinite(obj.cost?.total, obj.cost);
  const observedTotal = firstNonNegative(obj.observedTotalTokens);
  return { freshRaw, cacheRead, cacheWrite, output, total, cost, observedTotal };
}

function extractLegacyMetrics(record) {
  const metrics = isPlainObject(record?.metrics) ? record.metrics : {};
  return {
    freshRaw: firstNonNegative(metrics.freshTokens, metrics.freshInputTokens, metrics.inputTokens),
    cacheRead: firstNonNegative(metrics.cachedTokens, metrics.cacheReadTokens),
    cacheWrite: firstNonNegative(metrics.cacheWriteTokens),
    output: firstNonNegative(metrics.outputTokens),
    total: firstNonNegative(metrics.tokens, metrics.totalTokens),
    cost: firstFinite(metrics.cost),
    observedTotal: firstNonNegative(metrics.tokens, metrics.totalTokens),
  };
}

function normalizeRawTokens(raw, convention) {
  const reasons = [];
  let freshInput = raw.freshRaw;
  if (convention.input === "inclusive") {
    if (freshInput !== null) {
      const missingRead = convention.includesCacheRead && raw.cacheRead === null;
      const missingWrite = convention.includesCacheWrite && raw.cacheWrite === null;
      if (missingRead || missingWrite) {
        freshInput = null;
        reasons.push("inclusive-input-incomplete");
      } else {
        const normalized =
          freshInput -
          (convention.includesCacheRead ? raw.cacheRead : 0) -
          (convention.includesCacheWrite ? raw.cacheWrite : 0);
        if (!Number.isFinite(normalized) || normalized < 0) {
          freshInput = null;
          reasons.push("inclusive-input-invalid");
        } else {
          freshInput = normalized;
        }
      }
    }
  } else if (convention.input === "unknown") {
    freshInput = null;
    reasons.push("usage-convention-unsupported");
  }
  return {
    freshInput,
    cacheRead: raw.cacheRead,
    cacheWrite: raw.cacheWrite,
    output: raw.output,
    total: raw.total,
    cost: raw.cost,
    observedTotal: raw.observedTotal ?? raw.total,
    reasons,
  };
}

function bucketFrom({ verifiedEligible, values, observedTotal, observedCost }) {
  const verified = {
    freshInput: verifiedEligible ? finiteNonNegative(values.freshInput) : null,
    cacheRead: verifiedEligible ? finiteNonNegative(values.cacheRead) : null,
    cacheWrite: verifiedEligible ? finiteNonNegative(values.cacheWrite) : null,
    output: verifiedEligible ? finiteNonNegative(values.output) : null,
    total: verifiedEligible ? finiteNonNegative(values.total) : null,
    cost: verifiedEligible ? roundCost(values.cost) : null,
  };
  const observed = {
    freshInput: finiteNonNegative(values.freshInput),
    cacheRead: finiteNonNegative(values.cacheRead),
    cacheWrite: finiteNonNegative(values.cacheWrite),
    output: finiteNonNegative(values.output),
    total: firstNonNegative(observedTotal, values.observedTotal, values.total),
    cost: roundCost(firstFinite(values.cost, observedCost)),
  };
  const known = {};
  const observedKnown = {};
  for (const field of TOKEN_FIELDS) {
    known[field] = verified[field] !== null;
    observedKnown[field] = observed[field] !== null;
  }
  return {
    ...verified,
    verified: { ...verified },
    observed,
    known,
    observedKnown,
    complete: TOKEN_FIELDS.every((field) => known[field]),
    observedComplete: TOKEN_FIELDS.every((field) => observedKnown[field]),
  };
}

function emptyValues() {
  return { freshInput: null, cacheRead: null, cacheWrite: null, output: null, total: null, cost: null };
}

// --- ledger reconciliation -----------------------------------------------------

function normalizeLedgers(ledgerInput) {
  const rawList = Array.isArray(ledgerInput) ? ledgerInput : ledgerInput ? [ledgerInput] : [];
  const out = [];
  for (const entry of rawList) {
    if (!isPlainObject(entry)) continue;
    const ledger = isPlainObject(entry.ledger) && Array.isArray(entry.ledger.committed) ? entry.ledger : entry;
    if (!Array.isArray(ledger.committed)) continue;
    const wrapperAuth = safeText(entry.authorizationId, 120);
    const ledgerAuth = safeText(ledger.authorizationId, 120);
    out.push({
      authorizationId: wrapperAuth ?? ledgerAuth,
      authorizationConflict: Boolean(wrapperAuth && ledgerAuth && wrapperAuth !== ledgerAuth),
      ledger,
    });
  }
  return out;
}

function findLedgerEntry(ledger, cellKey) {
  if (!cellKey) return { entry: null, reason: "ledger-cell-key-missing" };
  const entries = Array.isArray(ledger?.committed) ? ledger.committed : [];
  const matches = entries.filter(
    (entry) => isPlainObject(entry) && typeof entry.cellKey === "string" && entry.cellKey === cellKey,
  );
  if (matches.length === 0) return { entry: null, reason: "ledger-entry-missing" };
  if (matches.length > 1) return { entry: null, reason: "ledger-entry-duplicate" };
  return { entry: matches[0], reason: null };
}

function ledgerEntryConflicts(entry, { authId, task, model, state, arm, runner }) {
  const differs = (value, expected) =>
    typeof value === "string" &&
    value.length > 0 &&
    typeof expected === "string" &&
    expected.length > 0 &&
    value !== expected;
  if (differs(entry.authorizationId, authId)) return true;
  return (
    differs(entry.task, task) ||
    differs(entry.model, model) ||
    differs(entry.state, state) ||
    differs(entry.arm, arm) ||
    differs(entry.runner, runner)
  );
}

// --- case/evidence projections -------------------------------------------------

function projectEvidence(record, evidence) {
  return {
    present: evidence.present === true,
    supported: evidence.supported === true,
    legacy: evidence.legacy === true,
    version: evidence.version ?? null,
    protocol: safeText(evidence.protocol, 80),
    reasons: uniqueCodes(evidence.reasons),
    join: {
      ok: evidence.join?.ok === true,
      reasons: uniqueCodes(evidence.join?.reasons),
    },
    eligibility: {
      eligible: evidence.eligibility?.eligible === true,
      reasons: uniqueCodes(evidence.eligibility?.reasons),
    },
  };
}

function projectCases(caseProjection) {
  const cases = Array.isArray(caseProjection?.cases)
    ? caseProjection.cases.map((entry) => ({
        id: typeof entry.id === "string" && SAFE_ID_RE.test(entry.id) ? entry.id : null,
        ...(entry.parentId ? { parentId: entry.parentId } : {}),
        outcome: entry.outcome,
        ...(finiteNonNegative(entry.durationMs) !== null ? { durationMs: Math.round(entry.durationMs) } : {}),
        ...(safeCode(entry.reason) ? { reason: safeCode(entry.reason) } : {}),
      }))
    : [];
  const sanitized = cases.filter((entry) => entry.id && entry.outcome);
  return {
    available: caseProjection?.available === true,
    status: safeText(caseProjection?.status, 64) ?? "unknown",
    protocol: safeText(caseProjection?.protocol, 80),
    manifest: isPlainObject(caseProjection?.manifest) ? caseProjection.manifest : null,
    complete: typeof caseProjection?.complete === "boolean" ? caseProjection.complete : null,
    allPassed: typeof caseProjection?.allPassed === "boolean" ? caseProjection.allPassed : null,
    counts: isPlainObject(caseProjection?.counts) ? { ...caseProjection.counts } : null,
    cases: sanitized,
    reasons: uniqueCodes(caseProjection?.reasons),
  };
}

// --- route descriptors ---------------------------------------------------------

function routeDescriptor(record, projection) {
  const protocol = isPlainObject(record?.protocol) ? record.protocol : {};
  const evidence = projection.evidenceRaw;
  const identity = isPlainObject(evidence.envelope?.identity) ? evidence.envelope.identity : {};
  const identityRoute = isPlainObject(identity.modelRoute) ? identity.modelRoute : {};
  const modelVerification = projection.modelVerification;
  const identities = [
    ...new Set(
      (Array.isArray(modelVerification.identities) ? modelVerification.identities : [])
        .map((value) => safeText(value, 200))
        .filter(Boolean),
    ),
  ].sort();
  return {
    arm: safeText(protocol.arm ?? record?.arm ?? identityRoute.arm, 80),
    runner: safeText(protocol.runner ?? record?.runner ?? identityRoute.runner, 80),
    model: safeText(protocol.model ?? record?.cell?.model ?? identityRoute.model, 200),
    guidance: safeText(protocol.guidance ?? identityRoute.guidance, 80),
    candidate:
      typeof protocol.candidate === "boolean"
        ? protocol.candidate
        : typeof identityRoute.candidate === "boolean"
          ? identityRoute.candidate
          : null,
    isolation: safeText(protocol.isolation, 80),
    timeoutMs: firstNonNegative(
      identity.timeoutPolicy?.timeoutMs,
      protocol.permissions?.timeoutMs,
    ),
    modelIdentities: identities,
    evidence: projection.evidence.present
      ? `${projection.evidence.version ?? "invalid"}:${projection.evidence.protocol ?? "invalid"}:${projection.evidence.supported ? "supported" : "unsupported"}`
      : "legacy-absent",
    caseProtocol: projection.caseResults.protocol ?? null,
    caseStatus: projection.caseResults.status,
    manifestVersion: projection.caseResults.manifest?.version ?? null,
    manifestHash: projection.caseResults.manifest?.hash ?? null,
  };
}

function routeKeyOf(descriptor) {
  return sha256(stableStringify(descriptor));
}

// --- per-cell projection -------------------------------------------------------

export function projectCellUsage(record, { ledgers = [], state: stateOverride = null } = {}) {
  const safeRecord = isPlainObject(record) ? record : {};
  const cell = isPlainObject(safeRecord.cell) ? safeRecord.cell : {};
  const protocol = isPlainObject(safeRecord.protocol) ? safeRecord.protocol : {};
  const accounting = isPlainObject(safeRecord.accounting) ? safeRecord.accounting : null;
  const acctTokens = isPlainObject(accounting?.tokens) ? accounting.tokens : null;
  const metrics = isPlainObject(safeRecord.metrics) ? safeRecord.metrics : {};
  const convention = detectUsageConvention(safeRecord);

  const task = safeText(cell.task ?? safeRecord.task, 120);
  const model = safeText(cell.model ?? protocol.model ?? accounting?.protocolModel, 200);
  const state = safeText(cell.state ?? safeRecord.state ?? stateOverride, 120);
  const arm = safeText(protocol.arm ?? safeRecord.arm, 80);
  const runner = safeText(protocol.runner ?? safeRecord.runner, 80);
  const protocolModel = safeText(protocol.model ?? cell.model ?? accounting?.protocolModel, 200);

  const evidenceRaw = readEvidenceEnvelope(safeRecord);
  const evidence = projectEvidence(safeRecord, evidenceRaw);
  const caseResults = projectCases(projectCaseResults(safeRecord));
  const acceptance = evaluateReviewedAcceptance(safeRecord);
  const review = acceptance.review ?? { required: false, pending: false, metadataValid: true, gatePassed: true, status: "not-required" };
  const modelVerification = evaluateModelVerification(accounting, protocolModel);

  const structuredAccounting = Boolean(
    accounting &&
      (isPlainObject(accounting.parent) ||
        Array.isArray(accounting.workers) ||
        (acctTokens && (Object.hasOwn(acctTokens, "parent") || Object.hasOwn(acctTokens, "workers")))),
  );

  const constraints = [];
  const pushConstraints = (values) => {
    for (const code of uniqueCodes(values)) {
      if (!constraints.includes(code)) constraints.push(code);
    }
  };
  pushConstraints(convention.recognized ? [] : ["usage-convention-unsupported"]);

  let parentBucket;
  let workersBucket;
  let combinedBucket;
  let reported = { ...emptyValues(), categorySum: null, providerTotal: null, metricsTotal: finiteNonNegative(metrics.tokens) };
  let reconciliation = {
    status: "unknown",
    reasons: [],
    categoriesComplete: false,
    categoriesMatchTotal: null,
    categorySum: null,
    providerTotal: null,
    metricsTotal: finiteNonNegative(metrics.tokens),
    ledgerMatched: null,
    ledgerTotal: null,
  };
  let legacyMetrics = false;

  if (structuredAccounting) {
    const parentRaw = extractRawTokens(accounting.parent?.tokens);
    const parentNorm = normalizeRawTokens(parentRaw, convention);
    pushConstraints(parentNorm.reasons);
    const parentKnown = acctTokens?.parentKnown === true || accounting.parent?.tokensKnown === true || accounting.parent?.tokens?.known === true;
    const parentEligible =
      convention.recognized &&
      parentKnown &&
      accounting.parent?.tokens?.known !== false &&
      parentNorm.reasons.length === 0;
    const parentObservedTotal = firstNonNegative(
      acctTokens?.observedParentTokens,
      parentRaw.observedTotal,
      parentRaw.total,
    );
    parentBucket = bucketFrom({
      verifiedEligible: parentEligible,
      values: { ...parentNorm, observedTotal: parentObservedTotal },
      observedTotal: parentObservedTotal,
      observedCost: parentNorm.cost,
    });

    const workerInputs = Array.isArray(accounting.workers)
      ? accounting.workers.filter((worker) => isPlainObject(worker))
      : [];
    const workerNorms = workerInputs.map((worker) => {
      const raw = extractRawTokens(worker?.tokens);
      const norm = normalizeRawTokens(raw, convention);
      pushConstraints(norm.reasons);
      const workerKnown = worker?.tokensKnown === true || worker?.tokens?.known === true;
      const workerClean =
        worker?.missingSession !== true &&
        worker?.source !== "missing" &&
        worker?.malformed !== true &&
        worker?.truncated !== true &&
        worker?.incomplete !== true &&
        worker?.unreadable !== true;
      return {
        raw,
        norm,
        known: workerKnown && workerClean && norm.reasons.length === 0,
        observedTotal: firstNonNegative(raw.observedTotal, raw.total),
      };
    });
    const workersKnownFlag = acctTokens?.workersKnown === true;
    const allWorkersKnown = workerNorms.every((entry) => entry.known === true);
    const workersEligible =
      convention.recognized &&
      workersKnownFlag &&
      allWorkersKnown &&
      workerNorms.every((entry) => TOKEN_FIELDS.every((field) => finiteNonNegative(entry.norm[field]) !== null || (field === "cost" && finiteNumber(entry.norm.cost) !== null)));
    const workersValues = emptyValues();
    if (workersEligible) {
      workersValues.freshInput = addNullable(workerNorms.map((entry) => entry.norm.freshInput));
      workersValues.cacheRead = addNullable(workerNorms.map((entry) => entry.norm.cacheRead));
      workersValues.cacheWrite = addNullable(workerNorms.map((entry) => entry.norm.cacheWrite));
      workersValues.output = addNullable(workerNorms.map((entry) => entry.norm.output));
      workersValues.total = addNullable(workerNorms.map((entry) => entry.norm.total));
      workersValues.cost = workerNorms.length === 0 ? 0 : addNullable(workerNorms.map((entry) => entry.norm.cost));
    }
    const workerObservedTotal = firstNonNegative(
      acctTokens?.observedWorkerTokens,
      workerNorms.length === 0 ? (acctTokens?.workersKnown === true ? 0 : null) : sumLowerBound(workerNorms.map((entry) => entry.observedTotal)),
    );
    workersBucket = bucketFrom({
      verifiedEligible: workersEligible,
      values: { ...workersValues, observedTotal: workerObservedTotal },
      observedTotal: workerObservedTotal,
      observedCost: sumLowerBound(workerNorms.map((entry) => entry.norm.cost)),
    });
    // Normalize workers observed categories: keep null when any worker category is unknown.
    if (workerNorms.length > 0) {
      for (const field of ["freshInput", "cacheRead", "cacheWrite", "output"]) {
        if (workerNorms.some((entry) => finiteNonNegative(entry.norm[field]) === null)) {
          workersBucket.observed[field] = null;
          workersBucket.observedKnown[field] = false;
        }
      }
      workersBucket.observedComplete = TOKEN_FIELDS.every((field) => workersBucket.observedKnown[field]);
    }

    const parentTotalKnown = firstNonNegative(acctTokens?.parent);
    const workersTotalKnown = firstNonNegative(acctTokens?.workers);
    const combinedTotalKnown = firstNonNegative(acctTokens?.total);
    const captureComplete = accounting.captureComplete === true;
    const combinedEligible =
      convention.recognized &&
      captureComplete &&
      acctTokens?.known === true &&
      parentBucket.verified.total !== null &&
      workersBucket.verified.total !== null;

    const combinedValues = emptyValues();
    if (combinedEligible) {
      combinedValues.freshInput = addNullable([parentBucket.verified.freshInput, workersBucket.verified.freshInput]);
      combinedValues.cacheRead = addNullable([parentBucket.verified.cacheRead, workersBucket.verified.cacheRead]);
      combinedValues.cacheWrite = addNullable([parentBucket.verified.cacheWrite, workersBucket.verified.cacheWrite]);
      combinedValues.output = addNullable([parentBucket.verified.output, workersBucket.verified.output]);
      combinedValues.total =
        combinedTotalKnown ??
        addNullable([parentBucket.verified.total, workersBucket.verified.total]);
      combinedValues.cost = addNullable([parentBucket.verified.cost, workersBucket.verified.cost]);
    }

    const observedCombinedValues = emptyValues();
    observedCombinedValues.freshInput = addNullableIfBoth(parentNorm.freshInput, workersBucket.observed.freshInput);
    observedCombinedValues.cacheRead = addNullableIfBoth(parentNorm.cacheRead, workersBucket.observed.cacheRead);
    observedCombinedValues.cacheWrite = addNullableIfBoth(parentNorm.cacheWrite, workersBucket.observed.cacheWrite);
    observedCombinedValues.output = addNullableIfBoth(parentNorm.output, workersBucket.observed.output);
    observedCombinedValues.total = sumLowerBound([parentBucket.observed.total, workersBucket.observed.total]);
    observedCombinedValues.cost = addNullableIfBoth(parentNorm.cost, workersBucket.observed.cost);

    const providerTotal = firstNonNegative(combinedTotalKnown, metrics.tokens);
    const categoryValues = [combinedValues.freshInput, combinedValues.cacheRead, combinedValues.cacheWrite, combinedValues.output];
    const categoriesComplete =
      combinedEligible && categoryValues.every((value) => finiteNonNegative(value) !== null);
    const categorySum = categoriesComplete ? categoryValues.reduce((sum, value) => sum + value, 0) : null;
    const reconciliationReasons = [];
    if (categoriesComplete && providerTotal !== null && categorySum !== providerTotal) {
      reconciliationReasons.push("category-total-mismatch");
    }
    if (providerTotal !== null && finiteNonNegative(metrics.tokens) !== null && providerTotal !== finiteNonNegative(metrics.tokens)) {
      reconciliationReasons.push("metrics-total-mismatch");
    }
    if (combinedEligible && combinedValues.cost !== null && finiteNumber(metrics.cost) !== null) {
      const recorded = finiteNumber(metrics.cost);
      if (Math.abs(combinedValues.cost - recorded) > Math.max(COST_TOLERANCE, Math.abs(recorded) * 1e-9)) {
        reconciliationReasons.push("metrics-cost-mismatch");
      }
    }
    if (parentEligible && finiteNonNegative(acctTokens?.parent) !== null) {
      const sideSum = ["freshInput", "cacheRead", "cacheWrite", "output"].every(
        (field) => finiteNonNegative(parentNorm[field]) !== null,
      )
        ? ["freshInput", "cacheRead", "cacheWrite", "output"].reduce((sum, field) => sum + parentNorm[field], 0)
        : null;
      if (sideSum !== null && sideSum !== finiteNonNegative(acctTokens.parent)) {
        if (!reconciliationReasons.includes("category-total-mismatch")) reconciliationReasons.push("category-total-mismatch");
      }
    }
    if (workersEligible && workersTotalKnown !== null) {
      const sideSum = ["freshInput", "cacheRead", "cacheWrite", "output"].every(
        (field) => workersBucket.verified[field] !== null,
      )
        ? ["freshInput", "cacheRead", "cacheWrite", "output"].reduce((sum, field) => sum + workersBucket.verified[field], 0)
        : null;
      if (sideSum !== null && sideSum !== workersTotalKnown) {
        if (!reconciliationReasons.includes("category-total-mismatch")) reconciliationReasons.push("category-total-mismatch");
      }
    }

    reported = {
      freshInput: combinedValues.freshInput,
      cacheRead: combinedValues.cacheRead,
      cacheWrite: combinedValues.cacheWrite,
      output: combinedValues.output,
      total: providerTotal,
      cost: combinedValues.cost,
      categorySum,
      providerTotal,
      metricsTotal: finiteNonNegative(metrics.tokens),
    };
    combinedBucket = bucketFrom({
      verifiedEligible: combinedEligible && reconciliationReasons.length === 0,
      values: { ...combinedValues, observedTotal: observedCombinedValues.total },
      observedTotal: observedCombinedValues.total,
      observedCost: observedCombinedValues.cost,
    });
    // Preserve observed values even if the verified view was nulled by a discrepancy.
    combinedBucket.observed = {
      freshInput: observedCombinedValues.freshInput,
      cacheRead: observedCombinedValues.cacheRead,
      cacheWrite: observedCombinedValues.cacheWrite,
      output: observedCombinedValues.output,
      total: observedCombinedValues.total,
      cost: observedCombinedValues.cost,
    };
    for (const field of TOKEN_FIELDS) {
      combinedBucket.observedKnown[field] = combinedBucket.observed[field] !== null;
    }
    combinedBucket.observedComplete = TOKEN_FIELDS.every((field) => combinedBucket.observedKnown[field]);

    const categoriesPresent = combinedBucket.complete;
    if (combinedBucket.verified.total !== null) {
      for (const [field, label] of [
        ["freshInput", "fresh-input"],
        ["cacheRead", "cache-read"],
        ["cacheWrite", "cache-write"],
        ["output", "output"],
      ]) {
        if (combinedBucket.verified[field] === null) pushConstraints([`category-${label}-missing`]);
      }
    }
    const unknownTokenReasons = Array.isArray(acctTokens?.unknownReasons) ? acctTokens.unknownReasons : [];
    pushConstraints(unknownTokenReasons);
    if (acctTokens?.known !== true && acctTokens?.known !== false) pushConstraints(["accounting-tokens-missing"]);
    if (accounting.captureComplete === false) pushConstraints(["accounting-capture-incomplete"]);

    let status = "unknown";
    if (reconciliationReasons.length > 0) {
      status = "unknown";
    } else if (combinedEligible && categoriesComplete) {
      status = "known";
    } else if (combinedEligible && (categoriesPresent || combinedBucket.verified.total !== null)) {
      status = "partial";
    } else if (combinedBucket.verified.total === null) {
      status = "unknown";
    }
    reconciliation = {
      status,
      reasons: uniqueCodes([
        ...reconciliationReasons,
        ...(combinedEligible ? [] : acctTokens?.known === true ? [] : ["usage-unknown"]),
      ]),
      categoriesComplete,
      categoriesMatchTotal: categoriesComplete ? categorySum === providerTotal : null,
      categorySum,
      providerTotal,
      metricsTotal: finiteNonNegative(metrics.tokens),
      ledgerMatched: null,
      ledgerTotal: null,
    };
  } else {
    legacyMetrics = true;
    const raw = extractLegacyMetrics(safeRecord);
    const norm = normalizeRawTokens(raw, convention);
    pushConstraints([...norm.reasons, "legacy-accounting-absent"]);
    const observedTotal = firstNonNegative(raw.observedTotal, raw.total);
    const observedParentTotal = firstNonNegative(metrics.parentTokens, observedTotal);
    const observedWorkerTotal = firstNonNegative(metrics.subagentTokens);
    const combinedObserved = {
      freshInput: norm.freshInput,
      cacheRead: norm.cacheRead,
      cacheWrite: norm.cacheWrite,
      output: norm.output,
      total: observedTotal,
      cost: norm.cost,
    };
    parentBucket = bucketFrom({
      verifiedEligible: false,
      values: { ...emptyValues(), observedTotal: observedParentTotal },
      observedTotal: observedParentTotal,
      observedCost: null,
    });
    workersBucket = bucketFrom({
      verifiedEligible: false,
      values: { ...emptyValues(), observedTotal: observedWorkerTotal },
      observedTotal: observedWorkerTotal,
      observedCost: null,
    });
    combinedBucket = bucketFrom({
      verifiedEligible: false,
      values: emptyValues(),
      observedTotal: observedTotal,
      observedCost: norm.cost,
    });
    combinedBucket.observed = combinedObserved;
    for (const field of TOKEN_FIELDS) {
      combinedBucket.observedKnown[field] = combinedBucket.observed[field] !== null;
    }
    combinedBucket.observedComplete = TOKEN_FIELDS.every((field) => combinedBucket.observedKnown[field]);
    reported = {
      freshInput: norm.freshInput,
      cacheRead: norm.cacheRead,
      cacheWrite: norm.cacheWrite,
      output: norm.output,
      total: observedTotal,
      cost: norm.cost,
      categorySum: null,
      providerTotal: observedTotal,
      metricsTotal: observedTotal,
    };
    reconciliation = {
      status: "unavailable",
      reasons: ["legacy-accounting-absent"],
      categoriesComplete: false,
      categoriesMatchTotal: null,
      categorySum: null,
      providerTotal: observedTotal,
      metricsTotal: observedTotal,
      ledgerMatched: null,
      ledgerTotal: null,
    };
  }

  // --- ledger reconciliation --------------------------------------------------
  const ledgerRecords = normalizeLedgers(ledgers);
  const identity = isPlainObject(evidenceRaw.envelope?.identity) ? evidenceRaw.envelope.identity : {};
  const identityRoute = isPlainObject(identity.modelRoute) ? identity.modelRoute : {};
  const rejectLedgerJoin = (reasons) => {
    const codes = uniqueCodes(reasons);
    pushConstraints(codes);
    reconciliation.reasons = uniqueCodes([...reconciliation.reasons, ...codes]);
    reconciliation.status = "unknown";
    reconciliation.ledgerMatched = false;
    combinedBucket = nullVerifiedBucket(combinedBucket);
  };
  if (ledgerRecords.length > 0) {
    const authId = safeText(identity.authorizationId, 120);
    const cellKey = safeText(identity.cellKey, 512);
    if (evidenceRaw.supported !== true || evidenceRaw.join?.ok !== true) {
      rejectLedgerJoin([
        ...(Array.isArray(evidenceRaw.reasons) ? evidenceRaw.reasons : []),
        ...(Array.isArray(evidenceRaw.join?.reasons) ? evidenceRaw.join.reasons : []),
        "ledger-join-invalid",
      ]);
    } else if (!authId) {
      rejectLedgerJoin(["ledger-authorization-missing"]);
    } else if (!cellKey) {
      rejectLedgerJoin(["ledger-cell-key-missing"]);
    } else {
      const matchingLedgers = ledgerRecords.filter((entry) => entry.authorizationId === authId);
      if (matchingLedgers.length === 0) {
        rejectLedgerJoin(["ledger-authorization-missing"]);
      } else if (matchingLedgers.length > 1) {
        rejectLedgerJoin(["ledger-authorization-duplicate"]);
      } else if (matchingLedgers[0].authorizationConflict) {
        rejectLedgerJoin(["ledger-authorization-conflict"]);
      } else {
        const found = findLedgerEntry(matchingLedgers[0].ledger, cellKey);
        if (!found.entry) {
          rejectLedgerJoin([found.reason]);
        } else if (
          ledgerEntryConflicts(found.entry, {
            authId,
            task,
            model: safeText(identityRoute.model, 200) ?? model,
            state: stateOverride ?? state,
            arm: safeText(identityRoute.arm, 80) ?? arm,
            runner: safeText(identityRoute.runner, 80) ?? runner,
          })
        ) {
          rejectLedgerJoin(["ledger-entry-conflict"]);
        } else {
          const usage = isPlainObject(found.entry.usage) ? found.entry.usage : null;
          const ledgerTotal = firstNonNegative(usage?.totalTokens);
          if (!usage || usage.known !== true || ledgerTotal === null) {
            rejectLedgerJoin(["ledger-usage-unknown"]);
          } else {
            reconciliation.ledgerTotal = ledgerTotal;
            const compareTotal = firstNonNegative(combinedBucket.verified.total);
            if (compareTotal === null) {
              rejectLedgerJoin(["ledger-cell-total-unknown"]);
            } else if (compareTotal !== ledgerTotal) {
              rejectLedgerJoin(["ledger-total-mismatch"]);
            } else {
              reconciliation.ledgerMatched = true;
            }
          }
        }
      }
    }
  }

  // Combine all unknown constraints for this cell.
  if (caseResults.status === "legacy-absent") pushConstraints(["legacy-evidence-absent"]);
  else if (caseResults.status === "unavailable") pushConstraints(["case-details-unavailable"]);
  else if (caseResults.status === "unsupported-version") pushConstraints(["unsupported-evidence-version"]);
  else if (caseResults.status === "unsupported-protocol") pushConstraints(["unsupported-evidence-protocol"]);
  else if (caseResults.status === "invalid") pushConstraints(caseResults.reasons);
  else if (caseResults.status === "partial") pushConstraints(caseResults.reasons);
  if (caseResults.available && caseResults.allPassed === false) pushConstraints(["cases-not-all-passed"]);
  if (!evidence.present) pushConstraints(["legacy-evidence-absent"]);
  if (evidence.present && !evidence.supported) pushConstraints(evidence.reasons);
  if (modelVerification.verified !== true) pushConstraints([`model-verification-${modelVerification.status}`]);
  if (modelVerification.mismatchFlags.length > 0) pushConstraints(modelVerification.mismatchFlags);
  if (acceptance.review?.gatePassed !== true) pushConstraints(["review-gate-not-passed"]);

  // Verified-win eligibility is fail-closed and separate from the legacy outcome.
  const winReasons = [];
  if (evidence.present) {
    if (!evidence.supported) winReasons.push(...evidence.reasons);
    else winReasons.push(...evidence.eligibility.reasons);
  } else {
    winReasons.push("legacy-evidence-absent");
  }
  if (acceptance.accepted !== true) winReasons.push("acceptance-not-accepted");
  if (acceptance.review?.gatePassed !== true) winReasons.push("review-gate-not-passed");
  if (modelVerification.verified !== true) winReasons.push(`model-verification-${modelVerification.status}`);
  if (reconciliation.status === "unknown") winReasons.push(...reconciliation.reasons);
  if (caseResults.available && caseResults.allPassed !== true) winReasons.push("cases-not-all-passed");
  const accountingValid = evidence.present
    ? evidence.supported === true && evidenceRaw.envelope?.outcomes?.accounting?.valid === true
    : Boolean(accounting && accounting.captureComplete === true && accounting.tokens?.known === true);
  if (!accountingValid) winReasons.push("accounting-invalid");
  const verifiedWinReasons = uniqueCodes(winReasons);
  const verifiedWin = verifiedWinReasons.length === 0;

  const failure = acceptance.passed === false || (caseResults.available && caseResults.allPassed === false);
  const failureReasons = uniqueCodes([
    ...acceptance.reasons,
    ...(caseResults.available && caseResults.allPassed === false ? ["cases-not-all-passed"] : []),
  ]);
  const caseFailureIds = caseResults.available
    ? caseResults.cases.filter((entry) => entry.outcome !== "passed").map((entry) => entry.id).filter(Boolean)
    : [];

  // Tools and worker counts.
  const acctToolCalls = isPlainObject(accounting?.toolCalls) ? accounting.toolCalls : null;
  const legacyToolCalls = firstNonNegative(metrics.toolCallCount);
  const tools = acctToolCalls
    ? {
        parent: firstNonNegative(acctToolCalls.parent),
        workers: firstNonNegative(acctToolCalls.workers),
        combined: firstNonNegative(acctToolCalls.total),
        known: acctToolCalls.known !== false,
      }
    : {
        parent: null,
        workers: null,
        combined: legacyToolCalls,
        known: legacyToolCalls !== null,
        legacy: true,
      };
  const orchestration = isPlainObject(metrics.orchestration) ? metrics.orchestration : {};
  const workersStats = {
    expected: firstNonNegative(accounting?.expectedWorkers),
    captured: Array.isArray(accounting?.workers) ? accounting.workers.length : null,
    missing: firstNonNegative(accounting?.missingWorkers),
    preDispatchRejections: firstNonNegative(
      accounting?.preDispatchRejections,
      orchestration.subagentPreDispatchRejections,
    ),
    launches: firstNonNegative(
      orchestration.subagentSpawns,
      metrics.workerLaunches,
      safeRecord.workerLaunches,
    ),
    dispatched: firstNonNegative(
      orchestration.subagentDispatchedSpawns,
      safeRecord.workerLaunches,
    ),
    sessions: firstNonNegative(metrics.subagentSessionCount),
  };

  const wallMs = firstNonNegative(safeRecord.wallMs);
  const wallS = wallMs !== null ? Number((wallMs / 1000).toFixed(3)) : finiteNonNegative(safeRecord.wallS);
  const reworkValue = firstNonNegative(safeRecord.rework, metrics.rework);
  const interventionsValue = firstNonNegative(
    safeRecord.humanInterventions,
    metrics.humanInterventions,
    safeRecord.interventions,
  );

  const projection = {
    task,
    model,
    state,
    arm,
    runner,
    routeKey: null,
    route: null,
    convention: {
      input: convention.input,
      source: convention.source,
      includesCacheRead: convention.includesCacheRead === true,
      includesCacheWrite: convention.includesCacheWrite === true,
      recognized: convention.recognized !== false,
      normalized: convention.input === "inclusive",
    },
    parent: parentBucket,
    workers: workersBucket,
    combined: combinedBucket,
    observed: {
      parent: parentBucket.observed,
      workers: workersBucket.observed,
      combined: combinedBucket.observed,
    },
    verified: {
      parent: parentBucket.verified,
      workers: workersBucket.verified,
      combined: combinedBucket.verified,
    },
    reported,
    reconciliation,
    cost: {
      total: combinedBucket.verified.cost,
      parent: parentBucket.verified.cost,
      workers: workersBucket.verified.cost,
      observed: {
        total: combinedBucket.observed.cost,
        parent: parentBucket.observed.cost,
        workers: workersBucket.observed.cost,
      },
    },
    acceptance: {
      status: safeText(acceptance.status, 64) ?? "unknown",
      accepted: acceptance.accepted === true,
      automatedAccepted: acceptance.automatedAccepted === true,
      assessed: acceptance.assessed === true,
      passed: typeof acceptance.passed === "boolean" ? acceptance.passed : null,
      runnerStatus: safeText(acceptance.runnerStatus, 64),
      checkStatus: safeText(acceptance.checkStatus, 64),
      reasons: uniqueCodes(acceptance.reasons),
    },
    review: {
      required: review.required === true,
      pending: review.pending === true,
      metadataValid: review.metadataValid !== false,
      gatePassed: review.gatePassed === true,
      status: safeText(review.status, 64),
      reasons: uniqueCodes(review.reasons),
    },
    modelVerification: {
      status: safeText(modelVerification.status, 64) ?? "unknown",
      verified: modelVerification.verified === true,
      parentIdentity: safeText(modelVerification.parentIdentity, 200),
      workerIdentities: Array.isArray(modelVerification.workerIdentities)
        ? modelVerification.workerIdentities.map((value) => safeText(value, 200))
        : [],
      identities: Array.isArray(modelVerification.identities)
        ? modelVerification.identities.map((value) => safeText(value, 200)).filter(Boolean)
        : [],
      mismatchFlags: uniqueCodes(modelVerification.mismatchFlags),
      reasons: uniqueCodes(modelVerification.reasons),
    },
    evidence,
    caseResults,
    verifiedWin,
    verifiedWinReasons,
    failure,
    failureReasons,
    caseFailureIds: caseFailureIds.slice(0, 64),
    constraints: uniqueCodes(constraints),
    timing: { wallS },
    tools,
    workerStats: workersStats,
    rework: reworkValue,
    interventions: interventionsValue,
    // Raw envelope retained ephemerally for route descriptor; stripped below.
    evidenceRaw,
  };
  const descriptor = routeDescriptor(safeRecord, projection);
  projection.route = descriptor;
  projection.routeKey = routeKeyOf(descriptor);
  delete projection.evidenceRaw;
  return projection;
}

function addNullableIfBoth(left, right) {
  const a = finiteNonNegative(left);
  const b = finiteNonNegative(right);
  if (a === null || b === null) return null;
  return a + b;
}

function nullVerifiedBucket(bucket) {
  const verified = { ...emptyValues() };
  verifyCopy(bucket, verified);
  return bucket;
}

function verifyCopy(bucket, verified) {
  // Kept separate for readability; mutates only the freshly created projection copy.
  bucket.verified = { ...verified };
  for (const field of TOKEN_FIELDS) {
    bucket[field] = verified[field];
    bucket.known[field] = verified[field] !== null;
  }
  bucket.complete = false;
}

// --- aggregate report ----------------------------------------------------------

function aggregateBucket(projections, side) {
  const values = projections.map((projection) => projection[side]);
  const verified = {};
  const observed = {};
  const known = {};
  const observedKnown = {};
  for (const field of TOKEN_FIELDS) {
    const verifiedValues = values.map((bucket) => bucket?.verified?.[field] ?? null);
    const observedValues = values.map((bucket) => bucket?.observed?.[field] ?? null);
    verified[field] = values.length === 0 ? null : addNullable(verifiedValues);
    observed[field] = values.length === 0 ? null : sumLowerBound(observedValues);
    if (field === "cost") {
      verified[field] = roundCost(verified[field]);
      observed[field] = roundCost(observed[field]);
    }
    known[field] = verified[field] !== null;
    observedKnown[field] = observed[field] !== null;
  }
  return {
    ...verified,
    verified,
    observed,
    known,
    observedKnown,
    complete: values.length > 0 && TOKEN_FIELDS.every((field) => verified[field] !== null),
    observedComplete: values.length > 0 && TOKEN_FIELDS.every((field) => observed[field] !== null),
  };
}

function numericStats(values) {
  const numbers = values.filter((value) => finiteNumber(value) !== null).sort((a, b) => a - b);
  const total = values.length;
  if (numbers.length === 0) {
    return { total, known: 0, unknown: total, median: null, p95: null, min: null, max: null, sum: null };
  }
  const median =
    numbers.length % 2 ? numbers[(numbers.length - 1) / 2] : (numbers[numbers.length / 2 - 1] + numbers[numbers.length / 2]) / 2;
  const p95Index = Math.min(numbers.length - 1, Math.max(0, Math.ceil(0.95 * numbers.length) - 1));
  return {
    total,
    known: numbers.length,
    unknown: total - numbers.length,
    median,
    p95: numbers[p95Index],
    min: numbers[0],
    max: numbers[numbers.length - 1],
    sum: numbers.reduce((sum, value) => sum + value, 0),
  };
}

function aggregateTools(projections) {
  const parent = addNullable(projections.map((entry) => entry.tools.parent));
  const workers = addNullable(projections.map((entry) => entry.tools.workers));
  const combined = addNullable(projections.map((entry) => entry.tools.combined));
  return {
    parent,
    workers,
    combined,
    known: parent !== null && workers !== null && combined !== null,
  };
}

function aggregateWorkerStats(projections) {
  const sumField = (field) =>
    projections.length === 0
      ? null
      : addNullable(projections.map((entry) => entry.workerStats[field]));
  return {
    expected: sumField("expected"),
    captured: sumField("captured"),
    missing: sumField("missing"),
    preDispatchRejections: sumField("preDispatchRejections"),
    launches: sumField("launches"),
    dispatched: sumField("dispatched"),
    sessions: sumField("sessions"),
  };
}

function buildRoutes(projections) {
  const groups = new Map();
  for (const projection of projections) {
    const key = projection.routeKey;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(projection);
  }
  const routes = [];
  for (const [key, group] of groups) {
    const descriptor = group[0].route;
    const aggregate = aggregateCounts(group);
    const tokens = {
      parent: aggregateBucket(group, "parent"),
      workers: aggregateBucket(group, "workers"),
      combined: aggregateBucket(group, "combined"),
    };
    const cost = aggregateCost(group, aggregate.verifiedWins, tokens);
    const sameModelReasons = [];
    if (descriptor.model === null) sameModelReasons.push("model-missing");
    if (group.some((entry) => entry.modelVerification.verified !== true)) {
      sameModelReasons.push("model-identity-unverified");
    }
    routes.push({
      routeKey: key,
      label: [descriptor.arm ?? "-", descriptor.runner ?? "-", descriptor.model ?? "-"].join("/"),
      route: descriptor,
      sampleSize: group.length,
      ...aggregate,
      timing: aggregateTiming(group),
      tokens,
      cost,
      tools: aggregateTools(group),
      workers: aggregateWorkerStats(group),
      sameModelClaim: sameModelReasons.length === 0,
      sameModelClaimReasons: uniqueCodes(sameModelReasons),
      constraints: uniqueCodes(group.flatMap((entry) => entry.constraints)),
      caseMatrix: group.map((entry) => caseMatrixEntry(entry)),
    });
  }
  routes.sort((a, b) => a.routeKey.localeCompare(b.routeKey));
  return routes;
}

function aggregateCounts(projections) {
  const attempts = projections.length;
  const passes = projections.filter((entry) => entry.acceptance.passed === true).length;
  const verifiedWins = projections.filter((entry) => entry.verifiedWin === true).length;
  const failures = projections.filter((entry) => entry.failure === true).length;
  const rework = projections.reduce((sum, entry) => sum + (entry.rework ?? 0), 0);
  const interventions = projections.reduce((sum, entry) => sum + (entry.interventions ?? 0), 0);
  return { attempts, passes, verifiedWins, failures, rework, interventions };
}

function aggregateTiming(projections) {
  return { wallS: numericStats(projections.map((entry) => entry.timing.wallS)) };
}

function aggregateCost(projections, verifiedWins, tokens) {
  const combined = tokens.combined;
  const total = combined.verified.cost;
  const reasons = [];
  if (total === null) reasons.push("cost-unknown");
  if (projections.some((entry) => entry.reconciliation.status === "unknown")) {
    reasons.push("usage-reconciliation-unknown");
  }
  if (verifiedWins === 0) reasons.push("zero-verified-wins");
  const uniqueReasons = uniqueCodes(reasons);
  const known = uniqueReasons.length === 0 && total !== null && verifiedWins > 0;
  return {
    total,
    parent: tokens.parent.verified.cost,
    workers: tokens.workers.verified.cost,
    observed: {
      total: tokens.combined.observed.cost,
      parent: tokens.parent.observed.cost,
      workers: tokens.workers.observed.cost,
    },
    verified: { total },
    perVerifiedWin: {
      metric: "costPerVerifiedWin",
      includesFailedAttempts: true,
      numeratorCost: total,
      denominatorVerifiedWins: verifiedWins,
      value: known ? Number((total / verifiedWins).toFixed(12)) : null,
      known,
      reasons: uniqueReasons,
      suppressed: !known,
    },
  };
}

function caseMatrixEntry(projection) {
  return {
    task: projection.task,
    model: projection.model,
    state: projection.state,
    arm: projection.arm,
    runner: projection.runner,
    routeKey: projection.routeKey,
    caseResults: projection.caseResults,
    evidence: projection.evidence,
    verifiedWin: projection.verifiedWin,
    verifiedWinReasons: projection.verifiedWinReasons,
  };
}

function buildProtocolSummaries(projections) {
  const map = new Map();
  for (const projection of projections) {
    const key = stableStringify({
      evidence: projection.route.evidence,
      caseProtocol: projection.route.caseProtocol,
      caseStatus: projection.route.caseStatus,
      manifestVersion: projection.route.manifestVersion,
      manifestHash: projection.route.manifestHash,
    });
    if (!map.has(key)) {
      map.set(key, {
        evidence: projection.route.evidence,
        caseProtocol: projection.route.caseProtocol,
        caseStatus: projection.route.caseStatus,
        manifestVersion: projection.route.manifestVersion,
        manifestHash: projection.route.manifestHash,
        attempts: 0,
      });
    }
    map.get(key).attempts += 1;
  }
  return [...map.values()].sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
}

function buildRouteDifferences(projections) {
  const dimensions = {};
  const dimensionSpecs = [
    ["model", (entry) => entry.route.model],
    ["runner", (entry) => entry.route.runner],
    ["arm", (entry) => entry.route.arm],
    ["guidance", (entry) => entry.route.guidance],
    ["candidate", (entry) => entry.route.candidate],
    ["isolation", (entry) => entry.route.isolation],
    ["evidence", (entry) => entry.route.evidence],
    ["protocol", (entry) => `${entry.route.caseProtocol ?? "-"}:${entry.route.manifestVersion ?? "-"}:${entry.route.manifestHash ?? "-"}`],
  ];
  for (const [name, getter] of dimensionSpecs) {
    const groups = new Map();
    for (const entry of projections) {
      const value = getter(entry);
      const key = stableStringify(value);
      if (!groups.has(key)) {
        groups.set(key, { value, attempts: 0, passes: 0, verifiedWins: 0, failures: 0, sampleSize: 0 });
      }
      const bucket = groups.get(key);
      bucket.attempts += 1;
      bucket.sampleSize += 1;
      if (entry.acceptance.passed === true) bucket.passes += 1;
      if (entry.verifiedWin === true) bucket.verifiedWins += 1;
      if (entry.failure === true) bucket.failures += 1;
    }
    dimensions[name] = [...groups.values()].sort((a, b) => stableStringify(a.value).localeCompare(stableStringify(b.value)));
  }
  return {
    different: Object.values(dimensions).some((entries) => entries.length > 1),
    dimensions,
  };
}

function summarizeLedger(ledgers, projections) {
  const entries = ledgers.flatMap((entry) => (Array.isArray(entry.ledger.committed) ? entry.ledger.committed : []));
  const unknownEntries = entries.filter((entry) => {
    const usage = isPlainObject(entry?.usage) ? entry.usage : null;
    return !usage || usage.known !== true || finiteNonNegative(usage.totalTokens) === null;
  }).length;
  const observedTotal = entries.reduce((sum, entry) => {
    const usage = isPlainObject(entry?.usage) ? entry.usage : null;
    const total = usage && usage.known === true ? finiteNonNegative(usage.totalTokens) : null;
    return total === null ? sum : sum + total;
  }, 0);
  const matchedCells = projections.filter((entry) => entry.reconciliation.ledgerMatched === true).length;
  const mismatchedCells = projections.filter(
    (entry) =>
      entry.reconciliation.ledgerMatched === false ||
      entry.reconciliation.reasons.some((reason) => reason.startsWith("ledger-")),
  ).length;
  return {
    available: ledgers.length > 0,
    authorizationIds: ledgers.map((entry) => entry.authorizationId).filter(Boolean),
    entries: entries.length,
    unknownEntries,
    totalTokens: ledgers.length === 0 ? null : unknownEntries > 0 ? null : entries.length === 0 ? 0 : observedTotal,
    observedTotalTokens: ledgers.length === 0 ? null : observedTotal,
    matchedCells,
    mismatchedCells,
    reservationUnitsChanged: false,
    reasons: uniqueCodes(
      projections.flatMap((entry) => entry.reconciliation.reasons.filter((reason) => reason.startsWith("ledger-"))),
    ),
  };
}

function buildAggregateConstraints({ projections, routes, mixedRoutes, mixedProtocols, ledger }) {
  const counts = new Map();
  for (const projection of projections) {
    for (const code of projection.constraints) {
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  const legacyEvidenceCells = projections.filter((entry) => !entry.evidence.present).length;
  const unsupportedEvidenceCells = projections.filter(
    (entry) => entry.evidence.present && !entry.evidence.supported,
  ).length;
  const casesUnavailableCells = projections.filter(
    (entry) => entry.caseResults.available !== true && entry.caseResults.status !== "legacy-absent",
  ).length;
  for (const code of ledger.reasons) counts.set(code, (counts.get(code) ?? 0) + 1);
  const extraCodes = [];
  if (mixedRoutes) extraCodes.push("mixed-routes");
  if (mixedProtocols) extraCodes.push("mixed-protocols");
  for (const code of extraCodes) counts.set(code, Math.max(counts.get(code) ?? 0, 1));
  for (const code of uniqueCodes(projections.flatMap((entry) => entry.verifiedWinReasons))) {
    if (!counts.has(code)) counts.set(code, 1);
  }
  const codes = [...counts.keys()].sort();
  return {
    codes,
    unknownReasons: codes.map((code) => ({ code, count: counts.get(code) })),
    mixedRoutes,
    mixedProtocols,
    routeCount: routes.length,
    legacyEvidenceCells,
    unsupportedEvidenceCells,
    casesUnavailableCells,
    ledger: {
      available: ledger.available,
      mismatchedCells: ledger.mismatchedCells,
      matchedCells: ledger.matchedCells,
    },
  };
}

export function buildUsageReport(cells, { state = null, ledger = null, ledgers = [] } = {}) {
  const records = Array.isArray(cells) ? cells.filter((entry) => isPlainObject(entry)) : [];
  const allLedgers = normalizeLedgers([...(Array.isArray(ledgers) ? ledgers : []), ...(ledger ? [ledger] : [])]);
  const projections = records.map((record) => projectCellUsage(record, { ledgers: allLedgers, state }));

  const counts = aggregateCounts(projections);
  const tokens = {
    parent: aggregateBucket(projections, "parent"),
    workers: aggregateBucket(projections, "workers"),
    combined: aggregateBucket(projections, "combined"),
  };
  const routes = buildRoutes(projections);
  const mixedRoutes = routes.length > 1;
  const protocols = buildProtocolSummaries(projections);
  const protocolKeys = new Set(
    projections.map((entry) =>
      stableStringify({
        evidence: entry.route.evidence,
        caseProtocol: entry.route.caseProtocol,
        manifestVersion: entry.route.manifestVersion,
        manifestHash: entry.route.manifestHash,
      }),
    ),
  );
  const mixedProtocols = protocolKeys.size > 1;
  const routeDifferences = buildRouteDifferences(projections);
  const sameModelClaimReasons = [];
  if (mixedRoutes) sameModelClaimReasons.push("mixed-routes");
  if (mixedProtocols) sameModelClaimReasons.push("mixed-protocols");
  if (projections.length > 0) {
    if (projections.some((entry) => entry.route.model === null)) sameModelClaimReasons.push("model-missing");
    if (projections.some((entry) => entry.modelVerification.verified !== true)) {
      const statuses = uniqueCodes(projections.map((entry) => `model-verification-${entry.modelVerification.status}`));
      sameModelClaimReasons.push(...statuses);
    }
  }
  const uniqueReasons = uniqueCodes(sameModelClaimReasons);
  const sameModelClaim = projections.length > 0 && uniqueReasons.length === 0;
  const cost = aggregateCost(projections, counts.verifiedWins, tokens);
  const ledgerSummary = summarizeLedger(allLedgers, projections);
  const constraints = buildAggregateConstraints({ projections, routes, mixedRoutes, mixedProtocols, ledger: ledgerSummary });
  const failureDetails = projections
    .filter((entry) => entry.failure)
    .map((entry) => ({
      task: entry.task,
      model: entry.model,
      arm: entry.arm,
      state: entry.state,
      status: entry.acceptance.status,
      reasons: entry.failureReasons,
      caseFailureIds: entry.caseFailureIds,
      verifiedWin: entry.verifiedWin,
    }));

  const limitations = [];
  if (constraints.legacyEvidenceCells > 0) {
    limitations.push(
      `${constraints.legacyEvidenceCells} cell(s) have absent legacy evidence; they remain readable but are ineligible for a verified win.`,
    );
  }
  if (constraints.unsupportedEvidenceCells > 0) {
    limitations.push(
      `${constraints.unsupportedEvidenceCells} cell(s) use an unsupported evidence envelope version/protocol and are ineligible for verification.`,
    );
  }
  if (constraints.casesUnavailableCells > 0) {
    limitations.push(
      `${constraints.casesUnavailableCells} cell(s) have case details unavailable; no case denominator is invented.`,
    );
  }
  if (mixedRoutes) limitations.push("Mixed routes are kept in separate route groups; no same-model claim is made.");
  if (mixedProtocols) limitations.push("Mixed evidence/case protocols are never pooled into one protocol claim.");
  if (cost.perVerifiedWin.suppressed) {
    limitations.push(
      `Cost per verified win is unavailable (${cost.perVerifiedWin.reasons.join(", ") || "unknown"}); failed attempts remain in cost totals and the metric requires a minimum of one verified win and known cost.`,
    );
  }
  if (ledgerSummary.available) {
    limitations.push("Ledger totals are read-only; reservation units and spend records are never changed or inferred from token counts.");
  }

  const sampleSizes = {
    attempts: counts.attempts,
    passes: counts.passes,
    verifiedWins: counts.verifiedWins,
    failures: counts.failures,
    routes: routes.length,
    tasks: new Set(projections.map((entry) => entry.task).filter(Boolean)).size,
    arms: new Set(projections.map((entry) => entry.arm).filter(Boolean)).size,
    models: new Set(projections.map((entry) => entry.model).filter(Boolean)).size,
  };

  return {
    schemaVersion: 1,
    kind: "usage-report",
    offlineOnly: true,
    acceptanceFirst: true,
    attempts: counts.attempts,
    passes: counts.passes,
    verifiedWins: counts.verifiedWins,
    failures: counts.failures,
    rework: counts.rework,
    interventions: counts.interventions,
    timing: aggregateTiming(projections),
    tokens,
    cost,
    tools: aggregateTools(projections),
    workers: aggregateWorkerStats(projections),
    sampleSizes,
    routes,
    routeDifferences: { ...routeDifferences, sameModelClaim },
    sameModelClaim,
    sameModelClaimReasons: uniqueReasons,
    mixedRoutes,
    mixedProtocols,
    protocols,
    legacyEvidenceCells: constraints.legacyEvidenceCells,
    unsupportedEvidenceCells: constraints.unsupportedEvidenceCells,
    casesUnavailableCells: constraints.casesUnavailableCells,
    constraints,
    caseMatrix: projections.map((entry) => caseMatrixEntry(entry)),
    failureDetails,
    ledger: ledgerSummary,
    limitations,
    cells: projections,
  };
}

// --- markdown ------------------------------------------------------------------

function fmtValue(value, digits = 0) {
  if (value === null || value === undefined) return "unknown";
  if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
  return digits > 0 ? value.toFixed(digits) : String(value);
}

function fmtObserved(verified, observed) {
  if (verified !== null && verified !== undefined) {
    return observed !== null && observed !== undefined && observed !== verified
      ? `${fmtValue(verified)} (observed ${fmtValue(observed)})`
      : fmtValue(verified);
  }
  if (observed !== null && observed !== undefined) return `unknown (observed >= ${fmtValue(observed)})`;
  return "unknown";
}

export function formatUsageReportMarkdown(report, { heading = "## Usage report (R4)" } = {}) {
  const lines = [];
  lines.push(heading);
  lines.push("");
  lines.push(
    `Attempts: ${report.attempts}; passes: ${report.passes}; verified wins: ${report.verifiedWins}; failures: ${report.failures}; rework: ${report.rework}; interventions: ${report.interventions}.`,
  );
  lines.push(
    `Time: median wall ${fmtValue(report.timing.wallS.median, 3)}s, p95 ${fmtValue(report.timing.wallS.p95, 3)}s (${report.timing.wallS.known}/${report.timing.wallS.total} known).`,
  );
  lines.push("");
  lines.push("### Tokens");
  lines.push("");
  lines.push("| scope | fresh input | cache read | cache write | output | total |");
  lines.push("|---|---|---|---|---|---|");
  for (const scope of ["parent", "workers", "combined"]) {
    const bucket = report.tokens[scope];
    lines.push(
      `| ${scope} | ${fmtObserved(bucket.verified.freshInput, bucket.observed.freshInput)} | ${fmtObserved(bucket.verified.cacheRead, bucket.observed.cacheRead)} | ${fmtObserved(bucket.verified.cacheWrite, bucket.observed.cacheWrite)} | ${fmtObserved(bucket.verified.output, bucket.observed.output)} | ${fmtObserved(bucket.verified.total, bucket.observed.total)} |`,
    );
  }
  lines.push("");
  lines.push("### Cost");
  lines.push("");
  lines.push(
    `Cost total: ${fmtValue(report.cost.total, 6)}; parent ${fmtValue(report.cost.parent, 6)}; workers ${fmtValue(report.cost.workers, 6)}.`,
  );
  const perWin = report.cost.perVerifiedWin;
  lines.push(
    `Cost per verified win: ${perWin.known ? fmtValue(perWin.value, 6) : `unavailable (${perWin.reasons.join(", ") || "unknown"})`}${perWin.includesFailedAttempts ? " (failed attempts included)" : ""}.`,
  );
  lines.push("");
  lines.push("### Tools and workers");
  lines.push("");
  lines.push(
    `Tools: parent ${fmtValue(report.tools.parent)}; workers ${fmtValue(report.tools.workers)}; combined ${fmtValue(report.tools.combined)}. Worker counts: launches ${fmtValue(report.workers.launches)}; dispatched ${fmtValue(report.workers.dispatched)}; captured ${fmtValue(report.workers.captured)}; pre-dispatch rejections ${fmtValue(report.workers.preDispatchRejections)}.`,
  );
  lines.push("");
  lines.push("### Routes and sample sizes");
  lines.push("");
  lines.push(
    `Sample size: ${report.sampleSizes.attempts} attempt(s), ${report.sampleSizes.tasks} task(s), ${report.sampleSizes.routes} route(s). Same-model claim: ${report.sameModelClaim ? "allowed" : `no (${report.sameModelClaimReasons.join(", ") || "mixed"})`}.`,
  );
  lines.push("");
  lines.push("| route | arm | runner | model | attempts | passes | verified wins | failures |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const route of report.routes) {
    lines.push(
      `| ${route.routeKey.slice(0, 12)} | ${route.route.arm ?? "-"} | ${route.route.runner ?? "-"} | ${route.route.model ?? "-"} | ${route.sampleSize} | ${route.passes} | ${route.verifiedWins} | ${route.failures} |`,
    );
  }
  const diffLines = Object.entries(report.routeDifferences.dimensions)
    .filter(([, entries]) => entries.length > 1)
    .map(([name, entries]) => `${name}: ${entries.map((entry) => `${entry.value === null ? "unknown" : String(entry.value)} (${entry.sampleSize})`).join(", ")}`);
  lines.push("");
  lines.push(`Route differences: ${diffLines.length > 0 ? diffLines.join("; ") : "none"}.`);
  lines.push("");
  lines.push("### Unknown constraints");
  lines.push("");
  if (report.constraints.codes.length === 0) {
    lines.push("None.");
  } else {
    lines.push(report.constraints.codes.map((code) => `- ${code}`).join("\n"));
  }
  if (report.ledger.available) {
    lines.push("");
    lines.push(
      `Ledger: authorization ${report.ledger.authorizationIds.join(", ") || "-"}; entries ${report.ledger.entries}; known total ${fmtValue(report.ledger.totalTokens)}; matched cells ${report.ledger.matchedCells}; mismatched cells ${report.ledger.mismatchedCells}; reservation units changed: no.`,
    );
  }
  lines.push("");
  lines.push("### Case matrix");
  lines.push("");
  for (const entry of report.caseMatrix) {
    const cr = entry.caseResults;
    const counts = cr.counts
      ? `total ${cr.counts.total}, passed ${cr.counts.passed}, failed ${cr.counts.failed}, skipped ${cr.counts.skipped}, todo ${cr.counts.todo}, cancelled ${cr.counts.cancelled}, missing ${cr.counts.missing}`
      : "counts unavailable";
    const failedIds = cr.cases.filter((item) => item.outcome !== "passed").map((item) => `${item.id}:${item.outcome}`);
    lines.push(
      `- ${entry.task ?? "?"} (${entry.model ?? "?"}, ${entry.arm ?? "-"}): status ${cr.status}; ${counts}${failedIds.length > 0 ? `; non-passing ${failedIds.join(", ")}` : ""}; verified win ${entry.verifiedWin ? "yes" : `no${entry.verifiedWinReasons.length ? ` (${entry.verifiedWinReasons.join(", ")})` : ""}`}.`,
    );
  }
  lines.push("");
  lines.push("### Failures");
  lines.push("");
  if (report.failureDetails.length === 0) {
    lines.push("None.");
  } else {
    for (const failure of report.failureDetails) {
      lines.push(
        `- ${failure.task ?? "?"} (${failure.model ?? "?"}, ${failure.arm ?? "-"}): ${failure.status}; ${failure.reasons.join(", ") || "failed"}${failure.caseFailureIds.length ? `; cases ${failure.caseFailureIds.join(", ")}` : ""}.`,
      );
    }
  }
  if (report.limitations.length > 0) {
    lines.push("");
    lines.push("Limitations:");
    for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  }
  return lines;
}

export function usageReportMarkdownLines(report, options) {
  return formatUsageReportMarkdown(report, options);
}
