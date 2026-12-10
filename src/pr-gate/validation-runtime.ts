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
export interface OwnedReviewState {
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
