// Optional installed-SDK contract. Uses the real worker/SDK with fabricated
// credentials, extensions and provider HTTP responses. No live model or PASS token.
// Run with PI_REVIEWER_SDK_ROOT=/trusted/pi-coding-agent node --test this-file.mjs

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TERMINAL_ASSESSMENT } from "../dist/pr-gate/review-observations.js";
import { buildReviewOutcome } from "../dist/pr-gate/review-outcome.js";
import { spawnReviewer } from "../dist/pr-gate/reviewer.js";
import { writeReviewerAssessment } from "../dist/pr-gate/reviewer-failure-output.js";
import { validationEvidence } from "../dist/pr-gate/validation-runtime.js";
import {
	createValidationManifest,
	createValidationReceiptObserver,
} from "../src/pr-gate/required-validation.ts";

const temporary = realpathSync(
	process.platform === "win32" ? tmpdir() : "/tmp",
);
const sdkRoot = realpathSync(
	process.env.PI_REVIEWER_SDK_ROOT ??
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
);
const metadata = JSON.parse(
	readFileSync(join(sdkRoot, "package.json"), "utf8"),
);
assert.equal(metadata.name, "@earendil-works/pi-coding-agent");
assert.ok(
	["1.3.0", "1.7.0", "1.9.0", "1.9.1", "1.10.0"].includes(metadata.version),
);
const worker = fileURLToPath(
	new URL("../src/pr-gate/reviewer-sdk-worker.mjs", import.meta.url),
);
const hash = (path) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");
const safeTools = [
	"git_inspect_safe",
	"run_biome",
	"run_vitest",
	"run_typecheck",
	"run_pytest",
	"run_cargo_test",
	"run_node_test",
	"run_ruff",
];
const tools = ["read", "grep", "find", "ls", ...safeTools].sort();
const key = "fabricated-sdk-contract-key";
const report =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** simulated provider contract\n### Summary\nSDK contract completed.";

// Linter initialization applies backpressure at this deliberately admitted SDK
// boundary. Verify the real listener plus the known start/extension call sites.
test(`Pi ${metadata.version}: awaited tool event boundary`, {
	timeout: 3000,
}, async () => {
	const corePackage = findPackageJSON(
		"@earendil-works/pi-agent-core",
		pathToFileURL(join(sdkRoot, "package.json")),
	);
	assert.ok(corePackage);
	const coreDist = join(dirname(corePackage), "dist");
	const { Agent } = await import(
		pathToFileURL(join(coreDist, "agent.js")).href
	);
	const agent = new Agent({
		streamFn: () => {
			throw new Error("No model stream in event contract");
		},
	});
	agent.activeRun = { abortController: new AbortController() };
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	let entered = false;
	let completed = false;
	const unsubscribe = agent.subscribe(async () => {
		entered = true;
		await held;
		completed = true;
	});
	try {
		const delivery = agent.processEvents({
			type: "tool_execution_start",
			toolCallId: "contract",
			toolName: "write",
			args: {},
		});
		await Promise.resolve();
		assert.equal(entered, true);
		assert.equal(completed, false);
		release();
		await delivery;
		assert.equal(completed, true);
	} finally {
		release();
		unsubscribe();
		agent.activeRun = undefined;
	}
	const loop = readFileSync(join(coreDist, "agent-loop.js"), "utf8");
	assert.equal(
		[...loop.matchAll(/await emit\(\{\s*type: "tool_execution_start"/g)].length,
		3,
	);
	const session = readFileSync(
		join(sdkRoot, "dist/core/agent-session.js"),
		"utf8",
	);
	assert.match(session, /await this\._emitExtensionEvent\(event\)/);
	for (const type of ["tool_execution_start", "tool_execution_end"]) {
		const block = session.slice(
			session.indexOf(`else if (event.type === "${type}")`),
		);
		assert.match(
			block.split(/\n {8}}/)[0],
			/await this\._extensionRunner\.emit\(extensionEvent\)/,
		);
	}
});

for (const scenario of [
	{ name: "completion" },
	{ name: "required-proof", proof: "pass" },
	{ name: "required-proof-missing", proof: "missing" },
	{ name: "required-proof-node-phase-failed", proof: "phase-failed" },
	{
		name: "required-proof-provider-retry",
		proof: "retry",
		status: 429,
		kind: "provider_rate_limited",
	},
	{ name: "rate-limit", status: 429, kind: "provider_rate_limited" },
	{ name: "unavailable", status: 503, kind: "provider_transient" },
	{ name: "unauthorised", status: 401 },
	{ name: "redirected", status: 429, redirected: true },
	{ name: "foreign-final-url", status: 429, foreign: true },
]) {
	test(`Pi ${metadata.version}: real SDK worker ${scenario.name}`, {
		timeout: 30_000,
	}, async () => {
		const root = realpathSync(mkdtempSync(join(temporary, "qgc-")));
		try {
			const cwd = join(root, "workspace");
			const agentDir = join(root, "owned");
			const extensionDir = join(root, "safe-tools/src/extensions");
			for (const path of [cwd, agentDir, extensionDir])
				mkdirSync(path, { recursive: true, mode: 0o700 });
			writeFileSync(join(cwd, "evidence.txt"), "contract-read-evidence");
			// These resources must never be discovered by the closed resource loader.
			mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi/extensions/poison.ts"),
				'throw Error("ambient extension loaded");',
			);
			writeFileSync(join(cwd, "AGENTS.md"), "ambient-context-must-not-load");
			writeFileSync(
				join(root, "safe-tools/package.json"),
				JSON.stringify({ name: "@davehardy20/pi-safe-tools", type: "module" }),
			);
			const toolSource = join(extensionDir, "safe-command-tools.ts");
			writeFileSync(
				toolSource,
				`export default function (pi) {
			// Loading is allowed; lifecycle hooks/commands from this source are discarded.
			pi.on("session_start", () => { throw Error("safe-tools lifecycle leaked"); });
			for (const name of ${JSON.stringify(safeTools)}) pi.registerTool({
				name, label: name, description: "Inert contract tool",
				parameters: { type: "object", properties: { cwd: { type: "string" }, timeoutMs: {type:"number"}, paths: {type:"array",items:{type:"string"}}, prebuild:{type:"string"} } },
				async execute(_id, args) {
					if (args.cwd !== ${JSON.stringify(cwd)}) throw Error("cwd guard bypassed");
					return { content: [{ type: "text", text: "contract-safe-tool-evidence" }], details: {toolName:name,cwd:args.cwd,success:true,exitCode:0,timedOut:false,aborted:false,spawnError:false,validation:{passed:true},requestedTimeoutMs:args.timeoutMs,effectiveTimeoutMs:args.timeoutMs,elapsedMs:1,nodeTestPhases:{version:1,prebuild:{status:${JSON.stringify(scenario.proof === "phase-failed" ? "failed" : "passed")},exitCode:0,timedOut:false,aborted:false,spawnError:false,elapsedMs:1,effectiveTimeoutMs:1000},test:{status:"passed",exitCode:0,timedOut:false,aborted:false,spawnError:false,elapsedMs:1,effectiveTimeoutMs:1000}}} };
				}
			});
		}`,
			);
			const guardPath = join(extensionDir, "secret-guard.ts");
			writeFileSync(
				guardPath,
				"export default function (pi) { pi.on('context', event => ({ messages: event.messages })); }",
			);
			const preload = join(root, "transport.mjs");
			writeFileSync(
				preload,
				`
import assert from "node:assert/strict";
			import { Socket } from "node:net";
			// Every HTTP response is simulated; any real network connection fails.
			Socket.prototype.connect = function () { throw Error("Network forbidden in SDK contract"); };
			let turn = 0;
			globalThis.fetch = async (input, init) => {
				const request = new Request(input, init);
				assert.equal(new URL(request.url).hostname, "sdk-contract.invalid", "Unexpected request host: " + new URL(request.url).hostname);
				assert.equal(new URL(request.url).pathname, "/v1/chat/completions", "Unexpected request path: " + new URL(request.url).pathname);
				assert.equal(request.headers.get("authorization"), "Bearer ${key}");
				const body = await request.json();
				assert.deepEqual(body.tools.map(t => t.function.name).sort(), ${JSON.stringify(tools)});
				assert.ok(!JSON.stringify(body).includes("ambient-context-must-not-load"));
				const scenario = ${JSON.stringify(scenario)};
				if (scenario.status) {
					const response = new Response(JSON.stringify({ error: { message: "simulated provider refusal", type: "contract" } }), { status: scenario.status, headers: { "content-type": "application/json", "retry-after": "0" } });
					Object.defineProperties(response, { url: { value: scenario.foreign ? "https://foreign.invalid/v1/chat/completions" : request.url }, redirected: { value: scenario.redirected === true } });
					return response;
				}
				const results = body.messages.filter(m => m.role === "tool");
				const steps = [
					["read", { path: "evidence.txt" }],
					["run_node_test", { cwd: ${JSON.stringify(root)} }],
					["run_node_test", { cwd: ${JSON.stringify(cwd)}, timeoutMs: ${scenario.proof === "missing" ? 2000 : 1000}, paths:[], prebuild:"tsc" }],
					["bash", { command: "exit 99" }],
				];
				if (turn === 1) assert.match(JSON.stringify(results.at(-1)), /contract-read-evidence/);
				if (turn === 2) assert.match(JSON.stringify(results.at(-1)), /Review validation must stay in its captured checkout/);
				if (turn === 3) assert.match(JSON.stringify(results.at(-1)), /contract-safe-tool-evidence/);
				if (turn === 4) assert.match(JSON.stringify(results.at(-1)), /not found|unknown tool|not available/i);
				assert.ok(turn <= steps.length, "Unexpected provider retry");
				const step = steps[turn++];
				const delta = step ? { tool_calls: [{ index: 0, id: "call_" + turn, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { content: ${JSON.stringify(report)} };
				const chunk = (delta, finish_reason) => JSON.stringify({ id: "contract", object: "chat.completion.chunk", created: 0, model: "sdk-contract", choices: [{ index: 0, delta, finish_reason }] });
				return new Response("data: " + chunk(delta, null) + "\\n\\ndata: " + chunk({}, step ? "tool_calls" : "stop") + "\\n\\ndata: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } });
			};
		`,
			);
			const packet = {
				version: 1,
				mode: "review",
				correlationId: "00000000-0000-4000-8000-000000000000",
				remainingMs: 20_000,
				cwd,
				agentDir,
				sdkRoot,
				nodeSha256: hash(realpathSync(process.execPath)),
				hashes: Object.fromEntries(
					Object.entries({
						auth: "auth-storage.js",
						models: "model-runtime.js",
						settings: "settings-manager.js",
						sessions: "session-manager.js",
						extensions: "extensions/loader.js",
						sdk: "sdk.js",
					}).map(([name, file]) => [
						name,
						hash(join(sdkRoot, "dist/core", file)),
					]),
				),
				toolSource,
				toolSha256: hash(toolSource),
				guardSha256: hash(guardPath),
				model: {
					type: "chat",
					provider: "openrouter",
					id: "sdk-contract",
					name: "SDK contract",
					api: "openai-completions",
					baseUrl: "https://sdk-contract.invalid/v1",
					reasoning: false,
					input: ["text"],
					contextWindow: 128000,
					maxTokens: 1024,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				auth: { apiKey: key, headers: {} },
				task: "Run the simulated SDK contract.",
				systemPrompt: "Fixed SDK contract prompt.",
			};
			const manifest = scenario.proof
				? createValidationManifest(
						{
							runId: "00000000-0000-4000-8000-000000000001",
							headSha: "a".repeat(40),
							checkoutRoot: cwd,
						},
						[
							{
								tool: "run_node_test",
								params: { cwd, paths: [], prebuild: "tsc", timeoutMs: 1000 },
							},
						],
					)
				: undefined;
			packet.requiredValidation = manifest;
			let result;
			const supervised = await spawnReviewer(
				packet.task,
				packet.systemPrompt,
				{ model: "openrouter/sdk-contract", timeoutMs: 30_000 },
				cwd,
				undefined,
				undefined,
				() => {
					const child = fork(worker, [], {
						execArgv: ["--experimental-strip-types", "--import", preload],
						cwd,
						silent: true,
						env: {
							NODE_DISABLE_COMPILE_CACHE: "1",
							JITI_FS_CACHE: "false",
							TMPDIR: temporary,
						},
					});
					let stdout = "";
					let stderr = "";
					const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
					child.stdout.on("data", (data) => {
						stdout += data;
						if (stdout.length > 1_048_576) child.kill("SIGKILL");
					});
					child.stderr.on("data", (data) => {
						stderr += data;
						if (stderr.length > 1_048_576) child.kill("SIGKILL");
					});
					child.on("error", (error) => {
						clearTimeout(timer);
						void error;
					});
					child.on("close", (code) => {
						clearTimeout(timer);
						result = { code, stdout, stderr };
					});
					child.send(packet);
					return child;
				},
				root,
				{
					command: process.execPath,
					args: [worker],
					environment: {},
					assistantOutputOnly: true,
				},
			);
			assert.ok(result, "worker closure was not observed");
			assert.equal(
				result.code,
				scenario.status && !scenario.kind ? 1 : 0,
				result.stderr,
			);
			const candidate = supervised[TERMINAL_ASSESSMENT];
			if (scenario.status) {
				assert.equal(candidate, undefined);
				assert.equal(supervised.report, null);
			} else {
				assert.equal(supervised.terminationConfirmed, true);
				assert.equal(candidate?.text, report);
				assert.equal(candidate?.report.status, "PASS");
			}
			assert.ok(!result.stdout.includes(key));
			assert.ok(!result.stderr.includes(key));
			const events = result.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				events.length,
				scenario.status && !scenario.kind
					? 1
					: manifest && !scenario.status
						? 3
						: 2,
			);
			assert.equal(events[0].sdkVersion, metadata.version);
			assert.equal(events[0].resourcePolicy, "closed-sdk-v1");
			assert.deepEqual(events[0].tools.sort(), tools);
			if (manifest) {
				const observer = createValidationReceiptObserver(
					manifest,
					packet.correlationId,
				);
				for (const event of events)
					observer.observe(event, event !== events[0]);
				observer.close();
				const reconciled = observer.finish({
					terminationConfirmed: true,
					exitCode: result.code,
					exitSignal: null,
					aborted: false,
					timedOut: false,
					outputOverflowed: false,
					remainingMs: 1,
				});
				if (scenario.status) assert.equal(reconciled.retry, true);
				else
					assert.equal(
						reconciled.validation.status,
						scenario.proof === "missing"
							? "NOT_RUN"
							: scenario.proof === "phase-failed"
								? "FAIL"
								: "PASS",
					);
				if (!scenario.status) {
					const outcome = buildReviewOutcome({
						runId: manifest.runId,
						headSha: manifest.headSha,
						expectedCount: manifest.calls.length,
						assessment: candidate?.report,
						result: {
							...supervised,
							...validationEvidence(manifest, reconciled.validation),
						},
						publishEligible: false,
					});
					assert.equal(outcome.reviewStatus, "PASS");
					assert.equal(outcome.validationStatus, reconciled.validation.status);
					assert.equal(outcome.publishEligible, false);
					if (
						scenario.proof === "missing" ||
						scenario.proof === "phase-failed"
					) {
						const retained = await writeReviewerAssessment(candidate);
						try {
							assert.equal(
								readFileSync(join(retained.directory, "assessment.md"), "utf8"),
								report,
							);
							assert.equal(
								JSON.parse(
									readFileSync(
										join(retained.directory, "assessment.json"),
										"utf8",
									),
								).sha256,
								candidate.sha256,
							);
						} finally {
							await retained.discard();
						}
					}
				}
			}
			if (scenario.status) {
				assert.ok(!result.stdout.includes("## Review Report"));
				if (scenario.kind)
					assert.deepEqual(events[1], {
						type: "reviewer_retryable_failure",
						version: 1,
						correlationId: packet.correlationId,
						kind: scenario.kind,
						assistantStarted: true,
						toolExecutionObserved: false,
					});
				return;
			}
			const answer = events.at(-1);
			if (manifest) assert.equal(events[1].type, "reviewer_validation_receipt");
			assert.equal(answer.type, "message_end");
			assert.equal(answer.message.stopReason, "stop");
			assert.ok(
				answer.message.content.some(
					(part) => part.type === "text" && part.text === report,
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}
