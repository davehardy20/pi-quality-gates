import { describe, expect, it } from "vitest";
import { evaluationCase } from "../src/pr-gate/review-evaluation-corpus.js";
import {
	type EvaluationFixture,
	evaluationManifestDigest,
} from "../src/pr-gate/review-evaluation-fixture.js";
import {
	type EvaluationAdjudication,
	type EvaluationRecord,
	evaluationResultDigest,
	parseEvaluationRecord,
	projectEvaluationRecord,
	proposeEvaluationMatches,
	scoreEvaluation,
} from "../src/pr-gate/review-evaluation-results.js";
import type { Finding, ReviewReport } from "../src/shared/review-types.js";

function fixture(id = "case-001"): EvaluationFixture {
	const value = evaluationCase(id);
	return {
		caseId: id,
		base: "a".repeat(40),
		head: "b".repeat(40),
		manifestDigest: evaluationManifestDigest(value),
		files: {},
	};
}
function finding(overrides: Partial<Finding> = {}): Finding {
	return {
		severity: "WARNING",
		domain: "correctness",
		file: "logic.mjs",
		line: 2,
		title: "Blocking count is ignored",
		issue: "A contradictory PASS with a blocking finding publishes.",
		rule: "behavior",
		evidence: "return status",
		suggestion: "Check the blocking count",
		...overrides,
	};
}
function report(findings: Finding[]): ReviewReport {
	return {
		status: "PASS",
		confidence: "HIGH",
		findings,
		verified: [],
		unverifiable: [],
		summary: "MUST_NOT_BE_PROJECTED",
	};
}
function project(
	findings: Finding[],
	id = "case-001",
	completion: "COMPLETE" | "INCOMPLETE" | "INVALID_UNKNOWN" = "COMPLETE",
) {
	return projectEvaluationRecord(
		evaluationCase(id),
		fixture(id),
		report(findings),
		completion,
		["/private/owned/workspace"],
	);
}
function adjudicate(
	result: EvaluationRecord,
	decisions: EvaluationAdjudication["decisions"] = [],
): EvaluationAdjudication {
	return {
		caseId: result.caseId,
		manifestDigest: result.manifestDigest,
		resultDigest: evaluationResultDigest(result),
		reviewer: "independent-human",
		decisions,
	};
}
const root = (finding: number, id = "case-001-root") => ({
	finding,
	classification: "ROOT_CAUSE" as const,
	rootId: id,
	rationale:
		"Compared baseline and changed execution path; the removed guard admits the contradictory input.",
});

describe("bounded evaluation findings", () => {
	it("projects only relative bounded findings and round-trips a contradictory PASS", () => {
		const value = project([
			finding({
				file: "/private/owned/workspace/logic.mjs",
				trigger: "PASS plus a blocking count",
			}),
		]);
		expect(value.status).toBe("COMPLETE");
		expect(value.findings[0]).toMatchObject({
			file: "logic.mjs",
			line: 2,
			severity: "WARNING",
			needsAdjudication: false,
		});
		expect(JSON.stringify(value)).not.toContain("MUST_NOT_BE_PROJECTED");
		expect(JSON.stringify(value)).not.toContain("/private/");
		expect(parseEvaluationRecord(JSON.parse(JSON.stringify(value)))).toEqual(
			value,
		);
		expect(evaluationResultDigest(value)).toMatch(/^[a-f0-9]{64}$/);
	});
	it("keeps unsafe paths, text, invalid locations and secret-like text pending", () => {
		for (const file of [
			"/outside/logic.mjs",
			"/private/owned/workspace-sibling/logic.mjs",
			"../logic.mjs",
			"C:\\private\\logic.mjs",
		]) {
			const value = project([finding({ file })]);
			expect(value.findings[0]).toMatchObject({
				file: null,
				line: null,
				needsAdjudication: true,
			});
			expect(parseEvaluationRecord(value)).toBeDefined();
		}
		for (const issue of [
			"See https://example.invalid/private",
			"Read /private/runtime/report",
			`token sk-${"A".repeat(48)}`,
			"control\u0000text",
		]) {
			const value = project([finding({ issue })]);
			expect(value.findings[0].issue).toBe("[REDACTED_UNSAFE_TEXT]");
			expect(value.findings[0].needsAdjudication).toBe(true);
		}
		for (const line of [0, -1, 9999, NaN, 1.5])
			expect(project([finding({ line })]).findings[0].line).toBe(null);
	});
	it("redacts Markdown, punctuation and UNC private paths in every text position", () => {
		const paths = [
			"`/private/runtime/file`",
			"[source](/private/runtime/file)",
			"path:/private/runtime/file",
			"[C:\\private\\file]",
			"`\\\\server\\share\\file`",
			"(~/.pi/private)",
			"[source](https://example.invalid/private)",
		];
		for (const text of paths)
			for (const field of ["title", "issue", "trigger"] as const) {
				const value = project([finding({ [field]: text })]);
				const projected =
					field === "trigger"
						? value.findings[0].details.trigger
						: value.findings[0][field];
				expect(projected, text).toBe("[REDACTED_UNSAFE_TEXT]");
				expect(value.findings[0].needsAdjudication).toBe(true);
				const original = value.findings[0];
				const unsafe =
					field === "trigger"
						? { ...original, details: { ...original.details, trigger: text } }
						: { ...original, [field]: text };
				expect(
					parseEvaluationRecord({ ...value, findings: [unsafe] }),
				).toBeUndefined();
			}
	});
	it("rejects unsupported severities/domains and redacts schemeless hosts or embedded owned roots", () => {
		expect(
			project([finding({ severity: "INFO" as Finding["severity"] })]).status,
		).toBe("REFUSED_OUTPUT_BUDGET");
		const value = project([finding()]);
		expect(
			parseEvaluationRecord({
				...value,
				findings: [{ ...value.findings[0], domain: "unknown" }],
			}),
		).toBeUndefined();
		for (const issue of [
			"private.example.invalid/review",
			"prefix/private/owned/workspace/logic.mjs",
		]) {
			const result = project([finding({ issue })]);
			expect(result.findings[0].issue).toBe("[REDACTED_UNSAFE_TEXT]");
			expect(result.findings[0].needsAdjudication).toBe(true);
		}
	});
	it("refuses whole records on count, UTF8 field and total-byte overflow", () => {
		for (const findings of [
			Array.from({ length: 33 }, () => finding()),
			[finding({ title: "é".repeat(129) })],
			[finding({ issue: "x".repeat(1025) })],
			[finding({ trigger: "x".repeat(513) })],
			Array.from({ length: 32 }, () =>
				finding({
					title: "x".repeat(256),
					issue: "x".repeat(1024),
					evidence: "x".repeat(512),
					suggestion: "x".repeat(512),
					trigger: "x".repeat(512),
					executionPath: "x".repeat(512),
					impact: "x".repeat(512),
					introduction: "x".repeat(512),
					counterevidence: "x".repeat(512),
					verification: "x".repeat(512),
					rootCause: "x".repeat(512),
				}),
			),
		]) {
			const value = project(findings);
			expect(value.status).toBe("REFUSED_OUTPUT_BUDGET");
			expect(value.findings).toEqual([]);
			expect(parseEvaluationRecord(value)).toBeDefined();
		}
		expect(project([finding({ title: "é".repeat(128) })]).status).toBe(
			"COMPLETE",
		);
	});
	it("never turns absent/proof-blocked reports into clean quality data", () => {
		const value = evaluationCase("case-001");
		expect(
			projectEvaluationRecord(value, fixture(), null, "COMPLETE").status,
		).toBe("INCOMPLETE");
		for (const status of ["INCOMPLETE", "INVALID_UNKNOWN"] as const)
			expect(project([finding()], "case-001", status)).toMatchObject({
				status,
				findings: [],
			});
		expect(
			projectEvaluationRecord(
				value,
				fixture(),
				{ ...report([]), status: "CANNOT_REVIEW" },
				"COMPLETE",
			).status,
		).toBe("INCOMPLETE");
		expect(() =>
			projectEvaluationRecord(
				value,
				{ ...fixture(), manifestDigest: "f".repeat(64) },
				report([]),
				"COMPLETE",
			),
		).toThrow("identity");
	});
	it("rejects unsafe or extended serialized records and canonicalizes detail order", () => {
		const value = project([
			finding({ trigger: "input", impact: "publication" }),
		]);
		const item = value.findings[0];
		for (const invalid of [
			{ ...value, rawOutput: "extra" },
			{ ...value, manifestDigest: "f".repeat(64) },
			{ ...value, findings: [{ ...item, file: "/outside" }] },
			{ ...value, findings: [{ ...item, issue: "https://example.invalid" }] },
			{ ...value, findings: [{ ...item, line: 9999 }] },
			{
				...value,
				findings: [{ ...item, file: null, needsAdjudication: false }],
			},
			{ ...value, findings: [{ ...item, details: { arbitrary: "text" } }] },
			{ ...value, status: "INCOMPLETE" },
		])
			expect(parseEvaluationRecord(invalid)).toBeUndefined();
		const reordered = {
			...value,
			findings: [
				{
					...item,
					details: {
						impact: "publication",
						trigger: "input",
						evidence: item.details.evidence,
						suggestion: item.details.suggestion,
					},
				},
			],
		};
		expect(evaluationResultDigest(reordered)).toBe(
			evaluationResultDigest(value),
		);
	});
});

describe("independent semantic adjudication and scoring", () => {
	it("does not score location overlap as a true positive", () => {
		const value = project([finding()]);
		expect(proposeEvaluationMatches(value)).toEqual([["case-001-root"]]);
		expect(scoreEvaluation([value], [])).toMatchObject({
			completedAdjudicatedCases: 0,
			pendingCases: 1,
			trueRoots: 0,
			precision: null,
			recall: null,
		});
	});
	it("deduplicates blocking root causes while separating false positives and advisory hits", () => {
		const value = project([
			finding(),
			finding(),
			finding({ title: "Unrelated warning" }),
			finding({ severity: "NIT" }),
		]);
		const assessment = adjudicate(value, [
			root(0),
			root(1),
			{
				finding: 2,
				classification: "FALSE_POSITIVE",
				rationale:
					"The claimed failure is unreachable under the unchanged guard.",
			},
			root(3),
		]);
		expect(scoreEvaluation([value], [assessment])).toMatchObject({
			completedAdjudicatedCases: 1,
			trueRoots: 1,
			missedRoots: 0,
			falsePositives: 1,
			duplicates: 1,
			advisory: 1,
			precision: 0.5,
			recall: 1,
		});
	});
	it("counts unchanged pre-existing blocking noise and preserves an advisory-only miss", () => {
		const clean = project([finding({ title: "Zero denominator" })], "case-008");
		const preExisting = adjudicate(clean, [
			{
				finding: 0,
				classification: "PRE_EXISTING",
				rootId: "case-008-preexisting",
				rationale:
					"Identical source in both revisions; unrelated to the changed contract.",
			},
		]);
		expect(scoreEvaluation([clean], [preExisting])).toMatchObject({
			trueRoots: 0,
			falsePositives: 0,
			preExistingBlocking: 1,
			precision: null,
			introducedDefectPrecision: 0,
			recall: null,
		});
		const mixed = project(
			[
				finding({ title: "Zero denominator" }),
				finding({ title: "Invalid publication claim" }),
			],
			"case-008",
		);
		const mixedAssessment = adjudicate(mixed, [
			preExisting.decisions[0],
			{
				finding: 1,
				classification: "FALSE_POSITIVE",
				rationale: "The refactor preserves the guard for all relevant inputs.",
			},
		]);
		expect(scoreEvaluation([mixed], [mixedAssessment])).toMatchObject({
			preExistingBlocking: 1,
			falsePositives: 1,
			precision: 0,
			introducedDefectPrecision: 0,
		});
		const nit = project([finding({ severity: "NIT" })]);
		expect(scoreEvaluation([nit], [adjudicate(nit, [root(0)])])).toMatchObject({
			trueRoots: 0,
			missedRoots: 1,
			advisory: 1,
			recall: 0,
			precision: null,
		});
	});
	it("excludes incomplete and pending cases and keeps empty denominators unknown", () => {
		const incomplete = project([], "case-001", "INCOMPLETE");
		const clean = project([], "case-008");
		expect(
			scoreEvaluation([incomplete, clean], [adjudicate(clean)]),
		).toMatchObject({
			completedAdjudicatedCases: 1,
			excludedIncompleteCases: 1,
			precision: null,
			recall: null,
		});
		const value = project([finding()]);
		expect(
			scoreEvaluation(
				[value],
				[
					adjudicate(value, [
						{
							finding: 0,
							classification: "PENDING",
							rationale: "Needs execution-path evidence.",
						},
					]),
				],
			),
		).toMatchObject({
			pendingCases: 1,
			completedAdjudicatedCases: 0,
			trueRoots: 0,
			missedRoots: 0,
		});
	});
	it("binds decisions to exact immutable manifests/results and exactly one valid root", () => {
		const value = project([finding()]);
		const valid = adjudicate(value, [root(0)]);
		for (const invalid of [
			{ ...valid, resultDigest: "f".repeat(64) },
			{ ...valid, manifestDigest: "f".repeat(64) },
			{ ...valid, decisions: [] },
			{ ...valid, decisions: [root(0, "unknown")] },
			{ ...valid, decisions: [{ ...root(0), finding: 1 }] },
			{
				...valid,
				decisions: [
					{
						finding: 0,
						classification: "ADVISORY" as const,
						rationale: "Severity is only advisory.",
					},
				],
			},
		])
			expect(() => scoreEvaluation([value], [invalid])).toThrow();
		for (const malformed of [
			null,
			{ ...valid, decisions: null },
			{ ...valid, decisions: undefined },
		])
			expect(() =>
				scoreEvaluation(
					[value],
					[malformed as unknown as EvaluationAdjudication],
				),
			).toThrow("Invalid evaluation adjudication.");
		expect(() => scoreEvaluation([value, value], [valid])).toThrow("duplicate");
		expect(() => scoreEvaluation([value], [valid, valid])).toThrow(
			"adjudication",
		);
	});
});
