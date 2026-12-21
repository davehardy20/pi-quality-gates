import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createPrGateState, type PrGateState } from "../src/pr-gate/index.js";
import type {
	PrReviewDispatchInput,
	PrReviewDispatchResult,
} from "../src/pr-gate/pr-review-dispatch.js";
import {
	createReviewCoordinator,
	type ReviewKickoffResult,
} from "../src/pr-gate/review-coordinator.js";
import { buildReviewOutcome } from "../src/pr-gate/review-outcome.js";
import { PENDING_REVIEW_CLEANUP } from "../src/pr-gate/validation-runtime.js";

interface SentMessage {
	customType?: string;
	content?: string;
	details?: Record<string, unknown>;
	display?: boolean;
}

interface FakePi {
	sendMessage: ReturnType<typeof vi.fn>;
	sendUserMessage: ReturnType<typeof vi.fn>;
}

function createPi(): FakePi {
	return {
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
	};
}

function createContext(opts?: {
	hasUI?: boolean;
	branch?: unknown[];
}): ExtensionContext {
	return {
		cwd: "/repo",
		hasUI: Boolean(opts?.hasUI),
		ui: { setStatus: vi.fn() },
		sessionManager: { getBranch: () => opts?.branch ?? [] },
	} as unknown as ExtensionContext;
}

function createCoordinator(opts?: {
	state?: PrGateState;
	headSha?: string;
	dispatch?: (input: PrReviewDispatchInput) => Promise<PrReviewDispatchResult>;
	pi?: FakePi;
}) {
	const state = opts?.state ?? createPrGateState();
	const dispatch =
		opts?.dispatch ??
		vi.fn(
			async () =>
				({
					report: null,
					stamped: true,
					escalated: false,
					blocked: false,
					message: "done",
				}) as PrReviewDispatchResult,
		);
	const pi = opts?.pi ?? createPi();
	const coordinator = createReviewCoordinator({
		pi: pi as never,
		resolveHeadSha: () => opts?.headSha ?? "abc123",
		dispatch: { dispatch },
	});
	return { coordinator, state, dispatch, pi };
}

describe("createReviewCoordinator (shared by /pr-review and pr_review)", () => {
	it.each(["command", "tool"] as const)(
		"snapshots explicit intent and baseRef before HEAD on %s",
		(origin) => {
			const dispatch = vi.fn(async () => ({
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: "fixture",
			}));
			const state = createPrGateState();
			const branch = [
				{
					type: "message",
					message: { role: "user", content: "Original request" },
				},
			];
			const coordinator = createReviewCoordinator({
				pi: createPi() as never,
				resolveHeadSha: () => {
					branch[0].message.content = "Changed during HEAD lookup";
					return "a".repeat(40);
				},
				dispatch: { dispatch },
			});
			coordinator.startReview({
				ctx: createContext({ branch }),
				state,
				origin,
				baseRef: "origin/main",
			});
			expect(dispatch).toHaveBeenCalledWith(
				expect.objectContaining({
					baseRef: "origin/main",
					reviewBrief: expect.objectContaining({
						json: expect.stringContaining("Original request"),
					}),
				}),
			);
			expect(JSON.stringify(dispatch.mock.calls)).not.toContain(
				"Changed during HEAD lookup",
			);
		},
	);
	it.each([
		null,
		{ version: 2, task: "x" },
		{ version: 1, task: "x", config: {} },
		{ version: 1, task: "é".repeat(4097) },
	])("rejects invalid brief before HEAD or dispatch %j", (brief) => {
		const resolveHeadSha = vi.fn();
		const dispatch = vi.fn();
		const coordinator = createReviewCoordinator({
			pi: createPi() as never,
			resolveHeadSha,
			dispatch: { dispatch },
		});
		const result = coordinator.startReview({
			ctx: createContext(),
			state: createPrGateState(),
			origin: "tool",
			brief,
		});
		expect(result.status).toBe("blocked");
		expect(result.message).toContain("INVALID_BRIEF");
		expect(resolveHeadSha).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});

	it.each(["command", "tool"] as const)(
		"revokes PASS on an explicit %s re-review even when lint blocks kickoff",
		(origin) => {
			const { coordinator, state, dispatch } = createCoordinator();
			state.tokens.stampPass({
				sha: "abc123",
				passedAt: 1,
				reportStatus: "PASS",
			});
			const result = coordinator.startReview({
				ctx: createContext({
					branch: [
						{
							type: "custom_message",
							customType: "post-turn-linter-status",
							details: { status: "findings" },
						},
					],
				}),
				state,
				origin,
				baseRef: "master",
			});
			expect(result.status).toBe("blocked");
			expect(state.tokens.hasPass("abc123")).toBe(false);
			expect(dispatch).not.toHaveBeenCalled();
		},
	);

	it("returns 'disabled' and never starts when the gate is disabled", () => {
		const state = createPrGateState({ enabled: false });
		const { coordinator, dispatch } = createCoordinator({ state });
		const result = coordinator.startReview({
			ctx: createContext(),
			state,
			origin: "command",
		});
		expect(result.status).toBe("disabled");
		expect(result.started).toBe(false);
		expect(result.startedAt).toBeUndefined();
		expect(result.gateEnabled).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("returns 'blocked' and never starts when HEAD is unknown", () => {
		const { coordinator, dispatch } = createCoordinator({ headSha: "" });
		const result = coordinator.startReview({
			ctx: createContext(),
			state: createPrGateState(),
			origin: "tool",
		});
		expect(result.status).toBe("blocked");
		expect(result.started).toBe(false);
		expect(result.headSha).toBe("");
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("returns 'blocked' when the linter is not clean, before HEAD is required", () => {
		const { coordinator, dispatch } = createCoordinator({ headSha: "" });
		const branch = [
			{
				type: "custom_message",
				customType: "post-turn-linter-status",
				details: { status: "findings" },
			},
		];
		const result = coordinator.startReview({
			ctx: createContext({ branch }),
			state: createPrGateState(),
			origin: "command",
		});
		expect(result.status).toBe("blocked");
		expect(result.message).toContain("linter is not clean");
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("returns 'already-passed' when HEAD already has a PASS token and no baseRef", () => {
		const state = createPrGateState();
		state.tokens.stampPass({
			sha: "abc123",
			passedAt: Date.now(),
			reportStatus: "PASS",
			summary: "ok",
		});
		const { coordinator, dispatch } = createCoordinator({ state });
		const result = coordinator.startReview({
			ctx: createContext(),
			state,
			origin: "tool",
		});
		expect(result.status).toBe("already-passed");
		expect(result.started).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("starts a review and reports 'started' when eligible", () => {
		const { coordinator, dispatch, pi } = createCoordinator();
		const result = coordinator.startReview({
			ctx: createContext(),
			state: createPrGateState(),
			origin: "command",
		});
		expect(result.status).toBe("started");
		expect(result.started).toBe(true);
		expect(result.headSha).toBe("abc123");
		expect(typeof result.startedAt).toBe("number");
		expect(result.startedAt ?? 0).toBeLessThanOrEqual(Date.now());
		expect(dispatch).toHaveBeenCalledTimes(1);
		const sent = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.find(
			(c: unknown[]) =>
				(c[0] as SentMessage)?.customType === "pr-review-status",
		);
		expect((sent?.[0] as SentMessage | undefined)?.content ?? "").toContain(
			"PR review started",
		);
		expect((sent?.[0] as SentMessage | undefined)?.content ?? "").toMatch(
			/Start time: \d{2}:\d{2}\./,
		);
		expect(result.message).toMatch(/Start time: \d{2}:\d{2}\./);
	});

	it("treats an explicit baseRef as an intentional re-review even when already-passed", () => {
		const state = createPrGateState();
		state.tokens.stampPass({
			sha: "abc123",
			passedAt: Date.now(),
			reportStatus: "PASS",
			summary: "ok",
		});
		const { coordinator, dispatch } = createCoordinator({ state });
		const result = coordinator.startReview({
			ctx: createContext(),
			state,
			baseRef: "origin/main",
			origin: "tool",
		});
		expect(result.status).toBe("started");
		expect(result.baseRef).toBe("origin/main");
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				baseRef: "origin/main",
				isReReview: true,
			}),
		);
	});

	it("returns 'in-progress' on a second concurrent kickoff and does not start a second dispatch", async () => {
		let resolveDispatch: (value: PrReviewDispatchResult) => void = () => {};
		const dispatch = vi.fn(
			() =>
				new Promise<PrReviewDispatchResult>((resolve) => {
					resolveDispatch = resolve;
				}),
		);
		const { coordinator, state } = createCoordinator({ dispatch });
		const ctx = createContext();
		const first = coordinator.startReview({
			ctx,
			state,
			origin: "command",
		});
		expect(first.status).toBe("started");
		expect(coordinator.isInProgress()).toBe(true);

		const second = coordinator.startReview({
			ctx,
			state,
			origin: "tool",
		});
		expect(second.status).toBe("in-progress");
		expect(second.started).toBe(false);
		expect(dispatch).toHaveBeenCalledTimes(1);

		resolveDispatch({
			report: null,
			stamped: true,
			escalated: false,
			blocked: false,
			message: "ok",
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(coordinator.isInProgress()).toBe(false);
	});

	it("emits pr-review-pass and stamps nothing extra on a PASS dispatch result", async () => {
		const state = createPrGateState();
		const dispatch = vi.fn(
			async () =>
				({
					report: {
						status: "PASS",
						confidence: "HIGH",
						findings: [],
						verified: [],
						unverifiable: [],
						summary: "",
					},
					stamped: true,
					escalated: false,
					blocked: false,
					message: "PASS",
				}) as PrReviewDispatchResult,
		);
		const { coordinator, pi } = createCoordinator({ dispatch, state });
		coordinator.startReview({
			ctx: createContext(),
			state,
			origin: "tool",
		});
		await new Promise((r) => setTimeout(r, 0));
		const calls = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map(
			(c: unknown[]) => c[0] as SentMessage,
		);
		expect(calls.some((m) => m.customType === "pr-review-pass")).toBe(true);
	});

	it("emits pr-review-escalation on a CRITICAL escalation result", async () => {
		const state = createPrGateState();
		const dispatch = vi.fn(
			async () =>
				({
					report: null,
					stamped: false,
					escalated: true,
					blocked: true,
					message: "escalated",
				}) as PrReviewDispatchResult,
		);
		const { coordinator, pi } = createCoordinator({ dispatch, state });
		coordinator.startReview({
			ctx: createContext(),
			state,
			origin: "command",
		});
		await new Promise((r) => setTimeout(r, 0));
		const calls = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map(
			(c: unknown[]) => c[0] as SentMessage,
		);
		expect(calls.some((m) => m.customType === "pr-review-escalation")).toBe(
			true,
		);
	});

	for (const outcome of ["pass", "findings", "escalation", "error"] as const) {
		it(`wakes the agent after releasing review state: ${outcome}`, async () => {
			const dispatch = vi.fn(async (): Promise<PrReviewDispatchResult> => {
				if (outcome === "error") throw new Error("fixture dispatch failure");
				return {
					report: null,
					stamped: outcome === "pass",
					escalated: outcome === "escalation",
					blocked: outcome !== "pass",
					message:
						outcome === "findings" ? "NIT: assess this finding" : outcome,
				};
			});
			const { coordinator, state, pi } = createCoordinator({ dispatch });
			const runningAtCompletion: boolean[] = [];
			pi.sendMessage.mockImplementation((_message, options) => {
				if (options?.triggerTurn)
					runningAtCompletion.push(coordinator.isInProgress());
			});
			const kickoff = coordinator.startReview({
				ctx: createContext(),
				state,
				origin: "tool",
			});
			expect(kickoff.status).toBe("started");
			expect(pi.sendMessage.mock.calls[0][1]?.triggerTurn).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const terminal = pi.sendMessage.mock.calls.filter(
				(call) => call[1]?.triggerTurn,
			);
			expect(terminal).toHaveLength(1);
			expect(terminal[0][1]).toEqual({
				triggerTurn: true,
				deliverAs: "followUp",
			});
			expect(terminal[0][0].customType).toBe(
				outcome === "pass"
					? "pr-review-pass"
					: outcome === "escalation"
						? "pr-review-escalation"
						: "pr-review-status",
			);
			expect(runningAtCompletion).toEqual([false]);
			expect(state.tokens.size).toBe(0);
			expect(pi.sendUserMessage).not.toHaveBeenCalled();
		});
	}

	it("does not release a new review started from the completion handler", async () => {
		const completed: PrReviewDispatchResult = {
			report: null,
			stamped: true,
			escalated: false,
			blocked: false,
			message: "PASS",
		};
		let resolveSecond: (value: PrReviewDispatchResult) => void = () => {};
		const dispatch = vi
			.fn()
			.mockResolvedValueOnce(completed)
			.mockImplementationOnce(
				() =>
					new Promise<PrReviewDispatchResult>((resolve) => {
						resolveSecond = resolve;
					}),
			);
		const { coordinator, state, pi } = createCoordinator({ dispatch });
		let nextKickoff: ReviewKickoffResult | undefined;
		pi.sendMessage.mockImplementation((message, options) => {
			if (message.customType === "pr-review-pass" && options?.triggerTurn) {
				nextKickoff = coordinator.startReview({
					ctx: createContext(),
					state,
					origin: "tool",
				});
			}
		});
		coordinator.startReview({ ctx: createContext(), state, origin: "tool" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(nextKickoff?.status).toBe("started");
		expect(dispatch).toHaveBeenCalledTimes(2);
		expect(coordinator.isInProgress()).toBe(true);
		coordinator.dispose();
		resolveSecond(completed);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			pi.sendMessage.mock.calls.filter((call) => call[1]?.triggerTurn),
		).toHaveLength(1);
	});

	for (const outcome of ["resolve", "reject"] as const) {
		it(`never wakes a disposed session after late ${outcome}`, async () => {
			let resolveDispatch: (value: PrReviewDispatchResult) => void = () => {};
			let rejectDispatch: (error: Error) => void = () => {};
			const dispatch = vi.fn(
				() =>
					new Promise<PrReviewDispatchResult>((resolve, reject) => {
						resolveDispatch = resolve;
						rejectDispatch = reject;
					}),
			);
			const { coordinator, state, pi } = createCoordinator({ dispatch });
			coordinator.startReview({ ctx: createContext(), state, origin: "tool" });
			coordinator.dispose();
			if (outcome === "resolve") {
				resolveDispatch({
					report: null,
					stamped: true,
					escalated: false,
					blocked: false,
					message: "late PASS",
				});
			} else {
				rejectDispatch(new Error("late fixture failure"));
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(pi.sendMessage).toHaveBeenCalledTimes(1);
			expect(pi.sendMessage.mock.calls[0][1]?.triggerTurn).toBe(false);
			expect(
				coordinator.startReview({
					ctx: createContext(),
					state,
					origin: "tool",
				}).status,
			).toBe("blocked");
			expect(dispatch).toHaveBeenCalledTimes(1);
		});
	}

	it("returns a compact result with no bulky report content", () => {
		const { coordinator } = createCoordinator();
		const result: ReviewKickoffResult = coordinator.startReview({
			ctx: createContext(),
			state: createPrGateState(),
			origin: "tool",
		});
		const keys = Object.keys(result);
		expect(keys).toEqual(
			expect.arrayContaining([
				"status",
				"headSha",
				"message",
				"started",
				"startedAt",
				"gateEnabled",
				"tokenCount",
			]),
		);
		// No report/findings/diff fields on the kickoff contract.
		expect(keys).not.toContain("report");
		expect(keys).not.toContain("findings");
		expect(keys).not.toContain("diff");
	});

	it("aborts the in-flight dispatch signal on dispose", async () => {
		let resolveDispatch: (value: PrReviewDispatchResult) => void = () => {};
		const dispatch = vi.fn(
			(_input: PrReviewDispatchInput) =>
				new Promise<PrReviewDispatchResult>((resolve) => {
					resolveDispatch = resolve;
				}),
		);
		const { coordinator, state } = createCoordinator({ dispatch });
		coordinator.startReview({
			ctx: createContext(),
			state,
			origin: "command",
		});
		expect(dispatch).toHaveBeenCalledTimes(1);
		const input = dispatch.mock.calls[0][0];
		expect(input.signal).toBeInstanceOf(AbortSignal);
		expect(input.signal?.aborted).toBe(false);

		coordinator.dispose();
		expect(input.signal?.aborted).toBe(true);

		resolveDispatch({
			report: null,
			stamped: false,
			escalated: false,
			blocked: true,
			message: "aborted",
		});
		await new Promise((r) => setTimeout(r, 0));
	});
});

describe("retained cleanup failure diagnostics", () => {
	it.each(["command", "tool"] as const)(
		"clears the previous outcome only when a new %s run is admitted",
		(origin) => {
			const state = createPrGateState();
			const previous = buildReviewOutcome({
				publishEligible: false,
				reason: "REVIEW_REFUSED",
			});
			state.lastReviewOutcome = previous;
			const f = createCoordinator({
				state,
				dispatch: async () => new Promise(() => {}),
			});
			state.config.enabled = false;
			expect(
				f.coordinator.startReview({ ctx: createContext(), state, origin })
					.status,
			).toBe("disabled");
			expect(state.lastReviewOutcome).toBe(previous);
			state.config.enabled = true;
			expect(
				f.coordinator.startReview({
					ctx: createContext(),
					state,
					origin,
					brief: { version: 2 },
				}).status,
			).toBe("blocked");
			expect(state.lastReviewOutcome).toMatchObject({
				decisionSource: "PRE_DISPATCH_REFUSAL",
			});
			state.lastReviewOutcome = previous;
			expect(
				f.coordinator.startReview({ ctx: createContext(), state, origin })
					.status,
			).toBe("started");
			expect(state.lastReviewOutcome).toBeUndefined();
			state.lastReviewOutcome = previous;
			expect(
				f.coordinator.startReview({ ctx: createContext(), state, origin })
					.status,
			).toBe("in-progress");
			expect(state.lastReviewOutcome).toBe(previous);
			void f.coordinator.dispose();
		},
	);

	it.each(["complete", "cancel", "shutdown"] as const)(
		"keeps cleanup settlement truthful after %s",
		async (mode) => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const outcome = buildReviewOutcome({
				publishEligible: false,
				reason: "ASSESSMENT_UNAVAILABLE",
			});
			const f = createCoordinator({
				dispatch: async () => ({
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message:
						"Reviewer cleanup pending: termination is unconfirmed; checkout and review slot retained. No PASS.",
					outcome,
					[PENDING_REVIEW_CLEANUP]: held,
				}),
			});
			f.coordinator.startReview({
				ctx: createContext(),
				state: f.state,
				origin: "tool",
			});
			await vi.waitFor(() =>
				expect(f.coordinator.getStatus().active?.phase).toBe("cleanup-pending"),
			);
			expect(
				f.pi.sendMessage.mock.calls.some(
					([message]) => message.details?.stamped !== undefined,
				),
			).toBe(false);
			const shutdown =
				mode === "shutdown" ? f.coordinator.dispose() : undefined;
			if (mode === "cancel") f.coordinator.cancelReview();
			release();
			await shutdown;
			await vi.waitFor(() => expect(f.coordinator.isInProgress()).toBe(false));
			const terminal = f.pi.sendMessage.mock.calls.find(
				([message]) => message.details?.stamped !== undefined,
			)?.[0];
			if (mode === "shutdown") {
				expect(terminal).toBeUndefined();
				return;
			}
			if (mode === "cancel") {
				expect(terminal.customType).toBe("pr-review-cancelled");
				expect(terminal.content).toContain("cancelled after cleanup");
				expect(terminal.details.outcome.publishEligible).toBe(false);
				return;
			}
			expect(terminal.content).toContain("cleanup completed");
			expect(terminal.content).not.toMatch(/pending|unconfirmed|retained/);
			expect(terminal.customType).toBe("pr-review-status");
			expect(terminal.details).toMatchObject({
				stamped: false,
				blocked: true,
				outcome,
			});
			expect(f.state.lastReviewOutcome).toBe(outcome);
			expect(f.state.tokens.size).toBe(0);
		},
	);

	it("shows a fixed passive diagnostic without leaking rejection data or releasing the slot", async () => {
		let reject!: (error: Error) => void;
		const held = new Promise<void>((_resolve, fail) => {
			reject = fail;
		});
		const f = createCoordinator({
			dispatch: async () => ({
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: "held",
				[PENDING_REVIEW_CLEANUP]: held,
			}),
		});
		const ctx = createContext({ hasUI: true });
		expect(
			f.coordinator.startReview({ ctx, state: f.state, origin: "tool" }).status,
		).toBe("started");
		await vi.waitFor(() =>
			expect(f.coordinator.getStatus().active?.phase).toBe("cleanup-pending"),
		);
		reject(Error("PRIVATE_ADAPTER_DIAGNOSTIC_do_not_expose"));
		await vi.waitFor(() =>
			expect(f.coordinator.getStatus().active?.lastActivity).toBe(
				"cleanup failed; owned resources retained",
			),
		);
		expect(f.coordinator.isInProgress()).toBe(true);
		expect(f.state.tokens.size).toBe(0);
		expect(
			f.coordinator.startReview({ ctx, state: f.state, origin: "command" })
				.status,
		).toBe("in-progress");
		expect(
			JSON.stringify(f.coordinator.getStatus()) +
				JSON.stringify(f.pi.sendMessage.mock.calls),
		).not.toContain("PRIVATE_ADAPTER_DIAGNOSTIC");
		expect(ctx.ui.setStatus).toHaveBeenCalledWith(
			"pr-review",
			"PR review: cleanup failed; resources retained",
		);
		f.coordinator.dispose();
	});
});
