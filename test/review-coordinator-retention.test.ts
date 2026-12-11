import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrGateState } from "../src/pr-gate/index.js";
import { createReviewCoordinator } from "../src/pr-gate/review-coordinator.js";
import { captureTerminalAssessment } from "../src/pr-gate/review-observations.js";
import { buildReviewOutcome } from "../src/pr-gate/review-outcome.js";
import { writeReviewerAssessment } from "../src/pr-gate/reviewer-failure-output.js";
import { RETAINED_ASSESSMENT } from "../src/pr-gate/validation-runtime.js";

const roots: string[] = [];
const head = "a".repeat(40);
const ctx = {
	cwd: "/fixture",
	hasUI: false,
	sessionManager: { getBranch: () => [] },
} as unknown as ExtensionContext;
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
async function sidecar() {
	const base = realpathSync(
		mkdtempSync(join(tmpdir(), "qg-delivery-retention-")),
	);
	roots.push(base);
	const assessment = captureTerminalAssessment(
		"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.",
		{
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
		},
	);
	if (!assessment) throw new Error("Missing fixture assessment");
	return writeReviewerAssessment(assessment, base);
}
const ticks = async () => {
	for (let n = 0; n < 8; n++) await Promise.resolve();
};

describe("assessment retention ownership through terminal delivery", () => {
	it("cancel after dispatch before finish discards assessment before releasing the slot", async () => {
		const retained = await sidecar();
		let release: () => void = () => {};
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const discard = vi.fn(async () => {
			await barrier;
			await retained.discard();
		});
		const state = createPrGateState();
		const sendMessage = vi.fn();
		const coordinator = createReviewCoordinator({
			pi: { sendMessage } as never,
			resolveHeadSha: () => head,
			dispatch: {
				dispatch: async () => {
					queueMicrotask(() => coordinator.cancelReview());
					return {
						report: null,
						stamped: false,
						escalated: false,
						blocked: true,
						message: "assessment",
						outcome: buildReviewOutcome({
							headSha: head,
							expectedCount: 0,
							publishEligible: false,
							sidecarDigest: "b".repeat(64),
						}),
						[RETAINED_ASSESSMENT]: { discard },
					};
				},
			},
		});
		coordinator.startReview({ ctx, state, origin: "tool" });
		await ticks();
		expect(discard).toHaveBeenCalledOnce();
		expect(existsSync(retained.directory)).toBe(true);
		expect(coordinator.isInProgress()).toBe(true);
		expect(
			coordinator.startReview({ ctx, state, origin: "command" }).status,
		).toBe("in-progress");
		release();
		await vi.waitFor(() => expect(coordinator.isInProgress()).toBe(false));
		expect(existsSync(retained.directory)).toBe(false);
		const terminal = sendMessage.mock.calls.at(-1)?.[0];
		expect(terminal.customType).toBe("pr-review-cancelled");
		expect(terminal.details.outcome).toMatchObject({
			publishEligible: false,
			reviewStatus: "CANNOT_REVIEW",
			blockingFindingCount: null,
			validationStatus: "NOT_APPLICABLE",
		});
		expect(terminal.details.outcome.assessmentSidecar).toBeUndefined();
		expect(state.tokens.size).toBe(0);
	});
	it("shutdown requested by kickoff delivery already owns the run completion promise", async () => {
		let release = () => {};
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		let shutdown: Promise<void> | undefined;
		let settled = false;
		const sendMessage = vi.fn(() => {
			if (!shutdown) {
				shutdown = coordinator.dispose();
				void shutdown.then(() => {
					settled = true;
				});
			}
		});
		const coordinator = createReviewCoordinator({
			pi: { sendMessage } as never,
			resolveHeadSha: () => head,
			dispatch: {
				dispatch: async (input) => {
					expect(input.signal?.aborted).toBe(true);
					await barrier;
					return {
						report: null,
						stamped: false,
						escalated: false,
						blocked: true,
						message: "cancelled",
					};
				},
			},
		});
		coordinator.startReview({
			ctx,
			state: createPrGateState(),
			origin: "tool",
		});
		await ticks();
		expect(settled).toBe(false);
		expect(coordinator.isInProgress()).toBe(true);
		expect(coordinator.dispose()).toBe(shutdown);
		release();
		await shutdown;
		expect(coordinator.isInProgress()).toBe(false);
		expect(sendMessage).toHaveBeenCalledOnce();
	});

	it.each(["success", "failure", "cancel-then-shutdown"])(
		"shutdown awaits owned assessment discard (%s)",
		async (mode) => {
			const retained = await sidecar();
			let release = () => {};
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			let shutdown: Promise<void> | undefined;
			let settled = false;
			const discard = vi.fn(async () => {
				await barrier;
				if (mode === "failure")
					throw new Error("PRIVATE_SHUTDOWN_CLEANUP_ERROR");
				await retained.discard();
			});
			const sendMessage = vi.fn();
			const state = createPrGateState();
			const coordinator = createReviewCoordinator({
				pi: { sendMessage } as never,
				resolveHeadSha: () => head,
				dispatch: {
					dispatch: async () => {
						queueMicrotask(() => {
							if (mode === "cancel-then-shutdown") coordinator.cancelReview();
							else {
								shutdown = coordinator.dispose();
								void shutdown.then(() => {
									settled = true;
								});
							}
						});
						return {
							report: null,
							stamped: false,
							escalated: false,
							blocked: true,
							message: "assessment",
							[RETAINED_ASSESSMENT]: { discard },
						};
					},
				},
			});
			coordinator.startReview({ ctx, state, origin: "tool" });
			await ticks();
			if (mode === "cancel-then-shutdown") {
				shutdown = coordinator.dispose();
				void shutdown.then(() => {
					settled = true;
				});
			}
			expect(discard).toHaveBeenCalledOnce();
			expect(coordinator.dispose()).toBe(shutdown);
			expect(coordinator.isInProgress()).toBe(true);
			expect(settled).toBe(false);
			expect(existsSync(retained.directory)).toBe(true);
			release();
			if (mode === "failure") {
				await vi.waitFor(() =>
					expect(coordinator.getStatus().active?.phase).toBe("cleanup-pending"),
				);
				expect(settled).toBe(false);
				expect(coordinator.isInProgress()).toBe(true);
				expect(existsSync(retained.directory)).toBe(true);
				expect(JSON.stringify(coordinator.getStatus())).not.toMatch(
					/PRIVATE_SHUTDOWN|qg-delivery/,
				);
			} else {
				await shutdown;
				expect(coordinator.isInProgress()).toBe(false);
				expect(existsSync(retained.directory)).toBe(false);
			}
			expect(discard).toHaveBeenCalledOnce();
			expect(state.tokens.size).toBe(0);
			expect(
				sendMessage.mock.calls.some(([m]) => m.details?.stamped !== undefined),
			).toBe(false);
		},
	);

	it("shutdown after dispatch suppresses delivery and discards retained assessment", async () => {
		const retained = await sidecar();
		const sendMessage = vi.fn();
		const coordinator = createReviewCoordinator({
			pi: { sendMessage } as never,
			resolveHeadSha: () => head,
			dispatch: {
				dispatch: async () => {
					queueMicrotask(() => coordinator.dispose());
					return {
						report: null,
						stamped: false,
						escalated: false,
						blocked: true,
						message: "assessment",
						[RETAINED_ASSESSMENT]: retained,
					};
				},
			},
		});
		coordinator.startReview({
			ctx,
			state: createPrGateState(),
			origin: "tool",
		});
		await vi.waitFor(() => expect(existsSync(retained.directory)).toBe(false));
		expect(
			sendMessage.mock.calls.some(([m]) => m.details?.stamped !== undefined),
		).toBe(false);
	});
	it("failed assessment discard keeps ownership and exposes only a fixed status", async () => {
		const state = createPrGateState();
		const sendMessage = vi.fn();
		const coordinator = createReviewCoordinator({
			pi: { sendMessage } as never,
			resolveHeadSha: () => head,
			dispatch: {
				dispatch: async () => {
					queueMicrotask(() => coordinator.cancelReview());
					return {
						report: null,
						stamped: false,
						escalated: false,
						blocked: true,
						message: "assessment",
						[RETAINED_ASSESSMENT]: {
							discard: async () => {
								throw new Error("DO_NOT_EXPOSE_SECRET_PATH");
							},
						},
					};
				},
			},
		});
		coordinator.startReview({ ctx, state, origin: "tool" });
		await ticks();
		expect(coordinator.getStatus().active?.phase).toBe("cleanup-pending");
		expect(coordinator.startReview({ ctx, state, origin: "tool" }).status).toBe(
			"in-progress",
		);
		expect(JSON.stringify(sendMessage.mock.calls)).not.toContain(
			"DO_NOT_EXPOSE_SECRET_PATH",
		);
		coordinator.dispose();
	});
});
