import type { RecommendedTestCommand } from "./test-execution.js";
/** Pure planner transport, deliberately inactive until dispatch imports it. */
export function planValidationRequests(
	commands: readonly RecommendedTestCommand[],
	cwd: string,
	defaultTimeoutMs: number,
) {
	return commands.map((call) => ({
		tool: call.tool,
		params: {
			cwd: call.cwd ?? cwd,
			timeoutMs: call.timeoutMs ?? defaultTimeoutMs,
			...([
				"run_biome",
				"run_ruff",
				"run_vitest",
				"run_pytest",
				"run_node_test",
			].includes(call.tool)
				? { paths: call.args }
				: {}),
			...(call.project ? { project: call.project } : {}),
			...(call.config ? { config: call.config } : {}),
			...(call.import ? { import: call.import } : {}),
			...(call.keyword ? { keyword: call.keyword } : {}),
			...(call.prebuild ? { prebuild: call.prebuild } : {}),
		},
	}));
}
