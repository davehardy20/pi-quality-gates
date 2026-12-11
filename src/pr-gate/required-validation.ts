// Private validation contract. Supervisors own lifecycle and authorization.
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const VALIDATION_PROOF_LIMITS = Object.freeze({
	calls: 2048,
	manifestBytes: 524288,
	attempts: 4096,
	extras: 512,
	receiptBytes: 1000000,
});
const tools = [
	"run_biome",
	"run_vitest",
	"run_typecheck",
	"run_pytest",
	"run_cargo_test",
	"run_node_test",
	"run_ruff",
] as const;
export type ValidationToolName = (typeof tools)[number];
type Common = { cwd: string; timeoutMs: number };
export type ValidationRequest =
	| { tool: "run_biome" | "run_ruff"; params: Common & { paths: string[] } }
	| {
			tool: "run_vitest";
			params: Common & { paths: string[]; config?: string };
	  }
	| { tool: "run_typecheck"; params: Common & { project?: string } }
	| {
			tool: "run_pytest";
			params: Common & { paths: string[]; keyword?: string };
	  }
	| { tool: "run_cargo_test"; params: Common }
	| {
			tool: "run_node_test";
			params: Common & { paths: string[]; import?: string; prebuild?: "tsc" };
	  };
export interface ValidationCall {
	ordinal: number;
	requestDigest: string;
	request: ValidationRequest;
}
export interface ValidationManifest {
	version: 1;
	runId: string;
	headSha: string;
	checkoutRoot: string;
	calls: ValidationCall[];
	planDigest: string;
}
const refusal = (): never => {
	throw new Error("Required validation proof refused (NOT_RUN).");
};
const object = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return refusal();
	return value as Record<string, unknown>;
};
function keys(value: Record<string, unknown>, expected: string[]): void {
	if (Object.keys(value).sort().join(",") !== [...expected].sort().join(","))
		refusal();
}
const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (value: unknown, bytes: number) => {
	if (Buffer.byteLength(JSON.stringify(value), "utf8") > bytes) refusal();
};
function contained(root: string, target: string): boolean {
	const part = relative(root, target);
	return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}
function text(value: unknown, max: number): string {
	if (
		typeof value !== "string" ||
		!value ||
		value.length > max ||
		/[\p{Cc}]/u.test(value)
	)
		return refusal();
	return value;
}
function budget(value: unknown): number {
	if (
		!Number.isSafeInteger(value) ||
		(value as number) < 1000 ||
		(value as number) > 86400000
	)
		return refusal();
	return value as number;
}
function cwd(root: string, value: unknown): string {
	const result = realpathSync(
		resolve(root, value === undefined ? "." : text(value, 4096)),
	);
	if (!contained(root, result) || !statSync(result).isDirectory())
		return refusal();
	return result;
}
/** Canonical existing prefix permits fresh compiler outputs, never escaping
 * links. Relative API literals are retained; safe-tools resolves after emit. */
function literal(
	root: string,
	value: unknown,
	missing = false,
	file = false,
): string {
	const input = text(value, 4096);
	if (/[\\*?[\]{}]/.test(input) || /^[A-Za-z]:/.test(input)) return refusal();
	const absolute = resolve(root, input);
	if (!contained(root, absolute)) return refusal();
	let prefix = absolute;
	while (!existsSync(prefix)) {
		if (!missing || prefix === dirname(prefix)) return refusal();
		prefix = dirname(prefix);
	}
	const canonical = resolve(realpathSync(prefix), relative(prefix, absolute));
	if (
		!contained(root, canonical) ||
		(file && (!existsSync(canonical) || !statSync(canonical).isFile()))
	)
		return refusal();
	const result = relative(root, canonical).split(sep).join("/") || ".";
	if (result.split("/").some((part) => part.startsWith("-"))) return refusal();
	return result;
}
function freeText(value: unknown): string {
	const result = text(value, 1024).trim();
	return text(result, 200);
}

/** Tagged required-call subset only. Unsupported parameters are additional
 * calls, never silently erased to match an unfiltered required invocation. */
export function normalizeValidationRequest(
	tool: unknown,
	value: unknown,
	checkoutRoot: string,
): ValidationRequest {
	if (!tools.includes(tool as ValidationToolName)) return refusal();
	const params = object(value);
	const name = tool as ValidationToolName;
	const optional: Record<ValidationToolName, string[]> = {
		run_biome: ["paths"],
		run_ruff: ["paths"],
		run_vitest: ["paths", "config"],
		run_typecheck: ["project"],
		run_pytest: ["paths", "keyword"],
		run_cargo_test: [],
		run_node_test: ["paths", "import", "prebuild"],
	};
	if (
		Object.keys(params).some(
			(key) => !["cwd", "timeoutMs", ...optional[name]].includes(key),
		)
	)
		return refusal();
	const selected = cwd(checkoutRoot, params.cwd);
	const normalized: Common & Record<string, unknown> = {
		cwd: selected,
		timeoutMs: budget(params.timeoutMs),
	};
	if (optional[name].includes("paths")) {
		if (
			params.paths !== undefined &&
			(!Array.isArray(params.paths) || params.paths.length > 2048)
		)
			return refusal();
		let paths = (params.paths ?? []) as unknown[];
		if (!paths.length && (name === "run_biome" || name === "run_ruff"))
			paths = ["."];
		normalized.paths = [
			...new Set(
				paths.map((value) =>
					literal(
						selected,
						value,
						name === "run_node_test" && params.prebuild === "tsc",
					),
				),
			),
		].sort();
		if (
			params.prebuild === "tsc" &&
			(normalized.paths as string[]).includes(".")
		)
			return refusal();
	}
	for (const field of ["config", "project"])
		if (optional[name].includes(field) && params[field] !== undefined)
			normalized[field] = literal(selected, params[field], false, true);
	for (const field of ["import", "keyword"])
		if (optional[name].includes(field) && params[field] !== undefined)
			normalized[field] = freeText(params[field]);
	if (params.prebuild !== undefined) {
		if (params.prebuild !== "tsc") return refusal();
		normalized.prebuild = "tsc";
	}
	if (
		name === "run_vitest" &&
		normalized.config &&
		(normalized.paths as string[]).length !== 1
	)
		return refusal();
	return { tool: name, params: normalized } as ValidationRequest;
}

export function createValidationManifest(
	identity: { runId: string; headSha: string; checkoutRoot: string },
	requests: readonly { tool: string; params: unknown }[],
): ValidationManifest {
	if (
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			identity.runId,
		) ||
		!/^[a-f0-9]{40}$/.test(identity.headSha) ||
		requests.length > VALIDATION_PROOF_LIMITS.calls
	)
		return refusal();
	let checkoutRoot: string;
	try {
		checkoutRoot = realpathSync(text(identity.checkoutRoot, 4096));
	} catch {
		return refusal();
	}
	if (!isAbsolute(checkoutRoot) || !statSync(checkoutRoot).isDirectory())
		return refusal();
	const seen = new Set<string>();
	const calls: ValidationCall[] = [];
	let callBytes = 0;
	for (const input of requests) {
		const request = normalizeValidationRequest(
			input.tool,
			input.params,
			checkoutRoot,
		);
		const requestDigest = digest(request);
		if (seen.has(requestDigest)) return refusal();
		seen.add(requestDigest);
		const call = { ordinal: calls.length + 1, requestDigest, request };
		callBytes += Buffer.byteLength(JSON.stringify(call), "utf8") + 1;
		if (callBytes > VALIDATION_PROOF_LIMITS.manifestBytes) refusal();
		calls.push(call);
	}
	const manifest = {
		version: 1 as const,
		runId: identity.runId,
		headSha: identity.headSha,
		checkoutRoot,
		calls,
	};
	const result = { ...manifest, planDigest: digest(manifest) };
	bounded(result, VALIDATION_PROOF_LIMITS.manifestBytes);
	return result;
}

interface Phase {
	status: "passed" | "failed" | "not-run";
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	spawnError: boolean;
	elapsedMs: number | null;
	effectiveTimeoutMs: number | null;
}
interface Completion {
	nativeIdentityMatched: boolean;
	success: boolean;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	spawnError: boolean;
	validationPassed: boolean;
	requestedTimeoutMs: number | null;
	effectiveTimeoutMs: number | null;
	elapsedMs: number | null;
	selectedVitestGuarded: boolean;
	nodeTestPhases: { version: 1; prebuild: Phase; test: Phase } | null;
}
type Observation =
	| {
			sequence: number;
			requiredOrdinal: number;
			tool: ValidationToolName;
			requestDigest: string;
			result: Completion;
	  }
	| {
			sequence: number;
			requiredOrdinal: null;
			tool: ValidationToolName;
			category: "additional" | "unsupported-parameters";
			outcome: "success" | "failure" | "refused";
	  };
export interface ValidationReceipt {
	type: "reviewer_validation_receipt";
	version: 1;
	source: "trusted-tool-results";
	correlationId: string;
	runId: string;
	headSha: string;
	checkoutRoot: string;
	planDigest: string;
	observations: Observation[];
}
const integer = (value: unknown): number | null =>
	Number.isSafeInteger(value) ? (value as number) : null;
const elapsed = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
function phase(value: unknown): Phase | null {
	if (!value || typeof value !== "object") return null;
	const p = value as Record<string, unknown>;
	if (!["passed", "failed", "not-run"].includes(p.status as string))
		return null;
	return {
		status: p.status as Phase["status"],
		exitCode: integer(p.exitCode),
		timedOut: p.timedOut !== false,
		aborted: p.aborted !== false,
		spawnError: p.spawnError !== false,
		elapsedMs: elapsed(p.elapsedMs),
		effectiveTimeoutMs: integer(p.effectiveTimeoutMs),
	};
}
function completion(
	value: unknown,
	call: ValidationCall,
	selectedVitestGuarded: boolean,
): Completion {
	const detail =
		value && typeof value === "object"
			? (value as { details?: Record<string, unknown> }).details
			: undefined;
	const native = detail?.nodeTestPhases as Record<string, unknown> | undefined;
	const prebuild = phase(native?.prebuild),
		test = phase(native?.test);
	return {
		nativeIdentityMatched:
			detail?.toolName === call.request.tool &&
			detail?.cwd === call.request.params.cwd,
		success: detail?.success === true,
		exitCode: integer(detail?.exitCode),
		timedOut: detail?.timedOut !== false,
		aborted: detail?.aborted !== false,
		spawnError: detail?.spawnError !== false,
		validationPassed:
			(detail?.validation as { passed?: unknown } | undefined)?.passed === true,
		requestedTimeoutMs: integer(detail?.requestedTimeoutMs),
		effectiveTimeoutMs: integer(detail?.effectiveTimeoutMs),
		elapsedMs: elapsed(detail?.elapsedMs),
		selectedVitestGuarded,
		nodeTestPhases:
			native?.version === 1 && prebuild && test
				? { version: 1, prebuild, test }
				: null,
	};
}
function phasePassed(p: Phase, timeoutMs: number): boolean {
	return (
		p.status === "passed" &&
		p.exitCode === 0 &&
		!p.timedOut &&
		!p.aborted &&
		!p.spawnError &&
		p.elapsedMs !== null &&
		p.effectiveTimeoutMs !== null &&
		p.effectiveTimeoutMs > 0 &&
		p.effectiveTimeoutMs <= timeoutMs
	);
}
function passed(result: Completion, call: ValidationCall): boolean {
	const { tool, params } = call.request;
	return (
		result.nativeIdentityMatched &&
		result.success &&
		result.exitCode === 0 &&
		!result.timedOut &&
		!result.aborted &&
		!result.spawnError &&
		result.validationPassed &&
		result.requestedTimeoutMs === params.timeoutMs &&
		result.effectiveTimeoutMs !== null &&
		result.effectiveTimeoutMs > 0 &&
		result.effectiveTimeoutMs <= params.timeoutMs &&
		result.elapsedMs !== null &&
		(tool !== "run_vitest" || !params.config || result.selectedVitestGuarded) &&
		(tool !== "run_node_test" ||
			!params.prebuild ||
			(result.nodeTestPhases !== null &&
				phasePassed(result.nodeTestPhases.prebuild, params.timeoutMs) &&
				phasePassed(result.nodeTestPhases.test, params.timeoutMs)))
	);
}

interface Tool {
	name: string;
	execute: (...args: never[]) => unknown;
	readonly [key: string]: unknown;
}
/** Install inside rootGuard, around trusted tools only. Matching required
 * calls forward the normalized admitted API arguments exactly once. Extras
 * retain their original parameters and never satisfy or poison required calls. */
export function createValidationCollector(
	manifest: ValidationManifest,
	correlationId: string,
	options: {
		verifySelectedVitest?: (call: ValidationCall, result: unknown) => boolean;
	} = {},
) {
	if (
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			correlationId,
		)
	)
		refusal();
	// Own a reconstructed snapshot: caller mutation cannot change the manifest.
	const expected = createValidationManifest(
		manifest,
		manifest.calls.map((call) => call.request),
	);
	if (JSON.stringify(expected) !== JSON.stringify(manifest)) refusal();
	const observations: (Observation | undefined)[] = [];
	let extras = 0,
		inflight = 0,
		sealed = false,
		exhausted = false;
	return {
		wrap<T extends Readonly<Tool>>(available: readonly T[]): readonly T[] {
			for (const call of expected.calls)
				if (
					available.filter((tool) => tool.name === call.request.tool).length !==
					1
				)
					refusal();
			return available.map((tool) =>
				!tools.includes(tool.name as ValidationToolName)
					? tool
					: ({
							...tool,
							async execute(...args: never[]) {
								if (sealed || exhausted) return refusal();
								let request: ValidationRequest | undefined;
								try {
									request = normalizeValidationRequest(
										tool.name,
										args[1],
										expected.checkoutRoot,
									);
								} catch {
									/* additional call; preserve native policy */
								}
								const call =
									request &&
									expected.calls.find(
										(call) => call.requestDigest === digest(request),
									);
								if (
									observations.length >= VALIDATION_PROOF_LIMITS.attempts ||
									(!call && extras >= VALIDATION_PROOF_LIMITS.extras)
								) {
									exhausted = true;
									return refusal();
								}
								if (!call) extras++;
								const index = observations.length;
								observations.push(undefined);
								inflight++;
								let result: unknown,
									refused = false;
								try {
									const forwarded = [...args];
									if (call) forwarded[1] = request?.params as never;
									result = await Reflect.apply(tool.execute, tool, forwarded);
									return result;
								} catch (error) {
									refused = true;
									throw error;
								} finally {
									let guarded = false;
									if (
										call?.request.tool === "run_vitest" &&
										call.request.params.config &&
										!refused
									)
										try {
											guarded =
												options.verifySelectedVitest?.(call, result) === true;
										} catch {
											/* failed native collection proof */
										}
									observations[index] = call
										? {
												sequence: index + 1,
												requiredOrdinal: call.ordinal,
												tool: call.request.tool,
												requestDigest: call.requestDigest,
												result: completion(
													refused ? undefined : result,
													call,
													guarded,
												),
											}
										: {
												sequence: index + 1,
												requiredOrdinal: null,
												tool: tool.name as ValidationToolName,
												category: request
													? "additional"
													: "unsupported-parameters",
												outcome: refused
													? "refused"
													: (result as { details?: { success?: unknown } })
																?.details?.success === true
														? "success"
														: "failure",
											};
									inflight--;
								}
							},
						} as T),
			);
		},
		finish(): ValidationReceipt {
			if (
				sealed ||
				exhausted ||
				inflight ||
				observations.some((value) => !value)
			) {
				exhausted = true;
				return refusal();
			}
			sealed = true;
			const receipt: ValidationReceipt = {
				type: "reviewer_validation_receipt",
				version: 1,
				source: "trusted-tool-results",
				correlationId,
				runId: expected.runId,
				headSha: expected.headSha,
				checkoutRoot: expected.checkoutRoot,
				planDigest: expected.planDigest,
				observations: observations as Observation[],
			};
			bounded(receipt, VALIDATION_PROOF_LIMITS.receiptBytes);
			return receipt;
		},
	};
}

function checkPhase(value: unknown): void {
	const p = object(value);
	keys(p, [
		"status",
		"exitCode",
		"timedOut",
		"aborted",
		"spawnError",
		"elapsedMs",
		"effectiveTimeoutMs",
	]);
	if (!["passed", "failed", "not-run"].includes(p.status as string)) refusal();
	for (const key of ["timedOut", "aborted", "spawnError"])
		if (typeof p[key] !== "boolean") refusal();
	for (const key of ["exitCode", "effectiveTimeoutMs"])
		if (p[key] !== null && integer(p[key]) === null) refusal();
	if (p.elapsedMs !== null && elapsed(p.elapsedMs) === null) refusal();
}
function checkCompletion(value: unknown): asserts value is Completion {
	const r = object(value);
	keys(r, [
		"nativeIdentityMatched",
		"success",
		"exitCode",
		"timedOut",
		"aborted",
		"spawnError",
		"validationPassed",
		"requestedTimeoutMs",
		"effectiveTimeoutMs",
		"elapsedMs",
		"selectedVitestGuarded",
		"nodeTestPhases",
	]);
	for (const key of [
		"nativeIdentityMatched",
		"success",
		"timedOut",
		"aborted",
		"spawnError",
		"validationPassed",
		"selectedVitestGuarded",
	])
		if (typeof r[key] !== "boolean") refusal();
	for (const key of ["exitCode", "requestedTimeoutMs", "effectiveTimeoutMs"])
		if (r[key] !== null && integer(r[key]) === null) refusal();
	if (r.elapsedMs !== null && elapsed(r.elapsedMs) === null) refusal();
	if (r.nodeTestPhases !== null) {
		const n = object(r.nodeTestPhases);
		keys(n, ["version", "prebuild", "test"]);
		if (n.version !== 1) refusal();
		checkPhase(n.prebuild);
		checkPhase(n.test);
	}
}

/** Pure reconciliation of an event from a supervised trusted producer.
 * Caller still owns event ordering, disposal/close, deadline, cancellation,
 * captured-checkout integrity and cleanup. This function grants no PASS. */
export function reconcileValidationReceipt(
	value: unknown,
	expected: ValidationManifest,
	correlationId: string,
) {
	bounded(value, VALIDATION_PROOF_LIMITS.receiptBytes);
	const receipt = object(value);
	keys(receipt, [
		"type",
		"version",
		"source",
		"correlationId",
		"runId",
		"headSha",
		"checkoutRoot",
		"planDigest",
		"observations",
	]);
	if (
		receipt.type !== "reviewer_validation_receipt" ||
		receipt.version !== 1 ||
		receipt.source !== "trusted-tool-results" ||
		receipt.correlationId !== correlationId ||
		receipt.runId !== expected.runId ||
		receipt.headSha !== expected.headSha ||
		receipt.checkoutRoot !== expected.checkoutRoot ||
		receipt.planDigest !== expected.planDigest ||
		!Array.isArray(receipt.observations) ||
		receipt.observations.length > VALIDATION_PROOF_LIMITS.attempts
	)
		return refusal();
	const latest = new Map<number, Completion>();
	let additionalCount = 0;
	for (const [index, value] of receipt.observations.entries()) {
		const observation = object(value);
		if (
			observation.sequence !== index + 1 ||
			!tools.includes(observation.tool as ValidationToolName)
		)
			return refusal();
		if (observation.requiredOrdinal === null) {
			keys(observation, [
				"sequence",
				"requiredOrdinal",
				"tool",
				"category",
				"outcome",
			]);
			if (
				++additionalCount > VALIDATION_PROOF_LIMITS.extras ||
				!["additional", "unsupported-parameters"].includes(
					observation.category as string,
				) ||
				!["success", "failure", "refused"].includes(
					observation.outcome as string,
				)
			)
				return refusal();
			continue;
		}
		keys(observation, [
			"sequence",
			"requiredOrdinal",
			"tool",
			"requestDigest",
			"result",
		]);
		const call = expected.calls.find(
			(call) => call.ordinal === observation.requiredOrdinal,
		);
		if (
			!call ||
			observation.tool !== call.request.tool ||
			observation.requestDigest !== call.requestDigest
		)
			return refusal();
		checkCompletion(observation.result);
		latest.set(call.ordinal, observation.result);
	}
	const missing = expected.calls.filter(
		(call) => !latest.has(call.ordinal),
	).length;
	const failed = expected.calls.filter(
		(call) =>
			latest.has(call.ordinal) &&
			!passed(latest.get(call.ordinal) as Completion, call),
	).length;
	return {
		version: 1 as const,
		status: !expected.calls.length
			? ("NOT_APPLICABLE" as const)
			: missing
				? ("NOT_RUN" as const)
				: failed
					? ("FAIL" as const)
					: ("PASS" as const),
		requiredCount: expected.calls.length,
		completedCount: latest.size,
		failedCount: failed,
		missingCount: missing,
		additionalCount,
		attemptCount: receipt.observations.length,
	};
}

export interface ValidationProcessClose {
	terminationConfirmed: boolean;
	exitCode: number | null;
	exitSignal: string | null;
	aborted: boolean;
	timedOut: boolean;
	outputOverflowed: boolean;
	remainingMs: number;
}

/** Inert control-plane state machine. Startup identity is validated by the
 * supervisor, not by transcript content. The fixed producer must emit receipt
 * after awaited disposal; this observer independently enforces transport
 * order and clean close. Checkout integrity/cleanup remain the outer owner's
 * responsibility. No event or return value stamps a token. */
export function createValidationReceiptObserver(
	expected: ValidationManifest,
	correlationId: string,
) {
	let fault = false,
		closed = false,
		finished = false,
		assistantCount = 0;
	let retry = false;
	let validation: ReturnType<typeof reconcileValidationReceipt> | undefined;
	return {
		observe(value: unknown, startupIdentityConfirmed: boolean): void {
			if (closed || finished) {
				fault = true;
				return;
			}
			try {
				const event = object(value);
				if (event.type === "reviewer_validation_receipt") {
					if (
						!startupIdentityConfirmed ||
						!expected.calls.length ||
						validation ||
						assistantCount ||
						retry
					) {
						fault = true;
						return;
					}
					validation = reconcileValidationReceipt(
						event,
						expected,
						correlationId,
					);
				} else if (event.type === "reviewer_retryable_failure") {
					if (
						!startupIdentityConfirmed ||
						validation ||
						assistantCount ||
						retry
					)
						fault = true;
					retry = true;
				} else if (
					event.type === "message_end" &&
					object(event.message).role === "assistant"
				) {
					assistantCount++;
					if (
						!startupIdentityConfirmed ||
						retry ||
						assistantCount !== 1 ||
						(expected.calls.length > 0 && !validation)
					)
						fault = true;
				}
			} catch {
				fault = true;
			}
		},
		close(): void {
			if (closed) fault = true;
			closed = true;
		},
		finish(lifecycle: ValidationProcessClose) {
			if (finished) fault = true;
			finished = true;
			if (
				fault ||
				!closed ||
				lifecycle.terminationConfirmed !== true ||
				lifecycle.exitCode !== 0 ||
				lifecycle.exitSignal !== null ||
				lifecycle.aborted !== false ||
				lifecycle.timedOut !== false ||
				lifecycle.outputOverflowed !== false ||
				!Number.isFinite(lifecycle.remainingMs) ||
				lifecycle.remainingMs <= 0
			)
				return refusal();
			if (retry) {
				if (validation || assistantCount) return refusal();
				// The supervisor must independently validate retry kind, no-tool
				// provenance and correlation before allowing a fallback.
				return { retry: true as const, validation: undefined };
			}
			if (assistantCount !== 1 || (expected.calls.length > 0 && !validation))
				return refusal();
			return {
				retry: false as const,
				validation: validation ?? {
					version: 1 as const,
					status: "NOT_APPLICABLE" as const,
					requiredCount: 0,
					completedCount: 0,
					failedCount: 0,
					missingCount: 0,
					additionalCount: 0,
					attemptCount: 0,
				},
			};
		},
	};
}
