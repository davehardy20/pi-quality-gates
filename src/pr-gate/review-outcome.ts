import type { ReviewReport } from "../shared/review-types.js";
import type { PassToken } from "./pass-token-store.js";
import {
	CAPTURED_MATERIAL,
	type ReviewObservations,
} from "./review-observations.js";
import type { ReviewerResult } from "./reviewer.js";
import {
	matchesRequiredValidationProof,
	VALIDATION_EVIDENCE,
} from "./validation-runtime.js";

/** Observability only: no function here stamps, invalidates, or authorizes tokens. */
export const OUTCOMES_BY_TOKEN: unique symbol = Symbol(
	"review-outcomes-by-token",
);
export type OutcomeReason =
	| "HEAD_UNAVAILABLE"
	| "PRE_DISPATCH_ABORT"
	| "PRE_DISPATCH_REFUSAL"
	| "REVIEW_REFUSED"
	| "REVIEW_CANCELLED"
	| "REVIEW_TIMEOUT"
	| "ASSESSMENT_UNAVAILABLE"
	| "REQUIRED_VALIDATION_FAILED"
	| "REQUIRED_VALIDATION_NOT_RUN"
	| "MATERIAL_PARTIAL"
	| "MATERIAL_UNKNOWN"
	| "LEGACY_ZERO_PLAN_SCOPE_UNKNOWN"
	| "BLOCKING_FINDINGS"
	| "LOCAL_PASS"
	| "LOCAL_BLOCKED"
	| "CACHED_EXACT_HEAD_TOKEN_NO_REEXECUTION";
export interface ReviewOutcome {
	readonly outcomeVersion: 1;
	readonly runId: string | null;
	readonly headSha: string | null;
	readonly identityStatus: "CONFIRMED" | "UNAVAILABLE";
	readonly decisionSource:
		| "EXECUTED_REVIEW"
		| "CACHED_EXACT_HEAD_TOKEN"
		| "PRE_DISPATCH_REFUSAL";
	readonly observedMarkdownStatus: ReviewReport["status"] | null;
	readonly reviewStatus: ReviewReport["status"];
	readonly validationStatus: "PASS" | "FAIL" | "NOT_RUN" | "NOT_APPLICABLE";
	readonly scopeStatus: "COMPLETE" | "PARTIAL" | "UNKNOWN";
	readonly blockingFindingCount: number | null;
	readonly criticalSecurityFindingCount: number | null;
	readonly publishEligible: boolean;
	readonly reasonCodes: readonly OutcomeReason[];
	readonly assessmentSidecar?: {
		readonly present: true;
		readonly sha256: string;
	};
}
export interface OutcomeRegistry {
	[OUTCOMES_BY_TOKEN]?: WeakMap<PassToken, ReviewOutcome>;
}
export interface OutcomeFacts {
	runId?: string;
	headSha?: string;
	decisionSource?: ReviewOutcome["decisionSource"];
	expectedCount?: number;
	assessment?: ReviewReport;
	result?: ReviewerResult;
	publishEligible: boolean;
	cancelled?: boolean;
	timedOut?: boolean;
	legacyZeroPlan?: boolean;
	reason?: OutcomeReason;
	sidecarDigest?: string;
}
function exactSha(value: unknown): value is string {
	return (
		typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
	);
}
function ownerRunId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
	);
}
export function validationStatus(
	facts: OutcomeFacts,
): ReviewOutcome["validationStatus"] {
	if (facts.expectedCount === 0) return "NOT_APPLICABLE";
	const { result, runId, headSha, expectedCount } = facts;
	if (
		!result ||
		!ownerRunId(runId) ||
		!exactSha(headSha) ||
		!Number.isSafeInteger(expectedCount) ||
		(expectedCount ?? 0) <= 0 ||
		facts.cancelled ||
		facts.timedOut
	)
		return "NOT_RUN";
	if (
		matchesRequiredValidationProof(result, {
			runId,
			headSha,
			requiredCount: expectedCount as number,
		})
	)
		return "PASS";
	const proof = result[VALIDATION_EVIDENCE];
	if (
		result.exitCode === 0 &&
		result.terminationConfirmed === true &&
		!result.timedOut &&
		!result.outputOverflowed &&
		proof?.runId === runId &&
		proof.headSha === headSha &&
		/^[a-f0-9]{64}$/.test(proof.planDigest) &&
		proof.validation.version === 1 &&
		proof.validation.requiredCount === expectedCount &&
		proof.validation.completedCount === expectedCount &&
		proof.validation.missingCount === 0 &&
		proof.validation.failedCount > 0 &&
		proof.validation.status === "FAIL"
	)
		return "FAIL";
	return "NOT_RUN";
}
export function buildReviewOutcome(facts: OutcomeFacts): ReviewOutcome {
	const headSha = exactSha(facts.headSha) ? facts.headSha : null;
	const runId = ownerRunId(facts.runId) ? facts.runId : null;
	const assessment =
		facts.cancelled || facts.timedOut ? undefined : facts.assessment;
	const blocking = assessment?.findings.filter(
		(f) => f.severity === "CRITICAL" || f.severity === "WARNING",
	);
	const security = assessment?.findings.filter(
		(f) => f.severity === "CRITICAL" && f.domain === "security",
	);
	const reviewStatus = !assessment
		? "CANNOT_REVIEW"
		: blocking?.length || assessment.status === "ISSUES"
			? "ISSUES"
			: assessment.status;
	const validation = validationStatus(facts);
	const capture = (facts.result as ReviewObservations | undefined)?.[
		CAPTURED_MATERIAL
	];
	const scope: ReviewOutcome["scopeStatus"] =
		!facts.cancelled &&
		!facts.timedOut &&
		capture?.runId === runId &&
		capture.headSha === headSha &&
		capture.captureConfirmed === true &&
		capture.integrityConfirmed === true &&
		capture.cleanupConfirmed === true &&
		typeof capture.materialTruncated === "boolean"
			? capture.materialTruncated
				? "PARTIAL"
				: "COMPLETE"
			: "UNKNOWN";
	const reasons: OutcomeReason[] = [];
	if (facts.reason) reasons.push(facts.reason);
	if (!headSha) reasons.push("HEAD_UNAVAILABLE");
	if (facts.cancelled) reasons.push("REVIEW_CANCELLED");
	if (facts.timedOut) reasons.push("REVIEW_TIMEOUT");
	if (!assessment) reasons.push("ASSESSMENT_UNAVAILABLE");
	if (blocking?.length) reasons.push("BLOCKING_FINDINGS");
	if (validation === "FAIL") reasons.push("REQUIRED_VALIDATION_FAILED");
	if (validation === "NOT_RUN") reasons.push("REQUIRED_VALIDATION_NOT_RUN");
	if (scope === "PARTIAL") reasons.push("MATERIAL_PARTIAL");
	if (scope === "UNKNOWN")
		reasons.push(
			facts.legacyZeroPlan && facts.expectedCount === 0
				? "LEGACY_ZERO_PLAN_SCOPE_UNKNOWN"
				: "MATERIAL_UNKNOWN",
		);
	const eligible = facts.publishEligible && !facts.cancelled && !facts.timedOut;
	reasons.push(eligible ? "LOCAL_PASS" : "LOCAL_BLOCKED");
	return Object.freeze({
		outcomeVersion: 1,
		runId,
		headSha,
		identityStatus: headSha ? "CONFIRMED" : "UNAVAILABLE",
		decisionSource: facts.decisionSource ?? "EXECUTED_REVIEW",
		observedMarkdownStatus: assessment?.status ?? null,
		reviewStatus,
		validationStatus: validation,
		scopeStatus: scope,
		blockingFindingCount: blocking?.length ?? null,
		criticalSecurityFindingCount: security?.length ?? null,
		publishEligible: eligible,
		reasonCodes: Object.freeze([...new Set(reasons)]),
		...(/^[a-f0-9]{64}$/.test(facts.sidecarDigest ?? "")
			? {
					assessmentSidecar: Object.freeze({
						present: true as const,
						sha256: facts.sidecarDigest as string,
					}),
				}
			: {}),
	});
}
export function cachedReviewOutcome(
	state: OutcomeRegistry & { tokens: { get(sha: string): PassToken | null } },
	headSha: string,
): ReviewOutcome {
	const token = state.tokens.get(headSha);
	const retained = token && state[OUTCOMES_BY_TOKEN]?.get(token);
	if (token && retained?.headSha === headSha && token.sha === headSha)
		return Object.freeze({
			...retained,
			decisionSource: "CACHED_EXACT_HEAD_TOKEN",
		});
	return buildReviewOutcome({
		headSha,
		decisionSource: "CACHED_EXACT_HEAD_TOKEN",
		publishEligible: Boolean(token),
		reason: "CACHED_EXACT_HEAD_TOKEN_NO_REEXECUTION",
	});
}
