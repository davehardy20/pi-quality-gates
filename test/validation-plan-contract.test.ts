import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planValidationRequests } from "../src/pr-gate/validation-plan.js";
import {
	matchesRequiredValidationProof,
	VALIDATION_EVIDENCE,
} from "../src/pr-gate/validation-runtime.js";
import { withFixtureValidationEvidence } from "./validation-fixture-result.js";

describe("inert structured planner transport", () => {
	it("preserves the seven native API shapes and literal options, never command prose", () => {
		const common = {
			args: ["test/a.test.ts"],
			command: "untrusted display only",
			scope: "targeted" as const,
			timeoutMs: 1000,
			cwd: "/owned/package",
			sourceFile: "source.test.ts",
		};
		const result = planValidationRequests(
			[
				{ ...common, tool: "run_biome" },
				{ ...common, tool: "run_ruff" },
				{ ...common, tool: "run_vitest", config: "vitest.config.ts" },
				{ ...common, tool: "run_typecheck", project: "tsconfig.json" },
				{ ...common, tool: "run_pytest", keyword: "not special" },
				{ ...common, tool: "run_cargo_test" },
				{ ...common, tool: "run_node_test", import: "tsx", prebuild: "tsc" },
			],
			"/owned",
			300000,
		);
		expect(result).toEqual([
			{
				tool: "run_biome",
				params: { cwd: common.cwd, timeoutMs: 1000, paths: common.args },
			},
			{
				tool: "run_ruff",
				params: { cwd: common.cwd, timeoutMs: 1000, paths: common.args },
			},
			{
				tool: "run_vitest",
				params: {
					cwd: common.cwd,
					timeoutMs: 1000,
					paths: common.args,
					config: "vitest.config.ts",
				},
			},
			{
				tool: "run_typecheck",
				params: { cwd: common.cwd, timeoutMs: 1000, project: "tsconfig.json" },
			},
			{
				tool: "run_pytest",
				params: {
					cwd: common.cwd,
					timeoutMs: 1000,
					paths: common.args,
					keyword: "not special",
				},
			},
			{ tool: "run_cargo_test", params: { cwd: common.cwd, timeoutMs: 1000 } },
			{
				tool: "run_node_test",
				params: {
					cwd: common.cwd,
					timeoutMs: 1000,
					paths: common.args,
					import: "tsx",
					prebuild: "tsc",
				},
			},
		]);
		expect(JSON.stringify(result)).not.toMatch(/untrusted display|source.test/);
	});
	it("defaults cwd and budget but preserves duplicate obligations", () => {
		const call = {
			tool: "run_node_test" as const,
			args: [],
			command: "ignored",
			scope: "broad" as const,
		};
		expect(planValidationRequests([call, call], "/owned", 300000)).toEqual([
			{
				tool: "run_node_test",
				params: { cwd: "/owned", timeoutMs: 300000, paths: [] },
			},
			{
				tool: "run_node_test",
				params: { cwd: "/owned", timeoutMs: 300000, paths: [] },
			},
		]);
	});
});

describe("inert owner proof matcher", () => {
	for (const mode of [
		"valid",
		"missing",
		"run",
		"head",
		"version",
		"digest",
		"missing-count",
		"completed-count",
		"required-count",
		"failed-count",
		"status",
		"exit",
		"termination",
		"overflow",
		"timeout",
	] as const)
		it(`reconciles ${mode} at the pure guard`, async () => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-proof-guard-")));
			try {
				writeFileSync(join(root, "tsconfig.json"), "{}");
				const expected = {
					runId: "00000000-0000-4000-8000-000000000001",
					headSha: "a".repeat(40),
					requiredCount: 1,
				};
				const result = await withFixtureValidationEvidence(
					{
						cwd: root,
						...expected,
						requiredValidationRequests: [
							{
								tool: "run_typecheck",
								params: {
									cwd: root,
									timeoutMs: 1000,
									project: "tsconfig.json",
								},
							},
						],
					},
					{
						report: null,
						exitCode: 0,
						timedOut: false,
						rawOutput: "inert",
						stderr: "",
						command: "inert",
					},
				);
				const proof = result[VALIDATION_EVIDENCE];
				if (!proof) throw Error("no fixture proof");
				if (mode === "missing") delete result[VALIDATION_EVIDENCE];
				if (mode === "run") proof.runId = "other";
				if (mode === "head") proof.headSha = "b".repeat(40);
				if (mode === "version") Object.assign(proof.validation, { version: 2 });
				if (mode === "digest") proof.planDigest = "unknown";
				if (mode === "missing-count") proof.validation.missingCount = 1;
				if (mode === "completed-count") proof.validation.completedCount = 0;
				if (mode === "required-count") proof.validation.requiredCount = 0;
				if (mode === "failed-count") proof.validation.failedCount = 1;
				if (mode === "status") proof.validation.status = "NOT_RUN";
				if (mode === "exit") result.exitCode = 1;
				if (mode === "termination") result.terminationConfirmed = false;
				if (mode === "overflow") result.outputOverflowed = true;
				if (mode === "timeout") result.timedOut = true;
				expect(matchesRequiredValidationProof(result, expected)).toBe(
					mode === "valid",
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	it("derives empty applicability only from a valid zero count", () => {
		const result = { exitCode: 1, timedOut: true };
		expect(
			matchesRequiredValidationProof(result, {
				runId: "unknown",
				headSha: "unknown",
				requiredCount: 0,
			}),
		).toBe(true);
		for (const requiredCount of [-1, NaN, 1.5])
			expect(
				matchesRequiredValidationProof(result, {
					runId: "unknown",
					headSha: "unknown",
					requiredCount,
				}),
			).toBe(false);
	});
});
