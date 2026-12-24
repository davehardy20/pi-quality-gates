import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createReviewDeadline,
	type ReviewDeadline,
} from "../shared/review-deadline.js";
import {
	isEligibleReviewerModel,
	reviewerModelIdentifier,
} from "../shared/reviewer-model-policy.js";
import {
	createValidationManifest,
	createValidationReceiptObserver,
} from "./required-validation.js";
import { TERMINAL_ASSESSMENT } from "./review-observations.js";
import {
	createBoundedLineProcessor,
	type ReviewerAttemptInput,
	type ReviewerResult,
	type SdkObservedStartupIdentity,
	spawnReviewer,
} from "./reviewer.js";
import { CLOSED_REVIEWER_SAFE_TOOLS } from "./reviewer-closed-session.js";
import {
	createEvaluationConfiguration,
	EVALUATION_CLEANUP,
	EVALUATION_LIMITS,
	type EvaluationObservation,
	evaluationConfigurationDigest,
	evaluationObservationValid,
	parseEvaluationObservation,
	validateEvaluationConfiguration,
} from "./reviewer-evaluation.js";
import {
	isRetryableProviderFailureKind,
	type RetryableProviderFailureKind,
} from "./reviewer-provider-failure.js";
import {
	PENDING_REVIEW_CLEANUP,
	validationEvidence,
} from "./validation-runtime.js";

const entries = {
	auth: "dist/core/auth-storage.js",
	models: "dist/core/model-runtime.js",
	settings: "dist/core/settings-manager.js",
	sessions: "dist/core/session-manager.js",
	extensions: "dist/core/extensions/loader.js",
	sdk: "dist/core/sdk.js",
};
const customNames = CLOSED_REVIEWER_SAFE_TOOLS;
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
function fail(): never {
	throw new Error("Closed SDK reviewer refused.");
}

/** Bounded, no-follow descriptor snapshot of a public runtime/source file.
 * File observations are not actual loaded-image/native-origin attestation. */
function snapshot(file: string, retain = false) {
	const canonical = realpathSync(file);
	const expected = lstatSync(canonical);
	const fd = openSync(
		canonical,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.ino !== expected.ino ||
			before.dev !== expected.dev ||
			before.size > (retain ? 1_048_576 : 268_435_456)
		)
			fail();
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(65_536);
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (!count) break;
			total += count;
			if (total > before.size) fail();
			hash.update(buffer.subarray(0, count));
			if (retain) chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		const after = fstatSync(fd);
		if (
			total !== before.size ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs ||
			realpathSync(file) !== canonical
		)
			fail();
		return {
			path: canonical,
			sha256: hash.digest("hex"),
			bytes: Buffer.concat(chunks),
		};
	} finally {
		closeSync(fd);
	}
}
function metadata(root: string) {
	return JSON.parse(
		snapshot(join(root, "package.json"), true).bytes.toString("utf8"),
	);
}
function sdkRootFromParent(): string {
	const script = process.argv[1] ? realpathSync(process.argv[1]) : fail();
	for (const tail of ["dist/bundle/cli.js", "dist/cli.js"]) {
		if (script.endsWith(`/${tail}`)) return script.slice(0, -tail.length - 1);
	}
	return fail();
}
function contains(root: string, target: string): boolean {
	const suffix = relative(root, target);
	return (
		!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`)
	);
}

/** Directory (inside the registered package, repository-relative) whose files
 * provide the closed reviewer's own safe tools. */
const CLOSED_TOOL_SOURCE_SEGMENTS = ["src", "extensions"];

/** True when a changed path could supply the reviewer's own tool code.
 *
 * A captured review checkout lives outside the source repository, so containment
 * alone no longer separates the reviewer from the tree under review. This keeps
 * that separation for the repository that registers the closed reviewer's tools:
 * if the change under review touches the directory those tools are loaded from,
 * the reviewer would be running code the review is judging, so the caller must
 * refuse. Deliberately coarse: it covers the whole tool-source directory rather
 * than an import closure, and so errs towards refusal. Narrowing it to the
 * import closure of the registered tool source is a known follow-up. */
function changedTouchReviewerToolSource(
	changed: readonly string[],
	sourceCwd: string,
	toolRoot: string,
): boolean {
	const packageRoot = relative(sourceCwd, toolRoot);
	if (isAbsolute(packageRoot) || packageRoot.startsWith(`..${sep}`))
		return false;
	const prefix = join(packageRoot, ...CLOSED_TOOL_SOURCE_SEGMENTS) + sep;
	return changed.some((file) => {
		const normalized = file.split("/").join(sep);
		return normalized.startsWith(prefix);
	});
}

export type { SdkObservedStartupIdentity } from "./reviewer.js";

export interface SdkReviewerLauncherDependencies {
	/** Fixture seams, not admission/origin providers or tool arguments. */
	resolveSdkRoot?: () => string;
	spawnProcess?: typeof spawn;
	bootstrapRoot?: string;
	/** Fixture seam for the parent of the owned bootstrap root; the short-path bound still applies. */
	bootstrapTemporaryRoot?: () => string;
	/** Owner-only optional evaluator; no public/repository/model configuration. */
	evaluation?: "bounded-v1";
	removeEvaluationRoot?: typeof rm;
}

/** Capture this registered implementation before a later review changes its
 * checkout. No SDK import, credential access, process or model starts here. */
export function createSdkReviewerLauncher(
	getToolInfos: () => readonly unknown[],
	deps: SdkReviewerLauncherDependencies = {},
) {
	const evaluating = deps.evaluation === "bounded-v1";
	const packageRoot =
		deps.bootstrapRoot ?? fileURLToPath(new URL("../../", import.meta.url));
	let bootstrap:
		| {
				worker: ReturnType<typeof snapshot>;
				session: ReturnType<typeof snapshot>;
				providerFailure: ReturnType<typeof snapshot>;
				validation: ReturnType<typeof snapshot>;
				evaluation?: ReturnType<typeof snapshot>;
		  }
		| undefined;
	try {
		if (deps.evaluation !== undefined && !evaluating) fail();
		bootstrap = {
			...(evaluating
				? {
						evaluation: snapshot(
							join(packageRoot, "src/pr-gate/reviewer-evaluation.ts"),
							true,
						),
					}
				: {}),
			validation: snapshot(
				join(packageRoot, "src/pr-gate/required-validation.ts"),
				true,
			),
			worker: snapshot(
				join(packageRoot, "src/pr-gate/reviewer-sdk-worker.mjs"),
				true,
			),
			providerFailure: snapshot(
				join(packageRoot, "src/pr-gate/reviewer-provider-failure.ts"),
				true,
			),
			session: snapshot(
				join(packageRoot, "src/pr-gate/reviewer-closed-session.ts"),
				true,
			),
		};
	} catch {
		/* Registration remains fail-closed; the tool can explain refusal. */
	}

	return (
		ctx: ExtensionContext,
		attempt: ReviewerAttemptInput,
	): typeof spawnReviewer =>
		async (
			task,
			systemPrompt,
			config,
			cwd,
			signal,
			suppliedDeadline,
			_spawn,
			failureDirectory,
		) => {
			const deadline =
				suppliedDeadline ?? createReviewDeadline(config.timeoutMs);
			let phase = "runtime-identity";
			let root: string | undefined;
			let child: ChildProcess | undefined;
			let confirmedClose = false;
			let exitCode: number | null = null;
			let exitSignal: string | null = null;
			let fault = false;
			let identity: SdkObservedStartupIdentity | undefined;
			let retryableFailure: RetryableProviderFailureKind | undefined;
			let assistantOutputObserved = false;
			let actualClose!: () => void;
			const eventualClose = new Promise<void>((done) => {
				actualClose = done;
			});
			let evaluationObservation: EvaluationObservation | undefined;
			let ownedCleanup: { discard(): Promise<void> } | undefined;
			let priorCleanup: Promise<void> | undefined;
			let rootCleanup: Promise<void> | undefined;
			const finish = (value: ReviewerResult) =>
				evaluating ? finishEvaluation(value) : finishClosed(value);
			const discardRoot = (): Promise<void> => {
				const target = root;
				if (!target) return Promise.resolve();
				if (!rootCleanup) {
					rootCleanup = (async () => {
						if (child && !confirmedClose) await eventualClose;
						await rm(target, { recursive: true, force: true }).catch(() => {});
						if (root === target) root = undefined;
					})();
				}
				return rootCleanup;
			};
			async function finishClosed(
				value: ReviewerResult,
			): Promise<ReviewerResult> {
				const target = root;
				if (!target) return value;
				const { sidecarPath, ...withoutRootSidecar } = value;
				const result: ReviewerResult =
					sidecarPath === target ? withoutRootSidecar : value;
				const cleanup = discardRoot();
				if (child && !confirmedClose) {
					const prior = result[PENDING_REVIEW_CLEANUP];
					return {
						...result,
						[PENDING_REVIEW_CLEANUP]: prior
							? Promise.all([prior, cleanup]).then(() => {})
							: cleanup,
					};
				}
				await cleanup;
				return result;
			}
			async function finishEvaluation(
				value: ReviewerResult,
			): Promise<ReviewerResult> {
				priorCleanup = value[PENDING_REVIEW_CLEANUP];
				if (!ownedCleanup)
					return { ...value, report: null, [TERMINAL_ASSESSMENT]: undefined };
				const previousRoot = root;
				const cleanup = ownedCleanup.discard();
				void cleanup.catch(() => {});
				const pending = (): ReviewerResult => ({
					report: null,
					rawOutput: "",
					stderr: "Evaluation cleanup pending; owned resources retained.",
					exitCode: 1,
					timedOut: value.timedOut,
					command: "[evaluation cleanup]",
					terminationConfirmed: confirmedClose,
					[EVALUATION_CLEANUP]: ownedCleanup,
					[PENDING_REVIEW_CLEANUP]: cleanup,
					evaluationObservation,
				});
				if (child && !confirmedClose) return pending();
				try {
					await cleanup;
				} catch {
					return pending();
				}
				return {
					...value,
					sidecarPath:
						value.sidecarPath === previousRoot ? undefined : value.sidecarPath,
					[EVALUATION_CLEANUP]: ownedCleanup,
					evaluationObservation,
				};
			}
			const guard = () => {
				if (fault || signal?.aborted || deadline.remainingMs() <= 0) fail();
			};
			try {
				guard();
				if (!bootstrap || realpathSync(cwd) !== cwd || cwd !== attempt.cwd)
					fail();
				const manifest =
					attempt.requiredValidation &&
					createValidationManifest(
						attempt.requiredValidation,
						attempt.requiredValidation.calls.map((call) => call.request),
					);
				if (
					(attempt.requiredValidationRequests?.length && !manifest) ||
					(manifest &&
						(JSON.stringify(manifest) !==
							JSON.stringify(attempt.requiredValidation) ||
							manifest.checkoutRoot !== cwd))
				)
					fail();
				const sdkRoot = realpathSync(
					(deps.resolveSdkRoot ?? sdkRootFromParent)(),
				);
				const sdkMetadata = metadata(sdkRoot);
				if (
					sdkMetadata.name !== "@earendil-works/pi-coding-agent" ||
					!["1.3.0", "1.7.0", "1.9.0", "1.9.1", "1.10.0"].includes(
						sdkMetadata.version,
					) ||
					(evaluating && sdkMetadata.version === "1.10.0")
				)
					fail();
				const sdkVersion: SdkObservedStartupIdentity["sdkVersion"] =
					sdkMetadata.version;
				const node = snapshot(realpathSync(process.execPath));
				const hashes = Object.fromEntries(
					Object.entries(entries).map(([key, file]) => [
						key,
						snapshot(join(sdkRoot, file)).sha256,
					]),
				);
				phase = "registered-tool-source";
				const infos = getToolInfos().filter(record);
				const sources = customNames.map((name) => {
					const info = infos.find((item) => item.name === name);
					if (
						!record(info?.sourceInfo) ||
						info.sourceInfo.scope !== "user" ||
						typeof info.sourceInfo.path !== "string"
					)
						fail();
					return realpathSync(info.sourceInfo.path);
				});
				if (new Set(sources).size !== 1) fail();
				const tool = snapshot(sources[0]);
				const toolRoot = dirname(dirname(dirname(tool.path)));
				const sourceCwd = realpathSync(attempt.sourceCwd ?? cwd);
				if (
					metadata(toolRoot).name !== "@davehardy20/pi-safe-tools" ||
					contains(cwd, toolRoot) ||
					contains(cwd, sdkRoot)
				)
					fail();
				// The host bridge reviews an owned captured checkout, so the live authority
				// (`sourceCwd`) is the repository being reviewed and may itself hold the
				// reviewer's runtime. An SDK inside that repository is always refused: the
				// reviewer would run SDK code from the tree it is judging, and no diff rule
				// can establish otherwise. The registered tool root is refused under the same
				// aim, but a review of that repository is still possible while the change
				// under review cannot supply those tools. Review filters may hide the tool
				// source from `files`, so admission reads the unfiltered inventory.
				if (contains(sourceCwd, sdkRoot)) fail();
				if (
					contains(sourceCwd, toolRoot) &&
					changedTouchReviewerToolSource(
						attempt.changedPaths ?? attempt.files,
						sourceCwd,
						toolRoot,
					)
				)
					fail();
				const contextGuard = snapshot(
					join(toolRoot, "src/extensions/secret-guard.ts"),
				);
				phase = "selected-model";
				const selector =
					config.model ??
					(ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");
				const slash = selector.indexOf("/");
				if (slash < 1 || selector.length > 512) fail();
				const registry = ctx.modelRegistry as unknown as {
					find(provider: string, id: string): unknown;
					getApiKeyAndHeaders(model: unknown): Promise<unknown>;
					getRegisteredNativeProvider?(provider: string): unknown;
					getRegisteredProviderConfig?(provider: string): unknown;
				};
				if (
					typeof registry?.find !== "function" ||
					typeof registry.getApiKeyAndHeaders !== "function"
				)
					fail();
				const provider = selector.slice(0, slash);
				const providerConfig = registry.getRegisteredProviderConfig?.(provider);
				if (
					registry.getRegisteredNativeProvider?.(provider) !== undefined ||
					(record(providerConfig) &&
						typeof providerConfig.streamSimple === "function")
				)
					fail();
				const selected = registry.find(provider, selector.slice(slash + 1));
				if (
					!record(selected) ||
					typeof selected.baseUrl !== "string" ||
					typeof selected.provider !== "string" ||
					typeof selected.id !== "string" ||
					!reviewerModelIdentifier(selected)
				)
					fail();
				const modelIdentity = { provider: selected.provider, id: selected.id };
				if (
					config.reviewerModelPolicy &&
					!isEligibleReviewerModel(
						reviewerModelIdentifier(selected),
						config.reviewerModelPolicy,
					)
				)
					fail();
				const recipient = new URL(selected.baseUrl);
				if (
					recipient.protocol !== "https:" ||
					recipient.username ||
					recipient.password ||
					recipient.search ||
					recipient.hash
				)
					fail();
				const copySelectedModel = () =>
					Object.fromEntries(
						[
							"type",
							"provider",
							"id",
							"name",
							"api",
							"reasoning",
							"input",
							"cost",
							"contextWindow",
							"maxTokens",
							"compat",
							"thinkingLevelMap",
							"promptCache",
							"samplingParams",
							"samplingParamsByThinkingLevel",
							"baseUrl",
						]
							.filter((key) => selected[key] !== undefined)
							.map((key) => [key, selected[key]]),
					);
				const model: Record<string, unknown> = evaluating
					? {}
					: copySelectedModel();
				const correlationId = randomUUID();
				// Validate the supported plain model shape before borrowing credentials.
				const evaluation =
					evaluating && bootstrap.evaluation
						? createEvaluationConfiguration(
								selected,
								bootstrap.evaluation.sha256,
								correlationId,
							)
						: undefined;
				if (evaluating && !evaluation) fail();
				const evaluationDigest =
					evaluation && evaluationConfigurationDigest(evaluation);
				phase = "model-authentication";
				guard();
				// The borrowed host auth API may maintain its own credential cache.
				// Waiting is bounded; this does not claim to forcibly cancel that API.
				const auth = await bounded(
					registry.getApiKeyAndHeaders(selected),
					deadline,
					signal,
				);
				guard();
				if (
					!record(auth) ||
					auth.ok !== true ||
					typeof auth.apiKey !== "string" ||
					!auth.apiKey
				)
					fail();
				const resolvedRecipient = new URL(
					typeof auth.baseUrl === "string" ? auth.baseUrl : recipient.href,
				);
				if (
					resolvedRecipient.href.replace(/\/$/, "") !==
					recipient.href.replace(/\/$/, "")
				)
					fail();
				const headers = {
					...(record(selected.headers) ? selected.headers : {}),
					...(record(auth.headers) ? auth.headers : {}),
				};
				// Authentication used the original selected object; only the worker copy is clamped.
				if (evaluation) {
					Object.assign(model, copySelectedModel());
					validateEvaluationConfiguration(
						evaluation,
						model,
						bootstrap.evaluation?.sha256 ?? "",
						correlationId,
					);
					model.maxTokens = Math.min(
						Number(model.maxTokens),
						EVALUATION_LIMITS.completionTokens,
					);
				}
				phase = "owned-bootstrap";
				// The worker makes this private root its TMPDIR before SDK import.
				// Leave room for validation fixtures' nested Unix socket paths, even
				// when the caller's platform TMPDIR is already close to their limit.
				const temporary = realpathSync(
					deps.bootstrapTemporaryRoot
						? deps.bootstrapTemporaryRoot()
						: process.platform === "win32"
							? tmpdir()
							: "/tmp",
				);
				root = realpathSync(await mkdtemp(join(temporary, "qgr-")));
				if (evaluating) {
					const ownedRoot = root;
					let settled: Promise<void> | undefined;
					ownedCleanup = Object.freeze({
						discard: () =>
							(settled ??= (async () => {
								if (child && !confirmedClose) await eventualClose;
								await priorCleanup;
								try {
									await (deps.removeEvaluationRoot ?? rm)(ownedRoot, {
										recursive: true,
										force: true,
									});
								} catch {
									throw new Error("Evaluation owned cleanup failed.");
								}
								if (root === ownedRoot) root = undefined;
							})()),
					});
				}

				if (
					process.platform !== "win32" &&
					Buffer.byteLength(root, "utf8") > 32
				)
					fail();
				const boot = join(root, "bootstrap");
				await mkdir(boot, { mode: 0o700 });
				await writeFile(join(boot, "package.json"), '{"type":"module"}', {
					flag: "wx",
					mode: 0o400,
				});
				await writeFile(
					join(boot, "reviewer-sdk-worker.mjs"),
					bootstrap.worker.bytes,
					{ flag: "wx", mode: 0o400 },
				);
				await writeFile(
					join(boot, "reviewer-closed-session.ts"),
					bootstrap.session.bytes,
					{ flag: "wx", mode: 0o400 },
				);
				await writeFile(
					join(boot, "reviewer-provider-failure.ts"),
					bootstrap.providerFailure.bytes,
					{ flag: "wx", mode: 0o400 },
				);
				await writeFile(
					join(boot, "required-validation.ts"),
					bootstrap.validation.bytes,
					{ flag: "wx", mode: 0o400 },
				);
				if (evaluation && bootstrap.evaluation)
					await writeFile(
						join(boot, "reviewer-evaluation.ts"),
						bootstrap.evaluation.bytes,
						{ flag: "wx", mode: 0o400 },
					);
				const packet = {
					version: 1,
					mode: "review" as const,
					correlationId,
					...(evaluation ? { evaluation } : {}),
					remainingMs: deadline.remainingMs(),
					cwd,
					agentDir: root,
					sdkRoot,
					hashes,
					nodeSha256: node.sha256,
					toolSource: tool.path,
					toolSha256: tool.sha256,
					guardSha256: contextGuard.sha256,
					model,
					auth: {
						apiKey: auth.apiKey,
						headers,
						baseUrl: resolvedRecipient.href,
					},
					task,
					systemPrompt,
					requiredVitestCalls: attempt.requiredVitestCalls,
					requiredValidation: manifest,
				};
				if (Buffer.byteLength(JSON.stringify(packet)) > 2_097_152) fail();
				const environment: Record<string, string> = {
					NODE_DISABLE_COMPILE_CACHE: "1",
					JITI_FS_CACHE: "false",
					TMPDIR: temporary,
				};
				for (const name of [
					"HOME",
					"PATH",
					"LANG",
					"LC_ALL",
					"USER",
					"LOGNAME",
				]) {
					const value = process.env[name];
					if (value !== undefined) environment[name] = value;
				}
				const proofObserver =
					manifest &&
					createValidationReceiptObserver(manifest, packet.correlationId);
				const observer = createBoundedLineProcessor(1_048_576, (line) => {
					try {
						const event: unknown = JSON.parse(line);
						proofObserver?.observe(event, Boolean(identity));
						if (
							record(event) &&
							event.type === "message_end" &&
							record(event.message) &&
							event.message.role === "assistant"
						)
							assistantOutputObserved = true;
						if (record(event) && event.type === "reviewer_retryable_failure") {
							if (
								!identity ||
								evaluating ||
								retryableFailure ||
								event.version !== 1 ||
								event.correlationId !== packet.correlationId ||
								event.assistantStarted !== true ||
								event.toolExecutionObserved !== false ||
								!isRetryableProviderFailureKind(event.kind) ||
								Object.keys(event).sort().join(",") !==
									"assistantStarted,correlationId,kind,toolExecutionObserved,type,version"
							) {
								fault = true;
								return;
							}
							retryableFailure = event.kind;
							return;
						}
						if (
							record(event) &&
							event.type === "reviewer_evaluation_observation"
						) {
							if (
								!evaluating ||
								!identity ||
								evaluationObservation ||
								event.correlationId !== correlationId ||
								Object.keys(event).sort().join(",") !==
									"correlationId,observation,type"
							) {
								fault = true;
								return;
							}
							evaluationObservation = parseEvaluationObservation(
								event.observation,
								evaluationDigest ?? "",
							);
							if (!evaluationObservation) fault = true;
							return;
						}
						if (!record(event) || event.type !== "reviewer_startup_identity")
							return;
						if (
							identity ||
							event.version !== 2 ||
							event.mode !== packet.mode ||
							event.correlationId !== packet.correlationId ||
							event.resourcePolicy !== "closed-sdk-v1" ||
							event.evaluationDigest !== evaluationDigest ||
							event.sdkRoot !== sdkRoot ||
							event.sdkVersion !== sdkMetadata.version ||
							!record(event.model) ||
							event.model.provider !== selected.provider ||
							event.model.id !== selected.id ||
							event.nodeSha256 !== node.sha256 ||
							event.toolSource !== tool.path ||
							event.toolSha256 !== tool.sha256 ||
							event.guardSha256 !== contextGuard.sha256 ||
							JSON.stringify(event.hashes) !== JSON.stringify(hashes) ||
							!Array.isArray(event.tools) ||
							JSON.stringify([...event.tools].sort()) !==
								JSON.stringify(
									["read", "grep", "find", "ls", ...customNames].sort(),
								)
						) {
							fault = true;
							return;
						}
						// Retain only validated observations, never arbitrary worker fields.
						identity = {
							type: "reviewer_startup_identity",
							version: 2,
							mode: packet.mode,
							correlationId: packet.correlationId,
							resourcePolicy: "closed-sdk-v1",
							...(evaluationDigest ? { evaluationDigest } : {}),
							sdkRoot,
							sdkVersion,
							model: modelIdentity,
							hashes,
							nodeSha256: node.sha256,
							toolSource: tool.path,
							toolSha256: tool.sha256,
							guardSha256: contextGuard.sha256,
							tools: ["read", "grep", "find", "ls", ...customNames],
						};
					} catch {
						/* Non-event stdout is never a startup identity. */
					}
				});
				const spawnSdk: typeof spawn = ((
					command: string,
					args: string[],
					options: object,
				) => {
					child = (deps.spawnProcess ?? spawn)(command, args, {
						...options,
						stdio: ["ignore", "pipe", "pipe", "ipc"],
					});
					const process = child;
					process.on("error", () => {
						fault = true;
					});
					process.once("close", (code, closedSignal) => {
						confirmedClose = true;
						actualClose();
						exitCode = code;
						exitSignal = closedSignal;
						observer.flush();
						proofObserver?.close();
					});
					process.stdout?.on("data", (chunk: Buffer) =>
						observer.append(chunk.toString()),
					);
					process.once("spawn", () => {
						try {
							guard();
							if (!process.send) fail();
							process.send(packet, (error) => {
								if (error) {
									fault = true;
									process.kill("SIGTERM");
								}
							});
						} catch {
							fault = true;
							process.kill("SIGTERM");
						}
					});
					return process;
				}) as typeof spawn;
				phase = "sdk-process";
				guard();
				const result = await spawnReviewer(
					task,
					systemPrompt,
					config,
					cwd,
					signal,
					deadline,
					spawnSdk,
					// Default diagnostics use their own private directory under the
					// parent's temp base; the short worker root may live outside it.
					failureDirectory,
					{
						command: node.path,
						args: [
							"--experimental-strip-types",
							join(boot, "reviewer-sdk-worker.mjs"),
						],
						environment,
						assistantOutputOnly: true,
						...(evaluating ? { ownedTemporaryRoot: root } : {}),
					},
				);
				if (
					!confirmedClose ||
					exitCode !== 0 ||
					exitSignal ||
					fault ||
					observer.overflowed() ||
					result.outputOverflowed ||
					result.timedOut ||
					!identity ||
					(evaluating && !evaluationObservationValid(evaluationObservation)) ||
					signal?.aborted ||
					deadline.remainingMs() <= 0
				)
					return finish({
						...result,
						[TERMINAL_ASSESSMENT]: undefined,
						report: null,
						stderr:
							result.stderr ||
							"Closed SDK startup identity or lifecycle refused.",
						sidecarPath: result.sidecarPath ?? root,
						startupIdentity: identity,
						retryableProviderFailure: undefined,
					});
				const observed = proofObserver?.finish({
					terminationConfirmed: confirmedClose,
					exitCode,
					exitSignal,
					aborted: Boolean(signal?.aborted),
					timedOut: result.timedOut,
					outputOverflowed: Boolean(result.outputOverflowed),
					remainingMs: deadline.remainingMs(),
				});
				if (retryableFailure) {
					const accepted = result.report === null && !assistantOutputObserved;
					return finish({
						...result,
						[TERMINAL_ASSESSMENT]: undefined,
						report: null,
						startupIdentity: identity,
						retryableProviderFailure: accepted
							? { version: 1, kind: retryableFailure }
							: undefined,
					});
				}
				return finish({
					...result,
					report:
						manifest?.calls.length && observed?.validation?.status !== "PASS"
							? null
							: result.report,
					startupIdentity: identity,
					...(manifest && observed?.validation
						? validationEvidence(manifest, observed.validation)
						: {}),
				});
			} catch {
				fault = true;
				if (child && !confirmedClose) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Root remains held; a signal is not evidence of closure.
					}
				}
				return finish({
					report: null,
					rawOutput: "",
					exitCode: 1,
					timedOut: deadline.remainingMs() <= 0,
					stderr: `Closed SDK reviewer refused (${phase}).`,
					command: "[closed SDK reviewer; payload omitted]",
					sidecarPath: root,
					...(child
						? { terminationConfirmed: confirmedClose, pid: child.pid }
						: {}),
				});
			} finally {
				if (root && !evaluating && (!child || confirmedClose))
					await discardRoot();
			}
		};
}

async function bounded<T>(
	operation: Promise<T>,
	deadline: ReviewDeadline,
	signal?: AbortSignal,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_resolve, reject) => {
				onAbort = () => reject(new Error("Reviewer authentication cancelled."));
				if (signal?.aborted || deadline.remainingMs() <= 0) return onAbort();
				signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(onAbort, deadline.remainingMs());
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}
