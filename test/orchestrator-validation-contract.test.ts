import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOrchestratorRegistration,
	createOrchestratorValidation,
} from "../src/pr-gate/orchestrator-validation.js";
import { createValidationManifest } from "../src/pr-gate/required-validation.js";
import { CLOSED_REVIEWER_SAFE_TOOLS } from "../src/pr-gate/reviewer-closed-session.js";
import {
	PENDING_REVIEW_CLEANUP,
	VALIDATION_EVIDENCE,
} from "../src/pr-gate/validation-runtime.js";
import { withFixtureValidationEvidence } from "./validation-fixture-result.js";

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
describe("private inert orchestrator validation contract", () => {
	for (const mode of ["extra", "duplicate", "missing"] as const)
		it(`rejects ${mode} tool sets`, () => {
			const f = fixture(),
				proof = createOrchestratorValidation(f.manifest);
			proof.beforeAttempt();
			const attempt = proof.beginValidationAttempt();
			const tools =
				mode === "extra"
					? [...f.tools, { name: "bash", execute: async () => ({}) }]
					: mode === "duplicate"
						? [...f.tools, f.tools[0]]
						: f.tools.slice(1);
			expect(() => attempt.wrapTools(tools)).toThrow();
			expect(proof.evidence()).toBeUndefined();
		});
	it("permits a new epoch only after clean no-tool typed retry; old callbacks are inert", async () => {
		const f = fixture(),
			proof = createOrchestratorValidation(f.manifest);
		proof.beforeAttempt();
		const old = proof.beginValidationAttempt();
		old.wrapTools(f.tools);
		old.complete({
			kind: "provider-retry",
			startupIdentityConfirmed: true,
			lifecycle,
			retryKind: "provider_rate_limited",
			assistantStarted: true,
			toolExecutionObserved: false,
		});
		proof.beforeAttempt();
		const current = proof.beginValidationAttempt();
		const tools = current.wrapTools(f.tools);
		old.complete({
			kind: "report",
			startupIdentityConfirmed: false,
			terminalAnswerObserved: false,
			lifecycle,
		});
		await tools
			.find((tool) => tool.name === "run_typecheck")
			?.execute("required", f.manifest.calls[0].request.params);
		current.complete({
			kind: "report",
			startupIdentityConfirmed: true,
			terminalAnswerObserved: true,
			lifecycle,
		});
		expect(proof.evidence()?.[VALIDATION_EVIDENCE]?.validation.status).toBe(
			"PASS",
		);
		current.complete({
			kind: "report",
			startupIdentityConfirmed: true,
			terminalAnswerObserved: true,
			lifecycle,
		});
		expect(proof.evidence()).toBeUndefined();
	});
	for (const name of ["read", "git_inspect_safe", "run_typecheck"])
		it(`forbids retry after ANY tool invocation: ${name}`, async () => {
			const f = fixture(),
				proof = createOrchestratorValidation(f.manifest);
			proof.beforeAttempt();
			const attempt = proof.beginValidationAttempt();
			const tools = attempt.wrapTools(f.tools);
			await tools
				.find((tool) => tool.name === name)
				?.execute("tool", { cwd: f.root, timeoutMs: 1000 });
			attempt.complete({
				kind: "provider-retry",
				startupIdentityConfirmed: true,
				lifecycle,
				retryKind: "provider_transient",
				assistantStarted: true,
				toolExecutionObserved: false,
			});
			expect(() => proof.beforeAttempt()).toThrow();
			expect(proof.evidence()).toBeUndefined();
		});
	it("refuses attempt replacement before a clean completion", () => {
		const f = fixture(),
			proof = createOrchestratorValidation(f.manifest);
		proof.beforeAttempt();
		proof.beginValidationAttempt();
		expect(() => proof.beforeAttempt()).toThrow();
	});

	for (const flags of ["startup", "answer", "close"] as const)
		it(`refuses missing trusted ${flags}`, async () => {
			const f = fixture(),
				proof = createOrchestratorValidation(f.manifest);
			proof.beforeAttempt();
			const attempt = proof.beginValidationAttempt();
			const tools = attempt.wrapTools(f.tools);
			await tools
				.find((tool) => tool.name === "run_typecheck")
				?.execute("required", f.manifest.calls[0].request.params);
			attempt.complete({
				kind: "report",
				startupIdentityConfirmed: flags !== "startup",
				terminalAnswerObserved: flags !== "answer",
				lifecycle: { ...lifecycle, terminationConfirmed: flags !== "close" },
			});
			expect(proof.evidence()).toBeUndefined();
		});
	it("refuses a duplicate begin callback without replacing the active attempt", () => {
		const f = fixture(),
			proof = createOrchestratorValidation(f.manifest);
		proof.beforeAttempt();
		proof.beginValidationAttempt();
		expect(() => proof.beginValidationAttempt()).toThrow();
		expect(proof.evidence()).toBeUndefined();
	});
	it("snapshots the admitted manifest before owner mutation", async () => {
		const f = fixture(),
			proof = createOrchestratorValidation(f.manifest);
		proof.beforeAttempt();
		const attempt = proof.beginValidationAttempt();
		const tools = attempt.wrapTools(f.tools);
		const params = { ...f.manifest.calls[0].request.params };
		f.manifest.runId = "00000000-0000-4000-8000-000000000002";
		await tools
			.find((tool) => tool.name === "run_typecheck")
			?.execute("required", params);
		attempt.complete({
			kind: "report",
			startupIdentityConfirmed: true,
			terminalAnswerObserved: true,
			lifecycle,
		});
		expect(proof.evidence()?.[VALIDATION_EVIDENCE]?.runId).toBe(
			"00000000-0000-4000-8000-000000000001",
		);
	});
	for (const phase of ["term", "kill", "held", "reject"] as const)
		it(`teardown ${phase} only disposes after confirmed close`, async () => {
			vi.useFakeTimers();
			let close!: () => void;
			const actualClose =
				phase === "reject"
					? Promise.reject(Error("unconfirmed"))
					: new Promise<void>((done) => {
							close = done;
						});
			const registration = {
				cancel: vi.fn(),
				forceTerminate: vi.fn(),
				waitForTermination: () => actualClose,
				dispose: vi.fn(),
			};
			const pending = closeOrchestratorRegistration(registration);
			if (phase === "term") close();
			else if (phase === "kill") {
				await vi.advanceTimersByTimeAsync(5000);
				close();
			} else await vi.advanceTimersByTimeAsync(10000);
			const result = await pending;
			expect(result.terminationConfirmed).toBe(
				phase === "term" || phase === "kill",
			);
			expect(registration.cancel).toHaveBeenCalledOnce();
			expect(registration.forceTerminate).toHaveBeenCalledTimes(
				phase === "term" ? 0 : 1,
			);
			if (phase === "held" || phase === "reject") {
				expect(registration.dispose).not.toHaveBeenCalled();
				expect(result[PENDING_REVIEW_CLEANUP]).toBeInstanceOf(Promise);
				if (phase === "held") {
					close();
					await result[PENDING_REVIEW_CLEANUP];
					expect(registration.dispose).toHaveBeenCalledOnce();
				}
			} else expect(registration.dispose).toHaveBeenCalledOnce();
		});
});

describe("fabricated validation fixture helper", () => {
	const result = {
		report: null,
		rawOutput: "inert",
		stderr: "",
		exitCode: 0,
		timedOut: false,
		command: "inert",
	};
	it("leaves legacy empty-plan result untouched", async () => {
		expect(
			await withFixtureValidationEvidence({ cwd: "/unused" }, result),
		).toBe(result);
	});
	it("fabricates only explicit inert required calls", async () => {
		const f = fixture();
		const complete = await withFixtureValidationEvidence(
			{
				cwd: f.root,
				runId: f.manifest.runId,
				headSha: f.manifest.headSha,
				requiredValidationRequests: f.manifest.calls.map(
					(call) => call.request,
				),
			},
			result,
		);
		expect(complete[VALIDATION_EVIDENCE]?.validation.status).toBe("PASS");
	});
});
