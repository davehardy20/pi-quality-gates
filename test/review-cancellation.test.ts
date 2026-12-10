import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createPrGateState } from "../src/pr-gate/index.js";
import type {
	PrReviewDispatchInput,
	PrReviewDispatchResult,
} from "../src/pr-gate/pr-review-dispatch.js";
import { createPrReviewToolDefinition } from "../src/pr-gate/pr-review-tool.js";
import { createReviewCoordinator } from "../src/pr-gate/review-coordinator.js";

const completed: PrReviewDispatchResult = {
	report: null,
	stamped: true,
	escalated: false,
	blocked: false,
	message: "fixture PASS",
};
const flush = async () => {
	await Promise.resolve();
	await Promise.resolve();
};
function fixture() {
	let finish: (value: PrReviewDispatchResult) => void = () => {};
	let fail: (value: Error) => void = () => {};
	const dispatch = vi.fn(
		(_input: PrReviewDispatchInput) =>
			new Promise<PrReviewDispatchResult>((resolve, reject) => {
				finish = resolve;
				fail = reject;
			}),
	);
	const resolveHeadSha = vi.fn(() => "a".repeat(40));
	const pi = { sendMessage: vi.fn() };
	const coordinator = createReviewCoordinator({
		pi: pi as never,
		dispatch: { dispatch },
		resolveHeadSha,
	});
	const state = createPrGateState();
	const ctx = {
		cwd: "/owned-fixture",
		hasUI: false,
		sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionContext;
	const start = () => coordinator.startReview({ ctx, state, origin: "tool" });
	const tool = createPrReviewToolDefinition({ coordinator, state });
	return {
		coordinator,
		state,
		ctx,
		dispatch,
		resolveHeadSha,
		pi,
		start,
		tool,
		finish: (value = completed) => finish(value),
		fail: () => fail(new Error("private error must not leak")),
	};
}

describe("session-owned PR review cancellation and status", () => {
	it("pre-aborted admission performs no HEAD resolution or dispatch", () => {
		const f = fixture();
		const controller = new AbortController();
		controller.abort();
		expect(
			f.coordinator.startReview({
				ctx: f.ctx,
				state: f.state,
				origin: "tool",
				signal: controller.signal,
			}).status,
		).toBe("blocked");
		expect(f.resolveHeadSha).not.toHaveBeenCalled();
		expect(f.dispatch).not.toHaveBeenCalled();
		expect(f.coordinator.getStatus()).toEqual({
			version: 1,
			active: null,
			lastTerminal: null,
		});
	});
	it("retains an immutable captured identity and bounded passive progress", () => {
		const f = fixture();
		const kickoff = f.start();
		const input = f.dispatch.mock.calls[0][0];
		expect(kickoff.runId).toMatch(/^[0-9a-f-]{36}$/);
		expect(input.capturedHeadSha).toBe("a".repeat(40));
		f.resolveHeadSha.mockReturnValue("b".repeat(40));
		input.onProgress?.({ phase: "reviewing", baseRef: "master" });
		const snapshot = f.coordinator.getStatus();
		expect(snapshot.active).toMatchObject({
			version: 1,
			runId: kickoff.runId,
			headSha: "a".repeat(40),
			baseRef: "master",
			phase: "reviewing",
		});
		if (snapshot.active) snapshot.active.headSha = "modified";
		expect(f.coordinator.getStatus().active?.headSha).toBe("a".repeat(40));
		expect(f.pi.sendMessage).toHaveBeenCalledOnce();
		expect(f.pi.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: false });
		f.coordinator.dispose();
		f.finish();
	});
	for (const phase of ["preparing", "reviewing"] as const) {
		for (const rejects of [false, true]) {
			it(`holds the slot through ${phase} dispatch cleanup (${rejects ? "reject" : "resolve"}), rejects late PASS and never wakes a model`, async () => {
				const f = fixture();
				const kickoff = f.start();
				const input = f.dispatch.mock.calls[0][0];
				if (phase === "reviewing") input.onProgress?.({ phase: "reviewing" });
				f.state.tokens.stampPass({
					sha: "a".repeat(40),
					reportStatus: "PASS",
					passedAt: 1,
				});
				expect(f.coordinator.cancelReview("different").status).toBe(
					"mismatched-run",
				);
				expect(input.signal?.aborted).toBe(false);
				expect(f.coordinator.cancelReview(kickoff.runId).status).toBe(
					"cancelling",
				);
				expect(input.signal?.aborted).toBe(true);
				expect(f.state.tokens.size).toBe(0);
				expect(f.coordinator.cancelReview(kickoff.runId).status).toBe(
					"cancelling",
				);
				expect(f.start().status).toBe("in-progress");
				expect(f.coordinator.getStatus().active?.phase).toBe("cancelling");
				if (rejects) f.fail();
				else f.finish();
				await flush();
				expect(f.coordinator.isInProgress()).toBe(false);
				expect(f.coordinator.getStatus().lastTerminal?.phase).toBe("cancelled");
				expect(f.coordinator.cancelReview(kickoff.runId).status).toBe(
					"cancelled",
				);
				const terminal = f.pi.sendMessage.mock.calls.filter(
					(call) => call[0].customType === "pr-review-cancelled",
				);
				expect(terminal).toHaveLength(1);
				expect(terminal[0][1]).toEqual({ triggerTurn: false });
				expect(terminal[0][0].details.stamped).toBe(false);
				expect(
					f.pi.sendMessage.mock.calls.some((call) => call[1]?.triggerTurn),
				).toBe(false);
			});
		}
	}
	it("an explicit re-review revokes another HEAD token even while a different run owns the slot", async () => {
		const f = fixture();
		const active = f.start();
		const other = "b".repeat(40);
		f.resolveHeadSha.mockReturnValue(other);
		f.state.tokens.stampPass({ sha: other, reportStatus: "PASS", passedAt: 1 });
		const requested = f.coordinator.startReview({
			ctx: f.ctx,
			state: f.state,
			origin: "command",
			baseRef: "master",
		});
		expect(requested.status).toBe("in-progress");
		expect(f.dispatch).toHaveBeenCalledOnce();
		expect(f.state.tokens.hasPass(other)).toBe(false);
		expect(f.coordinator.getStatus().active?.runId).toBe(active.runId);
		f.coordinator.dispose();
		f.finish();
		await flush();
	});
	it("old cancellation/completion/progress cannot overwrite a restarted run", async () => {
		const f = fixture();
		const first = f.start();
		const oldInput = f.dispatch.mock.calls[0][0];
		f.coordinator.cancelReview(first.runId);
		f.finish();
		await flush();
		const second = f.start();
		expect(second.runId).not.toBe(first.runId);
		expect(f.coordinator.getStatus().lastTerminal).toBeNull();
		oldInput.onProgress?.({ phase: "reviewing", baseRef: "old" });
		expect(f.coordinator.cancelReview(first.runId).status).toBe(
			"mismatched-run",
		);
		expect(f.coordinator.getStatus().active?.runId).toBe(second.runId);
		expect(f.coordinator.getStatus().active?.baseRef).toBeNull();
		f.coordinator.dispose();
		f.finish();
		await flush();
		expect(f.coordinator.getStatus()).toEqual({
			version: 1,
			active: null,
			lastTerminal: null,
		});
	});
	it("terminal delivery failure retains state and releases exactly once", async () => {
		const f = fixture();
		f.start();
		f.pi.sendMessage.mockImplementation(() => {
			throw Error("delivery failed");
		});
		f.coordinator.cancelReview();
		f.finish();
		await flush();
		expect(f.coordinator.getStatus().lastTerminal?.phase).toBe("cancelled");
		expect(f.coordinator.isInProgress()).toBe(false);
		expect(f.pi.sendMessage).toHaveBeenCalledTimes(2);
	});
	it("tool start/cancel shares the run identity and honours pre-aborted calls", async () => {
		const f = fixture();
		const controller = new AbortController();
		controller.abort();
		expect(
			(await f.tool.execute("aborted", {}, controller.signal, undefined, f.ctx))
				.details.status,
		).toBe("blocked");
		expect(f.resolveHeadSha).not.toHaveBeenCalled();
		const kickoff = await f.tool.execute(
			"start",
			{},
			undefined,
			undefined,
			f.ctx,
		);
		expect(kickoff.details.status).toBe("started");
		const cancel = await f.tool.execute(
			"cancel",
			{ operation: "cancel", runId: kickoff.details.runId },
			undefined,
			undefined,
			f.ctx,
		);
		expect(cancel.details.status).toBe("cancelling");
		expect(cancel.details.runId).toBe(kickoff.details.runId);
		f.finish();
		await flush();
	});
	it("invalid mixed operations have no admission or cancellation side effect", async () => {
		const f = fixture();
		for (const params of [
			{ operation: "cancel", baseRef: "master" },
			{ runId: "wrong" },
			{ operation: "cancel", runId: "x".repeat(129) },
		]) {
			expect(
				(
					await f.tool.execute(
						"invalid",
						params as never,
						undefined,
						undefined,
						f.ctx,
					)
				).details.status,
			).toBe("blocked");
		}
		expect(f.resolveHeadSha).not.toHaveBeenCalled();
		expect(f.dispatch).not.toHaveBeenCalled();
	});
});
