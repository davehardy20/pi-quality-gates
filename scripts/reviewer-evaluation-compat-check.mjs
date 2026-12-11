// Optional real-SDK/real-launcher contract. Fabricated keys, inert tools and
// simulated HTTP only. Tool-issued probes are NOT claims about malformed SDK output.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TERMINAL_ASSESSMENT } from "../dist/pr-gate/review-observations.js";
import {
	EVALUATION_CLEANUP,
	evaluationObservationValid,
} from "../dist/pr-gate/reviewer-evaluation.js";
import { createSdkReviewerLauncher } from "../dist/pr-gate/reviewer-sdk-spawn.js";
import { PENDING_REVIEW_CLEANUP } from "../dist/pr-gate/validation-runtime.js";

const sdkRoot = realpathSync(
	process.env.PI_REVIEWER_SDK_ROOT ??
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
);
const sdkVersion = JSON.parse(
	readFileSync(join(sdkRoot, "package.json"), "utf8"),
).version;
assert.ok(["1.3.0", "1.7.0", "1.9.0", "1.9.1"].includes(sdkVersion));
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
const key = "fabricated-evaluation-contract-key";
const marker = "SDK_EVAL_CONTRACT_PROBE_V1";
const report =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** simulated evaluation transport contract\n### Summary\nContract completed.";
const scenarios = [
	{ name: "clamp", original: 8192 },
	{ name: "lower", original: 1024 },
	{
		name: "configured-zai-reasoning",
		original: 131072,
		provider: "zai",
		id: "glm-5.3",
		reasoning: true,
	},
	{ name: "identity", original: 8192 },
	{ name: "post-auth-copy", original: 8192, authMax: 1024 },
	...[
		"count",
		"bytes",
		"missing-ceiling",
		"nonnumeric-ceiling",
		"unknown-field",
		"request",
		"stream",
		"path",
		"redirect",
		"foreign",
	].map((probe) => ({ name: probe, probe, original: 8192 })),
	{ name: "cleanup-failure", original: 8192, cleanupFailure: true },
];
for (const scenario of scenarios)
	test(`Pi ${sdkVersion}: evaluator ${scenario.name}`, {
		timeout: 30000,
	}, async () => {
		const root = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-evaluation-contract-")),
		);
		let bootstrapRoot;
		let confirmedClose = false;
		let ownedChild;
		let closed;
		try {
			const cwd = join(root, "workspace"),
				extensions = join(root, "safe-tools/src/extensions");
			for (const path of [cwd, extensions])
				mkdirSync(path, { recursive: true, mode: 0o700 });
			writeFileSync(join(cwd, "evidence.txt"), "contract-read-evidence");
			mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi/extensions/poison.ts"),
				'throw Error("ambient extension loaded");',
			);
			writeFileSync(join(cwd, "AGENTS.md"), "CONTEXT_MUST_NOT_LOAD");
			writeFileSync(
				join(root, "safe-tools/package.json"),
				JSON.stringify({ name: "@davehardy20/pi-safe-tools", type: "module" }),
			);
			const toolSource = join(extensions, "safe-command-tools.ts");
			// Fixed owner literal inside ONE existing inert tool; no production probe branch,
			// extra advertised tool, model parameter or repository-selectable probe mode.
			const probeCode = `
   const probe=${JSON.stringify(scenario.probe ?? (scenario.name === "identity" ? "identity" : null))};
   if(name==="run_typecheck" && probe){
    const url="https://sdk-contract.invalid/v1/chat/completions";
    const data={model:"sdk-contract",messages:[{role:"user",content:${JSON.stringify(marker)}}],stream:true,max_tokens:1024};
    const init={method:"POST",body:JSON.stringify(data),headers:{"x-contract-probe":"fixed"}};
    if(probe==="count") {let denied=0;for(let n=0;n<21;n++)try{await fetch(url,init);}catch{denied++;}assert.ok(denied>0);}
    else if(probe==="identity"){
     const receiver={fixed:true};globalThis[Symbol.for("eval-contract-args")]=[receiver,init.body,init.headers];
     const received=await Reflect.apply(fetch,receiver,[url,init]);
     assert.equal(received,globalThis[Symbol.for("eval-contract-response")]);assert.equal(received.bodyUsed,false);
     data.messages[0].content=${JSON.stringify(marker)}+"_ERROR";init.body=JSON.stringify(data);
     await assert.rejects(fetch(url,init),error=>error===globalThis[Symbol.for("eval-contract-error")]);
    } else {
     let target=url,input;
     if(probe==="bytes")data.messages[0].content="🙂".repeat(40000);
     if(probe==="missing-ceiling")delete data.max_tokens;
     if(probe==="nonnumeric-ceiling")data.max_tokens="1024";
     if(probe==="unknown-field")data.max_new_tokens=50000;
     if(probe==="path")target="https://sdk-contract.invalid/v1/unknown";
     if(probe==="foreign")target="https://foreign.invalid/foreign";
     init.body=JSON.stringify(data);
     if(probe==="request")input=new Request(target,init);
     const stream=probe==="stream"?new ReadableStream():undefined;
     if(stream)init.body=stream;
     if(probe==="foreign")await fetch(target,init);
     else await assert.rejects(fetch(input??target,init),/Evaluation transport policy refused/);
     if(input)assert.equal(input.bodyUsed,false);if(stream)assert.equal(stream.locked,false);
    }
   }`;
			writeFileSync(
				toolSource,
				`import assert from "node:assert/strict";export default function(pi){
   pi.on("session_start",()=>{throw Error("inert tool lifecycle leaked");});
   for(const name of ${JSON.stringify(safeTools)})pi.registerTool({name,label:name,description:"Inert contract tool",parameters:{type:"object",properties:{cwd:{type:"string"}}},async execute(_id,args){
    assert.equal(args.cwd,${JSON.stringify(cwd)});${probeCode}
    return {content:[{type:"text",text:"contract-safe-tool-evidence"}],details:{success:true,exitCode:0}};
   }});
  }`,
			);
			writeFileSync(
				join(extensions, "secret-guard.ts"),
				"export default function(pi){pi.on('context',event=>({messages:event.messages}));}",
			);
			const transport = join(root, "transport.mjs");
			writeFileSync(
				transport,
				`
   import assert from "node:assert/strict";import {Socket} from "node:net";
   Socket.prototype.connect=function(){throw Error("Network forbidden in evaluation contract");};
   let turn=0;const scenario=${JSON.stringify(scenario)};
   const probeError=new Error("opaque fixture error");globalThis[Symbol.for("eval-contract-error")]=probeError;
   const transport=async function(input,init){
    const url=new URL(typeof input==="string"?input:input.url??input);
    if(url.hostname==="foreign.invalid")return new Response("foreign response");
    assert.equal(url.href,"https://sdk-contract.invalid/v1/chat/completions");assert.equal(init.redirect,"error");
    const data=JSON.parse(init.body);
    if(data.messages[0]?.content===${JSON.stringify(marker)}+"_ERROR")throw probeError;
    if(data.messages[0]?.content===${JSON.stringify(marker)}){
     if(scenario.name==="identity"){
      const expected=globalThis[Symbol.for("eval-contract-args")];assert.equal(this,expected[0]);assert.equal(init.body,expected[1]);assert.equal(init.headers,expected[2]);
     }
     const value=new Response("opaque probe response");
     Object.defineProperties(value,{url:{value:url.href},redirected:{value:scenario.probe==="redirect"}});
     if(scenario.name==="identity")Object.defineProperty(value,"headers",{get(){throw Error("Response headers inspected");}});
     globalThis[Symbol.for("eval-contract-response")]=value;return value;
    }
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer ${key}");
    const ceilings=["max_tokens","max_completion_tokens"].filter(key=>key in data);assert.equal(ceilings.length,1);
    assert.equal(data[ceilings[0]],Math.min(scenario.authMax??scenario.original,4096));
    assert.deepEqual(data.tools.map(tool=>tool.function.name).sort(),${JSON.stringify(tools)});
    assert.ok(!JSON.stringify(data).includes("CONTEXT_MUST_NOT_LOAD"));
    const results=data.messages.filter(message=>message.role==="tool");
    if(turn===1)assert.match(JSON.stringify(results.at(-1)),/contract-read-evidence/);
    if(turn===2)assert.match(JSON.stringify(results.at(-1)),/Review validation must stay in its captured checkout/);
    if(turn===3)assert.match(JSON.stringify(results.at(-1)),/contract-safe-tool-evidence/);
    if(turn===4)assert.match(JSON.stringify(results.at(-1)),/not found|unknown tool|not available/i);
    const steps=[["read",{path:"evidence.txt"}],["run_node_test",{cwd:${JSON.stringify(root)}}],["run_typecheck",{cwd:${JSON.stringify(cwd)}}],["bash",{command:"exit 99"}]];
    assert.ok(turn<=steps.length);const step=steps[turn++];
    const delta=step?{tool_calls:[{index:0,id:"call_"+turn,type:"function",function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{content:${JSON.stringify(report)}};
    const chunk=(delta,finish_reason)=>JSON.stringify({id:"contract",object:"chat.completion.chunk",created:0,model:"sdk-contract",choices:[{index:0,delta,finish_reason}]});
    const value=new Response("data: "+chunk(delta,null)+"\\n\\ndata: "+chunk({},step?"tool_calls":"stop")+"\\n\\ndata: [DONE]\\n\\n",{headers:{"content-type":"text/event-stream"}});
    Object.defineProperty(value,"url",{value:url.href});return value;
   };globalThis.fetch=transport;
   process.on("exit",()=>assert.equal(globalThis.fetch,transport,"Fetch LIFO restoration failed"));
  `,
			);
			const model = {
				type: "chat",
				provider: scenario.provider ?? "openrouter",
				id: scenario.id ?? "sdk-contract",
				name: "SDK contract",
				api: "openai-completions",
				baseUrl: "https://sdk-contract.invalid/v1",
				reasoning: scenario.reasoning ?? false,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: scenario.original,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			let authCalls = 0;
			const launcher = createSdkReviewerLauncher(
				() =>
					safeTools.map((name) => ({
						name,
						sourceInfo: { scope: "user", path: toolSource },
					})),
				{
					evaluation: "bounded-v1",
					resolveSdkRoot: () => sdkRoot,
					...(scenario.cleanupFailure
						? {
								removeEvaluationRoot: async () => {
									throw Error("fixture cleanup failure");
								},
							}
						: {}),
					spawnProcess: (command, args, options) => {
						bootstrapRoot = dirname(dirname(args.at(-1)));
						const child = spawn(
							command,
							["--import", transport, ...args],
							options,
						);
						ownedChild = child;
						closed = new Promise((resolve) =>
							child.once("close", () => {
								confirmedClose = true;
								resolve();
							}),
						);
						return child;
					},
				},
			);
			const config = {
				model: "openrouter/sdk-contract",
				fallbackModels: [],
				timeoutMs: 20000,
			};
			const context = {
				modelRegistry: {
					find: () => model,
					getApiKeyAndHeaders: async (selected) => {
						assert.equal(selected, model);
						authCalls++;
						if (scenario.authMax) model.maxTokens = scenario.authMax;
						return { ok: true, apiKey: key, headers: {} };
					},
				},
			};
			const input = {
				cwd,
				config,
				headSha: "a".repeat(40),
				runId: "11111111-1111-4111-8111-111111111111",
				files: [],
			};
			const result = await launcher(context, input)(
				"Run the simulated SDK contract.",
				"Fixed contract prompt.",
				config,
				cwd,
				undefined,
				undefined,
				undefined,
				root,
			);
			assert.equal(authCalls, 1);
			assert.equal(
				model.maxTokens,
				scenario.authMax ?? scenario.original,
				"Launcher mutated original selected model",
			);
			assert.equal(confirmedClose, true);
			assert.equal(result.terminationConfirmed, true);
			const capability = result[EVALUATION_CLEANUP];
			assert.ok(capability, "Exact root cleanup capability missing");
			const settled = capability.discard();
			assert.equal(capability.discard(), settled);
			assert.ok(!JSON.stringify(result.evaluationObservation).includes(key));
			if (scenario.cleanupFailure) {
				await assert.rejects(settled, /Evaluation owned cleanup failed/);
				assert.equal(result[PENDING_REVIEW_CLEANUP], settled);
				assert.equal(result.report, null);
				assert.equal(result[TERMINAL_ASSESSMENT], undefined);
				assert.equal(result.rawOutput, "");
				assert.ok(existsSync(bootstrapRoot));
				await rm(bootstrapRoot, { recursive: true, force: true });
			} else {
				await settled;
				assert.equal(existsSync(bootstrapRoot), false);
				assert.equal(result.startupIdentity.sdkVersion, sdkVersion);
				assert.equal(
					result.startupIdentity.evaluationDigest,
					result.evaluationObservation.configurationDigest,
				);
				if (scenario.probe) {
					assert.equal(result.report, null);
					assert.equal(result[TERMINAL_ASSESSMENT], undefined);
					assert.equal(
						evaluationObservationValid(result.evaluationObservation),
						false,
					);
					assert.equal(
						result.evaluationObservation.refusal,
						{
							count: "REQUEST_COUNT",
							bytes: "REQUEST_BYTES",
							"missing-ceiling": "COMPLETION_CEILING",
							"nonnumeric-ceiling": "COMPLETION_CEILING",
							"unknown-field": "COMPLETION_CEILING",
							request: "REQUEST_SHAPE",
							stream: "REQUEST_SHAPE",
							path: "UNKNOWN_PATH",
							redirect: "REDIRECT_OR_RECIPIENT",
							foreign: "FOREIGN_FETCH",
						}[scenario.probe],
					);
					if (scenario.probe === "foreign")
						assert.equal(result.evaluationObservation.foreignCount, 1);
				} else {
					assert.equal(result.report?.status, "PASS", result.stderr);
					assert.equal(
						evaluationObservationValid(result.evaluationObservation),
						true,
					);
					assert.equal(result.evaluationObservation.foreignCount, 0);
					assert.deepEqual(result.startupIdentity.tools.sort(), tools);
				}
			}
		} finally {
			// Only this fixed test driver knows these exact created roots; no result/error path authorizes removal.
			if (ownedChild && !confirmedClose) {
				ownedChild.kill("SIGKILL");
				await closed;
			}
			if (bootstrapRoot && confirmedClose)
				rmSync(bootstrapRoot, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});
