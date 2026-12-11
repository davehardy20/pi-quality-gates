import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrGateState } from "../src/pr-gate/index.js";
import { createReviewCoordinator } from "../src/pr-gate/review-coordinator.js";
import {
	captureTerminalAssessment,
	TERMINAL_ASSESSMENT,
} from "../src/pr-gate/review-observations.js";
import { cachedReviewOutcome } from "../src/pr-gate/review-outcome.js";
import type { ReviewerResult } from "../src/pr-gate/reviewer.js";
import {
	ReviewerFailureOutputError,
	writeReviewerAssessment,
} from "../src/pr-gate/reviewer-failure-output.js";
import {
	PENDING_REVIEW_CLEANUP,
	VALIDATION_EVIDENCE,
} from "../src/pr-gate/validation-runtime.js";
import {
	createDispatchContext,
	createDispatchFixture,
	DISPATCH_HEAD_SHA,
} from "./dispatch-fixtures.js";
import { withFixtureValidationEvidence } from "./validation-fixture-result.js";

const roots: string[] = [];
const runId = "11111111-1111-4111-8111-111111111111";
const clean = {
	role: "assistant",
	stopReason: "stop",
	terminalCount: 1,
	exitCode: 0,
	exitSignal: null,
	terminationConfirmed: true,
	timedOut: false,
	aborted: false,
	outputOverflowed: false,
	processError: false,
	remainingMs: 1000,
};
const text = (status: string) =>
	`## Review Report\nSTATUS: ${status}\nCONFIDENCE: HIGH\n### Findings\n${status === "ISSUES" ? "#### [WARNING] Reachable failure\n- **File:** test/example.test.mjs:1\n- **Category:** correctness\n- **Issue:** Defect" : "None."}\n### Test execution\n- **Status:** PASS\n- **Summary:** Model claim alone is not proof\n### Summary\n${"tail ".repeat(1800)}END_OF_TERMINAL_ASSESSMENT`;
function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing fixture fact");
	return value;
}
function root() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "qg-retention-")));
	roots.push(cwd);
	writeFileSync(
		join(cwd, "package.json"),
		JSON.stringify({
			type: "module",
			scripts: { test: "node --test test/example.test.mjs" },
		}),
	);
	mkdirSync(join(cwd, "test"));
	writeFileSync(
		join(cwd, "test/example.test.mjs"),
		'import { test } from "node:test"; test("fixture", () => {});',
	);
	return cwd;
}
afterEach(() => {
	for (const cwd of roots.splice(0))
		rmSync(cwd, { recursive: true, force: true });
});

async function run(
	status: string,
	validation: "PASS" | "FAIL" | "NOT_RUN",
	mode = "clean",
	discardPartialAssessment?: (directory: string) => Promise<void>,
) {
	const cwd = root();
	const state = createPrGateState();
	let clock = 0;
	if (mode === "expire-after-stamp") {
		const stamp = state.tokens.stampPass.bind(state.tokens);
		state.tokens.stampPass = (token) => {
			stamp(token);
			clock = 100_000_000;
		};
	}
	const controller = new AbortController();
	let directory: string | undefined;
	const observed = captureTerminalAssessment(text(status), clean);
	const writer = vi.fn(
		async (assessment: Parameters<typeof writeReviewerAssessment>[0]) => {
			if (mode === "forged-write") {
				directory = mkdtempSync(join(cwd, "unowned-"));
				writeFileSync(join(directory, "keep.txt"), "not a cleanup capability");
				throw new ReviewerFailureOutputError(directory);
			}
			if (mode === "ordinary-write") throw new ReviewerFailureOutputError();
			if (mode === "partial-write") {
				let writes = 0;
				let removes = 0;
				try {
					return await writeReviewerAssessment(assessment, cwd, {
						openFile: async (...args) => {
							if (++writes === 2)
								throw new Error("fixture metadata write failed");
							return open(...args);
						},
						remove: async (owned) => {
							if (++removes === 1)
								throw new Error("fixture initial cleanup failed");
							if (!discardPartialAssessment)
								throw new Error("Missing fixture cleanup");
							await discardPartialAssessment(String(owned));
						},
					});
				} catch (error) {
					if (error instanceof ReviewerFailureOutputError)
						directory = error.retainedDirectory;
					throw error;
				}
			}
			const sidecar = await writeReviewerAssessment(assessment, cwd);
			directory = sidecar.directory;
			if (mode === "discard-failure") {
				controller.abort();
				return {
					directory: sidecar.directory,
					discard: async () => {
						throw new Error("PRIVATE_DISCARD_ERROR");
					},
				};
			}
			return sidecar;
		},
	);
	const reviewer = vi.fn(
		async (input: Parameters<typeof withFixtureValidationEvidence>[0]) => {
			expect(input.requiredValidationRequests?.length).toBeGreaterThan(0);
			const value: ReviewerResult = {
				report: required(observed).report,
				rawOutput: "DO_NOT_RESTORE_FROM_RAW_OUTPUT",
				stderr: "DO_NOT_RESTORE_FROM_STDERR",
				exitCode: 0,
				timedOut: false,
				terminationConfirmed: true,
				command: "fixture",
			};
			if (
				mode === "clean" ||
				mode === "discard-failure" ||
				mode === "expire-retained" ||
				mode === "partial-write" ||
				mode === "forged-write" ||
				mode === "ordinary-write"
			)
				value[TERMINAL_ASSESSMENT] = observed;
			if (mode === "overflow") {
				value.report = null;
				value.outputOverflowed = true;
			}
			const completed = await withFixtureValidationEvidence(input, value);
			if (validation === "NOT_RUN") delete completed[VALIDATION_EVIDENCE];
			if (validation === "FAIL")
				Object.assign(required(completed[VALIDATION_EVIDENCE]).validation, {
					status: "FAIL",
					failedCount: 1,
				});
			return completed;
		},
	);
	const dispatch = createDispatchFixture({
		now: () => clock,
		getBaseRef: () => "master",
		verifyRef: () => true,
		isWorktreeClean: () => {
			if (
				(mode === "expire-before-stamp" || mode === "expire-retained") &&
				reviewer.mock.calls.length
			)
				clock = 100_000_000;
			return true;
		},
		listChangedFiles: async () => ["test/example.test.mjs"],
		applyDiffFilters: async (files) => files,
		countDiffLines: async () => 1,
		gatherDiff: async () => ({
			text: "diff",
			truncated: false,
			omittedLines: 0,
		}),
		reviewerExecution: { runAttempt: reviewer },
		writeAssessment: writer,
	});
	const result = await dispatch.dispatch({
		runId,
		signal: controller.signal,
		ctx: createDispatchContext(cwd),
		state,
		pi: {} as never,
	});
	return { result, state, writer, directory, observed, dispatch, cwd };
}

describe("proof-blocked terminal assessment retention", () => {
	it("post-stamp deadline expiry cannot contradict or poison the exact valid token outcome", async () => {
		const value = await run("PASS", "PASS", "expire-after-stamp");
		expect(value.state.tokens.hasPass(DISPATCH_HEAD_SHA)).toBe(true);
		expect(value.result.stamped).toBe(true);
		expect(value.result.outcome).toMatchObject({
			publishEligible: true,
			reviewStatus: "PASS",
			validationStatus: "PASS",
			blockingFindingCount: 0,
		});
		expect(cachedReviewOutcome(value.state, DISPATCH_HEAD_SHA)).toEqual({
			...value.result.outcome,
			decisionSource: "CACHED_EXACT_HEAD_TOKEN",
		});
	});
	it("expiry before the existing stamp check remains blocked with no token", async () => {
		const value = await run("PASS", "PASS", "expire-before-stamp");
		expect(value.state.tokens.size).toBe(0);
		expect(value.result.stamped).toBe(false);
		expect(value.result.outcome).toMatchObject({
			publishEligible: false,
			reviewStatus: "CANNOT_REVIEW",
			validationStatus: "NOT_RUN",
		});
	});

	it.each(["ordinary-write", "forged-write"])(
		"%s cannot invent partial cleanup authority",
		async (mode) => {
			const cleanup = vi.fn(async () => {});
			const value = await run("PASS", "NOT_RUN", mode, cleanup);
			expect(cleanup).not.toHaveBeenCalled();
			expect(value.result[PENDING_REVIEW_CLEANUP]).toBeUndefined();
			expect(value.result.outcome?.assessmentSidecar).toBeUndefined();
			expect(value.state.tokens.size).toBe(0);
			if (value.directory)
				expect(readFileSync(join(value.directory, "keep.txt"), "utf8")).toBe(
					"not a cleanup capability",
				);
		},
	);

	it.each([false, true])(
		"partial persistence cleanup retains coordinator ownership (retryFails=%s)",
		async (retryFails) => {
			let release = () => {};
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			const cleanup = vi.fn(async (directory: string) => {
				await barrier;
				if (retryFails) throw new Error("PRIVATE_PARTIAL_CLEANUP_ERROR");
				rmSync(directory, { recursive: true, force: true });
			});
			const value = await run("PASS", "NOT_RUN", "partial-write", cleanup);
			const directory = required(value.directory);
			expect(cleanup).toHaveBeenCalledWith(directory);
			expect(existsSync(directory)).toBe(true);
			expect(value.result.outcome?.assessmentSidecar).toBeUndefined();
			expect(value.result.stamped).toBe(false);
			const pending = required(value.result[PENDING_REVIEW_CLEANUP]);
			const sendMessage = vi.fn();
			const coordinator = createReviewCoordinator({
				pi: { sendMessage } as never,
				resolveHeadSha: () => DISPATCH_HEAD_SHA,
				dispatch: { dispatch: async () => value.result },
			});
			const input = {
				ctx: createDispatchContext(value.cwd),
				state: value.state,
				origin: "tool" as const,
			};
			expect(coordinator.startReview(input).status).toBe("started");
			await vi.waitFor(() =>
				expect(coordinator.getStatus().active?.phase).toBe("cleanup-pending"),
			);
			expect(coordinator.getStatus().active?.lastActivity).toBe(
				"owned cleanup pending",
			);
			expect(coordinator.startReview(input).status).toBe("in-progress");
			coordinator.cancelReview();
			expect(coordinator.isInProgress()).toBe(true);
			release();
			if (retryFails) {
				await expect(pending).rejects.toMatchObject({
					retainedDirectory: directory,
				});
				await vi.waitFor(() =>
					expect(coordinator.getStatus().active?.lastActivity).toBe(
						"cleanup failed; owned resources retained",
					),
				);
				expect(coordinator.startReview(input).status).toBe("in-progress");
				expect(existsSync(directory)).toBe(true);
			} else {
				await pending;
				await vi.waitFor(() => expect(coordinator.isInProgress()).toBe(false));
				expect(existsSync(directory)).toBe(false);
			}
			expect(value.state.tokens.size).toBe(0);
			expect(
				JSON.stringify({
					status: coordinator.getStatus(),
					messages: sendMessage.mock.calls,
					result: value.result,
				}),
			).not.toContain(directory);
			expect(JSON.stringify(sendMessage.mock.calls)).not.toContain(
				"PRIVATE_PARTIAL_CLEANUP_ERROR",
			);
			coordinator.dispose();
		},
	);

	it("late deadline cleanup never promises a discarded assessment or digest", async () => {
		const value = await run("PASS", "NOT_RUN", "expire-retained");
		expect(value.writer).toHaveBeenCalledOnce();
		expect(existsSync(required(value.directory))).toBe(false);
		expect(value.state.tokens.size).toBe(0);
		expect(value.result.message).toContain("deadline");
		expect(value.result.message).not.toContain("retained privately");
		expect(value.result.message).not.toContain("assessment is parseable");
		expect(value.result.outcome?.assessmentSidecar).toBeUndefined();
		expect(value.result.outcome).toMatchObject({
			reviewStatus: "CANNOT_REVIEW",
			validationStatus: "NOT_RUN",
			publishEligible: false,
		});
	});

	it("failed discard after abort hands pending ownership to the coordinator instead of releasing it", async () => {
		const value = await run("PASS", "NOT_RUN", "discard-failure");
		expect(value.result).toMatchObject({
			stamped: false,
			blocked: true,
			outcome: { reviewStatus: "CANNOT_REVIEW", publishEligible: false },
		});
		expect(value.result.outcome?.assessmentSidecar).toBeUndefined();
		expect(value.result[PENDING_REVIEW_CLEANUP]).toBeDefined();
		await expect(value.result[PENDING_REVIEW_CLEANUP]).rejects.toThrow(
			"Assessment cleanup failed",
		);
		expect(value.result.message).not.toContain("PRIVATE_DISCARD_ERROR");
	});

	it.each([false, true])(
		"legacy zero-plan orches scope stays UNKNOWN without changing eligibility (analysisFailure=%s)",
		async (failed) => {
			const cwd = root();
			writeFileSync(join(cwd, "README.md"), "Fixture documentation");
			rmSync(join(cwd, "package.json"));
			rmSync(join(cwd, "test"), { recursive: true });
			const observed = required(
				captureTerminalAssessment(
					text("PASS").replace(
						"**Status:** PASS",
						"**Status:** NOT_APPLICABLE",
					),
					clean,
				),
			);
			const dispatch = createDispatchFixture({
				getBaseRef: () => "master",
				verifyRef: () => true,
				isWorktreeClean: () => true,
				listChangedFiles: async () => ["README.md"],
				applyDiffFilters: async (files) => files,
				countDiffLines: async () => 1,
				reviewerExecution: {
					inspectRepositoryDirectly: true,
					runAttempt: async (input) => {
						expect(input.requiredValidationRequests).toEqual([]);
						return {
							report: failed ? null : observed.report,
							rawOutput: "fixture",
							stderr: "",
							exitCode: failed ? 1 : 0,
							timedOut: false,
							command: "legacy",
						};
					},
				},
			});
			const state = createPrGateState();
			const value = await dispatch.dispatch({
				runId,
				ctx: createDispatchContext(cwd),
				state,
				pi: {} as never,
			});
			expect(value.outcome, value.message).toMatchObject({
				validationStatus: "NOT_APPLICABLE",
				scopeStatus: "UNKNOWN",
				publishEligible: !failed,
				reviewStatus: failed ? "CANNOT_REVIEW" : "PASS",
			});
			expect(value.outcome?.reasonCodes).toContain(
				"LEGACY_ZERO_PLAN_SCOPE_UNKNOWN",
			);
			expect(value.stamped).toBe(!failed);
		},
	);

	it.each(["PASS", "ISSUES"])(
		"retains supervised %s assessment separately from native FAIL/NOT_RUN",
		async (status) => {
			for (const validation of ["FAIL", "NOT_RUN"] as const) {
				const value = await run(status, validation);
				expect(value.result).toMatchObject({
					stamped: false,
					blocked: true,
					report: null,
					outcome: {
						reviewStatus: status,
						validationStatus: validation,
						publishEligible: false,
						blockingFindingCount: status === "ISSUES" ? 1 : 0,
						assessmentSidecar: {
							present: true,
							sha256: required(value.observed).sha256,
						},
					},
				});
				expect(value.state.tokens.size).toBe(0);
				expect(value.result.message).toContain("assessment is parseable");
				expect(value.result.message).not.toContain("could not parse");
				expect(value.result.message).not.toContain(
					"END_OF_TERMINAL_ASSESSMENT",
				);
				expect(value.result.message).not.toContain(required(value.directory));
				expect(
					readFileSync(
						join(required(value.directory), "assessment.md"),
						"utf8",
					),
				).toBe(required(value.observed).text);
				expect(
					readFileSync(
						join(required(value.directory), "assessment.md"),
						"utf8",
					),
				).toContain("END_OF_TERMINAL_ASSESSMENT");
				expect(JSON.stringify(value.result.outcome)).not.toMatch(
					/tail |rawOutput|STDERR|sidecarPath|qg-retention/,
				);
			}
		},
	);
	it.each(["missing-producer", "overflow"])(
		"never recovers an assessment from report/rawOutput/stderr on %s",
		async (mode) => {
			const value = await run("PASS", "NOT_RUN", mode);
			expect(value.writer).not.toHaveBeenCalled();
			expect(value.result.outcome).toMatchObject({
				reviewStatus: "CANNOT_REVIEW",
				blockingFindingCount: null,
				validationStatus: "NOT_RUN",
				publishEligible: false,
			});
		},
	);
	it("binds only a genuinely stamped exact token to its immutable outcome; no later cross-run borrowing", async () => {
		const value = await run("PASS", "PASS");
		expect(value.result.stamped).toBe(true);
		expect(value.writer).not.toHaveBeenCalled();
		const cached = cachedReviewOutcome(value.state, DISPATCH_HEAD_SHA);
		expect(cached).toEqual({
			...value.result.outcome,
			decisionSource: "CACHED_EXACT_HEAD_TOKEN",
		});
		value.state.tokens.invalidate(DISPATCH_HEAD_SHA);
		value.state.tokens.stampPass({
			sha: DISPATCH_HEAD_SHA,
			passedAt: 1,
			reportStatus: "PASS",
		});
		expect(
			cachedReviewOutcome(value.state, DISPATCH_HEAD_SHA).blockingFindingCount,
		).toBeNull();
	});
});
