import { type ChildProcess, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import {
	createValidationManifest,
	type ValidationManifest,
} from "../src/pr-gate/required-validation.js";
import { TERMINAL_ASSESSMENT } from "../src/pr-gate/review-observations.js";
import {
	createReviewerExecution,
	renderTaskTemplate,
} from "../src/pr-gate/reviewer.js";
import {
	createEvaluationConfiguration,
	EVALUATION_CLEANUP,
	evaluationObservationValid,
} from "../src/pr-gate/reviewer-evaluation.js";
import {
	createSdkReviewerLauncher,
	type SdkReviewerLauncherDependencies,
} from "../src/pr-gate/reviewer-sdk-spawn.js";
import {
	PENDING_REVIEW_CLEANUP,
	VALIDATION_EVIDENCE,
} from "../src/pr-gate/validation-runtime.js";
import { selectIndependentReviewerModels } from "../src/shared/reviewer-model-policy.js";

// Fabricated SDK/credentials only. These tests never import the installed SDK,
// call a model, inspect private application state, or grant startup admission.
const roots: string[] = [];
const worker = fileURLToPath(
	new URL("../src/pr-gate/reviewer-sdk-worker.mjs", import.meta.url),
);
const hash = (file: string) =>
	createHash("sha256").update(readFileSync(file)).digest("hex");
const nodeSha256 = hash(realpathSync(process.execPath));
const noFallbackKey = ["$", "{PI_REVIEWER_NO_FALLBACK_AUTH}"].join("");
const report =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** fixed fixture\n### Summary\nfixed fixture";

const fixtureSafeTools = [
	"git_inspect_safe",
	"run_biome",
	"run_vitest",
	"run_typecheck",
	"run_pytest",
	"run_cargo_test",
	"run_node_test",
	"run_ruff",
];

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function importEnvironment(log: string): {
	agentDir: string;
	temporaryRoot: string;
} {
	const prefix = "import-environment:";
	const line = readFileSync(log, "utf8")
		.split("\n")
		.find((item) => item.startsWith(prefix));
	expect(line).toBeDefined();
	return JSON.parse(line?.slice(prefix.length) ?? "null");
}

function externalCode() {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "qg-external-code-")),
	);
	roots.push(directory);
	const source = join(directory, "dependency.unlisted");
	const text = "export const externalFixture = true;";
	writeFileSync(source, text);
	return { directory, source, text };
}

function fixture(
	options: {
		sdkVersion?: string;
		requiredProof?: boolean;
		proofTamper?: "drop" | "duplicate" | "foreign" | "after-answer";
		injectedExtension?: boolean;
		selectedConfig?:
			| "pass"
			| "skips"
			| "mismatch"
			| "empty"
			| "wrong-file"
			| "missing-evidence"
			| "not-run"
			| "unavailable";
		echoKey?: boolean;
		oauthOnly?: boolean;
		missingRunner?: boolean | "run_ruff";
		missingMetadata?: "run_ruff";
		socketProbe?: boolean;
		evaluationFetch?: boolean;
		evaluationObservationFirst?: boolean;
		identityModelId?: string;
		envelopeTamper?:
			| "wrong-correlation"
			| "duplicate"
			| "extra"
			| "invalid-kind"
			| "assistant-answer";
		toolEvent?: boolean;
		pendingValidation?: boolean;
		pendingPrompt?: boolean;
		assistantMessagesByModel?: Record<
			string,
			{
				stopReason?: string;
				text?: string;
				errorMessage?: string;
				diagnostics?: unknown[];
			}[]
		>;
		readPath?: unknown;
		readTool?: "read" | "grep" | "find" | "ls";
		assistantMessages?: {
			stopReason?: string;
			text?: string;
			errorMessage?: string;
			diagnostics?: unknown[];
		}[];
		extensionError?: string;
		failure?: {
			stage:
				| "import-sdk"
				| "model-runtime"
				| "create-session"
				| "prompt"
				| "dispose";
			message: string;
		};
		trailingStart?: "message_start" | "turn_start" | "agent_start";
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-sdk-worker-")));
	roots.push(root);
	const sdkRoot = join(root, "sdk");
	const workspace = join(root, "workspace");
	const agentDir = join(root, "owned");
	for (const path of [sdkRoot, workspace, agentDir])
		mkdirSync(path, { mode: 0o700 });
	writeFileSync(join(workspace, "fixed.ts"), "owned fixture data");
	for (const name of [
		"config.ts",
		"test.test.ts",
		"test.test.ts.other.test.ts",
	])
		writeFileSync(join(workspace, name), "");
	const log = join(root, "effects.log");
	const record = `import { appendFileSync } from "node:fs"; const log = ${JSON.stringify(log)}; const note = s => appendFileSync(log, s + "\\n");`;
	function file(path: string, value: string) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, value);
		return path;
	}
	file(
		join(sdkRoot, "package.json"),
		JSON.stringify({
			name: "@earendil-works/pi-coding-agent",
			version: options.sdkVersion ?? "1.3.0",
			type: "module",
		}),
	);
	const throwAt = (stage: NonNullable<typeof options.failure>["stage"]) =>
		options.failure?.stage === stage
			? `throw Object.assign(new TypeError(${JSON.stringify(options.failure.message)}), { code: "ERR_FIXTURE" });`
			: "";
	const entries = {
		auth: file(
			join(sdkRoot, "dist/core/auth-storage.js"),
			`${record} import { tmpdir } from "node:os"; note("auth-import");
			${
				options.evaluationObservationFirst
					? `
			const writeEvaluationOrder = process.stdout.write.bind(process.stdout);
			let heldRetry;
			process.stdout.write = (chunk, ...args) => {
			 let event; try {event=JSON.parse(String(chunk));} catch {return writeEvaluationOrder(chunk,...args);}
			 if(event.type==="reviewer_retryable_failure"){heldRetry=chunk;return true;}
			 if(event.type==="reviewer_evaluation_observation" && heldRetry){writeEvaluationOrder(chunk);return writeEvaluationOrder(heldRetry,...args);}
			 return writeEvaluationOrder(chunk,...args);
			};`
					: ""
			}
			${
				options.envelopeTamper
					? `
			const originalWrite = process.stdout.write.bind(process.stdout);
			process.stdout.write = (chunk, ...args) => {
				let event;
				try { event = JSON.parse(String(chunk)); } catch { return originalWrite(chunk, ...args); }
				if (event.type === "reviewer_retryable_failure") {
					${options.envelopeTamper === "wrong-correlation" ? 'event.correlationId = "wrong";' : ""}
					${options.envelopeTamper === "invalid-kind" ? 'event.kind = "invented";' : ""}
					${options.envelopeTamper === "extra" ? 'event.extra = "untrusted";' : ""}
					${options.envelopeTamper === "duplicate" ? 'originalWrite(JSON.stringify(event) + "\\n");' : ""}
					${options.envelopeTamper === "assistant-answer" ? 'originalWrite(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "not a report" }] } }) + "\\n");' : ""}
					return originalWrite(JSON.stringify(event) + "\\n", ...args);
				}
				return originalWrite(chunk, ...args);
			};`
					: ""
			}
			${
				options.identityModelId
					? `
			const write = process.stdout.write.bind(process.stdout);
			process.stdout.write = (chunk, ...args) => {
				let output = chunk;
				try { const event = JSON.parse(String(chunk)); if (event.type === "reviewer_startup_identity") { event.model.id = ${JSON.stringify(options.identityModelId)}; output = JSON.stringify(event) + "\\n"; } } catch {}
				return write(output, ...args);
			};`
					: ""
			}
			${
				options.proofTamper
					? `
      const rawProofWrite = process.stdout.write.bind(process.stdout);
      let heldProof;
      process.stdout.write = (chunk, ...args) => {
        try {
          const event = JSON.parse(String(chunk));
          if (event.type === "reviewer_validation_receipt") {
            if (${JSON.stringify(options.proofTamper)} === "drop") return true;
            if (${JSON.stringify(options.proofTamper)} === "duplicate") rawProofWrite(chunk);
            if (${JSON.stringify(options.proofTamper)} === "foreign") { event.planDigest = "f".repeat(64); chunk = JSON.stringify(event) + "\\n"; }
            if (${JSON.stringify(options.proofTamper)} === "after-answer") { heldProof = chunk; return true; }
          }
          if (event.type === "message_end" && heldProof) {rawProofWrite(chunk); return rawProofWrite(heldProof);}
        } catch {}
        return rawProofWrite(chunk, ...args);
      };`
					: ""
			}
      note("import-environment:" + JSON.stringify({ agentDir: process.env.PI_CODING_AGENT_DIR ?? null, temporaryRoot: tmpdir(), offline: process.env.PI_OFFLINE ?? null, cwd: process.cwd(), home: process.env.HOME ?? null }));
			${
				options.socketProbe
					? `
			import { lstatSync, mkdtempSync, rmSync } from "node:fs";
			import { createServer } from "node:net";
			import { join } from "node:path";
			const nested = mkdtempSync(join(tmpdir(), "pi-hyds-service-test-"));
			const socketPath = join(nested, "s.sock");
			try {
				if (Buffer.byteLength(socketPath, "utf8") > 96) throw Error("socket path exceeds 96 UTF-8 bytes");
				const server = createServer();
				await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
				note("socket-probe:" + JSON.stringify({ socketPath, socket: lstatSync(socketPath).isSocket(), mode: lstatSync(tmpdir()).mode & 0o7777, uid: lstatSync(tmpdir()).uid }));
				await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			} finally { rmSync(nested, { recursive: true, force: true }); }
			`
					: ""
			}
			export const AuthStorage = { inMemory() { note("auth-memory"); return { memory: true }; } };`,
		),
		models: file(
			join(sdkRoot, "dist/core/model-runtime.js"),
			`${record}
			import { readFileSync } from "node:fs";
			import { join } from "node:path";
			note("models-import");
			export const ModelRuntime = { async create(input) {
				if (!input.credentials.memory || input.refreshOnCreate !== false || input.allowModelNetwork !== false) throw Error("unsafe defaults");
				let resolvedBearer = false;
				if (input.modelsPath !== null) {
					if (input.modelsPath !== join(process.env.PI_CODING_AGENT_DIR, "reviewer-models.json")) throw Error("ambient model config forbidden");
					const config = JSON.parse(readFileSync(input.modelsPath, "utf8"));
					if (JSON.stringify(config) !== JSON.stringify({ providers: { fixture: { apiKey: ${JSON.stringify(noFallbackKey)} } } })) throw Error("unexpected model config");
					if (process.env.PI_REVIEWER_NO_FALLBACK_AUTH !== undefined) throw Error("fallback auth forbidden");
					resolvedBearer = true;
					note("resolved-bearer-config");
				}
				note("model-memory");
				${throwAt("model-runtime")}
				const acceptsKey = !${Boolean(options.oauthOnly)} || resolvedBearer;
				return {
					registerProvider() { throw Error("ambient provider refresh forbidden"); },
					async setRuntimeApiKey(provider, key) { note("key-bound"); this.key = key; },
					getProvider(provider) { return provider === "fixture" ? { auth: ${options.oauthOnly ? "{ oauth: {} }" : "{ apiKey: {} }"} } : undefined; },
					hasConfiguredAuth() { return acceptsKey && !!this.key; },
					async checkAuth() { return this.hasConfiguredAuth() ? { type: "api_key" } : undefined; },
					async getAuth() { return this.hasConfiguredAuth() ? { auth: Object.fromEntries([["apiKey", this.key]]) } : undefined; },
					getModel() { throw Error("implicit model lookup forbidden"); }
				};
			} };`,
		),
		settings: file(
			join(sdkRoot, "dist/core/settings-manager.js"),
			`${record} export const SettingsManager = { inMemory(settings) { note("settings-memory"); return settings; } };`,
		),
		sessions: file(
			join(sdkRoot, "dist/core/session-manager.js"),
			`${record} export const SessionManager = { inMemory(cwd) { note("session-memory"); return { cwd }; } };`,
		),
		extensions: file(
			join(sdkRoot, "dist/core/extensions/loader.js"),
			`${record}
			export const createExtensionRuntime = () => ({});
			export async function loadExtensions(paths) {
				note("explicit-tools");
				return { errors: ${JSON.stringify(options.extensionError ? [{ error: options.extensionError }] : [])}, extensions: [
					{ resolvedPath: paths[0], tools: new Map(${JSON.stringify(fixtureSafeTools)}.filter(name => !${Boolean(options.missingRunner)} || name !== ${JSON.stringify(options.missingRunner === "run_ruff" ? "run_ruff" : "run_node_test")}).map(name => [name, { definition: {
						name,
						parameters: { type: "object", properties: ${options.selectedConfig === "unavailable" ? "{}" : '{ config: { type: "string" } }'} },
						execute: async () => {
						${options.pendingValidation ? 'process.stdout.write(JSON.stringify({ type: "fixture_validation_started" }) + "\\n"); await new Promise(() => {});' : ""}
						return ({ details: {
							toolName: name, cwd: ${JSON.stringify(workspace)},
							command: ${JSON.stringify(options.selectedConfig === "mismatch" ? "vitest run test.test.ts" : "vitest run --reporter=verbose --config config.ts test.test.ts")},
							exitCode: 0, success: true, timedOut: false, aborted: false, spawnError: false,
							validation: { passed: true }, requestedTimeoutMs: 1000, effectiveTimeoutMs: 1000, elapsedMs: 1,
							vitestCollection: ${JSON.stringify(
								options.selectedConfig === "missing-evidence"
									? null
									: {
											version: 1,
											source: "vitest-json-reporter",
											status:
												options.selectedConfig === "empty"
													? "empty"
													: "complete",
											request: {
												cwd: workspace,
												config:
													options.selectedConfig === "mismatch"
														? "other.ts"
														: "config.ts",
												paths: ["test.test.ts"],
												testNamePattern: null,
											},
											files:
												options.selectedConfig === "empty"
													? []
													: [
															{
																path:
																	options.selectedConfig === "wrong-file"
																		? "test.test.ts.other.test.ts"
																		: "test.test.ts",
																passed:
																	options.selectedConfig === "skips" ? 0 : 1,
																failed: 0,
																skipped:
																	options.selectedConfig === "skips" ? 1 : 0,
																todo: 0,
															},
														],
											reportBytes: 512,
											reportSha256: "a".repeat(64),
										},
							)},
						} }); },
					} }])) },
					{ path: paths[1], resolvedPath: paths[1], sourceInfo: {}, handlers: new Map([["context", [async event => ({ messages: event.messages })]]]), tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map() }
				] };
			}`,
		),
		sdk: file(
			join(sdkRoot, "dist/core/sdk.js"),
			`${record}
			import { readFileSync, readdirSync } from "node:fs";
			${throwAt("import-sdk")}
			export function createReadOnlyTools() {
				return ["read", "grep", "find", "ls"].map(name => ({
					name,
					execute: async (_id, params) => {
						note(name + ":" + params.path);
						const text = name === "read" ? readFileSync(params.path, "utf8") : readdirSync(params.path).join("\\n");
						note("fixture-content:" + JSON.stringify(text));
						return { content: [{ type: "text", text }] };
					}
				}));
			}
			export async function createAgentSession(options) {
				if (!options.resourceLoader || !options.sessionManager || !options.settingsManager || !options.modelRuntime) throw Error("discovery poison");
				if (options.model.type !== "chat") throw Error("model type missing");
				if (options.resourceLoader.getExtensions().extensions.some(item => item.handlers.has("session_start"))) throw Error("global extensions poison");
				if (options.settingsManager.cacheWarming !== "off" || options.settingsManager.images.blockImages !== true) throw Error("unsafe settings");
				note("closed-session");
				${throwAt("create-session")}
				let listener;
				return {
					extensionsResult: { extensions: ${options.injectedExtension ? '[{ path: "/global" }]' : "options.resourceLoader.getExtensions().extensions"}, errors: [] },
					session: {
						getActiveToolNames: () => options.tools,
						bindExtensions: async () => note("bind-empty"),
						subscribe: fn => { listener = fn; return () => {}; },
						prompt: async () => {
							note("prompt");
							// Mirror the SDK's OAuth-only provider preflight.
							if (!options.modelRuntime.hasConfiguredAuth(options.model.provider) && !(await options.modelRuntime.checkAuth(options.model.provider))) throw Error("No API key found for " + options.model.provider);
							const auth = await options.modelRuntime.getAuth(options.model);
							if (auth?.auth.apiKey !== options.modelRuntime.key) throw Error("request authentication missing");
							${throwAt("prompt")}
							${options.evaluationFetch ? `await fetch(new URL("chat/completions", options.model.baseUrl.endsWith("/") ? options.model.baseUrl : options.model.baseUrl + "/"), { method: "POST", body: JSON.stringify({ model: options.model.id, messages: [{ role: "user", content: "fixed evaluation fixture" }], stream: true, max_tokens: options.model.maxTokens }) });` : ""}
							${options.pendingPrompt ? 'process.stdout.write(JSON.stringify({ type: "fixture_prompt_started" }) + "\\n"); await new Promise(() => {});' : ""}
							${options.toolEvent ? 'listener({ type: "tool_execution_start", toolName: "read" });' : ""}
							${options.selectedConfig && !["not-run", "unavailable"].includes(options.selectedConfig) ? `await options.customTools.find(tool => tool.name === "run_vitest").execute("selected-config", { cwd: ${JSON.stringify(workspace)}, config: "config.ts", paths: ["test.test.ts"], timeoutMs: 1000 });` : ""}
							${options.readPath === undefined ? "" : `await options.customTools.find(tool => tool.name === ${JSON.stringify(options.readTool ?? "read")}).execute("fixture-call", { path: ${JSON.stringify(options.readPath)} });`}
							const byModel = ${JSON.stringify(options.assistantMessagesByModel ?? {})};
							for (const message of byModel[options.model.id] ?? ${JSON.stringify(options.assistantMessages ?? [{ stopReason: "stop", text: report }])}) {
								listener({ type: "message_start", message: { role: "assistant" } });
								listener({ type: "message_end", message: { role: "assistant", stopReason: message.stopReason, errorMessage: message.errorMessage, diagnostics: message.diagnostics, content: [{ type: "text", text: ${options.echoKey ? "options.modelRuntime.key" : 'message.text ?? ""'} }] } });
							}
							${options.trailingStart ? `listener({ type: ${JSON.stringify(options.trailingStart)}, message: { role: "assistant" } });` : ""}
						},
						abort: async () => note("abort"),
						dispose: async () => { note("dispose"); ${throwAt("dispose")} }
					}
				};
			}`,
		),
	};
	const toolRoot = join(root, "safe-tools");
	file(
		join(toolRoot, "package.json"),
		JSON.stringify({ name: "@davehardy20/pi-safe-tools" }),
	);
	const toolSource = file(
		join(toolRoot, "src/extensions/safe-command-tools.ts"),
		"export default function fixedFixtureOnly() {}",
	);
	const guardSource = file(
		join(toolRoot, "src/extensions/secret-guard.ts"),
		"export default function fixedGuardFixtureOnly() {}",
	);
	const request = {
		requiredValidation: undefined as ValidationManifest | undefined,
		version: 1,
		correlationId: "00000000-0000-4000-8000-000000000000",
		remainingMs: 10_000,
		cwd: workspace,
		agentDir,
		sdkRoot,
		nodeSha256,
		hashes: Object.fromEntries(
			Object.entries(entries).map(([key, path]) => [key, hash(path)]),
		),
		toolSource,
		toolSha256: hash(toolSource),
		guardSha256: hash(guardSource),
		model: {
			type: "chat",
			provider: "fixture",
			id: "fixed-model",
			api: "fixture-api",
			baseUrl: "https://fixture.invalid",
		},
		auth: {
			apiKey: ["owned", "fixture", "not", "a", "credential"].join("-"),
			headers: {},
		},
		systemPrompt: "fixed system prompt",
		task: "fixed task",
		...(options.selectedConfig
			? {
					requiredVitestCalls: [
						{
							cwd: workspace,
							config: "config.ts",
							paths: ["test.test.ts"],
							timeoutMs: 1000,
						},
					],
				}
			: {}),
	};
	if (options.requiredProof)
		request.requiredValidation = createValidationManifest(
			{
				runId: "00000000-0000-4000-8000-000000000001",
				headSha: "a".repeat(40),
				checkoutRoot: workspace,
			},
			options.selectedConfig
				? [{ tool: "run_vitest", params: request.requiredVitestCalls?.[0] }]
				: [
						{
							tool: "run_typecheck",
							params: { cwd: workspace, timeoutMs: 1000 },
						},
					],
		);
	return { root, log, request };
}

type FixtureWorkerRequest = Omit<
	ReturnType<typeof fixture>["request"],
	"auth"
> & {
	auth?: ReturnType<typeof fixture>["request"]["auth"];
	mode?: "review" | "startup-only";
};

async function launch(request: FixtureWorkerRequest) {
	return await new Promise<{
		code: number | null;
		stdout: string;
		stderr: string;
	}>((resolve, reject) => {
		const child = fork(worker, [], {
			execArgv: ["--experimental-strip-types"],
			cwd: request.cwd,
			silent: true,
			env: {
				NODE_DISABLE_COMPILE_CACHE: "1",
				TMPDIR: realpathSync(tmpdir()),
			},
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
		child.stdout?.on("data", (data) => {
			stdout += data;
		});
		child.stderr?.on("data", (data) => {
			stderr += data;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
		child.send(request);
	});
}

function supervisedFixture(
	customProvider = false,
	options: Parameters<typeof fixture>[0] = {},
	launcherDeps: Pick<
		SdkReviewerLauncherDependencies,
		"evaluation" | "removeEvaluationRoot" | "bootstrapTemporaryRoot"
	> = {},
	selfReview?: {
		files: string[];
		changedPaths?: string[];
		containSdk?: boolean;
	},
) {
	const f = fixture(options);
	// Host-bridge reviews always run in an owned captured checkout materialized
	// outside the source repository, so the review cwd no longer contains the
	// registered tool root while `sourceCwd` (the live authority) does.
	const review = selfReview
		? (() => {
				const captured = join(f.root, "captured-checkout");
				mkdirSync(captured);
				return {
					cwd: realpathSync(captured),
					sourceCwd: selfReview.containSdk
						? f.root
						: dirname(dirname(dirname(f.request.toolSource))),
				};
			})()
		: undefined;
	if (launcherDeps.evaluation)
		Object.assign(f.request.model, {
			api: "openai-completions",
			maxTokens: 8192,
		});
	const resolveAuth = vi.fn(async () => ({ ok: true, ...f.request.auth }));
	const ctx = {
		cwd: f.request.cwd,
		modelRegistry: {
			find: vi.fn(() => f.request.model),
			getRegisteredNativeProvider: () => (customProvider ? {} : undefined),
			getApiKeyAndHeaders: resolveAuth,
		},
	} as unknown as ExtensionContext;
	const config: typeof PR_REVIEW_CONFIG = {
		...PR_REVIEW_CONFIG,
		model: "fixture/fixed-model",
	};
	const attempt = {
		task: f.request.task,
		files: selfReview?.files ?? ["fixed.ts"],
		cwd: review?.cwd ?? f.request.cwd,
		...(review ? { sourceCwd: review.sourceCwd } : {}),
		...(selfReview?.changedPaths
			? { changedPaths: selfReview.changedPaths }
			: {}),
		config,
		requiredVitestCalls: f.request.requiredVitestCalls,
		requiredValidation: f.request.requiredValidation,
	};
	const spawnProcess = vi.fn(spawn);
	const launcher = createSdkReviewerLauncher(
		() =>
			fixtureSafeTools
				.filter((name) => name !== options.missingMetadata)
				.map((name) => ({
					name,
					sourceInfo: { scope: "user", path: f.request.toolSource },
				})),
		{
			resolveSdkRoot: () => f.request.sdkRoot,
			spawnProcess: spawnProcess as unknown as typeof spawn,
			...launcherDeps,
		},
	);
	const run = (signal?: AbortSignal) =>
		launcher(ctx, attempt)(
			f.request.task,
			f.request.systemPrompt,
			config,
			attempt.cwd,
			signal,
		);
	return {
		...f,
		resolveAuth,
		spawnProcess,
		run,
		config,
		ctx,
		launcher,
		attempt,
	};
}

describe("supervised SDK route using only owned fabricated SDK modules", () => {
	it("rejects Pi 1.10.0 evaluation before credentials or worker startup", async () => {
		const f = supervisedFixture(
			false,
			{ sdkVersion: "1.10.0" },
			{ evaluation: "bounded-v1" },
		);
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(result[TERMINAL_ASSESSMENT]).toBeUndefined();
		expect(result.startupIdentity).toBeUndefined();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
		expect(existsSync(f.log)).toBe(false);
	});

	it("rejects Pi 1.10.0 evaluation in the worker before SDK imports", async () => {
		const f = fixture({ sdkVersion: "1.10.0" });
		Object.assign(f.request.model, {
			api: "openai-completions",
			maxTokens: 4096,
		});
		const preload = fileURLToPath(
			new URL("../src/pr-gate/reviewer-evaluation.ts", import.meta.url),
		);
		Object.assign(f.request, {
			evaluation: createEvaluationConfiguration(
				f.request.model,
				hash(preload),
				f.request.correlationId,
			),
		});
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(existsSync(f.log)).toBe(false);
	});

	for (const scenario of [
		{ transientFailure: false, reorder: false },
		{ transientFailure: true, reorder: false },
		{ transientFailure: true, reorder: true },
	])
		it(`runs the private evaluator through a fabricated SDK worker, no fallback: ${JSON.stringify(scenario)}`, async () => {
			const { transientFailure, reorder } = scenario;
			const f = supervisedFixture(
				false,
				{
					evaluationFetch: true,
					evaluationObservationFirst: reorder,
					...(transientFailure
						? {
								assistantMessages: [
									{
										stopReason: "error",
										diagnostics: [
											{
												type: "pi_messages_response_failure",
												details: { version: 1, status: 429 },
											},
										],
									},
								],
							}
						: {}),
				},
				{ evaluation: "bounded-v1" },
			);
			const transport = join(f.root, "fixed-transport.mjs");
			writeFileSync(
				transport,
				`import assert from "node:assert/strict"; import {Socket} from "node:net";
		Socket.prototype.connect = function(){throw Error("Fixture network forbidden");};
		const transport = async function(url, init) {
		 assert.equal(String(url), "https://fixture.invalid/chat/completions");
		 assert.equal(init.redirect, "error"); const data=JSON.parse(init.body);
		 assert.equal(data.model,"fixed-model"); assert.equal(data.max_tokens,4096);
		 const response = new Response("inert response", {status:${transientFailure ? 429 : 200}}); Object.defineProperty(response,"url",{value:String(url)}); return response;
		}; globalThis.fetch=transport;process.on("exit",()=>assert.equal(globalThis.fetch,transport));`,
			);
			const events: string[] = [];
			f.spawnProcess.mockImplementation((command, args = [], options) => {
				const child = spawn(command, ["--import", transport, ...args], options);
				let buffer = "";
				child.stdout?.on("data", (chunk) => {
					buffer += chunk.toString();
					for (;;) {
						const end = buffer.indexOf("\n");
						if (end < 0) break;
						const line = buffer.slice(0, end);
						buffer = buffer.slice(end + 1);
						try {
							const event: unknown = JSON.parse(line);
							if (
								event &&
								typeof event === "object" &&
								"type" in event &&
								typeof event.type === "string"
							)
								events.push(event.type);
						} catch {}
					}
				});
				return child;
			});
			Object.assign(f.config, { fallbackModels: ["fixture/fallback-model"] });
			const execution = createReviewerExecution({
				getPromptsDir: () =>
					fileURLToPath(new URL("../src/pr-gate/prompts", import.meta.url)),
				bindHostSpawner: f.launcher,
				failureDirectory: f.root,
			});
			const result = await execution.runAttempt(
				{
					...f.attempt,
					diff: "owned fixture diff",
					testPlan: "owned fixture plan",
				},
				f.ctx,
			);
			expect(
				events.filter((type) => type === "reviewer_retryable_failure"),
			).toHaveLength(transientFailure ? 1 : 0);
			if (reorder)
				expect(events.indexOf("reviewer_evaluation_observation")).toBeLessThan(
					events.indexOf("reviewer_retryable_failure"),
				);
			expect(f.ctx.modelRegistry.find).toHaveBeenCalledOnce();
			expect(f.resolveAuth).toHaveBeenCalledOnce();
			expect(f.spawnProcess).toHaveBeenCalledOnce();
			expect(result.terminationConfirmed).toBe(true);
			expect(result.startupIdentity?.evaluationDigest).toBe(
				result.evaluationObservation?.configurationDigest,
			);
			expect(result.evaluationObservation).toMatchObject({
				requestCount: 1,
				sentRequests: 1,
				refusal: null,
				restored: true,
			});
			expect(evaluationObservationValid(result.evaluationObservation)).toBe(
				true,
			);
			expect(result.retryableProviderFailure).toBeUndefined();
			expect(result.report?.status).toBe(transientFailure ? undefined : "PASS");
			await result[EVALUATION_CLEANUP]?.discard();
		});

	it("private evaluator cleans its exact root when child creation never starts", async () => {
		const f = supervisedFixture(false, {}, { evaluation: "bounded-v1" });
		let owned = "";
		f.spawnProcess.mockImplementation((_command, args) => {
			owned = dirname(dirname(args?.at(-1) ?? ""));
			roots.push(owned);
			expect(existsSync(owned)).toBe(true);
			expect(
				readdirSync(owned).some((name) => name.startsWith("pi-reviewer-")),
			).toBe(true);
			throw new Error("fixture spawn refused before child creation");
		});
		const result = await f.run();
		const capability = result[EVALUATION_CLEANUP];
		expect(capability).toBeDefined();
		const pending = capability?.discard();
		expect(capability?.discard()).toBe(pending);
		await pending;
		expect(existsSync(owned)).toBe(false);
		expect(result.report).toBeNull();
		expect(result[PENDING_REVIEW_CLEANUP]).toBeUndefined();
		expect(result.sidecarPath).toBeUndefined();
	});
	it("removes the owned bootstrap root when a post-bootstrap refusal never spawns a child", async () => {
		const temporary = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-bootstrap-")),
		);
		roots.push(temporary);
		const f = supervisedFixture(
			false,
			{},
			{ bootstrapTemporaryRoot: () => temporary },
		);
		f.spawnProcess.mockImplementation(() => {
			throw new Error("fixture spawn refused before child creation");
		});
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(readdirSync(temporary)).toEqual([]);
		if (result.sidecarPath) roots.push(result.sidecarPath);
	});
	it("retains the owned bootstrap root until an unconfirmed timeout close and removes it afterwards", async () => {
		vi.useFakeTimers();
		try {
			const f = supervisedFixture();
			f.config.timeoutMs = 1000;
			const child = Object.assign(new EventEmitter(), {
				stdout: new EventEmitter(),
				stderr: new EventEmitter(),
				pid: 12345,
				kill: vi.fn(() => true),
			});
			let root = "";
			let spawned: () => void = () => {};
			const didSpawn = new Promise<void>((resolve) => {
				spawned = resolve;
			});
			f.spawnProcess.mockImplementation((_command, args = []) => {
				root = dirname(dirname(args?.at(-1) ?? ""));
				roots.push(root);
				spawned();
				return child as unknown as ChildProcess;
			});
			const pending = f.run();
			await didSpawn;
			await vi.advanceTimersByTimeAsync(11_000);
			const result = await pending;
			expect(result.timedOut).toBe(true);
			expect(result.terminationConfirmed).toBe(false);
			expect(result.report).toBeNull();
			expect(existsSync(root)).toBe(true);
			const cleanup = result[PENDING_REVIEW_CLEANUP];
			expect(cleanup).toBeInstanceOf(Promise);
			child.emit("close", null, "SIGKILL");
			await cleanup;
			expect(existsSync(root)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
	it.each([false, true])(
		"private evaluator holds exact roots until actual close (cleanupFails=%s)",
		async (cleanupFails) => {
			vi.useFakeTimers();
			try {
				const remove = vi.fn(async (...args: Parameters<typeof rm>) => {
					if (cleanupFails) throw new Error("PRIVATE_REMOVE_FAILURE");
					await rm(...args);
				});
				const f = supervisedFixture(
					false,
					{},
					{ evaluation: "bounded-v1", removeEvaluationRoot: remove },
				);
				const child = Object.assign(new EventEmitter(), {
					stdout: new EventEmitter(),
					stderr: new EventEmitter(),
					pid: 12345,
					kill: vi.fn(() => false),
					send: vi.fn(),
				});
				let entered = () => {};
				const spawned = new Promise<void>((resolve) => {
					entered = resolve;
				});
				let owned = "";
				f.spawnProcess.mockImplementation((_command, args) => {
					owned = dirname(dirname(args?.at(-1) ?? ""));
					roots.push(owned);
					entered();
					return child as unknown as ChildProcess;
				});
				const controller = new AbortController();
				const running = f.run(controller.signal);
				await spawned;
				controller.abort();
				await vi.advanceTimersByTimeAsync(10000);
				const result = await running;
				const capability = result[EVALUATION_CLEANUP];
				expect(capability).toBeDefined();
				const cleanup = capability?.discard();
				expect(result[PENDING_REVIEW_CLEANUP]).toBe(cleanup);
				expect(remove).not.toHaveBeenCalled();
				expect(
					readdirSync(owned).some((name) => name.startsWith("pi-reviewer-")),
				).toBe(true);
				expect(existsSync(owned)).toBe(true);
				expect(result.report).toBeNull();
				expect(result[TERMINAL_ASSESSMENT]).toBeUndefined();
				expect(JSON.stringify(result)).not.toContain(owned);
				child.emit("close", 0, null);
				if (cleanupFails) {
					await expect(cleanup).rejects.toThrow(
						"Evaluation owned cleanup failed",
					);
					expect(existsSync(owned)).toBe(true);
				} else {
					await cleanup;
					expect(existsSync(owned)).toBe(false);
				}
				expect(remove).toHaveBeenCalledOnce();
				expect(capability?.discard()).toBe(cleanup);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("prepares future required-proof fixture metadata without starting an SDK", () => {
		const f = fixture({ requiredProof: true, selectedConfig: "pass" });
		expect(f.request.requiredValidation?.calls[0].request).toEqual({
			tool: "run_vitest",
			params: {
				cwd: f.request.cwd,
				timeoutMs: 1000,
				paths: ["test.test.ts"],
				config: "config.ts",
			},
		});
		expect(existsSync(f.log)).toBe(false);
	});
	it("accepts exact required selected-config completion from supervised worker IPC", async () => {
		const f = supervisedFixture(false, {
			requiredProof: true,
			selectedConfig: "pass",
		});
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.report?.status).toBe("PASS");
		expect(result[TERMINAL_ASSESSMENT]?.text).toBe(report);
		expect(result[VALIDATION_EVIDENCE]).toMatchObject({
			runId: f.request.requiredValidation?.runId,
			validation: { status: "PASS", requiredCount: 1, completedCount: 1 },
		});
	});
	for (const selectedConfig of [
		undefined,
		"not-run",
		"missing-evidence",
		"wrong-file",
	] as const)
		it(`blocks missing native required proof: ${selectedConfig}`, async () => {
			const f = supervisedFixture(false, {
				requiredProof: true,
				selectedConfig,
			});
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			roots.push(importEnvironment(f.log).agentDir);
			expect(result.report).toBeNull();
			if (selectedConfig === undefined)
				expect(result[TERMINAL_ASSESSMENT]?.report.status).toBe("PASS");
		});
	for (const proofTamper of [
		"drop",
		"duplicate",
		"foreign",
		"after-answer",
	] as const)
		it(`refuses ${proofTamper} receipt`, async () => {
			const f = supervisedFixture(false, {
				requiredProof: true,
				selectedConfig: "pass",
				proofTamper,
			});
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			roots.push(importEnvironment(f.log).agentDir);
			expect(result.report).toBeNull();
			expect(result.retryableProviderFailure).toBeUndefined();
		});
	it("refuses a modified manifest before resolving credentials or spawning", async () => {
		const f = supervisedFixture(false, { requiredProof: true });
		if (f.attempt.requiredValidation)
			f.attempt.requiredValidation.planDigest = "f".repeat(64);
		expect((await f.run()).report).toBeNull();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});
	it("cancels while borrowed authentication is pending without spawning or waiting for credentials", async () => {
		const f = supervisedFixture();
		const controller = new AbortController();
		let entered: () => void = () => {};
		const authenticating = new Promise<void>((resolve) => {
			entered = resolve;
		});
		f.resolveAuth.mockImplementation(async () => {
			entered();
			return await new Promise(() => {});
		});
		const pending = f.run(controller.signal);
		await authenticating;
		controller.abort();
		const result = await pending;
		expect(result.report).toBeNull();
		expect(result.retryableProviderFailure).toBeUndefined();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});
	for (const stage of ["prompt", "validation"] as const) {
		it(`cancels an actual worker during ${stage} and confirms close before returning`, async () => {
			const f = supervisedFixture(
				false,
				stage === "prompt"
					? { pendingPrompt: true }
					: { pendingValidation: true, selectedConfig: "pass" },
			);
			const controller = new AbortController();
			let observed = false;
			let root = "";
			f.spawnProcess.mockImplementation((...args) => {
				const argv = args[1] as string[] | undefined;
				root = dirname(dirname(argv?.at(-1) ?? ""));
				const child = spawn(...args);
				child.stdout?.on("data", (chunk) => {
					if (String(chunk).includes(`fixture_${stage}_started`)) {
						observed = true;
						controller.abort();
					}
				});
				return child;
			});
			const result = await f.run(controller.signal);
			if (result.sidecarPath) roots.push(result.sidecarPath);
			roots.push(root);
			expect(root).not.toBe("");
			expect(existsSync(root)).toBe(false);
			expect(observed).toBe(true);
			expect(result.report).toBeNull();
			expect(result.retryableProviderFailure).toBeUndefined();
			expect(result.terminationConfirmed).toBe(true);
		});
	}
	const providerDiagnostic = (status: number) => [
		{ type: "pi_messages_response_failure", details: { version: 1, status } },
	];
	for (const status of [429, 503]) {
		it(`accepts a correlated no-tool provider ${status} failure after confirmed close`, async () => {
			const f = supervisedFixture(false, {
				assistantMessages: [
					{ stopReason: "error", diagnostics: providerDiagnostic(status) },
				],
			});
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			expect(result).toMatchObject({
				report: null,
				exitCode: 0,
				terminationConfirmed: true,
				retryableProviderFailure: {
					version: 1,
					kind: status === 429 ? "provider_rate_limited" : "provider_transient",
				},
			});
			expect(result.startupIdentity?.model.id).toBe("fixed-model");
			expect(existsSync(importEnvironment(f.log).agentDir)).toBe(false);
		});
	}
	for (const envelopeTamper of [
		"wrong-correlation",
		"duplicate",
		"extra",
		"invalid-kind",
		"assistant-answer",
	] as const) {
		it(`refuses retry authority from a ${envelopeTamper} envelope`, async () => {
			const f = supervisedFixture(false, {
				envelopeTamper,
				assistantMessages: [
					{ stopReason: "error", diagnostics: providerDiagnostic(429) },
				],
			});
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			roots.push(importEnvironment(f.log).agentDir);
			expect(result.report).toBeNull();
			expect(result.retryableProviderFailure).toBeUndefined();
		});
	}
	for (const options of [
		{
			assistantMessages: [
				{ stopReason: "error", errorMessage: "429 quota 503 unavailable" },
			],
		},
		{
			assistantMessages: [
				{ stopReason: "error", diagnostics: providerDiagnostic(401) },
			],
		},
		{
			assistantMessages: [
				{ stopReason: "aborted", diagnostics: providerDiagnostic(429) },
			],
		},
		{
			toolEvent: true,
			assistantMessages: [
				{ stopReason: "error", diagnostics: providerDiagnostic(429) },
			],
		},
		{
			assistantMessages: [
				{ stopReason: "toolUse" },
				{ stopReason: "error", diagnostics: providerDiagnostic(429) },
			],
		},
	]) {
		it(`does not retry unknown, auth, aborted or post-tool failures: ${JSON.stringify(options)}`, async () => {
			const f = supervisedFixture(false, options);
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			roots.push(importEnvironment(f.log).agentDir);
			expect(result.report).toBeNull();
			expect(result.retryableProviderFailure).toBeUndefined();
			expect(result.exitCode).toBe(1);
		});
	}
	it("reauthenticates an eligible fallback after real worker failure and returns its observed identity", async () => {
		const f = supervisedFixture(false, {
			assistantMessagesByModel: {
				"fixed-model": [
					{ stopReason: "error", diagnostics: providerDiagnostic(429) },
				],
				"fallback-model": [{ stopReason: "stop", text: report }],
			},
		});
		Object.assign(
			f.config,
			selectIndependentReviewerModels(
				["fixture/fixed-model", "fixture/fallback-model"],
				[{ provider: "fixture", id: "author" }],
			),
		);
		vi.mocked(f.ctx.modelRegistry.find).mockImplementation(((
			provider: string,
			id: string,
		) => ({ ...f.request.model, provider, id })) as never);
		const execution = createReviewerExecution({
			getPromptsDir: () =>
				fileURLToPath(new URL("../src/pr-gate/prompts", import.meta.url)),
			bindHostSpawner: f.launcher,
			failureDirectory: f.root,
		});
		const result = await execution.runAttempt(
			{
				...f.attempt,
				diff: "owned fixture diff",
				testPlan: "owned fixture plan",
			},
			f.ctx,
		);
		expect(result.report?.status).toBe("PASS");
		expect(result.startupIdentity?.model).toEqual({
			provider: "fixture",
			id: "fallback-model",
		});
		expect(f.resolveAuth).toHaveBeenCalledTimes(2);
		expect(f.spawnProcess).toHaveBeenCalledTimes(2);
		expect(readFileSync(f.log, "utf8").match(/prompt\n/g)).toHaveLength(2);
	});
	it("sends the exact budgeted literal prompt through private worker IPC", async () => {
		const f = supervisedFixture();
		f.spawnProcess.mockImplementation((...args) => {
			const child = spawn(...args);
			child.once("spawn", () => {
				vi.spyOn(child, "send");
			});
			return child;
		});
		const literal =
			"$& $' $` $$ {{TASK}} {{DIFF}} {{TEST_PLAN}} {{EXTRA_INSTRUCTIONS}} π\nnext line";
		const promptsDir = fileURLToPath(
			new URL("../src/pr-gate/prompts", import.meta.url),
		);
		const expected = renderTaskTemplate(
			promptsDir,
			literal,
			["fixed.ts"],
			literal,
			literal,
			literal,
		);
		const execution = createReviewerExecution({
			getPromptsDir: () => promptsDir,
			bindHostSpawner: f.launcher,
		});
		const result = await execution.runAttempt(
			{
				...f.attempt,
				task: literal,
				diff: literal,
				testPlan: literal,
				config: {
					...f.config,
					extraInstructions: literal,
					maxReviewerPromptChars: expected.length,
				},
			},
			f.ctx,
		);
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.report?.status).toBe("PASS");
		const child = f.spawnProcess.mock.results[0].value;
		expect(vi.mocked(child.send).mock.calls[0][0]).toMatchObject({
			task: expected,
		});
	});
	it("rejects a registry alias that resolves an eligible selector to the author model", async () => {
		const f = supervisedFixture();
		Object.assign(
			f.config,
			selectIndependentReviewerModels(
				["fixture/fixed-model"],
				[{ provider: "fixture", id: "author" }],
			),
		);
		f.request.model.id = "author";
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});

	it("preserves explicit eligible model selection through the SDK registry", async () => {
		const f = supervisedFixture();
		Object.assign(
			f.config,
			selectIndependentReviewerModels(
				["fixture/fixed-model"],
				[{ provider: "fixture", id: "author" }],
			),
		);
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.report?.status).toBe("PASS");
	});
	it("refuses a worker startup identity naming a different model despite a completed PASS answer", async () => {
		const f = supervisedFixture(false, { identityModelId: "unexpected-model" });
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.terminationConfirmed).toBe(true);
		expect(result.report).toBeNull();
		expect(result[TERMINAL_ASSESSMENT]).toBeUndefined();
		expect(result.startupIdentity).toBeUndefined();
	});
	it.each(["1.3.0", "1.7.0", "1.9.0", "1.9.1", "1.10.0"])(
		"accepts SDK %s through parent validation and closed worker startup",
		async (sdkVersion) => {
			const f = supervisedFixture(false, { sdkVersion });
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			expect(result.stderr).not.toContain("refused");
			expect(result.report?.status).toBe("PASS");
			expect(result.terminationConfirmed).toBe(true);
			expect(result.startupIdentity?.resourcePolicy).toBe("closed-sdk-v1");
			expect(result.startupIdentity).toMatchObject({
				version: 2,
				sdkVersion,
				model: { provider: "fixture", id: "fixed-model" },
			});
			expect(f.resolveAuth).toHaveBeenCalledOnce();
			expect(f.spawnProcess).toHaveBeenCalledOnce();
		},
	);

	for (const sdkVersion of [
		"1.3.1",
		"1.7.1",
		"1.8.0",
		"1.9.2",
		"1.10.1",
		"1.11.0",
		"1.10.0-rc.1",
		"1.10.0+fixture",
		"2.0.0",
	]) {
		it(`rejects unsupported SDK ${sdkVersion} before credentials or spawn`, async () => {
			const f = supervisedFixture(false, { sdkVersion });
			const result = await f.run();
			expect(result.report).toBeNull();
			expect(result[TERMINAL_ASSESSMENT]).toBeUndefined();
			expect(f.resolveAuth).not.toHaveBeenCalled();
			expect(f.spawnProcess).not.toHaveBeenCalled();
		});

		it(`rejects unsupported SDK ${sdkVersion} in the worker before imports`, async () => {
			const f = fixture({ sdkVersion });
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).toBe("");
			expect(existsSync(f.log)).toBe(false);
		});
	}

	for (const stopReason of ["error", "aborted", "length"]) {
		it(`never promotes observed startup and an earlier PASS after ${stopReason}`, async () => {
			const f = supervisedFixture(false, {
				assistantMessages: [
					{ stopReason: "stop", text: report },
					{ stopReason, text: "" },
				],
			});
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			expect(result.startupIdentity?.mode).toBe("review");
			expect(result.report).toBeNull();
			expect(result[TERMINAL_ASSESSMENT]).toBeUndefined();
			expect(result.exitCode).toBe(1);
			expect(result.terminationConfirmed).toBe(true);
		});
	}

	it("preserves redacted worker failure details in the saved sidecar", async () => {
		const key = ["owned", "fixture", "not", "a", "credential"].join("-");
		const f = supervisedFixture(false, {
			failure: { stage: "create-session", message: `fixed SDK failure ${key}` },
		});
		const result = await f.run();
		if (!result.sidecarPath) throw new Error("Missing fixture failure sidecar");
		roots.push(result.sidecarPath);
		roots.push(importEnvironment(f.log).agentDir);
		expect(result.exitCode).toBe(1);
		expect(result.report).toBeNull();
		expect(result.terminationConfirmed).toBe(true);
		const saved = readFileSync(
			join(result.sidecarPath, "sidecar.json"),
			"utf8",
		);
		expect(saved).not.toContain(key);
		expect(diagnostic(JSON.parse(saved).stderr)).toMatchObject({
			stage: "create-session",
			assistantStarted: false,
			errors: expect.arrayContaining([
				expect.objectContaining({ message: "fixed SDK failure [redacted]" }),
			]),
		});
	});

	it("connects model/auth selection, private IPC, identity and genuine Node close", async () => {
		const f = supervisedFixture();
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.stderr).not.toContain("refused");
		expect(result.report?.status).toBe("PASS");
		expect(result.terminationConfirmed).toBe(true);
		expect(result.startupIdentity?.tools).toHaveLength(12);
		expect(result.startupIdentity?.tools).toContain("run_ruff");
		expect(f.resolveAuth).toHaveBeenCalledOnce();
		const call = f.spawnProcess.mock.calls[0];
		expect(call?.[0]).toBe(realpathSync(process.execPath));
		expect(JSON.stringify(call)).not.toContain(f.request.auth.apiKey);
		expect(result.command).not.toContain(f.request.task);
		expect(result.rawOutput).not.toContain(f.request.auth.apiKey);
		const observed = importEnvironment(f.log);
		expect(observed.temporaryRoot).toBe(observed.agentDir);
		expect(observed.agentDir).not.toBe(f.request.agentDir);
		expect(existsSync(observed.agentDir)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"binds a nested Unix socket inside a private short root despite a long ambient TMPDIR",
		async () => {
			const f = supervisedFixture(false, { socketProbe: true });
			const ambient = join(f.root, "long-parent-".repeat(8));
			mkdirSync(ambient, { mode: 0o700 });
			vi.stubEnv("TMPDIR", ambient);
			expect(Buffer.byteLength(tmpdir(), "utf8")).toBeGreaterThan(96);
			const result = await f.run();
			if (result.sidecarPath) roots.push(result.sidecarPath);
			const observed = importEnvironment(f.log);
			roots.push(observed.agentDir);
			expect(result.stderr).not.toContain("socket path exceeds 96 UTF-8 bytes");
			expect(result.report?.status).toBe("PASS");
			expect(result.terminationConfirmed).toBe(true);
			expect(observed.temporaryRoot).toBe(observed.agentDir);
			expect(Buffer.byteLength(observed.agentDir, "utf8")).toBeLessThanOrEqual(
				32,
			);
			const line = readFileSync(f.log, "utf8")
				.split("\n")
				.find((item) => item.startsWith("socket-probe:"));
			expect(line).toBeDefined();
			const probe = JSON.parse(line?.slice("socket-probe:".length) ?? "null");
			expect(probe).toMatchObject({
				socket: true,
				mode: 0o700,
				uid: process.getuid?.(),
			});
			expect(probe.socketPath.startsWith(`${observed.agentDir}/`)).toBe(true);
			expect(Buffer.byteLength(probe.socketPath, "utf8")).toBeLessThanOrEqual(
				96,
			);
			expect(existsSync(observed.agentDir)).toBe(false);
			expect(tmpdir()).toBe(ambient);
			expect(existsSync(ambient)).toBe(true);
		},
	);

	it.skipIf(process.platform === "win32")(
		"retains private diagnostics outside the long ambient TMPDIR and removes the short worker root on failure",
		async () => {
			const f = supervisedFixture(false, {
				failure: { stage: "create-session", message: "fixed SDK failure" },
			});
			const ambient = join(f.root, "long-parent-".repeat(8));
			mkdirSync(ambient, { mode: 0o700 });
			vi.stubEnv("TMPDIR", ambient);
			const result = await f.run();
			const observed = importEnvironment(f.log);
			roots.push(observed.agentDir);
			if (!result.sidecarPath)
				throw new Error("Missing fixture failure sidecar");
			roots.push(result.sidecarPath);
			expect(result.report).toBeNull();
			expect(result.terminationConfirmed).toBe(true);
			expect(dirname(result.sidecarPath)).toBe(ambient);
			expect(lstatSync(result.sidecarPath).mode & 0o7777).toBe(0o700);
			const sidecar = join(result.sidecarPath, "sidecar.json");
			expect(lstatSync(sidecar).mode & 0o7777).toBe(0o600);
			expect(
				diagnostic(JSON.parse(readFileSync(sidecar, "utf8")).stderr),
			).toMatchObject({
				stage: "create-session",
				errors: expect.arrayContaining([
					expect.objectContaining({ message: "fixed SDK failure" }),
				]),
			});
			expect(existsSync(observed.agentDir)).toBe(false);
			expect(Buffer.byteLength(observed.agentDir, "utf8")).toBeLessThanOrEqual(
				32,
			);
			expect(tmpdir()).toBe(ambient);
		},
	);

	it("refuses absent Ruff registration before requesting credentials or spawning", async () => {
		const f = supervisedFixture(false, { missingMetadata: "run_ruff" });
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.report).toBeNull();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});

	it("refuses custom native provider behavior rather than silently replacing it", async () => {
		const f = supervisedFixture(true);
		const result = await f.run();
		if (result.sidecarPath) roots.push(result.sidecarPath);
		expect(result.report).toBeNull();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});

	it("rejects an unsupported public SDK version before requesting credentials", async () => {
		const f = supervisedFixture();
		writeFileSync(
			join(f.request.sdkRoot, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				version: "0.0.0",
				type: "module",
			}),
		);
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(f.resolveAuth).not.toHaveBeenCalled();
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});
});

function diagnostic(stderr: string) {
	const line = stderr.split("\n").find((value) => value.startsWith("{"));
	expect(line).toBeDefined();
	return JSON.parse(line ?? "null");
}

describe("SDK worker failure diagnostics", () => {
	for (const stage of [
		"import-sdk",
		"model-runtime",
		"create-session",
		"prompt",
		"dispose",
	] as const) {
		it(`preserves a safely redacted cause for ${stage}`, async () => {
			const f = fixture({ failure: { stage, message: "fixed SDK failure" } });
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('"type":"message_end"');
			expect(result.stderr).toContain(
				"Reviewer SDK startup or execution refused.",
			);
			expect(diagnostic(result.stderr)).toMatchObject({
				type: "reviewer_failure",
				stage: stage === "import-sdk" ? "import-sdk:sdk" : stage,
				assistantStarted: stage === "dispose",
				errors: expect.arrayContaining([
					expect.objectContaining({
						name: "TypeError",
						code: "ERR_FIXTURE",
						message: "fixed SDK failure",
					}),
				]),
			});
		});
	}

	it("retains extension-loader errors without emitting a report", async () => {
		const f = fixture({ extensionError: "fixed extension load failure" });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(diagnostic(result.stderr)).toMatchObject({
			stage: "load-extensions",
			assistantStarted: false,
			errors: expect.arrayContaining([
				expect.objectContaining({ message: "fixed extension load failure" }),
			]),
		});
	});

	it("captures the first failed assistant outcome even after a later stop", async () => {
		const f = fixture({
			assistantMessages: [
				{ stopReason: "error", errorMessage: "fixed provider error" },
				{ stopReason: "stop", text: report },
			],
		});
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).not.toContain('"type":"message_end"');
		expect(diagnostic(result.stderr)).toMatchObject({
			stage: "terminal-answer",
			assistantStarted: true,
			stopReason: "error",
			assistantError: "fixed provider error",
		});
	});

	it("distinguishes a missing assistant from an assistant error", async () => {
		const f = fixture({ assistantMessages: [] });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(diagnostic(result.stderr)).toMatchObject({
			stage: "terminal-answer",
			assistantStarted: false,
		});
	});

	for (const source of ["exception", "assistant"] as const) {
		it(`redacts credentials, header values and URLs in ${source} diagnostics`, async () => {
			const key = 'owned-fixture-key/with+"quote';
			const header = "owned-fixture-header/value";
			const message = [
				key,
				JSON.stringify(key).slice(1, -1),
				encodeURIComponent(key),
				header,
				encodeURIComponent(header),
				"https://user:private@fixture.invalid?token=hidden-value",
				["password", "hidden-password-value"].join("="),
				["Bearer", "hidden-bearer-value"].join(" "),
				"fixed safe detail",
			].join(" ");
			const f = fixture(
				source === "exception"
					? { failure: { stage: "model-runtime", message } }
					: {
							assistantMessages: [
								{ stopReason: "error", errorMessage: message },
							],
						},
			);
			f.request.auth.apiKey = key;
			f.request.auth.headers = { Authorization: `Bearer ${header}` };
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			const text = result.stdout + result.stderr;
			for (const secret of [
				key,
				JSON.stringify(key).slice(1, -1),
				encodeURIComponent(key),
				header,
				encodeURIComponent(header),
				"hidden-value",
				"hidden-password-value",
				"hidden-bearer-value",
			]) {
				expect(text).not.toContain(secret);
			}
			expect(text).toContain("[redacted]");
			expect(text).toContain("fixed safe detail");
		});
	}

	it("redacts a credential crossing the diagnostic truncation boundary", async () => {
		const key = "owned-fixture-boundary-credential";
		const f = fixture({
			failure: { stage: "model-runtime", message: "x".repeat(506) + key },
		});
		f.request.auth.apiKey = key;
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stderr).not.toContain(key.slice(0, 6));
		expect(diagnostic(result.stderr).errors[0].message).toHaveLength(512);
	});

	it("redacts credentials in a path error before SDK imports", async () => {
		const f = fixture();
		f.request.agentDir = join(f.root, f.request.auth.apiKey, "missing");
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toContain(f.request.auth.apiKey);
		expect(diagnostic(result.stderr)).toMatchObject({
			stage: "validate-paths",
			assistantStarted: false,
			errors: [expect.objectContaining({ code: "ENOENT" })],
		});
	});

	it("normalizes control characters without splitting the diagnostic JSON line", async () => {
		const f = fixture({
			failure: {
				stage: "model-runtime",
				message: `fixed${String.fromCharCode(10, 27)}[31mred`,
			},
		});
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stderr.split("\n")).toHaveLength(3);
		expect(diagnostic(result.stderr).errors[0].message).toBe("fixed  [31mred");
	});

	it("omits oversized error text within a bounded diagnostic", async () => {
		const f = fixture({
			failure: { stage: "model-runtime", message: "x".repeat(70_000) },
		});
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(Buffer.byteLength(result.stderr)).toBeLessThan(8192);
		expect(diagnostic(result.stderr).errors[0].message).toContain("omitted");
	});

	it("does not emit diagnostics on success", async () => {
		const result = await launch(fixture().request);
		expect(result.code).toBe(0);
		expect(result.stderr).not.toContain("reviewer_failure");
	});
});

describe("fixed SDK worker with owned fabricated modules", () => {
	for (const selectedConfig of [
		"pass",
		"skips",
		"mismatch",
		"empty",
		"wrong-file",
		"missing-evidence",
		"not-run",
		"unavailable",
	] as const) {
		const passes = selectedConfig === "pass" || selectedConfig === "skips";
		it(`enforces selected-config evidence through worker IPC: ${selectedConfig}`, async () => {
			const f = fixture({ selectedConfig });
			const result = await launch(f.request);
			expect(result.code === 0).toBe(passes);
			if (!passes) expect(result.stdout).not.toContain("## Review Report");
		});
		it(`enforces selected-config evidence through the supervised launcher: ${selectedConfig}`, async () => {
			const f = supervisedFixture(false, { selectedConfig });
			const result = await f.run();
			expect(result.report !== null).toBe(passes);
			if (!passes) expect(result.rawOutput).not.toContain("## Review Report");
		});
	}

	for (const stopReason of [
		"error",
		"aborted",
		"length",
		"pending",
		"deferred",
		"unknown",
		"toolUse",
		undefined,
	]) {
		it(`refuses a parseable PASS with incomplete outcome ${stopReason}`, async () => {
			const f = fixture({ assistantMessages: [{ stopReason, text: report }] });
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('"type":"message_end"');
			expect(readFileSync(f.log, "utf8")).toContain("dispose");
		});
	}

	for (const stopReason of ["error", "aborted", "length"]) {
		it(`vetoes an earlier PASS followed by an empty ${stopReason}`, async () => {
			const f = fixture({
				assistantMessages: [
					{ stopReason: "stop", text: report },
					{ stopReason, text: "" },
				],
			});
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('"type":"message_end"');
		});

		it(`does not recover ${stopReason} into a later PASS`, async () => {
			const f = fixture({
				assistantMessages: [
					{ stopReason, text: "" },
					{ stopReason: "stop", text: report },
				],
			});
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('"type":"message_end"');
		});
	}

	for (const messages of [[], [{ stopReason: "stop", text: "" }]]) {
		it(`requires a nonempty terminal answer (${messages.length} messages)`, async () => {
			const f = fixture({ assistantMessages: messages });
			const result = await launch(f.request);
			expect(result.code).toBe(messages.length ? 0 : 1);
			expect(result.stdout).not.toContain('"type":"message_end"');
			if (messages.length)
				expect(result.stdout).toContain('"kind":"empty_terminal"');
		});
	}

	for (const trailingStart of [
		"message_start",
		"turn_start",
		"agent_start",
	] as const) {
		it(`refuses an earlier PASS after unfinished ${trailingStart}`, async () => {
			const f = fixture({ trailingStart });
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('"type":"message_end"');
		});
	}

	it("emits only the final completed answer after successful tool continuation", async () => {
		const f = fixture({
			assistantMessages: [
				{ stopReason: "toolUse", text: "intermediate fixture" },
				{ stopReason: "stop", text: report },
			],
		});
		const result = await launch(f.request);
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("intermediate fixture");
		expect(result.stdout).toContain('"stopReason":"stop"');
	});

	for (const oauthOnly of [true, false]) {
		it(`hands off resolved auth to an ${oauthOnly ? "OAuth-only" : "API-key"} provider without copying OAuth records`, async () => {
			const f = fixture({ oauthOnly });
			const result = await launch(f.request);
			expect(result.stderr, result.stderr).not.toContain("refused");
			expect(result.code).toBe(0);
			expect(result.stdout).toContain('"stopReason":"stop"');
			const effects = readFileSync(f.log, "utf8");
			expect(effects.includes("resolved-bearer-config")).toBe(oauthOnly);
			expect(effects).toContain("key-bound");
			const config = join(f.request.agentDir, "reviewer-models.json");
			expect(existsSync(config)).toBe(oauthOnly);
			if (oauthOnly) {
				const saved = readFileSync(config, "utf8");
				expect(JSON.parse(saved)).toEqual({
					providers: {
						fixture: Object.fromEntries([["apiKey", noFallbackKey]]),
					},
				});
				expect(saved).not.toContain(f.request.auth.apiKey);
				expect(saved).not.toMatch(/refresh|access|expires|headers|baseUrl/);
			}
		});
	}

	it("refuses an existing bearer-config symlink without writing to its target", async () => {
		const f = fixture({ oauthOnly: true });
		const target = join(f.request.cwd, "do-not-overwrite.json");
		writeFileSync(target, "untouched fixture");
		symlinkSync(target, join(f.request.agentDir, "reviewer-models.json"));
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(diagnostic(result.stderr)).toMatchObject({
			stage: "model-authentication",
			assistantStarted: false,
		});
		expect(readFileSync(target, "utf8")).toBe("untouched fixture");
		expect(readFileSync(f.log, "utf8")).not.toContain("key-bound");
		expect(result.stdout).toBe("");
	});

	it("refuses unknown providers before creating a bearer config", async () => {
		const f = fixture({ oauthOnly: true });
		f.request.model.provider = "unknown";
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(existsSync(join(f.request.agentDir, "reviewer-models.json"))).toBe(
			false,
		);
		expect(readFileSync(f.log, "utf8")).not.toContain("key-bound");
		expect(result.stdout).toBe("");
	});

	it("binds SDK management paths before first import without disabling model prompting", async () => {
		const f = fixture();
		const result = await launch(f.request);
		expect(result.code).toBe(0);
		const effects = readFileSync(f.log, "utf8").split("\n");
		expect(importEnvironment(f.log)).toEqual({
			agentDir: f.request.agentDir,
			temporaryRoot: f.request.agentDir,
			offline: "1",
			cwd: f.request.cwd,
			home: null,
		});
		expect(effects).toContain("key-bound");
		expect(effects).toContain("prompt");
	});

	it("refuses an SDK app-name change before importing config-dependent modules", async () => {
		const f = fixture();
		writeFileSync(
			join(f.request.sdkRoot, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				version: "1.3.0",
				type: "module",
				piConfig: { name: "different-app" },
			}),
		);
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(existsSync(f.log)).toBe(false);
	});

	it("completes closed startup, emits observed identity and flushes the report before exit", async () => {
		const f = fixture();
		const result = await launch(f.request);
		expect(result.stderr).not.toContain("refused");
		expect(result.code).toBe(0);
		const events = result.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events[0]).toMatchObject({
			type: "reviewer_startup_identity",
			resourcePolicy: "closed-sdk-v1",
			hashes: f.request.hashes,
		});
		expect(events[1].message.content[0].text).toBe(report);
		expect(readFileSync(f.log, "utf8")).toContain(
			"bind-empty\nprompt\ndispose",
		);
	});

	it("observes OAuth-only startup without credentials, model requests or a review report", async () => {
		const f = fixture({ oauthOnly: true });
		const { auth: _omitted, ...startup } = f.request;
		const result = await launch({ ...startup, mode: "startup-only" });
		expect(result.code).toBe(0);
		const events = result.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "reviewer_startup_identity",
			mode: "startup-only",
		});
		const effects = readFileSync(f.log, "utf8");
		expect(effects).not.toContain("key-bound");
		expect(effects).not.toContain("prompt");
		expect(effects).not.toContain("resolved-bearer-config");
		expect(existsSync(join(f.request.agentDir, "reviewer-models.json"))).toBe(
			false,
		);
		expect(effects).toContain("dispose");
	});

	it("rejects credential material on the startup-only path", async () => {
		const f = fixture();
		const result = await launch({ ...f.request, mode: "startup-only" });
		expect(result.code).toBe(1);
		expect(existsSync(f.log)).toBe(false);
	});

	it("refuses changed SDK entries before importing any SDK module", async () => {
		const f = fixture();
		f.request.hashes.sdk = "0".repeat(64);
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(existsSync(f.log)).toBe(false);
	});

	it("refuses SDK extension injection before prompt or identity", async () => {
		const f = fixture({ injectedExtension: true });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(readFileSync(f.log, "utf8")).not.toContain("prompt");
		expect(readFileSync(f.log, "utf8")).toContain("dispose");
	});

	it("preserves ordinary workspace reads through the SDK override", async () => {
		const f = fixture({ readPath: "fixed.ts" });
		const result = await launch(f.request);
		expect(result.code).toBe(0);
		expect(readFileSync(f.log, "utf8")).toContain(
			`read:${join(f.request.cwd, "fixed.ts")}`,
		);
	});

	for (const name of ["read", "grep", "find", "ls"] as const) {
		it(`allows external ${name} code access without allowlists`, async () => {
			const external = externalCode();
			const path = name === "read" ? external.source : external.directory;
			const f = fixture({ readPath: path, readTool: name });
			const result = await launch(f.request);
			expect(result.code).toBe(0);
			const effects = readFileSync(f.log, "utf8");
			expect(effects).toContain(`${name}:${path}`);
			expect(effects).toContain(
				name === "read" ? external.text : "dependency.unlisted",
			);
			// In-memory authentication remains required; source access adds no tools.
			expect(JSON.parse(result.stdout.split("\n")[0]).tools).toEqual([
				"read",
				"grep",
				"find",
				"ls",
				"git_inspect_safe",
				"run_biome",
				"run_vitest",
				"run_typecheck",
				"run_pytest",
				"run_cargo_test",
				"run_node_test",
				"run_ruff",
			]);
			expect(result.stdout).not.toContain(f.request.auth.apiKey);
			expect(result.stderr).not.toContain(f.request.auth.apiKey);
		});

		it(`allows symlinked external ${name} code access`, async () => {
			const external = externalCode();
			const path = name === "read" ? external.source : external.directory;
			const f = fixture({ readPath: "linked-code", readTool: name });
			symlinkSync(path, join(f.request.cwd, "linked-code"));
			const result = await launch(f.request);
			expect(result.code).toBe(0);
			const effects = readFileSync(f.log, "utf8");
			expect(effects).toContain(`${name}:${path}`);
			expect(effects).toContain(
				name === "read" ? external.text : "dependency.unlisted",
			);
		});
	}

	it("allows parent-relative code paths after canonicalization", async () => {
		const f = fixture({ readPath: "../dependency.unlisted" });
		const source = join(f.root, "dependency.unlisted");
		writeFileSync(source, "export const relativeFixture = true;");
		const result = await launch(f.request);
		expect(result.code).toBe(0);
		expect(readFileSync(f.log, "utf8")).toContain(`read:${source}`);
	});

	const malformedPaths = [null, 42, {}, "", "fixed.ts\0", "x".repeat(4097)];
	for (const [index, readPath] of malformedPaths.entries()) {
		it(`refuses malformed path ${index} before delegating`, async () => {
			const f = fixture({ readPath });
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(readFileSync(f.log, "utf8")).not.toContain("read:");
		});
	}

	it("refuses nonregular read targets before delegating", async () => {
		const f = fixture({ readPath: "." });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(readFileSync(f.log, "utf8")).not.toContain("read:");
	});

	for (const kind of ["broken", "cycle"]) {
		it(`refuses ${kind} symlinks without delegating`, async () => {
			const f = fixture({ readPath: "linked-code" });
			const link = join(f.request.cwd, "linked-code");
			symlinkSync(kind === "cycle" ? link : join(f.root, "missing"), link);
			const result = await launch(f.request);
			expect(result.code).toBe(1);
			expect(readFileSync(f.log, "utf8")).not.toContain("read:");
		});
	}

	it("refuses missing mandatory validation tools before prompting", async () => {
		const f = fixture({ missingRunner: true });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(readFileSync(f.log, "utf8")).not.toContain("prompt");
	});

	it("refuses a missing Ruff runner before any model prompt", async () => {
		const f = fixture({ missingRunner: "run_ruff" });
		const result = await launch(f.request);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe("");
		expect(readFileSync(f.log, "utf8")).not.toContain("prompt");
	});

	it("redacts the supplied credential even from a fabricated assistant event", async () => {
		const f = fixture({ echoKey: true });
		const result = await launch(f.request);
		expect(result.stdout).not.toContain(f.request.auth.apiKey);
		expect(result.stderr).not.toContain(f.request.auth.apiKey);
		expect(result.stdout).toContain("[redacted]");
	});
});

describe("captured self-review of the repository that provides the closed reviewer tools", () => {
	// The gate protects the same repositories that register the closed reviewer's
	// safe tools, so every host-bridge review of them arrives as a captured
	// checkout whose live authority contains the registered tool root. Refusing
	// that shape outright means neither `pi-safe-tools` nor this repository can
	// ever be reviewed by the gate. The guard stays armed for changes inside the
	// registered tool-source directory.
	it("reviews the captured checkout when the change leaves the registered tool source alone", async () => {
		const f = supervisedFixture(
			false,
			{},
			{},
			{
				files: ["src/features/order-import.ts"],
			},
		);
		const result = await f.run();
		expect(result.stderr ?? "").not.toContain("registered-tool-source");
		expect(f.spawnProcess).toHaveBeenCalledOnce();
		expect(result.report?.status).toBe("PASS");
	});

	it("still refuses when the change rewrites the reviewer's own registered tool source", async () => {
		const f = supervisedFixture(
			false,
			{},
			{},
			{
				files: ["src/extensions/safe-command-tools.ts"],
			},
		);
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(result.stderr).toContain("registered-tool-source");
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});

	// Review filters may hide a path from the reviewed file list, so admission
	// must read the unfiltered inventory instead.
	it("refuses when review filters hide the changed tool source from the review list", async () => {
		const f = supervisedFixture(
			false,
			{},
			{},
			{
				files: ["src/features/order-import.ts"],
				changedPaths: [
					"src/features/order-import.ts",
					"src/extensions/safe-command-tools.ts",
				],
			},
		);
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(result.stderr).toContain("registered-tool-source");
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});

	// The SDK leg stays independent: no diff rule can prove the reviewer is not
	// running SDK code vendored inside the repository under review.
	it("still refuses when the reviewed repository vendors the reviewer's own SDK", async () => {
		const f = supervisedFixture(
			false,
			{},
			{},
			{
				files: ["src/features/order-import.ts"],
				containSdk: true,
			},
		);
		const result = await f.run();
		expect(result.report).toBeNull();
		expect(result.stderr).toContain("registered-tool-source");
		expect(f.spawnProcess).not.toHaveBeenCalled();
	});
});
