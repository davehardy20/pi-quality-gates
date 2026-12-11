import { describe, expect, it } from "vitest";
import {
	createPassTokenStore,
	type PassToken,
} from "../src/pr-gate/pass-token-store.js";
import {
	CAPTURED_MATERIAL,
	type ReviewObservations,
} from "../src/pr-gate/review-observations.js";
import {
	buildReviewOutcome,
	cachedReviewOutcome,
	OUTCOMES_BY_TOKEN,
	type OutcomeFacts,
	type ReviewOutcome,
} from "../src/pr-gate/review-outcome.js";
import type { ReviewerResult } from "../src/pr-gate/reviewer.js";
import { VALIDATION_EVIDENCE } from "../src/pr-gate/validation-runtime.js";
import { parseReviewReport } from "../src/shared/review-report.js";

function present<T>(value: T | null | undefined): T {
	if (value === null || value === undefined)
		throw new Error("Missing fixture fact");
	return value;
}

// Explicit data-only fixture; integrated dispatch tests cover production state wiring.
function fixtureState() {
	return {
		tokens: createPassTokenStore(),
		[OUTCOMES_BY_TOKEN]: new WeakMap<PassToken, ReviewOutcome>(),
	};
}
const head = "a".repeat(40);
const runId = "11111111-1111-4111-8111-111111111111";
function result(status = "PASS"): ReviewerResult & ReviewObservations {
	return {
		report: null,
		rawOutput: "",
		stderr: "",
		command: "fixture",
		exitCode: 0,
		timedOut: false,
		terminationConfirmed: true,
		[VALIDATION_EVIDENCE]: {
			runId,
			headSha: head,
			planDigest: "b".repeat(64),
			validation: {
				version: 1,
				status: status as "PASS",
				requiredCount: 1,
				completedCount: 1,
				failedCount: status === "FAIL" ? 1 : 0,
				missingCount: 0,
				additionalCount: 0,
				attemptCount: 1,
			},
		},
		[CAPTURED_MATERIAL]: {
			runId,
			headSha: head,
			captureConfirmed: true,
			integrityConfirmed: true,
			cleanupConfirmed: true,
			materialTruncated: false,
		},
	};
}
const report = (finding = "", status = "PASS") =>
	present(
		parseReviewReport(
			`## Review Report\nSTATUS: ${status}\nCONFIDENCE: HIGH\n### Findings\n${finding || "None."}\n### Test execution\n- **Status:** PASS\n- **Summary:** model prose is not proof\n### Summary\nfixture`,
		),
	);
const facts = (overrides: Partial<OutcomeFacts> = {}): OutcomeFacts => ({
	headSha: head,
	runId,
	expectedCount: 1,
	result: result(),
	assessment: report(),
	publishEligible: true,
	...overrides,
});

describe("parent-owned review outcome v1", () => {
	it.each(["runId", "headSha"] as const)(
		"does not report native PASS for a malformed owner %s even if raw proof repeats it",
		(key) => {
			const value = result();
			const proof = present(value[VALIDATION_EVIDENCE]);
			proof[key] = "malformed";
			const outcome = buildReviewOutcome(
				facts({ [key]: "malformed", result: value, publishEligible: false }),
			);
			expect(outcome.validationStatus).toBe("NOT_RUN");
			expect(outcome[key]).toBeNull();
		},
	);

	it("separates assessment, native validation, captured material and existing eligibility", () => {
		const outcome = buildReviewOutcome(facts());
		expect(outcome).toMatchObject({
			outcomeVersion: 1,
			headSha: head,
			runId,
			identityStatus: "CONFIRMED",
			decisionSource: "EXECUTED_REVIEW",
			observedMarkdownStatus: "PASS",
			reviewStatus: "PASS",
			validationStatus: "PASS",
			scopeStatus: "COMPLETE",
			blockingFindingCount: 0,
			criticalSecurityFindingCount: 0,
			publishEligible: true,
		});
		expect(Object.isFrozen(outcome)).toBe(true);
		expect(Object.isFrozen(outcome.reasonCodes)).toBe(true);
	});
	it.each(["WARNING", "CRITICAL"])(
		"does not let model verification/origin claims erase %s",
		(severity) => {
			const assessment = report(
				`#### [${severity}] Reachable defect\n- **File:** a.ts:1\n- **Category:** security\n- **Issue:** Broken guard\n- **Verification:** unverified\n- **Introduction:** pre-existing\n- **Evidence confidence:** LOW`,
			);
			// Fabricated metadata exercises this helper independently of Markdown parsing.
			Object.assign(assessment.findings[0], {
				evidenceConfidence: "LOW",
				verification: "unverified",
				introduction: "pre-existing",
			});
			const outcome = buildReviewOutcome(
				facts({ assessment, publishEligible: false }),
			);
			expect(outcome.reviewStatus).toBe("ISSUES");
			expect(outcome.observedMarkdownStatus).toBe("PASS");
			expect(outcome.blockingFindingCount).toBe(1);
			expect(outcome.criticalSecurityFindingCount).toBe(
				severity === "CRITICAL" ? 1 : 0,
			);
			expect(outcome.publishEligible).toBe(false);
			expect(assessment.findings[0]).toMatchObject({
				evidenceConfidence: "LOW",
				verification: "unverified",
				introduction: "pre-existing",
			});
		},
	);
	it("keeps NITs nonblocking without upgrading an ISSUES assessment", () => {
		const nit = "#### [NIT] Style\n- **File:** a.ts:1";
		expect(
			buildReviewOutcome(facts({ assessment: report(nit) })),
		).toMatchObject({ reviewStatus: "PASS", blockingFindingCount: 0 });
		expect(
			buildReviewOutcome(facts({ assessment: report(nit, "ISSUES") })),
		).toMatchObject({ reviewStatus: "ISSUES", blockingFindingCount: 0 });
	});
	it.each(["FAIL", "NOT_RUN"])(
		"preserves parseable assessment independently of native %s",
		(status) => {
			const value = result(status);
			if (status === "NOT_RUN") delete value[VALIDATION_EVIDENCE];
			expect(
				buildReviewOutcome(facts({ result: value, publishEligible: false })),
			).toMatchObject({
				reviewStatus: "PASS",
				validationStatus: status,
				publishEligible: false,
			});
		},
	);
	it.each([
		"version",
		"foreign-run",
		"foreign-head",
		"digest",
		"incomplete",
		"unconfirmed",
		"exit",
		"overflow",
		"timeout",
	])("never treats invalid %s proof as completed validation", (mode) => {
		const value = result();
		const proof = present(value[VALIDATION_EVIDENCE]);
		if (mode === "version") Object.assign(proof.validation, { version: 2 });
		if (mode === "foreign-run") proof.runId = "other";
		if (mode === "foreign-head") proof.headSha = "b".repeat(40);
		if (mode === "digest") proof.planDigest = "invalid";
		if (mode === "incomplete") proof.validation.completedCount = 0;
		if (mode === "unconfirmed") value.terminationConfirmed = false;
		if (mode === "exit") value.exitCode = 1;
		if (mode === "overflow") value.outputOverflowed = true;
		if (mode === "timeout") value.timedOut = true;
		expect(
			buildReviewOutcome(facts({ result: value, publishEligible: false }))
				.validationStatus,
		).toBe("NOT_RUN");
	});
	it("known zero plan stays NOT_APPLICABLE after analysis failure; unknown plan stays NOT_RUN", () => {
		expect(
			buildReviewOutcome(
				facts({
					expectedCount: 0,
					result: undefined,
					assessment: undefined,
					timedOut: true,
					publishEligible: false,
				}),
			).validationStatus,
		).toBe("NOT_APPLICABLE");
		expect(
			buildReviewOutcome({ publishEligible: false }).validationStatus,
		).toBe("NOT_RUN");
	});
	it("scope uses only matching private capture facts and never report/model metadata", () => {
		const assessment = {
			...report(),
			diffCoverage: { truncated: false, omittedLines: 0, maxLines: 100 },
		};
		expect(
			buildReviewOutcome(facts({ result: undefined, assessment })).scopeStatus,
		).toBe("UNKNOWN");
		const value = result();
		value[CAPTURED_MATERIAL] = {
			...present(value[CAPTURED_MATERIAL]),
			materialTruncated: true,
		};
		expect(buildReviewOutcome(facts({ result: value })).scopeStatus).toBe(
			"PARTIAL",
		);
		value[CAPTURED_MATERIAL] = {
			...present(value[CAPTURED_MATERIAL]),
			headSha: "b".repeat(40),
		};
		expect(buildReviewOutcome(facts({ result: value })).scopeStatus).toBe(
			"UNKNOWN",
		);
	});
	it("legacy zero-plan eligibility remains compatible with honest UNKNOWN scope", () => {
		const outcome = buildReviewOutcome(
			facts({ expectedCount: 0, result: undefined, legacyZeroPlan: true }),
		);
		expect(outcome).toMatchObject({
			publishEligible: true,
			scopeStatus: "UNKNOWN",
			validationStatus: "NOT_APPLICABLE",
		});
		expect(outcome.reasonCodes).toContain("LEGACY_ZERO_PLAN_SCOPE_UNKNOWN");
	});
	it.each(["cancelled", "timedOut"] as const)(
		"%s discards assessment and eligibility",
		(key) => {
			expect(buildReviewOutcome(facts({ [key]: true }))).toMatchObject({
				reviewStatus: "CANNOT_REVIEW",
				observedMarkdownStatus: null,
				blockingFindingCount: null,
				criticalSecurityFindingCount: null,
				validationStatus: "NOT_RUN",
				scopeStatus: "UNKNOWN",
				publishEligible: false,
			});
		},
	);
	it("pre-HEAD refusal has no invented identity, assessment or raw channels", () => {
		const outcome = buildReviewOutcome({
			runId: "untrusted",
			headSha: "guess",
			decisionSource: "PRE_DISPATCH_REFUSAL",
			publishEligible: false,
			reason: "PRE_DISPATCH_REFUSAL",
		});
		expect(outcome).toMatchObject({
			headSha: null,
			runId: null,
			identityStatus: "UNAVAILABLE",
			blockingFindingCount: null,
		});
		expect(JSON.stringify(outcome)).not.toMatch(
			/rawOutput|stderr|prompt|command|sidecarPath/,
		);
	});
	it("cached tokens without origin observations remain honest and cause no mutation", () => {
		const state = fixtureState();
		state.tokens.stampPass({ sha: head, reportStatus: "PASS", passedAt: 1 });
		const token = state.tokens.get(head);
		const outcome = cachedReviewOutcome(state, head);
		expect(outcome).toMatchObject({
			decisionSource: "CACHED_EXACT_HEAD_TOKEN",
			publishEligible: true,
			reviewStatus: "CANNOT_REVIEW",
			observedMarkdownStatus: null,
			blockingFindingCount: null,
			validationStatus: "NOT_RUN",
			scopeStatus: "UNKNOWN",
			runId: null,
		});
		expect(outcome.reasonCodes).toContain(
			"CACHED_EXACT_HEAD_TOKEN_NO_REEXECUTION",
		);
		expect(state.tokens.get(head)).toBe(token);
	});
	it("cached origin is exact token identity and state; restamp/invalidate/crossHEAD cannot borrow", () => {
		const state = fixtureState();
		state.tokens.stampPass({ sha: head, reportStatus: "PASS", passedAt: 1 });
		const origin = buildReviewOutcome(facts());
		present(state[OUTCOMES_BY_TOKEN]).set(
			present(state.tokens.get(head)),
			origin,
		);
		expect(cachedReviewOutcome(state, head)).toEqual({
			...origin,
			decisionSource: "CACHED_EXACT_HEAD_TOKEN",
		});
		expect(origin.decisionSource).toBe("EXECUTED_REVIEW");
		expect(cachedReviewOutcome(state, "b".repeat(40)).publishEligible).toBe(
			false,
		);
		state.tokens.stampPass({ sha: head, reportStatus: "PASS", passedAt: 2 });
		expect(cachedReviewOutcome(state, head).runId).toBeNull();
		state.tokens.invalidate(head);
		expect(cachedReviewOutcome(state, head).publishEligible).toBe(false);
		const other = fixtureState();
		other.tokens.stampPass({ sha: head, reportStatus: "PASS", passedAt: 1 });
		expect(cachedReviewOutcome(other, head).runId).toBeNull();
	});
});
