import type {
	ReviewerResult,
	SdkObservedStartupIdentity,
} from "../src/pr-gate/reviewer.js";

export function startupIdentityFixture(): SdkObservedStartupIdentity {
	return {
		type: "reviewer_startup_identity",
		version: 2,
		mode: "review",
		correlationId: "00000000-0000-4000-8000-000000000000",
		resourcePolicy: "closed-sdk-v1",
		sdkRoot: "/fixture/sdk",
		sdkVersion: "1.7.0",
		model: { provider: "fixture", id: "resolved-fallback" },
		hashes: Object.fromEntries(
			["auth", "models", "settings", "sessions", "extensions", "sdk"].map(
				(name) => [name, "a".repeat(64)],
			),
		),
		nodeSha256: "b".repeat(64),
		toolSource: "/fixture/safe-tools/src/index.ts",
		toolSha256: "c".repeat(64),
		guardSha256: "d".repeat(64),
		tools: [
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
		],
	};
}

export function runtimeResultFixture(): ReviewerResult & {
	startupIdentity: SdkObservedStartupIdentity;
} {
	return {
		startupIdentity: startupIdentityFixture(),
		terminationConfirmed: true,
		report: {
			status: "PASS",
			confidence: "HIGH",
			findings: [],
			verified: [],
			unverifiable: [],
			testExecution: { status: "PASS", summary: "fixture validation" },
			summary: "fixture",
		},
		exitCode: 0,
		timedOut: false,
		rawOutput: "private fixture prompt",
		stderr: "private fixture error",
		command: "private fixture arguments",
	};
}
