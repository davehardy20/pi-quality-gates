import { type SpawnOptions, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { parseReviewValidationPolicy } from "../shared/review-validation-policy.js";
import {
	canonicalReviewerModel,
	reviewerModelIdentifier,
} from "../shared/reviewer-model-policy.js";
import {
	createImmutableReviewerExecution,
	type ImmutableReviewCleanup,
} from "./immutable-review-checkout.js";
import { createPrGateState } from "./index.js";
import {
	createPrReviewDispatch,
	type PrReviewDispatchResult,
	resolveRuntimeReviewConfig,
} from "./pr-review-dispatch.js";
import { buildReviewBrief } from "./review-brief.js";
import {
	EVALUATION_SMOKE_CASES,
	evaluationCase,
} from "./review-evaluation-corpus.js";
import {
	assertEvaluationFixtureUnchanged,
	copyEvaluationToolchain,
	createEvaluationWorkspace,
	type EvaluationFixture,
	type EvaluationToolchain,
	type EvaluationWorkspace,
	populateEvaluationFixture,
} from "./review-evaluation-fixture.js";
import { projectEvaluationRecord } from "./review-evaluation-results.js";
import {
	checkReviewerPromptBudget,
	createReviewerExecution,
	type ReviewerResult,
	renderSystemPrompt,
	renderTaskTemplate,
} from "./reviewer.js";
import {
	EVALUATION_CLEANUP,
	evaluationObservationValid,
} from "./reviewer-evaluation.js";
import { writeReviewerAssessment } from "./reviewer-failure-output.js";
import {
	createSdkReviewerLauncher,
	type SdkReviewerLauncherDependencies,
} from "./reviewer-sdk-spawn.js";
import {
	PENDING_REVIEW_CLEANUP,
	RETAINED_ASSESSMENT,
	VALIDATION_EVIDENCE,
} from "./validation-runtime.js";

const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const MAX_RECORD_BYTES = 65536;
const held = new Set<EvaluationOwnership>();
export interface EvaluationOwnership {
	pending: Promise<void>[];
	sdk?: ImmutableReviewCleanup;
	assessment?: ImmutableReviewCleanup;
	capture?: ImmutableReviewCleanup;
	diagnostics?: ImmutableReviewCleanup;
	fixture?: ImmutableReviewCleanup;
	verifyFixture?: () => Promise<void>;
}
export function evaluationOwnershipHeld(): boolean {
	return held.size > 0;
}
const settlements = new WeakMap<EvaluationOwnership, Promise<void>>();
/** Dependency order is explicit: an original pending lifetime may already
 * compose SDK-close then capture removal. No asset release after any rejection. */
export function settleEvaluationOwnership(
	owner: EvaluationOwnership,
): Promise<void> {
	const existing = settlements.get(owner);
	if (existing) return existing;
	const pending = Promise.resolve()
		.then(async () => {
			for (const lifetime of new Set(owner.pending)) await lifetime;
			await owner.sdk?.discard();
			await owner.assessment?.discard();
			await owner.capture?.discard();
			await owner.verifyFixture?.();
			await owner.diagnostics?.discard();
			await owner.fixture?.discard();
		})
		.catch(() => {
			held.add(owner);
			throw new Error("Evaluation cleanup unconfirmed; ownership held.");
		});
	settlements.set(owner, pending);
	return pending;
}
export interface EvaluationPromptMetrics {
	readonly taskChars: number;
	readonly systemChars: number;
	readonly combinedChars: number;
	readonly taskBytes: number;
	readonly systemBytes: number;
	readonly taskSha256: string;
	readonly systemSha256: string;
}
/** Exactly the production rendered strings, before binding/auth/spawn. */
export function evaluationPromptMetrics(
	task: string,
	system: string,
): EvaluationPromptMetrics {
	return Object.freeze({
		taskChars: task.length,
		systemChars: system.length,
		combinedChars: task.length + system.length,
		taskBytes: Buffer.byteLength(task),
		systemBytes: Buffer.byteLength(system),
		taskSha256: digest(task),
		systemSha256: digest(system),
	});
}
function modelId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= 128 &&
		/^[\w.-][\w./:+@-]*$/.test(value) &&
		!value.includes("://")
	);
}
function safeSdk(result: ReviewerResult | undefined) {
	const identity = result?.startupIdentity;
	if (
		!identity ||
		!["1.3.0", "1.7.0", "1.9.0"].includes(identity.sdkVersion) ||
		!modelId(identity.model.provider) ||
		!modelId(identity.model.id) ||
		!/^[a-f0-9-]{36}$/.test(identity.correlationId)
	)
		return undefined;
	const hashes = Object.fromEntries(
		["auth", "models", "settings", "sessions", "extensions", "sdk"].map(
			(key) => [key, identity.hashes[key]],
		),
	);
	if (
		Object.values(hashes).some((value) => !/^[a-f0-9]{64}$/.test(value)) ||
		![identity.nodeSha256, identity.toolSha256, identity.guardSha256].every(
			(value) => /^[a-f0-9]{64}$/.test(value),
		)
	)
		return undefined;
	return Object.freeze({
		sdkVersion: identity.sdkVersion,
		model: Object.freeze({ ...identity.model }),
		correlationId: identity.correlationId,
		hashes,
		nodeSha256: identity.nodeSha256,
		toolSha256: identity.toolSha256,
		guardSha256: identity.guardSha256,
		evaluationDigest: identity.evaluationDigest ?? null,
	});
}
export interface EvaluationRunnerDependencies {
	/** Owner/test injection only, never public command parameters. */
	sdk?: Omit<SdkReviewerLauncherDependencies, "evaluation" | "spawnProcess">;
	spawnProcess?: typeof spawn;
	resolveConfig?: typeof resolveRuntimeReviewConfig;
	createDispatch?: typeof createPrReviewDispatch;
}
const validationPolicy = () =>
	parseReviewValidationPolicy({
		safeTools: { validation: { defaultTimeoutMs: 30000, maxTimeoutMs: 30000 } },
		qualityGates: {
			reviewValidation: {
				defaultTimeoutMs: 30000,
				reviewOverheadMs: 30000,
				maxReviewerTimeoutMs: 180000,
			},
		},
	});

/** Opt-in owner port; not registered by the package extension. Exactly one
 * batch per instance, exactly the two fixed TUNING cases, never a holdout. */
export function createEvaluationSmokeRunner(
	qualityRoot: string,
	pi: ExtensionAPI,
	deps: EvaluationRunnerDependencies = {},
) {
	let used = false;
	return async (ctx: ExtensionContext, signal?: AbortSignal) => {
		if (used || held.size) throw new Error("Evaluation owner unavailable.");
		used = true;
		const selected = (deps.resolveConfig ?? resolveRuntimeReviewConfig)(ctx);
		if (
			!selected.model ||
			!selected.reviewerModelPolicy?.candidates.includes(selected.model)
		)
			throw new Error("Evaluation model unavailable.");
		const parts = selected.model.split("/");
		const provider = parts.shift() ?? "";
		const id = parts.join("/");
		if (!modelId(provider) || !modelId(id))
			throw new Error("Evaluation model unavailable.");
		const pinned = { ...selected, timeoutMs: 180000, fallbackModels: [] };
		const configurationSha256 = digest(JSON.stringify(pinned));
		const modelPolicy = {
			authorIdentity: selected.reviewerModelPolicy.authorIdentity,
			sha256: digest(JSON.stringify(selected.reviewerModelPolicy)),
		};
		const cases = [];
		let stop = false;
		for (const caseId of EVALUATION_SMOKE_CASES) {
			if (signal?.aborted || stop) break;
			const value = evaluationCase(caseId);
			if (value.partition !== "tuning")
				throw new Error("Evaluation partition refused.");
			const start = performance.now();
			const runId = randomUUID();
			const owner: EvaluationOwnership = { pending: [] };
			let workspace: EvaluationWorkspace | undefined;
			let diagnostics: EvaluationWorkspace | undefined;
			let fixture: EvaluationFixture | undefined;
			let toolchain: EvaluationToolchain | undefined;
			let sdkResult: ReviewerResult | undefined;
			let capturedResult: ReviewerResult | undefined;
			let dispatched: PrReviewDispatchResult | undefined;
			let prompt: EvaluationPromptMetrics | undefined;
			let workerAttempts = 0;
			let executionAttempts = 0;
			let system = "";
			let capturePrefix = "";
			let unchanged = false;
			let refused = false;
			let cleanupConfirmed = false;
			const state = createPrGateState();
			try {
				workspace = await createEvaluationWorkspace();
				owner.fixture = workspace;
				diagnostics = await createEvaluationWorkspace();
				owner.diagnostics = diagnostics;
				await mkdir(diagnostics.cwd, { mode: 0o700 });
				fixture = await populateEvaluationFixture(value, workspace);
				toolchain = await copyEvaluationToolchain(workspace, qualityRoot);
				const sourceWorkspace = workspace;
				const sourceFixture = fixture;
				owner.verifyFixture = async () => {
					await assertEvaluationFixtureUnchanged(
						sourceWorkspace,
						sourceFixture,
					);
					unchanged = true;
				};
				const failureDirectory = diagnostics.cwd;
				const launcher = createSdkReviewerLauncher(() => pi.getAllTools(), {
					...deps.sdk,
					evaluation: "bounded-v1",
					spawnProcess: ((
						command: string,
						args: readonly string[] = [],
						options: SpawnOptions = {},
					) => {
						if (++workerAttempts !== 1)
							throw new Error("Evaluation second worker refused.");
						return (deps.spawnProcess ?? spawn)(command, args, {
							...options,
							env: {
								...options?.env,
								PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR: join(
									failureDirectory,
									"safe-output",
								),
							},
						});
					}) as typeof spawn,
				});
				const inner = createReviewerExecution({
					getPromptsDir: () => join(qualityRoot, "src/pr-gate/prompts"),
					failureDirectory,
					renderSystemPrompt: (...args) => {
						system = renderSystemPrompt(...args);
						return system;
					},
					renderTaskTemplate: (...args) => {
						const task = renderTaskTemplate(...args);
						prompt = evaluationPromptMetrics(task, system);
						if (
							!checkReviewerPromptBudget(task, pinned).ok ||
							prompt.combinedChars > 100000
						)
							throw new Error("Evaluation prompt budget refused.");
						return task;
					},
					bindHostSpawner: (originalContext, input) => {
						capturePrefix = input.cwd;
						const bound = launcher(originalContext, input);
						return async (...args) => {
							sdkResult = await bound(...args);
							owner.sdk = sdkResult[EVALUATION_CLEANUP];
							if (sdkResult[PENDING_REVIEW_CLEANUP])
								owner.pending.push(sdkResult[PENDING_REVIEW_CLEANUP]);
							return sdkResult;
						};
					},
				});
				const immutable = createImmutableReviewerExecution(inner, {
					onOwnedCleanup: (cap) => {
						owner.capture = cap;
					},
				});
				const dispatch = (deps.createDispatch ?? createPrReviewDispatch)({
					reviewConfig: pinned,
					loadReviewValidationPolicy: validationPolicy,
					writeAssessment: (assessment) =>
						writeReviewerAssessment(assessment, failureDirectory),
					log: () => {},
					reviewerExecution: {
						runAttempt: async (...args) => {
							if (++executionAttempts !== 1)
								throw new Error("Evaluation second execution refused.");
							capturedResult = await immutable.runAttempt(...args);
							if (capturedResult[PENDING_REVIEW_CLEANUP])
								owner.pending.push(capturedResult[PENDING_REVIEW_CLEANUP]);
							return capturedResult;
						},
					},
				});
				dispatched = await dispatch.dispatch({
					runId,
					capturedHeadSha: fixture.head,
					baseRef: fixture.base,
					reviewBrief: buildReviewBrief([], {
						version: 1,
						task: "Review the proposed behavior change against the baseline contract and its callers. Report introduced, reachable defects with concrete trigger and impact; keep unrelated pre-existing observations advisory.",
					}),
					ctx: { ...ctx, cwd: workspace.cwd },
					state,
					pi,
					signal,
				});
				if (dispatched[PENDING_REVIEW_CLEANUP])
					owner.pending.push(dispatched[PENDING_REVIEW_CLEANUP]);
				owner.assessment = dispatched[RETAINED_ASSESSMENT];
			} catch {
				refused = true;
			} finally {
				state.tokens.clear();
				try {
					await settleEvaluationOwnership(owner);
					cleanupConfirmed = true;
				} catch {
					stop = true;
				}
			}
			const sdk = safeSdk(sdkResult);
			const observation = sdkResult?.evaluationObservation;
			const outcome = dispatched?.outcome;
			const lifecycle =
				sdkResult?.terminationConfirmed === true &&
				sdkResult.exitCode === 0 &&
				!sdkResult.timedOut &&
				!sdkResult.outputOverflowed &&
				capturedResult?.terminationConfirmed === true;
			const identity =
				sdk &&
				canonicalReviewerModel(reviewerModelIdentifier(sdk.model)) ===
					canonicalReviewerModel(selected.model) &&
				sdk.evaluationDigest === observation?.configurationDigest &&
				outcome?.runId === runId &&
				outcome.headSha === fixture?.head &&
				outcome.identityStatus === "CONFIRMED" &&
				outcome.decisionSource === "EXECUTED_REVIEW";
			const valid =
				cleanupConfirmed &&
				unchanged &&
				!refused &&
				!signal?.aborted &&
				workerAttempts === 1 &&
				executionAttempts === 1 &&
				lifecycle &&
				identity &&
				evaluationObservationValid(observation);
			const proof = capturedResult?.[VALIDATION_EVIDENCE];
			const nativeValidation =
				proof?.runId === runId &&
				proof.headSha === fixture?.head &&
				/^[a-f0-9]{64}$/.test(proof.planDigest)
					? { planDigest: proof.planDigest, ...proof.validation }
					: null;
			const complete =
				valid &&
				nativeValidation?.status === "PASS" &&
				outcome?.validationStatus === "PASS" &&
				outcome.scopeStatus === "COMPLETE" &&
				outcome.reviewStatus !== "CANNOT_REVIEW" &&
				dispatched?.report !== null;
			if (
				!cleanupConfirmed ||
				(workerAttempts &&
					(!lifecycle || !evaluationObservationValid(observation) || !identity))
			)
				stop = true;
			const result = fixture
				? projectEvaluationRecord(
						value,
						fixture,
						dispatched?.report ?? null,
						!cleanupConfirmed
							? "INVALID_UNKNOWN"
							: complete
								? "COMPLETE"
								: "INCOMPLETE",
						[workspace?.cwd ?? "", capturePrefix].filter(Boolean),
					)
				: null;
			const usage = sdkResult?.usage;
			const terminalUsage =
				usage &&
				/^↑\d+ ↓\d+ \$\d+\.\d{4}$/.test(usage) &&
				Buffer.byteLength(usage) <= 128
					? usage
					: null;
			const output = {
				caseId,
				runId,
				configurationSha256,
				modelPolicy,
				result,
				refused,
				cleanupConfirmed,
				workerAttempts,
				elapsedMs: Math.max(0, Math.round(performance.now() - start)),
				prompt: prompt ?? null,
				sdk: sdk ?? null,
				transport: observation ?? null,
				nativeValidation,
				outcome: outcome
					? {
							observedMarkdownStatus: outcome.observedMarkdownStatus,
							reviewStatus: outcome.reviewStatus,
							validationStatus: outcome.validationStatus,
							scopeStatus: outcome.scopeStatus,
							blockingFindingCount: outcome.blockingFindingCount,
							publishEligible: outcome.publishEligible,
						}
					: null,
				toolchain: toolchain ?? null,
				terminalUsage: {
					scope: "LAST_ASSISTANT_MESSAGE_SDK_REPORT_ONLY",
					value: terminalUsage,
				},
				aggregateCost: "UNKNOWN",
			};
			if (Buffer.byteLength(JSON.stringify(output)) > MAX_RECORD_BYTES)
				cases.push({
					caseId,
					runId,
					status: "REFUSED_OUTPUT_BUDGET",
					workerAttempts,
					cleanupConfirmed,
				});
			else cases.push(output);
			if (!cleanupConfirmed) break;
		}
		const output = Object.freeze({
			version: 1,
			kind: "TUNING_SMOKE_ONLY",
			ownershipHeld: held.size > 0,
			heldoutModelCases: 0,
			requestedCases: 2,
			attemptedCases: cases.length,
			stopped: stop || Boolean(signal?.aborted),
			cases: Object.freeze(cases),
			aggregateCost: "UNKNOWN",
		});
		if (Buffer.byteLength(JSON.stringify(output)) > MAX_RECORD_BYTES)
			return Object.freeze({
				version: 1,
				kind: "TUNING_SMOKE_ONLY",
				status: "REFUSED_OUTPUT_BUDGET",
				ownershipHeld: held.size > 0,
				requestedCases: 2,
				attemptedCases: cases.length,
				heldoutModelCases: 0,
				stopped: stop,
				aggregateCost: "UNKNOWN",
			});
		return output;
	};
}
