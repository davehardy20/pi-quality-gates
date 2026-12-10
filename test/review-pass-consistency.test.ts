import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decidePushGate } from "../src/pr-gate/gate-decision.js";
import { createPrGateState } from "../src/pr-gate/index.js";
import { createPassTokenStore } from "../src/pr-gate/pass-token-store.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import { parseReviewReport } from "../src/shared/review-report.js";
import {
	createDispatchContext,
	createDispatchFixture,
} from "./dispatch-fixtures.js";

describe("parsed PASS findings at the publication boundary", () => {
	it.each(["WARNING", "CRITICAL"] as const)(
		"dispatch refuses a contradictory %s result without a PASS completion",
		async (severity) => {
			const cwd = realpathSync(
				mkdtempSync(join(tmpdir(), "review-pass-consistency-")),
			);
			try {
				const report = {
					status: "PASS" as const,
					confidence: "HIGH" as const,
					findings: [
						{
							severity,
							domain: "correctness" as const,
							title: "Observed defect",
							file: "example.ts",
							rule: "fixture",
							issue: "fixture",
							evidence: "fixture",
							suggestion: "fix",
						},
					],
					verified: [],
					unverifiable: [],
					summary: "Contradiction",
					testExecution: { status: "PASS" as const, summary: "fixture" },
				};
				const dispatch = createDispatchFixture({
					isWorktreeClean: () => true,
					getBaseRef: () => "base",
					listChangedFiles: async () => ["example.ts"],
					applyDiffFilters: async (files) => files,
					countDiffLines: async () => 1,
					gatherDiff: async () => ({
						text: "+fixture",
						truncated: false,
						omittedLines: 0,
					}),
					reviewConfig: { ...PR_REVIEW_CONFIG, skipFile: null },
					reviewerExecution: {
						runAttempt: async () => ({
							report,
							rawOutput: "fixture",
							stderr: "",
							exitCode: 0,
							timedOut: false,
							command: "no process",
						}),
					},
				});
				const state = createPrGateState();
				const result = await dispatch.dispatch({
					ctx: createDispatchContext(cwd),
					state,
					pi: {} as never,
				});
				expect(result).toMatchObject({
					stamped: false,
					blocked: true,
					escalated: false,
				});
				expect(result.message).toContain("Contradictory");
				expect(result.message).not.toContain("Push is now allowed");
				expect(state.tokens.size).toBe(0);
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);
	for (const action of ["push", "pr_create"] as const) {
		for (const severity of ["WARNING", "CRITICAL", "NIT"] as const) {
			for (const domain of ["correctness", "security"] as const) {
				it(`${action}: reconciles PASS with ${severity} ${domain}`, () => {
					const report = parseReviewReport(
						[
							"## Review Report",
							"STATUS: PASS",
							"CONFIDENCE: HIGH",
							"### Findings",
							`#### [${severity}] Observed defect`,
							"- **File:** example.ts:1",
							`- **Category:** ${domain}`,
							"- **Evidence:** concrete fixture",
							"### Test execution",
							"- **Status:** PASS",
							"- **Summary:** fixture checks passed",
							"### Summary",
							"Contradictory fixture.",
						].join("\n"),
					);
					if (!report) throw new Error("Fixture report did not parse");
					const tokens = createPassTokenStore();
					const headSha = "a".repeat(40);
					tokens.stampPass({ sha: headSha, passedAt: 1, reportStatus: "PASS" });
					const result = decidePushGate({
						action,
						headSha,
						baseSha: "base",
						tokens,
						reviewReport: report,
					});
					expect(result.verdict).toBe(
						severity === "NIT"
							? "allow"
							: severity === "CRITICAL" && domain === "security"
								? "escalate"
								: "block",
					);
					expect(tokens.hasPass(headSha)).toBe(severity === "NIT");
				});
			}
		}
	}
});
