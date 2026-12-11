// Fixed owner modes. Local validation makes zero model calls; live uses a private RPC owner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EVALUATION_CASES } from "../dist/pr-gate/review-evaluation-corpus.js";
import {
	assertEvaluationFixtureUnchanged,
	copyEvaluationToolchain,
	createEvaluationWorkspace,
	populateEvaluationFixture,
} from "../dist/pr-gate/review-evaluation-fixture.js";
import { recommendTestCommands } from "../dist/pr-gate/test-execution.js";
import { parseReviewValidationPolicy } from "../dist/shared/review-validation-policy.js";
import { runPrivateEvaluation } from "./reviewer-evaluation-live.mjs";
import { captureEvaluationProvenance } from "./reviewer-evaluation-provenance.mjs";

const qualityRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const policy = parseReviewValidationPolicy({
	safeTools: { validation: { defaultTimeoutMs: 30000, maxTimeoutMs: 30000 } },
	qualityGates: {
		reviewValidation: {
			defaultTimeoutMs: 30000,
			reviewOverheadMs: 30000,
			maxReviewerTimeoutMs: 180000,
		},
	},
});
const previousSidecar = process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR;
const results = [];
let active;
let stage = "ARGUMENTS";
const mode =
	process.argv[2] === "--live-smoke"
		? "LIVE_TUNING_SMOKE"
		: "LOCAL_VALIDATION_ONLY";
try {
	assert.ok(
		process.argv.length === 3 &&
			["--validate", "--live-smoke"].includes(process.argv[2]),
		"Choose a fixed owner mode.",
	);
	stage = "TRUSTED_SOURCE";
	const safeRoot = realpathSync(
		process.env.PI_SAFE_TOOLS_ROOT ??
			fileURLToPath(new URL("../../pi-safe-tools", import.meta.url)),
	);
	const provenance = captureEvaluationProvenance(qualityRoot, safeRoot);
	if (mode === "LIVE_TUNING_SMOKE") {
		stage = "PRIVATE_OWNER";
		const result = await runPrivateEvaluation(qualityRoot, safeRoot);
		assert.deepEqual(
			captureEvaluationProvenance(qualityRoot, safeRoot),
			provenance,
		);
		const combined = { ...result, provenance };
		const output =
			Buffer.byteLength(JSON.stringify(combined)) <= 65536
				? combined
				: {
						version: 1,
						kind: "TUNING_SMOKE_ONLY",
						status: "REFUSED_OUTPUT_BUDGET",
						ownershipHeld: false,
						heldoutModelCases: 0,
						provenance,
					};
		console.log(JSON.stringify(output));
		process.exitCode =
			output.status === "REFUSED_OUTPUT_BUDGET" ||
			result.stopped ||
			!result.cases?.every((item) => item.result?.status === "COMPLETE")
				? 1
				: 0;
	} else {
		const { runSafeCommand } = await import(
			pathToFileURL(join(safeRoot, "dist/shared/safe-command-runner.js")).href
		);
		const safeHead = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: safeRoot,
			encoding: "utf8",
		}).trim();
		assert.match(safeHead, /^[a-f0-9]{40}$/);
		for (const value of EVALUATION_CASES) {
			stage = "FIXTURE_PREPARATION";
			active = await createEvaluationWorkspace();
			let record;
			try {
				const fixture = await populateEvaluationFixture(value, active);
				const toolchain = await copyEvaluationToolchain(active, qualityRoot);
				process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR = join(
					active.cwd,
					"node_modules/.diagnostics",
				);
				const changed = Object.keys(value.head).filter(
					(file) => value.head[file] !== value.baseline[file],
				);
				stage = "VALIDATION_PLAN";
				const plan = recommendTestCommands(changed, active.cwd, policy);
				assert.equal(plan.blockedReason, undefined);
				assert.ok(
					["run_node_test", "run_typecheck", "run_biome"].every((tool) =>
						plan.runnerCommands.some((call) => call.tool === tool),
					),
				);
				const calls = [];
				for (const call of plan.runnerCommands) {
					assert.equal(call.blockedReason, undefined);
					assert.ok(
						["run_node_test", "run_typecheck", "run_biome"].includes(call.tool),
					);
					stage = "SAFE_VALIDATION";
					const result = await runSafeCommand(
						call.tool,
						{
							...(call.args.length ? { paths: call.args } : {}),
							...(call.project ? { project: call.project } : {}),
							...(call.import ? { import: call.import } : {}),
							...(call.prebuild ? { prebuild: call.prebuild } : {}),
							timeoutMs: call.timeoutMs,
						},
						call.cwd ?? active.cwd,
					);
					const passed =
						result.exitCode === 0 &&
						!result.timedOut &&
						!result.aborted &&
						!result.spawnError;
					calls.push({ tool: call.tool, status: passed ? "PASS" : "FAIL" });
					assert.ok(passed, "Local fixture validation failed.");
				}
				stage = "FIXTURE_INTEGRITY";
				await assertEvaluationFixtureUnchanged(active, fixture);
				record = {
					caseId: value.id,
					partition: value.partition,
					fixture,
					toolchain,
					calls,
					status: "PASS",
				};
			} finally {
				// Never inspect or project transient raw diagnostics. Cleanup must settle
				// before publishing a record or creating the next fixture.
				const priorStage = stage;
				stage = "CLEANUP";
				await active.discard();
				stage = priorStage;
				active = undefined;
			}
			results.push(record);
		}
		stage = "SOURCE_RECHECK";
		assert.deepEqual(
			captureEvaluationProvenance(qualityRoot, safeRoot),
			provenance,
		);
		console.log(
			JSON.stringify({
				version: 1,
				mode: "LOCAL_VALIDATION_ONLY",
				safeHead,
				modelCalls: 0,
				cases: results,
				provenance,
			}),
		);
	}
} catch {
	console.log(
		JSON.stringify({
			version: 1,
			mode,
			stage,
			status: active ? "INVALID_UNKNOWN_CLEANUP" : "REFUSED",
			modelCalls: mode === "LOCAL_VALIDATION_ONLY" ? 0 : "UNKNOWN",
			completedCases: results.length,
		}),
	);
	process.exitCode = 1;
} finally {
	if (previousSidecar === undefined)
		delete process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR;
	else process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR = previousSidecar;
}
