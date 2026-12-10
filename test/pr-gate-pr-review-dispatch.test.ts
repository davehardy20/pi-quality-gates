import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createPrGateState, resolveHeadSha } from "../src/pr-gate/index.js";
import { createOrchestratorReviewerExecution } from "../src/pr-gate/orchestrator-reviewer-execution.js";
import {
	PR_REVIEW_CONFIG,
	resolvePrReviewConfig,
} from "../src/pr-gate/pr-review-config.js";
import {
	type PrReviewDispatchDeps,
	type PrReviewDispatchInput,
	resolveRuntimeReviewConfig,
} from "../src/pr-gate/pr-review-dispatch.js";
import { createReviewCoordinator } from "../src/pr-gate/review-coordinator.js";
import type {
	ReviewerExecution,
	ReviewerResult,
} from "../src/pr-gate/reviewer.js";
import type { ReviewReport } from "../src/shared/review-types.js";
import { parseReviewValidationPolicy } from "../src/shared/review-validation-policy.js";

import {
	createDispatchContext,
	createFixtureReviewerExecution,
	createDispatchFixture as createPrReviewDispatch,
	DISPATCH_HEAD_SHA,
} from "./dispatch-fixtures.js";
import { runtimeResultFixture } from "./runtime-receipt-fixtures.js";

const FIXTURE_CWD = fs.realpathSync(
	fs.mkdtempSync(path.join(os.tmpdir(), "qg-review-dispatch-fixture-")),
);
afterAll(() => {
	fs.rmSync(FIXTURE_CWD, { recursive: true, force: true });
});

const HEAD_SHA = DISPATCH_HEAD_SHA;
const BASE_REF = "origin/master";

function createMockPi(): ExtensionAPI & { userMessages: string[] } {
	const userMessages: string[] = [];
	return {
		userMessages,
		sendMessage: vi.fn(),
		sendUserMessage: (msg: string) => {
			userMessages.push(msg);
		},
		on: vi.fn(),
		registerCommand: vi.fn(),
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI & { userMessages: string[] };
}

function createMockContext(
	linterClean = true,
	model?: { provider: string; id: string },
): ExtensionContext {
	const branch: Array<{
		type: string;
		message?: { role: string; content: string };
		customType?: string;
		details?: { status: string };
	}> = [
		{
			type: "message",
			message: { role: "user", content: "Implement feature X" },
		},
	];
	if (linterClean) {
		branch.push({
			type: "custom_message",
			customType: "post-turn-linter-status",
			details: { status: "clean" },
		});
	}
	return createDispatchContext(FIXTURE_CWD, { branch, model });
}

function makePassReport(summary = "clean"): ReviewReport {
	return {
		status: "PASS",
		confidence: "HIGH",
		findings: [],
		verified: ["tests pass"],
		unverifiable: [],
		testExecution: {
			status: "PASS",
			summary: "container-safe validation passed",
		},
		summary,
	};
}

function makePassReportWithoutTestExecution(): ReviewReport {
	const { testExecution: _testExecution, ...report } = makePassReport();
	return report;
}

function makePassReportWithFailedTestExecution(
	status: "FAIL" | "NOT_RUN" = "FAIL",
): ReviewReport {
	return {
		...makePassReport(),
		testExecution: {
			status,
			summary: "required validation failed or remained incomplete",
		},
	};
}

function makeIssuesReport(): ReviewReport {
	return {
		status: "ISSUES",
		confidence: "MEDIUM",
		findings: [
			{
				severity: "WARNING",
				domain: "correctness",
				title: "missing null check",
				file: "src/x.ts",
				rule: "null-check",
				issue: "x may be null",
				evidence: "x.foo()",
				suggestion: "guard x",
			},
		],
		verified: [],
		unverifiable: [],
		summary: "issues found",
	};
}

function makeCriticalReport(): ReviewReport {
	return {
		status: "ISSUES",
		confidence: "HIGH",
		findings: [
			{
				severity: "CRITICAL",
				domain: "security",
				title: "RCE via eval",
				file: "src/eval.ts",
				rule: "no-eval",
				issue: "user input evaluated",
				evidence: "eval(req.body)",
				suggestion: "remove eval",
			},
		],
		verified: [],
		unverifiable: [],
		summary: "critical security",
	};
}

function createMockReviewerExecution(
	report: ReviewReport | null,
): ReviewerExecution {
	return createFixtureReviewerExecution(
		vi.fn().mockResolvedValue({
			report,
			rawOutput: "raw",
			exitCode: 0,
			timedOut: false,
			stderr: "",
			command: "cmd",
		} satisfies ReviewerResult),
	);
}

function createTestDeps(
	report: ReviewReport | null,
): Partial<PrReviewDispatchDeps> {
	return {
		getHeadSha: () => HEAD_SHA,
		getBaseRef: () => BASE_REF,
		loadReviewValidationPolicy: () => parseReviewValidationPolicy({}),
		resolveReviewModels: () => ({ model: "fixture/model", fallbackModels: [] }),
		isWorktreeClean: () => true,
		listChangedFiles: async () => ["src/a.ts", "src/b.ts"],
		applyDiffFilters: async (files) => files,
		countDiffLines: async () => 42,
		gatherDiff: async () => ({
			text: "mock diff",
			truncated: false,
			omittedLines: 0,
		}),
		reviewerExecution: createMockReviewerExecution(report),
	};
}

function createInput(
	pi: ExtensionAPI,
	overrides: Partial<PrReviewDispatchInput> = {},
): PrReviewDispatchInput {
	return {
		ctx: createMockContext(),
		state: createPrGateState(),
		pi,
		...overrides,
	} as PrReviewDispatchInput;
}

describe("pr-review dispatch", () => {
	it("refuses coordinator HEAD drift before scope, worktree validation or reviewer invocation", async () => {
		const runAttempt = vi.fn(async () => runtimeResultFixture());
		const listChangedFiles = vi.fn(async () => ["fixture.ts"]);
		const isWorktreeClean = vi.fn(() => true);
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			reviewerExecution: { runAttempt },
			listChangedFiles,
			isWorktreeClean,
		});
		const result = await dispatch.dispatch(
			createInput(createMockPi(), { capturedHeadSha: "b".repeat(40) }),
		);
		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(runAttempt).not.toHaveBeenCalled();
		expect(listChangedFiles).not.toHaveBeenCalled();
		expect(isWorktreeClean).not.toHaveBeenCalled();
	});

	it.each(["missing", "oversized", "malformed"])(
		"does not change PASS authorization for %s diagnostic observations",
		async (kind) => {
			const result: ReviewerResult = runtimeResultFixture();
			if (kind === "missing") delete result.startupIdentity;
			else if (result.startupIdentity) {
				if (kind === "oversized")
					result.startupIdentity.sdkRoot = "x".repeat(20_000);
				else Object.assign(result.startupIdentity, { tools: null });
			}
			const dispatch = createPrReviewDispatch({
				...createTestDeps(makePassReport()),
				reviewerExecution: createFixtureReviewerExecution(async () => result),
			});
			const outcome = await dispatch.dispatch(createInput(createMockPi()));
			expect(outcome.stamped).toBe(true);
			expect(outcome.runtimeReceipt).toBeUndefined();
		},
	);
	it("preserves observed SDK runtime evidence bound to the actual reviewed scope", async () => {
		const result = runtimeResultFixture();
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			reviewerExecution: createFixtureReviewerExecution(async () => result),
		});
		const outcome = await dispatch.dispatch(
			createInput(createMockPi(), { baseRef: "explicit-review-base" }),
		);
		expect(outcome.stamped).toBe(true);
		expect(outcome.runtimeReceipt).toMatchObject({
			headSha: HEAD_SHA,
			baseRef: "explicit-review-base",
			startup: {
				sdkVersion: "1.7.0",
				model: { provider: "fixture", id: "resolved-fallback" },
			},
			lifecycle: {
				exitCode: 0,
				timedOut: false,
				terminationConfirmed: true,
				reportReceived: true,
			},
		});
		expect(JSON.stringify(outcome.runtimeReceipt)).not.toContain(
			"private fixture",
		);
	});
	it.each([
		"issues",
		"critical",
		"unparseable",
		"failed-validation",
		"throws",
		"dirty",
		"aborted",
	])(
		"revokes an earlier PASS before a %s re-review and keeps publication blocked",
		async (outcome) => {
			const pi = createMockPi();
			const report =
				outcome === "critical"
					? makeCriticalReport()
					: outcome === "issues"
						? makeIssuesReport()
						: outcome === "unparseable"
							? null
							: outcome === "failed-validation"
								? makePassReportWithFailedTestExecution()
								: makePassReport();
			const input = createInput(pi, { isReReview: true });
			input.state.tokens.stampPass({
				sha: HEAD_SHA,
				passedAt: Date.now(),
				reportStatus: "PASS",
			});
			const abort = new AbortController();
			if (outcome === "aborted") abort.abort();
			input.signal = abort.signal;
			const reviewer = createMockReviewerExecution(report);
			const dispatch = createPrReviewDispatch({
				...createTestDeps(report),
				isWorktreeClean: () => outcome !== "dirty",
				reviewerExecution: {
					async runAttempt(...args) {
						expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
						if (outcome === "throws") throw new Error("fixture failure");
						return reviewer.runAttempt(...args);
					},
				},
			});
			const result = await dispatch.dispatch(input);
			expect(result.blocked).toBe(true);
			expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		},
	);

	const rejectedScopes = ["empty", "filtered", "oversized"];
	it.each(rejectedScopes)("skips global reads: %s", async (scope) => {
		const loadPolicy = vi.fn(() => parseReviewValidationPolicy({}));
		const models = vi.fn(() => ({ model: "fixture/m", fallbackModels: [] }));
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			loadReviewValidationPolicy: loadPolicy,
			resolveReviewModels: models,
			listChangedFiles: async () => (scope === "empty" ? [] : ["src/a.ts"]),
			applyDiffFilters: async (files) => (scope === "filtered" ? [] : files),
			countDiffLines: async () => 5001,
			reviewerExecution: reviewer,
		});
		const result = await dispatch.dispatch(createInput(createMockPi()));
		expect(result.blocked).toBe(true);
		expect(loadPolicy).not.toHaveBeenCalled();
		expect(models).not.toHaveBeenCalled();
		expect(reviewer.runAttempt).not.toHaveBeenCalled();
	});

	it("projects validation overrides to the active repo before resolving models", async () => {
		const order: string[] = [];
		const loadPolicy = vi.fn(() => {
			order.push("policy");
			return parseReviewValidationPolicy({});
		});
		const models = vi.fn(() => {
			order.push("models");
			return { model: "fixture/primary", fallbackModels: ["fixture/fallback"] };
		});
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			loadReviewValidationPolicy: loadPolicy,
			resolveReviewModels: models,
			reviewerExecution: reviewer,
		});
		const input = createInput(createMockPi());
		await dispatch.dispatch(input);
		expect(loadPolicy).toHaveBeenCalledWith(
			undefined,
			undefined,
			input.ctx.cwd,
		);
		expect(order).toEqual(["policy", "models"]);
		expect(models).toHaveBeenCalledOnce();
		expect(reviewer.runAttempt).toHaveBeenCalledWith(
			expect.objectContaining({
				config: expect.objectContaining({
					model: "fixture/primary",
					fallbackModels: ["fixture/fallback"],
				}),
			}),
			input.ctx,
		);
	});

	it("relays eight complete calls with a 55-minute sum plus overhead and one entry deadline", async () => {
		const cwd = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "qg-dispatch-budget-")),
		);
		try {
			const files = Array.from({ length: 6 }, (_, i) => `test/t${i}.test.ts`);
			fs.mkdirSync(path.join(cwd, "test"));
			for (const file of files) fs.writeFileSync(path.join(cwd, file), "");
			fs.writeFileSync(path.join(cwd, "package.json"), "{}");
			const policy = parseReviewValidationPolicy({
				qualityGates: {
					reviewValidation: {
						repoOverrides: { [cwd]: { [files[0]]: 1_200_000 } },
					},
				},
			});
			for (const max of [7_200_000, 3_000_000]) {
				let now = 0;
				const reviewer = createMockReviewerExecution(makePassReport());
				const dispatch = createPrReviewDispatch({
					...createTestDeps(makePassReport()),
					now: () => now,
					listChangedFiles: async () => {
						now += 100;
						return files;
					},
					loadReviewValidationPolicy: () => ({
						...policy,
						maxReviewerTimeoutMs: max,
					}),
					reviewerExecution: reviewer,
				});
				const input = createInput(createMockPi());
				input.ctx = { ...input.ctx, cwd };
				const result = await dispatch.dispatch(input);
				if (max === 3_000_000) {
					expect(result.blocked).toBe(true);
					expect(result.message).toMatch(/required 3900000.*3000000/);
					expect(reviewer.runAttempt).not.toHaveBeenCalled();
					expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
				} else {
					const attempt = vi.mocked(reviewer.runAttempt).mock.calls[0][0];
					expect(attempt.config.timeoutMs).toBe(3_900_000);
					expect(attempt.deadline?.remainingMs()).toBe(3_899_900);
					expect(attempt.testPlan?.match(/timeoutMs/g)).toHaveLength(8);
					expect(attempt.testPlan).toContain('"timeoutMs":1200000');
				}
			}
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("never grants an early orchestrator token when final checkout integrity fails", async () => {
		const pi = createMockPi();
		let instruction = "";
		let ready!: () => void;
		const requested = new Promise<void>((resolve) => {
			ready = resolve;
		});
		pi.sendUserMessage = (message) => {
			if (typeof message !== "string")
				throw new Error("Expected text request.");
			instruction = message;
			ready();
		};
		const input = createInput(pi);
		const bridge = createOrchestratorReviewerExecution(
			{
				getActiveTools: () => ["orchestrate"],
				sendUserMessage: pi.sendUserMessage,
			},
			{
				tokens: input.state.tokens,
				deadlineAdapter: {
					protocol: "review-deadline-v1",
					register: () => ({ cancel: () => {}, dispose: () => {} }),
				},
			},
		);
		let checks = 0;
		const dispatch = createPrReviewDispatch({
			...createTestDeps(null),
			isWorktreeClean: () => ++checks === 1,
			reviewerExecution: bridge.reviewerExecution,
		});
		const pending = dispatch.dispatch(input);
		await requested;
		const requestId = instruction.match(
			/PR_REVIEW_REQUEST_ID: (pr-review-[^\n]+)/,
		)?.[1];
		bridge.handleToolResult({
			toolName: "orchestrate",
			input: {
				agentType: "verifier",
				profile: "pr-review",
				task: `Request ${requestId}`,
			},
			content: [
				{
					type: "text",
					text: "## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** passed\n### Summary\npassed",
				},
			],
		});
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		expect((await pending).blocked).toBe(true);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		bridge.dispose();
	});

	it("refuses authorization when final integrity checks consume the deadline", async () => {
		for (const report of [
			makePassReport(),
			{
				...makeIssuesReport(),
				testExecution: { status: "PASS" as const, summary: "passed" },
				findings: makeIssuesReport().findings.map((finding) => ({
					...finding,
					severity: "NIT" as const,
				})),
			},
		]) {
			let now = 0;
			const reviewer = createMockReviewerExecution(report);
			const dispatch = createPrReviewDispatch({
				...createTestDeps(report),
				now: () => now,
				reviewerExecution: reviewer,
				isWorktreeClean: () => {
					if (vi.mocked(reviewer.runAttempt).mock.calls.length) {
						now = PR_REVIEW_CONFIG.timeoutMs;
					}
					return true;
				},
			});
			const input = createInput(createMockPi());
			input.state.config.autoPassOnNitOnly = true;
			const result = await dispatch.dispatch(input);
			expect(result.blocked).toBe(true);
			expect(result.message).toMatch(/deadline exhausted/);
			expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		}
	});

	it("classifies timeout as incomplete validation rather than a parser failure", async () => {
		const reviewer = createMockReviewerExecution(null);
		vi.mocked(reviewer.runAttempt).mockResolvedValue({
			report: null,
			rawOutput: "Runner progress is incomplete.",
			exitCode: 1,
			timedOut: true,
			stderr: "Timed out.",
			command: "reviewer",
		});
		const dispatch = createPrReviewDispatch({
			...createTestDeps(null),
			reviewerExecution: reviewer,
		});
		const result = await dispatch.dispatch(createInput(createMockPi()));
		expect(result.blocked).toBe(true);
		expect(result.message).toContain("timed out");
		expect(result.message).toContain("incomplete");
		expect(result.message).not.toContain("could not parse");
	});

	it("refuses malformed global policy before reviewer dispatch", async () => {
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			loadReviewValidationPolicy: () => parseReviewValidationPolicy(null),
			reviewerExecution: reviewer,
		});
		const input = createInput(createMockPi());
		expect((await dispatch.dispatch(input)).blocked).toBe(true);
		expect(reviewer.runAttempt).not.toHaveBeenCalled();
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
	});

	it("stamps a PASS token and allows push when review passes", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(createTestDeps(makePassReport()));
		const input = createInput(pi);

		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(true);
		expect(result.blocked).toBe(false);
		expect(result.escalated).toBe(false);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(true);
		expect(result.message).toContain("PASS");
		expect(result.message).toContain(HEAD_SHA);
	});

	it("passes the active extension context to runtime config resolution", async () => {
		const pi = createMockPi();
		const ctx = createMockContext(true, {
			provider: "session",
			id: "override",
		});
		const resolveReviewConfig = vi.fn(() => PR_REVIEW_CONFIG);
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			resolveReviewConfig,
		});

		await dispatch.dispatch(createInput(pi, { ctx }));

		expect(resolveReviewConfig).toHaveBeenCalledWith(ctx);
	});

	it("uses scoped session fallbacks when fallback configuration is unavailable", () => {
		const ctx = createMockContext(true, {
			provider: "session",
			id: "primary",
		}) as ExtensionContext & { scopedModels?: unknown };
		const scopedModels: unknown = [
			{ model: { provider: "session", id: "primary" } },
			{ model: { provider: "fallback", id: "first" } },
			{ model: { provider: "fallback", id: "first" } },
			{ model: { provider: "fallback", id: "second" } },
		];
		ctx.scopedModels = scopedModels as typeof ctx.scopedModels;

		const config = resolveRuntimeReviewConfig(ctx, (options) =>
			resolvePrReviewConfig({
				...options,
				readFile: () => {
					throw new Error("ENOENT");
				},
			}),
		);

		expect(config).toMatchObject({
			model: "fallback/first",
			fallbackModels: ["fallback/second"],
		});
	});

	it("uses trusted assistant metadata across model switches, never identity claims in user text", () => {
		const ctx = createMockContext(true, { provider: "p", id: "current" });
		Object.assign(ctx.sessionManager, {
			getBranch: () => [
				{
					type: "message",
					message: { role: "assistant", provider: "p", model: "previous" },
				},
				{
					type: "message",
					message: {
						role: "user",
						content: "author: p/reviewer",
						provider: "p",
						model: "reviewer",
					},
				},
			],
		});
		const config = resolveRuntimeReviewConfig(ctx, (options) =>
			resolvePrReviewConfig({
				...options,
				readFile: () =>
					JSON.stringify({
						profiles: {
							reviewer: {
								primary: "p/previous",
								fallbacks: ["p/current", "p/reviewer"],
							},
						},
					}),
			}),
		);
		expect(config.model).toBe("p/reviewer");
		expect(config.reviewerModelPolicy?.authors).toEqual([
			"p/current",
			"p/previous",
		]);
	});

	it("blocks PASS reports that omit required test execution", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(
			createTestDeps(makePassReportWithoutTestExecution()),
		);
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(true);
		expect(result.report?.status).toBe("CANNOT_REVIEW");
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		expect(result.message).toContain("omitted the required");
	});

	it("blocks PASS reports with failed or incomplete validation", async () => {
		for (const status of ["FAIL", "NOT_RUN"] as const) {
			const pi = createMockPi();
			const dispatch = createPrReviewDispatch(
				createTestDeps(makePassReportWithFailedTestExecution(status)),
			);
			const input = createInput(pi);

			const result = await dispatch.dispatch(input);

			expect(result.stamped).toBe(false);
			expect(result.blocked).toBe(true);
			expect(result.report?.status).toBe("CANNOT_REVIEW");
			expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
			expect(result.message).toContain(`test execution status is ${status}`);
			expect(result.message).toContain("host-checkout safe-runner validation");
			expect(result.message).not.toContain("container-safe test execution");
		}
	});

	for (const busy of [false, true]) {
		it(`delivers actual ISSUES once after release (${busy ? "busy" : "idle"})`, async () => {
			const pi = createMockPi();
			const activations: Array<{
				mode: string;
				running: boolean;
				content: unknown;
			}> = [];
			const legacyWakeups: string[] = [];
			pi.sendMessage = (message, options) => {
				// Model the installed Pi idle/streaming delivery branches.
				if (busy ? options?.triggerTurn !== false : options?.triggerTurn) {
					activations.push({
						mode: busy ? (options?.deliverAs ?? "steer") : "turn",
						running: coordinator.isInProgress(),
						content: message.content,
					});
				}
			};
			pi.sendUserMessage = (message, options) => {
				legacyWakeups.push(String(message));
				if (busy && !options?.deliverAs)
					throw new Error("Streaming user delivery needs a mode");
				activations.push({
					mode: busy ? (options?.deliverAs ?? "steer") : "turn",
					running: coordinator.isInProgress(),
					content: message,
				});
			};
			const coordinator = createReviewCoordinator({
				pi,
				resolveHeadSha: () => HEAD_SHA,
				dispatch: createPrReviewDispatch(createTestDeps(makeIssuesReport())),
			});
			coordinator.startReview({
				ctx: createMockContext(),
				state: createPrGateState(),
				origin: "tool",
			});
			await vi.waitFor(() => expect(coordinator.isInProgress()).toBe(false));
			expect(legacyWakeups).toEqual([]);
			expect(activations).toHaveLength(1);
			expect(activations[0]).toMatchObject({
				mode: busy ? "followUp" : "turn",
				running: false,
			});
			expect(activations[0].content).toContain("PR review found issues");
			expect(activations[0].content).toContain("missing null check");
			expect(activations[0].content).toContain("Affected files: src/x.ts");
			coordinator.dispose();
		});
	}

	it("returns findings and fix instructions without independently waking the agent", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(createTestDeps(makeIssuesReport()));
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(true);
		expect(result.escalated).toBe(false);
		expect(pi.userMessages).toEqual([]);
		expect(result.message).toContain("Fix the PR review findings");
		expect(result.message).toContain("issues");
	});

	it("escalates and blocks on CRITICAL security findings", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(
			createTestDeps(makeCriticalReport()),
		);
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(true);
		expect(result.escalated).toBe(true);
		expect(result.message).toContain("CRITICAL security");
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
	});

	it("reports already-passed HEAD without re-running", async () => {
		const pi = createMockPi();
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			reviewerExecution: reviewer,
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: HEAD_SHA,
			passedAt: Date.now(),
			reportStatus: "PASS",
		});

		const result = await dispatch.dispatch(input);

		expect(reviewer.runAttempt).not.toHaveBeenCalled();
		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(false);
		expect(result.message).toContain("already has a PASS token");
	});

	it("blocks when HEAD sha cannot be resolved", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			getHeadSha: () => "",
		});
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.message).toContain("could not resolve HEAD sha");
	});

	it("blocks when the post-turn linter is not clean", async () => {
		const pi = createMockPi();
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			reviewerExecution: reviewer,
		});
		const ctx = createMockContext(false);
		const branch = ctx.sessionManager.getBranch() as unknown as Array<
			Record<string, unknown>
		>;
		branch.push({
			type: "custom_message",
			customType: "post-turn-linter-status",
			details: { status: "findings" },
		});
		const input = createInput(pi, { ctx });

		const result = await dispatch.dispatch(input);

		expect(reviewer.runAttempt).not.toHaveBeenCalled();
		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.message).toContain("post-turn linter is not clean");
	});

	it("blocks when no files changed against the base ref", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			listChangedFiles: async () => [],
		});
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.message).toContain("No files changed");
	});

	it("blocks when review filters exclude every changed file", async () => {
		const pi = createMockPi();
		const reviewerExecution = createMockReviewerExecution(makePassReport());
		const countDiffLines = vi.fn(async () => 42);
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			applyDiffFilters: async () => [],
			countDiffLines,
			reviewerExecution,
		});

		const result = await dispatch.dispatch(createInput(pi));

		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.message).toContain("excluded by review filters");
		expect(countDiffLines).not.toHaveBeenCalled();
		expect(reviewerExecution.runAttempt).not.toHaveBeenCalled();
	});

	it("blocks when the reviewer report cannot be parsed", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(createTestDeps(null));
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.report).toBeNull();
		expect(result.message).toContain("could not parse review report");
	});

	it("reports actual bridge plan refusal rather than a child parse failure", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "qg-dispatch-plan-"));
		const pi = createMockPi();
		const state = createPrGateState();
		const bridge = createOrchestratorReviewerExecution(
			{
				getActiveTools: () => ["orchestrate"],
				sendUserMessage: pi.sendUserMessage,
			},
			{ tokens: state.tokens, resolveHeadSha: () => HEAD_SHA },
		);
		try {
			fs.writeFileSync(
				path.join(cwd, "package.json"),
				JSON.stringify({ devDependencies: { vitest: "^3.2.4" } }),
			);
			fs.mkdirSync(path.join(cwd, "test"));
			const files = Array.from(
				{ length: 30 },
				(_, i) => `test/${"required-behavior-".repeat(4)}${i}.test.ts`,
			);
			for (const file of files) {
				fs.writeFileSync(path.join(cwd, file), "export {};\n");
			}
			const dispatch = createPrReviewDispatch({
				...createTestDeps(null),
				// Isolate the relay guard from the independent parent-deadline cap.
				loadReviewValidationPolicy: () => ({
					...parseReviewValidationPolicy({}),
					maxReviewerTimeoutMs: 86_400_000,
				}),
				listChangedFiles: async () => files,
				reviewerExecution: bridge.reviewerExecution,
			});
			const ctx = { ...createMockContext(), cwd };
			const result = await dispatch.dispatch(createInput(pi, { ctx, state }));
			expect(result.blocked).toBe(true);
			expect(result.stamped).toBe(false);
			expect(result.report).toBeNull();
			expect(result.message).toContain("test execution plan");
			expect(result.message).toContain("relay budget");
			expect(result.message).toContain("4000");
			expect(result.message).toContain("No reviewer was started");
			expect(result.message).toContain("Split the PR");
			expect(result.message).not.toContain("could not parse");
			expect(result.message).not.toContain("sidecar");
			expect(result.message).not.toContain("maxReviewerPromptChars");
			expect(pi.userMessages).toEqual([]);
			expect(bridge.pendingCount()).toBe(0);
			expect(state.tokens.hasPass(HEAD_SHA)).toBe(false);
		} finally {
			bridge.dispose();
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("blocks a plan-budget refusal even with a contradictory PASS report", async () => {
		const pi = createMockPi();
		const execution = createMockReviewerExecution(makePassReport());
		vi.mocked(execution.runAttempt).mockResolvedValue({
			report: makePassReport(),
			rawOutput: "Required test execution plan exceeded relay budget.",
			exitCode: 1,
			timedOut: false,
			stderr: "budget",
			command: "orchestrate",
			testPlanBudgetExceeded: true,
		});
		const dispatch = createPrReviewDispatch({
			...createTestDeps(null),
			reviewerExecution: execution,
		});
		const input = createInput(pi);
		const result = await dispatch.dispatch(input);
		expect(result.blocked).toBe(true);
		expect(result.report).toBeNull();
		expect(result.stamped).toBe(false);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		expect(result.message).toContain("relay budget");
	});

	it("keeps the host prompt-budget refusal distinct from relay refusal", async () => {
		const pi = createMockPi();
		const execution = createMockReviewerExecution(null);
		vi.mocked(execution.runAttempt).mockResolvedValue({
			report: null,
			rawOutput: "Rendered prompt exceeded its limit.",
			exitCode: 1,
			timedOut: false,
			stderr: "budget",
			command: "host",
			promptBudgetExceeded: true,
		});
		const dispatch = createPrReviewDispatch({
			...createTestDeps(null),
			reviewerExecution: execution,
		});
		const input = createInput(pi);
		const result = await dispatch.dispatch(input);
		expect(result.blocked).toBe(true);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
		expect(result.message).toContain("reviewer prompt exceeded");
		expect(result.message).toContain("maxReviewerPromptChars");
		expect(result.message).not.toContain("orchestrator relay budget");
	});

	it("fails closed when no reviewer execution bridge is configured", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch({
			loadReviewValidationPolicy: () => parseReviewValidationPolicy({}),
			getHeadSha: () => HEAD_SHA,
			getBaseRef: () => BASE_REF,
			isWorktreeClean: () => true,
			listChangedFiles: async () => ["src/a.ts"],
			applyDiffFilters: async (files) => files,
			countDiffLines: async () => 42,
			gatherDiff: async () => ({
				text: "mock diff",
				truncated: false,
				omittedLines: 0,
			}),
		});
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.blocked).toBe(true);
		expect(result.stamped).toBe(false);
		expect(result.report).toBeNull();
		expect(result.message).toContain(
			"expected orchestrator verifier bridge routing",
		);
	});

	it("respects an explicit base ref argument", async () => {
		const pi = createMockPi();
		const listChangedFiles = vi.fn().mockResolvedValue(["src/a.ts"]);
		const dispatch = createPrReviewDispatch({
			getHeadSha: () => HEAD_SHA,
			getBaseRef: () => "origin/main",
			isWorktreeClean: () => true,
			listChangedFiles,
			applyDiffFilters: async (files) => files,
			countDiffLines: async () => 42,
			gatherDiff: async () => ({
				text: "mock diff",
				truncated: false,
				omittedLines: 0,
			}),
			reviewerExecution: createMockReviewerExecution(makePassReport()),
		});
		const input = createInput(pi, { baseRef: "feature/base" });

		await dispatch.dispatch(input);

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, "feature/base");
	});

	it("applies skip filters before repository-direct review scope", async () => {
		const pi = createMockPi();
		const gatherDiff = vi.fn(async () => ({
			text: "FULL_DIFF_SENTINEL",
			truncated: false,
			omittedLines: 0,
		}));
		const listChangedFiles = vi.fn(async () => [
			"src/a.ts",
			"generated/vendor.js",
		]);
		const applyDiffFilters = vi.fn(async () => ["src/a.ts"]);
		const countDiffLines = vi.fn(async () => 42);
		const runAttempt = vi.fn(async () => ({
			report: makePassReport(),
			rawOutput: "report",
			exitCode: 0,
			timedOut: false,
			stderr: "",
			command: "orchestrate agentType=verifier profile=pr-review",
		}));
		const reviewerExecution = createFixtureReviewerExecution(runAttempt, {
			inspectRepositoryDirectly: true,
		});
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			listChangedFiles,
			applyDiffFilters,
			countDiffLines,
			gatherDiff,
			reviewerExecution,
		});

		const result = await dispatch.dispatch(
			createInput(pi, { baseRef: "origin/main" }),
		);

		expect(result.stamped).toBe(true);
		expect(applyDiffFilters).toHaveBeenCalledWith(
			["src/a.ts", "generated/vendor.js"],
			FIXTURE_CWD,
			expect.objectContaining({ respectGitignore: true }),
		);
		expect(countDiffLines).toHaveBeenCalledWith(
			["src/a.ts"],
			FIXTURE_CWD,
			"origin/main",
		);
		expect(gatherDiff).not.toHaveBeenCalled();
		expect(runAttempt).toHaveBeenCalledWith(
			expect.objectContaining({
				baseRef: "origin/main",
				diff: undefined,
				files: ["src/a.ts"],
				headSha: HEAD_SHA,
			}),
			expect.objectContaining({ cwd: FIXTURE_CWD }),
		);
	});

	it("re-runs review when isReReview is true even with existing PASS", async () => {
		const pi = createMockPi();
		const reviewer = createMockReviewerExecution(makePassReport());
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			reviewerExecution: reviewer,
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: HEAD_SHA,
			passedAt: Date.now(),
			reportStatus: "PASS",
		});

		const result = await dispatch.dispatch({ ...input, isReReview: true });

		expect(reviewer.runAttempt).toHaveBeenCalled();
		expect(result.stamped).toBe(true);
	});
});

describe("C5 incremental review (lastPassSha..HEAD scoping)", () => {
	const OLD_PASS_SHA = "0ldpass5ha0000";

	function createIncrementalDeps(report: ReviewReport) {
		const listChangedFiles = vi.fn().mockResolvedValue(["src/a.ts"]);
		const countDiffLines = vi.fn(async () => 42);
		const gatherDiff = vi.fn(async () => ({
			text: "mock diff",
			truncated: false,
			omittedLines: 0,
		}));
		const log = vi.fn();
		const deps: Partial<PrReviewDispatchDeps> = {
			...createTestDeps(report),
			listChangedFiles,
			countDiffLines,
			gatherDiff,
			log,
			verifyRef: () => true,
			verifyAncestry: () => true,
			// Isolate C5 incremental scoping from the C2 structured-hunks default so
			// this suite asserts incremental behaviour regardless of the C2 toggle.
			reviewConfig: {
				...PR_REVIEW_CONFIG,
				incrementalReview: true,
				useStructuredHunks: false,
			},
		};
		return { deps, listChangedFiles, countDiffLines, gatherDiff, log };
	}

	it("scopes the review to lastPassSha..HEAD when incremental review is enabled", async () => {
		const pi = createMockPi();
		const reviewer = createMockReviewerExecution(makePassReport());
		const { deps, listChangedFiles, countDiffLines, gatherDiff, log } =
			createIncrementalDeps(makePassReport());
		const dispatch = createPrReviewDispatch({
			...deps,
			reviewerExecution: reviewer,
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: OLD_PASS_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(true);
		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, OLD_PASS_SHA);
		expect(countDiffLines).toHaveBeenCalledWith(
			["src/a.ts"],
			FIXTURE_CWD,
			OLD_PASS_SHA,
		);
		expect(gatherDiff).toHaveBeenCalledWith(
			["src/a.ts"],
			FIXTURE_CWD,
			PR_REVIEW_CONFIG.maxDiffLines,
			OLD_PASS_SHA,
			expect.objectContaining({ respectGitignore: true }),
			false,
		);
		expect(reviewer.runAttempt).toHaveBeenCalledWith(
			expect.objectContaining({ baseRef: OLD_PASS_SHA }),
			input.ctx,
		);
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining("incremental review: scoping review"),
		);
		// The fresh PASS for HEAD becomes the new last-PASS sha.
		expect(input.state.tokens.lastPassSha()).toBe(HEAD_SHA);
	});

	it("ignores the last-PASS sha when incremental review is disabled", async () => {
		const pi = createMockPi();
		const listChangedFiles = vi.fn().mockResolvedValue(["src/a.ts"]);
		const dispatch = createPrReviewDispatch({
			...createTestDeps(makePassReport()),
			listChangedFiles,
			reviewConfig: { ...PR_REVIEW_CONFIG, incrementalReview: false },
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: OLD_PASS_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		await dispatch.dispatch(input);

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, BASE_REF);
	});

	it("prefers an explicit base ref over incremental scoping", async () => {
		const pi = createMockPi();
		const { deps, listChangedFiles } = createIncrementalDeps(makePassReport());
		const dispatch = createPrReviewDispatch(deps);
		const input = createInput(pi, { baseRef: "feature/base" });
		input.state.tokens.stampPass({
			sha: OLD_PASS_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		await dispatch.dispatch(input);

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, "feature/base");
	});

	it("falls back to the default base when the last-PASS sha IS the current HEAD (re-review)", async () => {
		const pi = createMockPi();
		const { deps, listChangedFiles } = createIncrementalDeps(makePassReport());
		const dispatch = createPrReviewDispatch(deps);
		const input = createInput(pi, { isReReview: true });
		input.state.tokens.stampPass({
			sha: HEAD_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(true);
		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, BASE_REF);
	});

	it("falls back to the default base when the last-PASS sha no longer resolves", async () => {
		const pi = createMockPi();
		const { deps, listChangedFiles, log } = createIncrementalDeps(
			makePassReport(),
		);
		const dispatch = createPrReviewDispatch({
			...deps,
			verifyRef: () => false,
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: OLD_PASS_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		await dispatch.dispatch(input);

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, BASE_REF);
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining("no longer resolves"),
		);
	});

	it("falls back to the default base when the last-PASS sha is not an ancestor of HEAD", async () => {
		const pi = createMockPi();
		const { deps, listChangedFiles, log } = createIncrementalDeps(
			makePassReport(),
		);
		const dispatch = createPrReviewDispatch({
			...deps,
			verifyAncestry: () => false,
		});
		const input = createInput(pi);
		input.state.tokens.stampPass({
			sha: OLD_PASS_SHA,
			passedAt: 1000,
			reportStatus: "PASS",
		});

		await dispatch.dispatch(input);

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, BASE_REF);
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining("not an ancestor of HEAD"),
		);
	});

	it("uses the default base for the first review (no PASS token yet)", async () => {
		const pi = createMockPi();
		const { deps, listChangedFiles } = createIncrementalDeps(makePassReport());
		const dispatch = createPrReviewDispatch(deps);

		await dispatch.dispatch(createInput(pi));

		expect(listChangedFiles).toHaveBeenCalledWith(FIXTURE_CWD, BASE_REF);
	});
});

describe("resolveHeadSha", () => {
	it("returns empty string outside a git repo", () => {
		const sha = resolveHeadSha(`/tmp/not-a-repo-${Date.now()}`);
		expect(sha).toBe("");
	});
});

describe("C6 opt-in below-threshold auto-PASS (dispatch wiring)", () => {
	function makeNitOnlyIssuesReport(): ReviewReport {
		return {
			status: "ISSUES",
			confidence: "MEDIUM",
			findings: [
				{
					severity: "NIT",
					domain: "quality",
					title: "naming",
					file: "src/x.ts",
					rule: "naming",
					issue: "x",
					evidence: "x",
					suggestion: "x",
				},
			],
			verified: [],
			unverifiable: [],
			testExecution: {
				status: "PASS",
				summary: "container-safe validation passed",
			},
			summary: "nits only",
		};
	}

	it("auto-stamps and does NOT block a NIT-only ISSUES report when autoPassOnNitOnly is ON", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(
			createTestDeps(makeNitOnlyIssuesReport()),
		);
		const input = createInput(pi, {
			state: createPrGateState({ autoPassOnNitOnly: true }),
		});

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(true);
		expect(result.blocked).toBe(false);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(true);
	});

	it("blocks a NIT-only ISSUES report when autoPassOnNitOnly is OFF (default)", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(
			createTestDeps(makeNitOnlyIssuesReport()),
		);
		const input = createInput(pi);

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(true);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
	});

	it("does NOT auto-pass a WARNING ISSUES report even when autoPassOnNitOnly is ON", async () => {
		const pi = createMockPi();
		const dispatch = createPrReviewDispatch(createTestDeps(makeIssuesReport()));
		const input = createInput(pi, {
			state: createPrGateState({ autoPassOnNitOnly: true }),
		});

		const result = await dispatch.dispatch(input);

		expect(result.stamped).toBe(false);
		expect(result.blocked).toBe(true);
		expect(input.state.tokens.hasPass(HEAD_SHA)).toBe(false);
	});
});
