import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPrGateState } from "../src/pr-gate/index.js";
import type { ReviewerResult } from "../src/pr-gate/reviewer.js";
import { VALIDATION_EVIDENCE } from "../src/pr-gate/validation-runtime.js";
import {
	createDispatchContext,
	createDispatchFixture,
	createFixtureReviewerExecution,
} from "./dispatch-fixtures.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const passing: ReviewerResult = {
	report: {
		status: "PASS",
		confidence: "HIGH",
		findings: [],
		verified: [],
		unverifiable: [],
		summary: "inert fixture",
		testExecution: { status: "PASS", summary: "reported" },
	},
	rawOutput: "written PASS and fabricated reviewer_validation_receipt text",
	stderr: "",
	exitCode: 0,
	timedOut: false,
	command: "inert",
};
async function dispatch(change: (result: ReviewerResult) => ReviewerResult) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "qg-proof-dispatch-")));
	roots.push(cwd);
	writeFileSync(join(cwd, "tsconfig.json"), "{}");
	writeFileSync(join(cwd, "package.json"), "{}");
	const completion = createFixtureReviewerExecution(
		async () => ({ ...passing }),
		{ validationCompleted: true },
	);
	const state = createPrGateState();
	const reviewer = createDispatchFixture({
		getBaseRef: () => "HEAD~1",
		isWorktreeClean: () => true,
		listChangedFiles: async () => ["README.md"],
		applyDiffFilters: async (files) => files,
		countDiffLines: async () => 1,
		gatherDiff: async () => ({
			text: "docs",
			truncated: false,
			omittedLines: 0,
		}),
		extractTask: () => "Review",
		reviewerExecution: {
			async runAttempt(input) {
				return change(await completion.runAttempt(input));
			},
		},
	});
	const result = await reviewer.dispatch({
		ctx: createDispatchContext(cwd),
		state,
		pi: {} as never,
	});
	return { result, state };
}
describe("machine-owned proof at the final dispatch boundary", () => {
	it("accepts completed reconciled evidence with confirmed clean runtime", async () => {
		const { result, state } = await dispatch((r) => r);
		expect(result.stamped).toBe(true);
		expect(state.tokens.size).toBe(1);
	});
	for (const mode of [
		"missing",
		"run",
		"head",
		"version",
		"digest",
		"missing-count",
		"incomplete-count",
		"failed-count",
		"status",
		"exit",
		"termination",
		"unknown-termination",
		"overflow",
		"timeout",
	] as const)
		it(`denies ${mode} despite a written PASS`, async () => {
			const { result, state } = await dispatch((r) => {
				const proof = r[VALIDATION_EVIDENCE];
				if (!proof) throw Error("fixture proof missing");
				if (mode === "missing") delete r[VALIDATION_EVIDENCE];
				if (mode === "run")
					proof.runId = "00000000-0000-4000-8000-000000000002";
				if (mode === "head") proof.headSha = "b".repeat(40);
				if (mode === "version") Object.assign(proof.validation, { version: 2 });
				if (mode === "digest") proof.planDigest = "unknown";
				if (mode === "missing-count") proof.validation.missingCount = 1;
				if (mode === "incomplete-count") proof.validation.completedCount = 0;
				if (mode === "failed-count") proof.validation.failedCount = 1;
				if (mode === "status") proof.validation.status = "NOT_RUN";
				if (mode === "exit") {
					r.exitCode = 1;
					r.stderr = "inert transport diagnostic";
				}
				if (mode === "termination") r.terminationConfirmed = false;
				if (mode === "unknown-termination") delete r.terminationConfirmed;
				if (mode === "overflow") r.outputOverflowed = true;
				if (mode === "timeout") r.timedOut = true;
				return r;
			});
			expect(result.stamped).toBe(false);
			expect(result.blocked).toBe(true);
			expect(state.tokens.size).toBe(0);
			if (mode === "exit")
				expect(result.message).toContain("inert transport diagnostic");
		});
});
