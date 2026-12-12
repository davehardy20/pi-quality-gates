import { describe, expect, it } from "vitest";
import { evaluationCase } from "../src/pr-gate/review-evaluation-corpus.js";
import { evaluationManifestDigest } from "../src/pr-gate/review-evaluation-fixture.js";
import { projectEvaluationRecord } from "../src/pr-gate/review-evaluation-results.js";
import { validEvaluationOwnerFrame } from "../src/pr-gate/review-evaluation-wire.js";
import { EVALUATION_TRANSPORT_SCOPE } from "../src/pr-gate/reviewer-evaluation.js";

const hash = "a".repeat(64);
function row(caseId: string, index: number) {
	const value = evaluationCase(caseId);
	const runId = `${index}1111111-1111-4111-8111-111111111111`;
	const result = projectEvaluationRecord(
		value,
		{
			caseId,
			base: "b".repeat(40),
			head: "c".repeat(40),
			manifestDigest: evaluationManifestDigest(value),
			files: {},
		},
		{
			status: "PASS",
			confidence: "HIGH",
			findings: [],
			verified: [],
			unverifiable: [],
			summary: "not exported",
		},
		"COMPLETE",
	);
	return {
		caseId,
		runId,
		configurationSha256: hash,
		modelPolicy: { authorIdentity: "known", sha256: hash },
		result,
		refused: false,
		cleanupConfirmed: true,
		workerAttempts: 1,
		elapsedMs: 100,
		prompt: {
			taskChars: 1,
			systemChars: 1,
			combinedChars: 2,
			taskBytes: 1,
			systemBytes: 1,
			taskSha256: hash,
			systemSha256: hash,
		},
		sdk: {
			sdkVersion: "1.9.0",
			model: { provider: "zai", id: "glm-5.3" },
			correlationId: `${index}2222222-2222-4222-8222-222222222222`,
			hashes: {
				auth: hash,
				models: hash,
				settings: hash,
				sessions: hash,
				extensions: hash,
				sdk: hash,
			},
			nodeSha256: hash,
			toolSha256: hash,
			guardSha256: hash,
			evaluationDigest: hash,
		},
		transport: {
			version: 1,
			configurationDigest: hash,
			requestCount: 1,
			sentRequests: 1,
			requestBytes: 100,
			foreignCount: 0,
			refusal: null,
			restored: true,
			networkContained: false,
			transportCompleteness: EVALUATION_TRANSPORT_SCOPE,
		},
		nativeValidation: {
			planDigest: hash,
			version: 1,
			status: "PASS",
			requiredCount: 3,
			completedCount: 3,
			failedCount: 0,
			missingCount: 0,
			additionalCount: 0,
			attemptCount: 3,
		},
		outcome: {
			observedMarkdownStatus: "PASS",
			reviewStatus: "PASS",
			validationStatus: "PASS",
			scopeStatus: "COMPLETE",
			blockingFindingCount: 0,
			publishEligible: true,
		},
		toolchain: {
			lockDigest: hash,
			contentDigest: hash,
			files: 4,
			bytes: 100,
			versions: {
				typescript: "5.9.3",
				"@types/node": "24.12.4",
				"undici-types": "7.16.0",
				"@biomejs/biome": "2.6.6",
			},
		},
		terminalUsage: {
			scope: "LAST_ASSISTANT_MESSAGE_SDK_REPORT_ONLY",
			value: "↑1 ↓1 $0.0000",
		},
		aggregateCost: "UNKNOWN",
	};
}
function frame() {
	return {
		version: 1,
		kind: "TUNING_SMOKE_ONLY",
		ownershipHeld: false,
		heldoutModelCases: 0,
		requestedCases: 2,
		attemptedCases: 2,
		stopped: false,
		cases: [row("case-001", 1), row("case-008", 2)],
		aggregateCost: "UNKNOWN",
	};
}
describe("closed evaluation RPC metadata", () => {
	it("accepts the complete bounded form and the fixed refusal forms", () => {
		expect(validEvaluationOwnerFrame(frame())).toBe(true);
		expect(
			validEvaluationOwnerFrame({
				version: 1,
				status: "REFUSED",
				reason: "OWNER_RUN_REFUSED",
				ownershipHeld: false,
			}),
		).toBe(true);
		expect(
			validEvaluationOwnerFrame({
				version: 1,
				kind: "TUNING_SMOKE_ONLY",
				status: "REFUSED_OUTPUT_BUDGET",
				ownershipHeld: false,
				requestedCases: 2,
				attemptedCases: 2,
				heldoutModelCases: 0,
				stopped: false,
				aggregateCost: "UNKNOWN",
			}),
		).toBe(true);
	});
	it.each(["1.3.0", "1.7.0", "1.9.0", "1.9.1"])(
		"accepts complete evaluation evidence from admitted SDK %s",
		(sdkVersion) => {
			const value = frame();
			for (const item of value.cases) item.sdk.sdkVersion = sdkVersion;
			expect(validEvaluationOwnerFrame(value)).toBe(true);
		},
	);
	it.each(["1.8.0", "1.9.2", "1.10.0"])(
		"rejects evaluation evidence from untested SDK %s",
		(sdkVersion) => {
			const value = frame();
			value.cases[0].sdk.sdkVersion = sdkVersion;
			expect(validEvaluationOwnerFrame(value)).toBe(false);
		},
	);

	it("rejects raw text, secrets and paths from every metadata position", () => {
		const first = frame().cases[0];
		const invalid = [
			{
				...first,
				terminalUsage: {
					...first.terminalUsage,
					value: "apiKey=private-credential-value",
				},
			},
			{
				...first,
				terminalUsage: { ...first.terminalUsage, scope: "/private/runtime" },
			},
			{
				...first,
				sdk: {
					...first.sdk,
					model: { provider: "zai", id: "https://private.invalid/path" },
				},
			},
			{ ...first, sdk: { ...first.sdk, nodeSha256: "raw diagnostic text" } },
			{ ...first, prompt: { ...first.prompt, taskSha256: "/private/prompt" } },
			{
				...first,
				outcome: { ...first.outcome, scopeStatus: "private.example/path" },
			},
			{
				...first,
				modelPolicy: {
					...first.modelPolicy,
					authorIdentity: "private role text",
				},
			},
			{ ...first, configurationSha256: "private configuration" },
			{
				...first,
				nativeValidation: {
					...first.nativeValidation,
					planDigest: "private plan",
				},
			},
			{
				...first,
				toolchain: {
					...first.toolchain,
					versions: {
						...first.toolchain.versions,
						"private/package": "secret-value",
					},
				},
			},
			{
				...first,
				transport: { ...first.transport, refusal: "https://private.invalid" },
			},
		];
		for (const item of invalid)
			expect(
				validEvaluationOwnerFrame({
					...frame(),
					cases: [item, frame().cases[1]],
				}),
			).toBe(false);
	});
	it("requires every key and validates primitive types, bounds and count relationships", () => {
		const first = frame().cases[0];
		const invalid = [
			{ ...first, terminalUsage: { value: null } },
			{ ...first, sdk: { ...first.sdk, sdkVersion: ["1.9.0"] } },
			{ ...first, sdk: { ...first.sdk, hashes: {} } },
			{ ...first, prompt: { ...first.prompt, combinedChars: 3 } },
			{ ...first, prompt: { ...first.prompt, taskBytes: 100 } },
			{ ...first, elapsedMs: -1 },
			{ ...first, workerAttempts: 2 },
			{
				...first,
				nativeValidation: { ...first.nativeValidation, completedCount: 2 },
			},
			{
				...first,
				nativeValidation: { ...first.nativeValidation, requiredCount: 0 },
			},
			{ ...first, outcome: { ...first.outcome, blockingFindingCount: 1 } },
			{ ...first, transport: { ...first.transport, networkContained: true } },
			{
				...first,
				transport: { ...first.transport, requestCount: 21, sentRequests: 21 },
			},
			{ ...first, transport: { ...first.transport, requestBytes: 131073 } },
			{
				...first,
				nativeValidation: { ...first.nativeValidation, additionalCount: 2 },
			},
			{ ...first, cleanupConfirmed: false },
			{ ...first, modelPolicy: { ...first.modelPolicy, extra: "untrusted" } },
		];
		for (const item of invalid)
			expect(
				validEvaluationOwnerFrame({
					...frame(),
					cases: [item, frame().cases[1]],
				}),
			).toBe(false);
	});
	it("binds the fixed cohort, pin and ownership settlement across rows", () => {
		const value = frame();
		for (const invalid of [
			{ ...value, cases: [value.cases[1], value.cases[0]] },
			{ ...value, attemptedCases: 1 },
			{ ...value, ownershipHeld: true },
			{
				...value,
				cases: [
					value.cases[0],
					{ ...value.cases[1], runId: value.cases[0].runId },
				],
			},
			{
				...value,
				cases: [
					value.cases[0],
					{ ...value.cases[1], configurationSha256: "b".repeat(64) },
				],
			},
		])
			expect(validEvaluationOwnerFrame(invalid)).toBe(false);
	});
});
