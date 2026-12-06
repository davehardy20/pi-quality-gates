import { reviewerModelIdentifier } from "../shared/reviewer-model-policy.js";
import type { ReviewerResult, SdkObservedStartupIdentity } from "./reviewer.js";

/** Diagnostic observations only. Never a PASS token, admission or attestation. */
export interface ReviewerRuntimeReceipt {
	version: 1;
	kind: "host-sdk-observation";
	headSha: string;
	baseRef: string;
	startup: SdkObservedStartupIdentity;
	lifecycle: {
		exitCode: number;
		timedOut: boolean;
		terminationConfirmed: boolean | null;
		reportReceived: boolean;
	};
}

/** Project public observations, not prompts, credentials, headers or raw output.
 * Missing/oversized metadata remains unavailable without changing the verdict. */
export function createReviewerRuntimeReceipt(
	result: ReviewerResult,
	headSha: string,
	baseRef: string,
): ReviewerRuntimeReceipt | undefined {
	try {
		const identity = result.startupIdentity;
		if (
			identity?.version !== 2 ||
			identity.mode !== "review" ||
			!reviewerModelIdentifier(identity.model)
		)
			return undefined;
		const receipt: ReviewerRuntimeReceipt = {
			version: 1,
			kind: "host-sdk-observation",
			headSha,
			baseRef,
			startup: {
				type: "reviewer_startup_identity",
				version: 2,
				mode: identity.mode,
				correlationId: identity.correlationId,
				resourcePolicy: identity.resourcePolicy,
				sdkRoot: identity.sdkRoot,
				sdkVersion: identity.sdkVersion,
				model: { provider: identity.model.provider, id: identity.model.id },
				hashes: Object.fromEntries(
					["auth", "models", "settings", "sessions", "extensions", "sdk"].map(
						(name) => [name, identity.hashes[name]],
					),
				),
				nodeSha256: identity.nodeSha256,
				toolSource: identity.toolSource,
				toolSha256: identity.toolSha256,
				guardSha256: identity.guardSha256,
				tools: identity.tools.map((name) => name),
			},
			lifecycle: {
				exitCode: result.exitCode,
				timedOut: result.timedOut,
				terminationConfirmed: result.terminationConfirmed ?? null,
				reportReceived: result.report !== null,
			},
		};
		return Buffer.byteLength(JSON.stringify(receipt), "utf8") <= 16_384
			? receipt
			: undefined;
	} catch {
		// Observation recovery is not part of the authorization decision.
		return undefined;
	}
}
