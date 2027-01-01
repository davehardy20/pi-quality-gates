import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createOrchestratorReviewerExecution,
	type OrchestratorReviewDeadlineAdapter,
} from "../src/pr-gate/orchestrator-reviewer-execution.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import {
	createValidationManifest,
	type ValidationManifest,
} from "../src/pr-gate/required-validation.js";
import { CLOSED_REVIEWER_SAFE_TOOLS } from "../src/pr-gate/reviewer-closed-session.js";
import {
	PENDING_REVIEW_CLEANUP,
	VALIDATION_EVIDENCE,
} from "../src/pr-gate/validation-runtime.js";
import { createReviewDeadline } from "../src/shared/review-deadline.js";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const lifecycle = {
	terminationConfirmed: true,
	exitCode: 0,
	exitSignal: null,
	aborted: false,
	timedOut: false,
	outputOverflowed: false,
	remainingMs: 1000,
};
const report =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** inert adapter contract\n### Summary\nReviewed.";
function fixture() {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "qg-orchestrator-proof-")),
	);
	roots.push(root);
	writeFileSync(join(root, "tsconfig.json"), "{}");
	const manifest = createValidationManifest(
		{
			runId: "00000000-0000-4000-8000-000000000001",
			headSha: "a".repeat(40),
			checkoutRoot: root,
		},
		[
			{
				tool: "run_typecheck",
				params: { cwd: root, project: "tsconfig.json", timeoutMs: 1000 },
			},
		],
	);
	const tools = [
		"read",
		"grep",
		"find",
		"ls",
		...CLOSED_REVIEWER_SAFE_TOOLS,
	].map((name) => ({
		name,
		async execute(_id: unknown, params: unknown) {
			const p = params as { cwd: string; timeoutMs: number };
			return {
				details: {
					toolName: name,
					cwd: p.cwd,
					success: true,
					exitCode: 0,
					timedOut: false,
					aborted: false,
					spawnError: false,
					validation: { passed: true },
					requestedTimeoutMs: p.timeoutMs,
					effectiveTimeoutMs: p.timeoutMs,
					elapsedMs: 1,
				},
			};
		},
	}));
	return { root, manifest, tools };
}
function bridgeFixture(
	manifest: ValidationManifest,
	capability = true,
	close = Promise.resolve(),
) {
	let request:
		| Parameters<OrchestratorReviewDeadlineAdapter["register"]>[0]
		| undefined;
	const registration = {
		cancel: vi.fn(),
		forceTerminate: vi.fn(),
		waitForTermination: vi.fn(() => close),
		dispose: vi.fn(),
	};
	const register = vi.fn((value: NonNullable<typeof request>) => {
		request = value;
		return registration;
	});
	const sendUserMessage = vi.fn();
	const bridge = createOrchestratorReviewerExecution(
		{ getActiveTools: () => ["orchestrate"], sendUserMessage },
		{
			deadlineAdapter: {
				protocol: "review-deadline-v1",
				...(capability
					? { validationProtocol: "required-validation-v1" as const }
					: {}),
				register,
			},
		},
	);
	const input = {
		runId: manifest.runId,
		headSha: manifest.headSha,
		cwd: manifest.checkoutRoot,
		task: "Review",
		files: ["source.ts"],
		config: PR_REVIEW_CONFIG,
		requiredValidation: manifest,
		requiredValidationRequests: manifest.calls.map((call) => call.request),
		deadline: createReviewDeadline(100000, () => 0),
	};
	const finish = (isError = false) =>
		bridge.handleToolResult({
			toolName: "orchestrate",
			isError,
			input: {
				agentType: "verifier",
				cwd: manifest.checkoutRoot,
				profile: "pr-review",
				task: request?.requestId,
			},
			content: [{ type: "text", text: report }],
		});
	return {
		bridge,
		input,
		registration,
		register,
		sendUserMessage,
		finish,
		request: () => {
			if (!request) throw Error("no registration");
			return request;
		},
	};
}

describe("owner-injected required-validation-v1 orchestrator capability", () => {
	it("refuses old adapters before registration or follow-up", async () => {
		const f = bridgeFixture(fixture().manifest, false);
		const result = await f.bridge.reviewerExecution.runAttempt(f.input);
		expect(result.report).toBeNull();
		expect(result.stderr).toContain("NOT_RUN");
		expect(f.register).not.toHaveBeenCalled();
		expect(f.sendUserMessage).not.toHaveBeenCalled();
		f.bridge.dispose();
	});
	it("accepts wrapped native completion only after actual close and disposal", async () => {
		const base = fixture();
		let close!: () => void;
		const closed = new Promise<void>((resolve) => {
			close = resolve;
		});
		const f = bridgeFixture(base.manifest, true, closed);
		const pending = f.bridge.reviewerExecution.runAttempt(f.input);
		const request = f.request();
		request.beforeAttempt();
		const attempt = request.beginValidationAttempt?.();
		if (!attempt) throw Error("missing callback");
		const tools = attempt.wrapTools(base.tools);
		await tools
			.find((tool) => tool.name === "run_typecheck")
			?.execute("required", base.manifest.calls[0].request.params);
		attempt.complete({
			kind: "report",
			startupIdentityConfirmed: true,
			terminalAnswerObserved: true,
			lifecycle,
		});
		f.finish();
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(f.registration.dispose).not.toHaveBeenCalled();
		close();
		const result = await pending;
		expect(f.registration.dispose).toHaveBeenCalledOnce();
		expect(result.report?.status).toBe("PASS");
		expect(result[VALIDATION_EVIDENCE]?.validation.status).toBe("PASS");
		f.bridge.dispose();
	});
	for (const completion of [
		"none",
		"missing-call",
		"failed-lifecycle",
		"tool-error",
	] as const)
		it(`blocks prose PASS with ${completion} native proof`, async () => {
			const base = fixture(),
				f = bridgeFixture(base.manifest);
			const pending = f.bridge.reviewerExecution.runAttempt(f.input);
			f.request().beforeAttempt();
			const attempt = f.request().beginValidationAttempt?.();
			if (!attempt) throw Error("missing callback");
			const tools = attempt.wrapTools(base.tools);
			if (completion === "failed-lifecycle" || completion === "tool-error")
				await tools
					.find((tool) => tool.name === "run_typecheck")
					?.execute("required", base.manifest.calls[0].request.params);
			if (completion !== "none")
				attempt.complete({
					kind: "report",
					startupIdentityConfirmed: true,
					terminalAnswerObserved: true,
					lifecycle: {
						...lifecycle,
						exitCode: completion === "failed-lifecycle" ? 1 : 0,
					},
				});
			f.finish(completion === "tool-error");
			expect((await pending).report).toBeNull();
			f.bridge.dispose();
		});
	for (const mode of ["abort", "timeout"] as const)
		it(`retains an eventual cleanup lifetime after unconfirmed ${mode}`, async () => {
			vi.useFakeTimers();
			const base = fixture();
			let close!: () => void;
			const closed = new Promise<void>((resolve) => {
				close = resolve;
			});
			const f = bridgeFixture(base.manifest, true, closed),
				controller = new AbortController();
			const pending = f.bridge.reviewerExecution.runAttempt({
				...f.input,
				signal: controller.signal,
			});
			if (mode === "abort") controller.abort();
			else await vi.advanceTimersByTimeAsync(100000);
			await vi.advanceTimersByTimeAsync(10000);
			const result = await pending;
			expect(result.report).toBeNull();
			expect(result.terminationConfirmed).toBe(false);
			expect(result[PENDING_REVIEW_CLEANUP]).toBeInstanceOf(Promise);
			expect(f.registration.cancel).toHaveBeenCalledOnce();
			expect(f.registration.forceTerminate).toHaveBeenCalledOnce();
			expect(f.registration.dispose).not.toHaveBeenCalled();
			close();
			await result[PENDING_REVIEW_CLEANUP];
			expect(f.registration.dispose).toHaveBeenCalledOnce();
			f.bridge.dispose();
		});
});
