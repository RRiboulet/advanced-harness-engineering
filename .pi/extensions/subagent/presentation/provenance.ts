// Wave 6 read-only provenance, truthful vocabulary, and sanitization contract.
//
// The shared pure projection engine moved to the orchestrator extension and is
// exposed through the documented cross-extension boundary (`orchestrator/
// events.ts`). This module preserves the S1 public import surface.

export {
	COMPLETENESS_STATES,
	ENFORCEMENT_MODES,
	GUIDANCE_CLASSIFICATIONS,
	PROVENANCE_FRESHNESS,
	READINESS_NON_VERDICTS,
	READINESS_VERDICTS,
	STRICT_READINESS_KIND,
	STRICT_READINESS_OWNER,
	STRICT_READINESS_SOURCE,
	STRICT_READINESS_VERSION,
	VERIFICATION_FRESHNESS,
	boundDisplayText,
	formatProvenance,
	projectBoundedLines,
	projectEnforcementMode,
	projectGuidance,
	projectHints,
	projectMetric,
	projectProvenance,
	projectReadiness,
	projectRolloutState,
	projectVerification,
	wrapDisplayLines,
} from "../../orchestrator/events.ts";
export type {
	CompletenessState,
	EnforcementMode,
	EnforcementProjection,
	GuidanceClassification,
	GuidanceProjection,
	Provenance,
	ProvenanceFreshness,
	ProvenanceInput,
	ReadinessCandidate,
	ReadinessOptions,
	ReadinessProjection,
	ReadinessStatus,
	ReadinessVerdict,
	ReadinessNonVerdict,
	RolloutState,
	VerificationFreshness,
	VerificationProjection,
	VerificationProjectionFreshness,
} from "../../orchestrator/events.ts";
