// Optional owner contract: fake credentials/HTTP, real SDK and safe validators.
// Never emits quality findings or feeds the live-result/adjudication collector.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PR_REVIEW_CONFIG } from "../dist/pr-gate/pr-review-config.js";
import { createPrReviewDispatch } from "../dist/pr-gate/pr-review-dispatch.js";
import { createEvaluationSmokeRunner } from "../dist/pr-gate/review-evaluation-runner.js";
import { selectIndependentReviewerModels } from "../dist/shared/reviewer-model-policy.js";
import {
	runPrivateEvaluation,
	validEvaluationOwnerFrame,
} from "./reviewer-evaluation-live.mjs";
import { captureEvaluationProvenance } from "./reviewer-evaluation-provenance.mjs";

const qualityRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const safeRoot = realpathSync(
	process.env.PI_SAFE_TOOLS_ROOT ??
		fileURLToPath(new URL("../../pi-safe-tools", import.meta.url)),
);
const sdkRoot = realpathSync(
	process.env.PI_REVIEWER_SDK_ROOT ??
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
);
const key = "fabricated-backend-contract-key";
const tools = [
	"git_inspect_safe",
	"run_biome",
	"run_vitest",
	"run_typecheck",
	"run_pytest",
	"run_cargo_test",
	"run_node_test",
	"run_ruff",
];
const config = {
	...PR_REVIEW_CONFIG,
	...selectIndependentReviewerModels(
		["openrouter/sdk-contract"],
		[{ provider: "fixture", id: "author" }],
	),
};
const report =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** simulated backend contract\n### Summary\nSIMULATED_BACKEND_CONTRACT_ONLY";

for (const mode of ["complete", "proof-not-run", "cancel-after-dispatch"])
	test(`real dispatcher/capture/SDK/budget/validators settle before safe projection: ${mode}`, {
		timeout: 60000,
	}, async () => {
		const root = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-backend-contract-")),
		);
		const diagnostics = [],
			captured = [],
			children = [];
		try {
			const transport = join(root, "transport.mjs");
			writeFileSync(
				transport,
				`import assert from "node:assert/strict";import {Socket} from "node:net";
Socket.prototype.connect=function(){throw Error("Contract network forbidden");};
let turn=0;globalThis.fetch=async function(input,init){
 const url=new URL(String(input));assert.equal(url.href,"https://sdk-contract.invalid/v1/chat/completions");assert.equal(init.redirect,"error");
 const data=JSON.parse(init.body);assert.equal(new Headers(init.headers).get("authorization"),${JSON.stringify(`Bearer ${key}`)});assert.equal(data.max_tokens??data.max_completion_tokens,4096);
 assert.deepEqual(data.tools.map(item=>item.function.name).sort(),${JSON.stringify(["read", "grep", "find", "ls", ...tools].sort())});
 const steps=[["run_node_test",{cwd:process.cwd(),paths:["test/logic.test.mjs"],timeoutMs:30000}],["run_typecheck",{cwd:process.cwd(),timeoutMs:30000}],["run_biome",{cwd:process.cwd(),paths:["logic.mjs","test/logic.test.mjs"],timeoutMs:30000}]];
 if(${JSON.stringify(mode)}==="proof-not-run" && steps.length===3)steps.pop();
 const step=steps[turn++];assert.ok(turn<=steps.length+1);
 const delta=step?{tool_calls:[{index:0,id:"call_"+turn,type:"function",function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{content:${JSON.stringify(report)}};
 const chunk=(delta,finish_reason)=>JSON.stringify({id:"contract",object:"chat.completion.chunk",created:0,model:"sdk-contract",choices:[{index:0,delta,finish_reason}]});
 const response=new Response("data: "+chunk(delta,null)+"\\n\\ndata: "+chunk({},step?"tool_calls":"stop")+"\\n\\ndata: [DONE]\\n\\n",{headers:{"content-type":"text/event-stream"}});Object.defineProperty(response,"url",{value:url.href});return response;
};`,
			);
			const model = {
				type: "chat",
				provider: "openrouter",
				id: "sdk-contract",
				name: "Contract",
				api: "openai-completions",
				baseUrl: "https://sdk-contract.invalid/v1",
				reasoning: false,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			let authCalls = 0;
			const context = {
				cwd: qualityRoot,
				model: { provider: "fixture", id: "author" },
				sessionManager: { getBranch: () => [] },
				modelRegistry: {
					find: () => model,
					getRegisteredNativeProvider: () => undefined,
					getApiKeyAndHeaders: async (selected) => {
						assert.equal(selected, model);
						authCalls++;
						return { ok: true, apiKey: key, headers: {} };
					},
				},
			};
			const pi = {
				getAllTools: () =>
					tools.map((name) => ({
						name,
						sourceInfo: {
							scope: "user",
							path: join(safeRoot, "src/extensions/safe-command-tools.ts"),
						},
					})),
			};
			const controller = new AbortController();
			const run = createEvaluationSmokeRunner(qualityRoot, pi, {
				resolveConfig: () => config,
				...(mode === "cancel-after-dispatch"
					? {
							createDispatch: (deps) => {
								const actual = createPrReviewDispatch(deps);
								return {
									dispatch: async (input) => {
										const result = await actual.dispatch(input);
										controller.abort();
										return result;
									},
								};
							},
						}
					: {}),
				sdk: { resolveSdkRoot: () => sdkRoot },
				spawnProcess: (command, args, options) => {
					assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe", "ipc"]);
					assert.ok(
						options.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR.endsWith(
							"/workspace/safe-output",
						),
					);
					diagnostics.push(
						dirname(options.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR),
					);
					captured.push(options.cwd);
					const child = spawn(
						command,
						["--import", transport, ...args],
						options,
					);
					children.push(child);
					return child;
				},
			});
			const result = await run(context, controller.signal);
			assert.equal(validEvaluationOwnerFrame(result), true);
			assert.equal(result.ownershipHeld, false);
			assert.equal(result.stopped, mode === "cancel-after-dispatch");
			assert.equal(
				result.cases.length,
				mode === "cancel-after-dispatch" ? 1 : 2,
			);
			assert.equal(authCalls, result.cases.length);
			for (const item of result.cases) {
				assert.equal(
					item.result?.status,
					mode === "complete" ? "COMPLETE" : "INCOMPLETE",
				);
				if (mode !== "complete") assert.equal(item.result.findings.length, 0);
				assert.equal(item.workerAttempts, 1);
				assert.equal(item.cleanupConfirmed, true);
				assert.equal(
					item.transport.requestCount,
					mode === "proof-not-run" ? 3 : 4,
				);
				assert.equal(item.transport.refusal, null);
				assert.equal(
					item.outcome.validationStatus,
					mode === "proof-not-run" ? "NOT_RUN" : "PASS",
				);
				assert.equal(item.outcome.scopeStatus, "COMPLETE");
				assert.equal(item.nativeValidation.requiredCount, 3);
				assert.match(item.nativeValidation.planDigest, /^[a-f0-9]{64}$/);
				assert.equal(item.aggregateCost, "UNKNOWN");
			}
			assert.ok(
				[...diagnostics, ...captured].every((path) => !existsSync(path)),
			);
			await assert.rejects(run(context), /owner unavailable/);
			// Simulated outputs remain in this process only; no findings/results saved.
		} finally {
			assert.ok(
				children.every(
					(child) => child.exitCode !== null || child.signalCode !== null,
				),
				"Contract cannot release its root before real child close",
			);
			rmSync(root, { recursive: true, force: true });
		}
	});

test("combined rendered-prompt refusal occurs before credentials or worker creation", {
	timeout: 30000,
}, async () => {
	let credentials = 0,
		workers = 0;
	const context = {
		cwd: qualityRoot,
		sessionManager: { getBranch: () => [] },
		modelRegistry: {
			getApiKeyAndHeaders: async () => {
				credentials++;
				throw Error("must not authenticate");
			},
		},
	};
	const run = createEvaluationSmokeRunner(
		qualityRoot,
		{ getAllTools: () => [] },
		{
			resolveConfig: () => ({
				...config,
				extraInstructions: "x".repeat(100001),
			}),
			spawnProcess: () => {
				workers++;
				throw Error("must not spawn");
			},
		},
	);
	const result = await run(context);
	assert.equal(result.cases.length, 2);
	assert.equal(credentials, 0);
	assert.equal(workers, 0);
	assert.ok(
		result.cases.every(
			(item) => item.result.status === "INCOMPLETE" && item.cleanupConfirmed,
		),
	);
});

test("owner CLI rejects arbitrary modes with fixed nonsecret diagnostics", () => {
	try {
		execFileSync(
			process.execPath,
			["scripts/reviewer-evaluation-run.mjs", "--arbitrary-case"],
			{ cwd: qualityRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		assert.fail("Expected refusal");
	} catch (error) {
		assert.equal(error.status, 1);
		const value = JSON.parse(error.stdout);
		assert.equal(value.stage, "ARGUMENTS");
		assert.equal(value.modelCalls, 0);
		assert.equal(value.status, "REFUSED");
	}
});

// Run after committing the trusted source, as required by the CLI provenance boundary.
test("owner CLI validates all fixtures and emits self-contained source provenance", {
	timeout: 60000,
}, () => {
	const output = execFileSync(
		process.execPath,
		["scripts/reviewer-evaluation-run.mjs", "--validate"],
		{
			cwd: qualityRoot,
			encoding: "utf8",
			env: { ...process.env, PI_SAFE_TOOLS_ROOT: safeRoot },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 55000,
			maxBuffer: 262144,
		},
	);
	const result = JSON.parse(output);
	assert.equal(result.modelCalls, 0);
	assert.equal(result.cases.length, 10);
	assert.ok(
		result.cases.every(
			(item) =>
				item.status === "PASS" &&
				item.calls.length === 3 &&
				item.calls.every((call) => call.status === "PASS"),
		),
	);
	assert.match(result.provenance.quality.head, /^[a-f0-9]{40}$/);
	assert.match(
		result.provenance.modules["src/pr-gate/review-evaluation-corpus.ts"],
		/^[a-f0-9]{64}$/,
	);
	assert.match(
		result.provenance.modules["src/pr-gate/review-evaluation-fixture.ts"],
		/^[a-f0-9]{64}$/,
	);
	assert.match(
		result.provenance.modules["src/pr-gate/review-evaluation-runner.ts"],
		/^[a-f0-9]{64}$/,
	);
});

for (const mode of ["normal", "malformed", "held"])
	test(`private RPC waits actual owner exit and refuses malformed/held frames: ${mode}`, {
		timeout: 10000,
	}, async () => {
		const root = realpathSync(
				mkdtempSync(join(tmpdir(), "qg-owner-rpc-contract-")),
			),
			previousPath = process.env.PATH;
		const marker = join(root, "closed.json"),
			executable = join(root, "pi");
		try {
			const value = {
				version: 1,
				kind: "TUNING_SMOKE_ONLY",
				ownershipHeld: false,
				requestedCases: 2,
				attemptedCases: 0,
				heldoutModelCases: 0,
				stopped: true,
				cases: [],
				aggregateCost: "UNKNOWN",
			};
			assert.equal(validEvaluationOwnerFrame(value), true);
			assert.equal(
				validEvaluationOwnerFrame({
					...value,
					rawOutput: "unexpected private data",
				}),
				false,
			);
			writeFileSync(
				executable,
				`#!${process.execPath}\nimport {createInterface} from "node:readline";import {writeFileSync} from "node:fs";
  const mode=${JSON.stringify(mode)}, marker=${JSON.stringify(marker)}, value=${JSON.stringify(value)};let cancelled=false;
  const emit=details=>process.stdout.write(JSON.stringify({type:"message_end",message:{customType:"qg-evaluation-result",...(details?{details}:{})}})+"\\n");
  const input=createInterface({input:process.stdin});input.on("line",line=>{const command=JSON.parse(line).message;if(command==="/__qg-evaluation-start"){
   if(mode==="malformed")emit();else if(mode==="held"){emit({version:1,status:"REFUSED",reason:"OWNER_RUN_REFUSED",ownershipHeld:true});setTimeout(()=>{writeFileSync(marker,JSON.stringify({stdinClosed:false}));process.exit(0);},50);}else emit(value);
  }else if(command==="/__qg-evaluation-cancel"){cancelled=true;emit(value);}});
  input.on("close",()=>setTimeout(()=>{writeFileSync(marker,JSON.stringify({stdinClosed:true,cancelled}));process.exit(0);},50));`,
				{ mode: 0o700 },
			);
			process.env.PATH = `${root}:${previousPath ?? ""}`;
			if (mode === "normal") {
				const result = await runPrivateEvaluation(qualityRoot, safeRoot);
				assert.equal(result.attemptedCases, 0);
			} else
				await assert.rejects(
					runPrivateEvaluation(qualityRoot, safeRoot),
					/incomplete or ownership unknown/,
				);
			assert.equal(
				existsSync(marker),
				true,
				"Result must not precede actual owner exit",
			);
			const { readFileSync } = await import("node:fs");
			const closed = JSON.parse(readFileSync(marker, "utf8"));
			assert.equal(closed.stdinClosed, mode !== "held");
			if (mode === "malformed") assert.equal(closed.cancelled, true);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

test("provenance excludes ignored non-code files from its source/build inventory", () => {
	const before = captureEvaluationProvenance(qualityRoot, safeRoot);
	const owned = realpathSync(
		mkdtempSync(join(qualityRoot, "dist/provenance-ignored-")),
	);
	try {
		writeFileSync(join(owned, "not-source.fixture"), "x".repeat(2097153));
		assert.deepEqual(
			captureEvaluationProvenance(qualityRoot, safeRoot),
			before,
		);
	} finally {
		rmSync(owned, { recursive: true, force: true });
	}
});
