// Optional owner-only local validation. No SDK, credentials or model requests.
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
try {
	assert.deepEqual(process.argv.slice(2), ["--validate"], "Choose --validate.");
	const safeRoot = realpathSync(
		process.env.PI_SAFE_TOOLS_ROOT ??
			fileURLToPath(new URL("../../pi-safe-tools", import.meta.url)),
	);
	const { runSafeCommand } = await import(
		pathToFileURL(join(safeRoot, "dist/shared/safe-command-runner.js")).href
	);
	const safeHead = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: safeRoot,
		encoding: "utf8",
	}).trim();
	assert.match(safeHead, /^[a-f0-9]{40}$/);
	for (const value of EVALUATION_CASES) {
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
			await active.discard();
			active = undefined;
		}
		results.push(record);
	}
	console.log(
		JSON.stringify({
			version: 1,
			mode: "LOCAL_VALIDATION_ONLY",
			safeHead,
			modelCalls: 0,
			cases: results,
		}),
	);
} catch {
	console.log(
		JSON.stringify({
			version: 1,
			mode: "LOCAL_VALIDATION_ONLY",
			status: active ? "INVALID_UNKNOWN_CLEANUP" : "REFUSED",
			modelCalls: 0,
			completedCases: results.length,
		}),
	);
	process.exitCode = 1;
} finally {
	if (previousSidecar === undefined)
		delete process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR;
	else process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR = previousSidecar;
}
