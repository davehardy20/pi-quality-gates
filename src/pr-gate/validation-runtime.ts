import type {
	reconcileValidationReceipt,
	ValidationManifest,
} from "./required-validation.js";

/** Private owner capabilities: never parsed from model/transcript JSON. */
export const PENDING_REVIEW_CLEANUP: unique symbol = Symbol(
	"pending-review-cleanup",
);
export const VALIDATION_EVIDENCE: unique symbol = Symbol(
	"required-validation-evidence",
);
/** Cleanup capability retained through coordinator delivery; never a report/path. */
export const RETAINED_ASSESSMENT: unique symbol = Symbol(
	"retained-assessment-cleanup",
);
export interface OwnedReviewState {
	[RETAINED_ASSESSMENT]?: { discard(): Promise<void> };
	[PENDING_REVIEW_CLEANUP]?: Promise<void>;
	[VALIDATION_EVIDENCE]?: {
		runId: string;
		headSha: string;
		planDigest: string;
		validation: ReturnType<typeof reconcileValidationReceipt>;
	};
}
export function validationEvidence(
	manifest: ValidationManifest,
	validation: ReturnType<typeof reconcileValidationReceipt>,
): OwnedReviewState {
	return {
		[VALIDATION_EVIDENCE]: {
			runId: manifest.runId,
			headSha: manifest.headSha,
			planDigest: manifest.planDigest,
			validation,
		},
	};
}

/** Pure guard; no token mutation, transport or production importer in this slice. */
export function matchesRequiredValidationProof(
	result: OwnedReviewState & {
		exitCode: number;
		timedOut: boolean;
		terminationConfirmed?: boolean;
		outputOverflowed?: boolean;
	},
	expected: { runId: string; headSha: string; requiredCount: number },
): boolean {
	if (
		!Number.isSafeInteger(expected.requiredCount) ||
		expected.requiredCount < 0
	)
		return false;
	if (!expected.requiredCount) return true;
	const proof = result[VALIDATION_EVIDENCE];
	return (
		result.exitCode === 0 &&
		result.terminationConfirmed === true &&
		!result.timedOut &&
		!result.outputOverflowed &&
		proof?.runId === expected.runId &&
		proof.headSha === expected.headSha &&
		proof.validation.version === 1 &&
		/^[a-f0-9]{64}$/.test(proof.planDigest) &&
		proof.validation.completedCount === expected.requiredCount &&
		proof.validation.failedCount === 0 &&
		proof.validation.missingCount === 0 &&
		proof.validation.requiredCount === expected.requiredCount &&
		proof.validation.status === "PASS"
	);
}
