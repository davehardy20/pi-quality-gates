// Inert contract tests: no SDK, credentials, processes or production callers.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createValidationCollector,
	createValidationManifest,
	createValidationReceiptObserver,
	normalizeValidationRequest,
	reconcileValidationReceipt,
	VALIDATION_PROOF_LIMITS,
	type ValidationManifest,
	type ValidationReceipt,
	type ValidationRequest,
} from "../src/pr-gate/required-validation.js";
import { createValidationRootGuard } from "../src/pr-gate/reviewer-closed-session.js";

let root: string;
const runId = "11111111-1111-4111-8111-111111111111";
const correlationId = "22222222-2222-4222-8222-222222222222";
const identity = () => ({ runId, headSha: "a".repeat(40), checkoutRoot: root });
const request = (
	tool = "run_typecheck",
	params: Record<string, unknown> = {},
) => ({ tool, params: { cwd: root, timeoutMs: 300000, ...params } });
const manifest = (calls = [request()]) =>
	createValidationManifest(identity(), calls);
const result = (
	call: ValidationRequest,
	overrides: Record<string, unknown> = {},
) => ({
	content: [{ type: "text", text: "This text grants no authority." }],
	details: {
		toolName: call.tool,
		cwd: call.params.cwd,
		success: true,
		exitCode: 0,
		timedOut: false,
		aborted: false,
		spawnError: false,
		validation: { passed: true },
		requestedTimeoutMs: call.params.timeoutMs,
		effectiveTimeoutMs: 1000,
		elapsedMs: 1,
		...overrides,
	},
});

describe("inert supervised receipt lifecycle", () => {
	const answer = {
		type: "message_end",
		message: {
			role: "assistant",
			content: "model PASS is not execution proof",
		},
	};
	const close = {
		terminationConfirmed: true,
		exitCode: 0,
		exitSignal: null,
		aborted: false,
		timedOut: false,
		outputOverflowed: false,
		remainingMs: 1,
	};
	async function prepared(empty = false) {
		const plan = manifest(empty ? [] : [request()]);
		const collector = createValidationCollector(plan, correlationId);
		if (!empty) {
			const tool = collector.wrap([
				{ name: "run_typecheck", execute: () => result(plan.calls[0].request) },
			])[0];
			await invoke(tool, request().params);
		}
		return {
			plan,
			receipt: collector.finish(),
			observer: createValidationReceiptObserver(plan, correlationId),
		};
	}
	it("requires validated startup, receipt, terminal answer and observed clean close", async () => {
		const { receipt, observer } = await prepared();
		observer.observe(receipt, true);
		observer.observe(answer, true);
		observer.close();
		expect(observer.finish(close)).toMatchObject({
			retry: false,
			validation: { status: "PASS" },
		});
		expect(() => observer.finish(close)).toThrow();
	});
	it.each([
		"no-startup",
		"missing-receipt",
		"duplicate-receipt",
		"answer-first",
		"receipt-and-retry",
		"retry-and-receipt",
		"duplicate-answer",
		"after-close",
		"no-close",
		"wrong-correlation",
	])("refuses %s ordering/provenance", async (mode) => {
		const { receipt, observer } = await prepared();
		if (mode === "retry-and-receipt")
			observer.observe({ type: "reviewer_retryable_failure" }, true);
		if (mode === "answer-first") observer.observe(answer, true);
		if (mode !== "missing-receipt")
			observer.observe(
				mode === "wrong-correlation"
					? { ...receipt, correlationId: runId }
					: receipt,
				mode !== "no-startup",
			);
		if (mode === "duplicate-receipt") observer.observe(receipt, true);
		if (mode === "receipt-and-retry")
			observer.observe({ type: "reviewer_retryable_failure" }, true);
		observer.observe(answer, true);
		if (mode === "duplicate-answer") observer.observe(answer, true);
		if (mode !== "no-close") observer.close();
		if (mode === "after-close") observer.observe(receipt, true);
		expect(() => observer.finish(close)).toThrow();
	});
	it.each([
		{ terminationConfirmed: false },
		{ exitCode: 1 },
		{ exitSignal: "SIGTERM" },
		{ aborted: true },
		{ timedOut: true },
		{ outputOverflowed: true },
		{ remainingMs: 0 },
		{ remainingMs: NaN },
	])("refuses bad process close %j", async (patch) => {
		const { receipt, observer } = await prepared();
		observer.observe(receipt, true);
		observer.observe(answer, true);
		observer.close();
		expect(() => observer.finish({ ...close, ...patch })).toThrow();
	});
	it("leaves provider-retry authorization to the supervisor, without merging a receipt", async () => {
		const { observer } = await prepared();
		observer.observe({ type: "reviewer_retryable_failure" }, true);
		observer.close();
		expect(observer.finish(close)).toEqual({
			retry: true,
			validation: undefined,
		});
	});
	it("empty plans need no receipt but still need identity, answer and clean close", async () => {
		const { observer } = await prepared(true);
		observer.observe(answer, true);
		observer.close();
		expect(observer.finish(close)).toMatchObject({
			validation: { status: "NOT_APPLICABLE", requiredCount: 0 },
		});
	});
	it("rejects an unsolicited receipt for a parent-empty plan", async () => {
		const { observer, receipt } = await prepared(true);
		observer.observe(receipt, true);
		observer.observe(answer, true);
		observer.close();
		expect(() => observer.finish(close)).toThrow();
	});
});
const invoke = (
	tool: { execute: (...args: never[]) => unknown },
	params: unknown,
) => tool.execute(...(["call-id", params] as never[]));
function setup(
	plan: ValidationManifest = manifest(),
	execute?: (params: unknown) => unknown,
	verifySelectedVitest?: () => boolean,
) {
	const calls: unknown[] = [];
	const collector = createValidationCollector(plan, correlationId, {
		verifySelectedVitest,
	});
	const original = {
		name: plan.calls[0]?.request.tool ?? "run_typecheck",
		execute(...args: never[]): unknown {
			expect(this).toBe(original);
			calls.push(args[1]);
			return execute ? execute(args[1]) : result(plan.calls[0].request);
		},
	};
	const tool = collector.wrap([original])[0];
	return {
		tool,
		collector,
		calls,
		plan,
		finish: () =>
			reconcileValidationReceipt(collector.finish(), plan, correlationId),
	};
}
beforeEach(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "qg-validation-proof-")),
	);
	fs.mkdirSync(path.join(root, "test"));
	fs.writeFileSync(path.join(root, "test/a.test.ts"), "export {};");
	fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
	fs.writeFileSync(path.join(root, "vitest.config.ts"), "export default {};");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("private required validation manifest", () => {
	it.each([
		["run_biome", { paths: [] }, { paths: ["."] }],
		["run_ruff", {}, { paths: ["."] }],
		["run_vitest", { paths: [] }, { paths: [] }],
		["run_pytest", {}, { paths: [] }],
		["run_pytest", { keyword: " unit " }, { paths: [], keyword: "unit" }],
		["run_cargo_test", {}, {}],
		[
			"run_typecheck",
			{ project: "./tsconfig.json" },
			{ project: "tsconfig.json" },
		],
		[
			"run_node_test",
			{ paths: [], import: " tsx " },
			{ paths: [], import: "tsx" },
		],
	] as const)(
		"normalizes %s according to the native API",
		(tool, params, expected) => {
			expect(
				normalizeValidationRequest(
					tool,
					{ timeoutMs: 300000, ...params },
					root,
				),
			).toEqual({
				tool,
				params: { cwd: root, timeoutMs: 300000, ...expected },
			});
		},
	);
	it("normalizes file aliases, sorting and native deduplication", () => {
		const actual = normalizeValidationRequest(
			"run_vitest",
			{
				timeoutMs: 300000,
				paths: [path.join(root, "test/a.test.ts"), "./test/a.test.ts"],
				config: "./vitest.config.ts",
			},
			root,
		);
		expect(actual.params).toEqual({
			cwd: root,
			timeoutMs: 300000,
			paths: ["test/a.test.ts"],
			config: "vitest.config.ts",
		});
	});
	it("binds missing compiled paths to literal relative API candidates", () => {
		const plan = manifest([
			request("run_node_test", {
				paths: [path.join(root, "build/a.test.js")],
				prebuild: "tsc",
			}),
		]);
		expect(plan.calls[0].request.params).toMatchObject({
			paths: ["build/a.test.js"],
			prebuild: "tsc",
		});
		expect(fs.existsSync(path.join(root, "build"))).toBe(false);
	});
	it("refuses duplicate required identities rather than dropping a call", () => {
		expect(() =>
			manifest([request("run_biome"), request("run_biome", { paths: ["."] })]),
		).toThrow(/proof refused/);
	});
	it.each([
		{ headSha: "abc" },
		{ runId: "model-invented" },
		{ checkoutRoot: "/missing-qg-proof-root" },
	])("refuses invalid parent identity %j", (patch) =>
		expect(() =>
			createValidationManifest({ ...identity(), ...patch }, []),
		).toThrow(),
	);
	it.each([
		["run_biome", { paths: ["../escape"] }],
		["run_biome", { paths: ["test/*"] }],
		["run_typecheck", { project: "missing.json" }],
		["run_typecheck", { timeoutMs: NaN }],
		["run_vitest", { config: "vitest.config.ts", paths: [] }],
		["run_node_test", { prebuild: "script" }],
		["run_node_test", { paths: ["missing.js"] }],
		["run_pytest", { keyword: " " }],
		["run_cargo_test", { package: "filtered" }],
		["run_vitest", { env: {} }],
	] as const)("refuses unsupported required %s parameters %j", (tool, params) =>
		expect(() => manifest([request(tool, params)])).toThrow(),
	);
	it("refuses selected cwd and path symlinks escaping their captured boundary", () => {
		fs.symlinkSync(os.tmpdir(), path.join(root, "outside"));
		expect(() =>
			manifest([request("run_biome", { paths: ["outside"] })]),
		).toThrow();
		expect(() =>
			manifest([request("run_typecheck", { cwd: path.join(root, "outside") })]),
		).toThrow();
	});
	it("applies call and byte bounds without truncation", () => {
		expect(() =>
			manifest(
				Array.from({ length: VALIDATION_PROOF_LIMITS.calls + 1 }, () =>
					request(),
				),
			),
		).toThrow();
		const many = Array.from({ length: 2000 }, (_, i) =>
			request("run_node_test", {
				prebuild: "tsc",
				paths: [`build/${String(i).padStart(4, "0")}${"x".repeat(250)}.js`],
			}),
		);
		expect(() => manifest(many)).toThrow();
	});
});

describe("awaited native observations", () => {
	it("requires actual completion; model text and a missing call supply no proof", () => {
		const run = setup();
		expect(run.finish()).toMatchObject({
			status: "NOT_RUN",
			requiredCount: 1,
			missingCount: 1,
		});
	});
	it("forwards normalized parameters exactly once and preserves receiver and return", async () => {
		const plan = manifest([
			request("run_biome", { paths: ["test/a.test.ts"] }),
		]);
		const original = result(plan.calls[0].request);
		const run = setup(plan, () => original);
		expect(
			await invoke(run.tool, {
				timeoutMs: 300000,
				paths: ["./test/a.test.ts", path.join(root, "test/a.test.ts")],
			}),
		).toBe(original);
		expect(run.calls).toEqual([
			{ cwd: root, timeoutMs: 300000, paths: ["test/a.test.ts"] },
		]);
		expect(run.finish()).toMatchObject({
			status: "PASS",
			completedCount: 1,
			attemptCount: 1,
		});
	});
	it.each([
		{ success: false },
		{ exitCode: 1 },
		{ timedOut: true },
		{ aborted: true },
		{ spawnError: true },
		{ validation: { passed: false } },
		{ validation: undefined },
		{ toolName: "run_biome" },
		{ cwd: "/elsewhere" },
		{ requestedTimeoutMs: 1000 },
		{ effectiveTimeoutMs: 0 },
		{ effectiveTimeoutMs: 300001 },
		{ elapsedMs: -1 },
		{ elapsedMs: NaN },
		{ success: undefined },
		{ timedOut: undefined },
	] as const)("does not authorise native completion with %j", async (patch) => {
		const plan = manifest();
		const run = setup(plan, () => result(plan.calls[0].request, patch));
		await invoke(run.tool, request().params);
		expect(run.finish()).toMatchObject({ status: "FAIL", failedCount: 1 });
	});
	it("records required refusal before propagating the original error", async () => {
		const error = new Error("private native failure never enters receipt");
		const run = setup(undefined, () => {
			throw error;
		});
		await expect(invoke(run.tool, request().params)).rejects.toBe(error);
		const receipt = run.collector.finish();
		expect(JSON.stringify(receipt)).not.toContain(error.message);
		expect(
			reconcileValidationReceipt(receipt, run.plan, correlationId).status,
		).toBe("FAIL");
	});
	it("additional filtered/env calls preserve original API params and cannot substitute", async () => {
		const plan = manifest([
			request("run_vitest", { paths: ["test/a.test.ts"] }),
		]);
		const run = setup(plan);
		const extra = {
			cwd: root,
			timeoutMs: 300000,
			paths: ["test/a.test.ts"],
			testNamePattern: "specific",
			env: { PI_APPLE_CONTAINER_LIVE: "1" },
		};
		await invoke(run.tool, extra);
		expect(run.calls[0]).toBe(extra);
		const receipt = run.collector.finish();
		expect(receipt.observations[0]).toMatchObject({
			requiredOrdinal: null,
			category: "unsupported-parameters",
		});
		expect(JSON.stringify(receipt)).not.toMatch(/specific|PI_APPLE|test\/a/);
		expect(
			reconcileValidationReceipt(receipt, plan, correlationId).status,
		).toBe("NOT_RUN");
	});
	it("additional refused calls do not poison a completed required call", async () => {
		const plan = manifest();
		const run = setup(plan, (params) => {
			if ((params as { env?: unknown }).env) throw new Error("extra secret");
			return result(plan.calls[0].request);
		});
		await invoke(run.tool, request().params);
		await expect(
			invoke(run.tool, {
				...request().params,
				env: { secret: "NEVER_RETAIN" },
			}),
		).rejects.toThrow();
		const receipt = run.collector.finish();
		expect(JSON.stringify(receipt)).not.toContain("NEVER_RETAIN");
		expect(
			reconcileValidationReceipt(receipt, plan, correlationId),
		).toMatchObject({ status: "PASS", additionalCount: 1 });
	});
	it.each([true, false])(
		"latest start sequence controls concurrent completion (latest fails=%s)",
		async (latestFails) => {
			const plan = manifest();
			const resolves: ((value: unknown) => void)[] = [];
			const run = setup(
				plan,
				() => new Promise((resolve) => resolves.push(resolve)),
			);
			const first = invoke(run.tool, request().params),
				second = invoke(run.tool, request().params);
			resolves[1](
				result(plan.calls[0].request, { exitCode: latestFails ? 1 : 0 }),
			);
			await second;
			resolves[0](
				result(plan.calls[0].request, { exitCode: latestFails ? 0 : 1 }),
			);
			await first;
			const receipt = run.collector.finish();
			expect(receipt.observations.map((o) => o.sequence)).toEqual([1, 2]);
			expect(
				reconcileValidationReceipt(receipt, plan, correlationId).status,
			).toBe(latestFails ? "FAIL" : "PASS");
		},
	);
	it("unfinished attempts and collector reuse refuse, even after later completion", async () => {
		let complete: (value: unknown) => void = () => {};
		const run = setup(
			undefined,
			() =>
				new Promise((resolve) => {
					complete = resolve;
				}),
		);
		const pending = invoke(run.tool, request().params);
		expect(() => run.collector.finish()).toThrow();
		complete(result(run.plan.calls[0].request));
		await pending;
		expect(() => run.collector.finish()).toThrow();
		await expect(invoke(run.tool, request().params)).rejects.toThrow();
	});
	it("takes an owned immutable manifest snapshot", async () => {
		const run = setup();
		run.plan.calls[0].request.params.timeoutMs = 1000;
		await invoke(run.tool, request().params);
		const receipt = run.collector.finish();
		expect(receipt.observations[0]).toMatchObject({ requiredOrdinal: 1 });
	});
	it.each([true, false])(
		"selected Vitest needs local native collection verification (%s)",
		async (guarded) => {
			const plan = manifest([
				request("run_vitest", {
					paths: ["test/a.test.ts"],
					config: "vitest.config.ts",
				}),
			]);
			const run = setup(
				plan,
				() =>
					result(plan.calls[0].request, {
						vitestCollection: { privateFiles: ["NEVER_SERIALIZE"] },
					}),
				() => guarded,
			);
			await invoke(run.tool, plan.calls[0].request.params);
			const receipt = run.collector.finish();
			expect(JSON.stringify(receipt)).not.toContain("NEVER_SERIALIZE");
			expect(
				reconcileValidationReceipt(receipt, plan, correlationId).status,
			).toBe(guarded ? "PASS" : "FAIL");
		},
	);
	it.each(["missing", "failed", "mixed-version", "passed"])(
		"requires both native Node prebuild phases: %s",
		async (mode) => {
			const plan = manifest([
				request("run_node_test", {
					prebuild: "tsc",
					paths: ["build/a.test.js"],
				}),
			]);
			const phase = {
				status: "passed",
				exitCode: 0,
				timedOut: false,
				aborted: false,
				spawnError: false,
				elapsedMs: 1,
				effectiveTimeoutMs: 1000,
			};
			const phases =
				mode === "missing"
					? undefined
					: {
							version: mode === "mixed-version" ? 2 : 1,
							prebuild: phase,
							test: {
								...phase,
								status: mode === "failed" ? "not-run" : "passed",
							},
						};
			const run = setup(plan, () =>
				result(plan.calls[0].request, { nodeTestPhases: phases }),
			);
			await invoke(run.tool, plan.calls[0].request.params);
			expect(run.finish().status).toBe(mode === "passed" ? "PASS" : "FAIL");
		},
	);
	it("outer root guard supplies canonical cwd and rejects foreign calls", async () => {
		const run = setup();
		const guarded = createValidationRootGuard([run.tool], root)[0];
		await invoke(guarded, { timeoutMs: 300000 });
		await expect(
			invoke(guarded, { cwd: os.tmpdir(), timeoutMs: 300000 }),
		).rejects.toThrow();
		expect(run.calls).toHaveLength(1);
		expect(run.finish().status).toBe("PASS");
	});
	it("refuses missing trusted tool definitions", () => {
		const collector = createValidationCollector(manifest(), correlationId);
		expect(() => collector.wrap([])).toThrow();
	});
	it("applies additional-call cap before executing and never silently omits", async () => {
		const run = setup();
		for (let i = 0; i < VALIDATION_PROOF_LIMITS.extras; i++)
			await invoke(run.tool, { ...request().params, extra: true });
		await expect(
			invoke(run.tool, { ...request().params, extra: true }),
		).rejects.toThrow();
		expect(run.calls).toHaveLength(VALIDATION_PROOF_LIMITS.extras);
		expect(() => run.collector.finish()).toThrow();
	});
	it("applies attempt cap and fixed receipt byte limit without truncation", async () => {
		const run = setup();
		for (let i = 0; i < VALIDATION_PROOF_LIMITS.attempts; i++)
			await invoke(run.tool, request().params);
		await expect(invoke(run.tool, request().params)).rejects.toThrow();
		expect(() => run.collector.finish()).toThrow();
		const other = setup();
		for (let i = 0; i < VALIDATION_PROOF_LIMITS.attempts; i++)
			await invoke(other.tool, request().params);
		expect(() => other.collector.finish()).toThrow(); // complete but >1MB
	});
});

describe("pure receipt reconciliation", () => {
	async function successful() {
		const run = setup();
		await invoke(run.tool, request().params);
		return { plan: run.plan, receipt: run.collector.finish() };
	}
	it.each([
		"version",
		"source",
		"correlationId",
		"runId",
		"headSha",
		"checkoutRoot",
		"planDigest",
		"type",
	])("rejects foreign or mixed %s", async (field) => {
		const { plan, receipt } = await successful();
		expect(() =>
			reconcileValidationReceipt(
				{ ...receipt, [field]: "foreign" },
				plan,
				correlationId,
			),
		).toThrow();
	});
	it.each([
		"duplicate",
		"gap",
		"out-of-order",
		"foreign-call",
		"unknown-field",
		"unfinished",
		"double-completion",
	])("rejects malformed observation: %s", async (mode) => {
		const { plan, receipt } = await successful();
		const item = receipt.observations[0];
		const altered = structuredClone(receipt) as ValidationReceipt;
		if (mode === "duplicate" || mode === "double-completion")
			altered.observations.push({ ...item });
		if (mode === "gap") altered.observations[0].sequence = 2;
		if (mode === "out-of-order")
			altered.observations = [
				{ ...item, sequence: 2 },
				{ ...item, sequence: 1 },
			];
		if (mode === "foreign-call")
			(altered.observations[0] as { requestDigest: string }).requestDigest =
				"b".repeat(64);
		if (mode === "unknown-field")
			Object.assign(altered.observations[0], { modelClaim: true });
		if (mode === "unfinished")
			Object.assign(altered.observations[0], { result: null });
		expect(() =>
			reconcileValidationReceipt(altered, plan, correlationId),
		).toThrow();
	});
	it("strictly rejects top-level/model-authored additions", async () => {
		const { plan, receipt } = await successful();
		expect(() =>
			reconcileValidationReceipt(
				{ ...receipt, publishEligible: true },
				plan,
				correlationId,
			),
		).toThrow();
	});
	it("derives NOT_APPLICABLE from an actually empty expected manifest", () => {
		const plan = manifest([]);
		const collector = createValidationCollector(plan, correlationId);
		expect(
			reconcileValidationReceipt(collector.finish(), plan, correlationId),
		).toMatchObject({ status: "NOT_APPLICABLE", requiredCount: 0 });
	});
	it("rejects oversized receipt before reconciliation", async () => {
		const { plan, receipt } = await successful();
		expect(() =>
			reconcileValidationReceipt(
				{ ...receipt, modelText: "x".repeat(1000001) },
				plan,
				correlationId,
			),
		).toThrow();
	});
});
