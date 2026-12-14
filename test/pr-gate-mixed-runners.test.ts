import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrGateState } from "../src/pr-gate/index.js";
import type { ReviewerAttemptInput } from "../src/pr-gate/reviewer.js";
import { recommendTestCommands } from "../src/pr-gate/test-execution.js";
import { parseReviewReport } from "../src/shared/review-report.js";
import { parseReviewValidationPolicy } from "../src/shared/review-validation-policy.js";
import {
	createDispatchContext,
	createDispatchFixture,
	createFixtureReviewerExecution,
} from "./dispatch-fixtures.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});
function fixture(scripts: Record<string, string>, files: string[]) {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "qg-mixed-runners-")),
	);
	roots.push(root);
	fs.writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ devDependencies: { vitest: "4.1.12" }, scripts }),
	);
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), "");
	}
	return root;
}
function plan(root: string, files: string[]) {
	return recommendTestCommands(files, root, parseReviewValidationPolicy({}));
}
describe("mixed package test ownership", () => {
	it("routes the captured Gondolin toolchain contract to Node while preserving Vitest and lint", () => {
		const files = [
			"test/toolchain-doctor.test.mjs",
			"test/sdk-compatibility-policy.test.mjs",
			"test/gondolin.test.ts",
		];
		const root = fixture(
			{
				test: "npm run test:toolchain && npm run test:sdk-compatibility && vitest run",
				"test:toolchain": "node --test test/toolchain-*.test.mjs",
				"test:sdk-compatibility":
					"node --test test/sdk-compatibility-*.test.mjs",
			},
			files,
		);
		const calls = plan(root, files).runnerCommands;
		expect(
			calls.filter((c) => c.scope === "targeted").map((c) => [c.tool, c.args]),
		).toEqual([
			["run_node_test", [files[0]]],
			["run_node_test", [files[1]]],
			["run_vitest", [files[2]]],
		]);
		expect(calls.find((c) => c.tool === "run_biome")?.args).toEqual(files);
		expect(calls.find((c) => c.tool === "run_typecheck")).toBeDefined();
		expect(calls.every((c) => c.timeoutMs === 300000)).toBe(true);
	});
	it.each([
		"node --test --test-concurrency=4 test/*.test.mjs",
		"node --test-concurrency=4 --test test/*.test.mjs",
		"node --test --test-concurrency=1 -- test/*.test.mjs",
		"node --test --test-concurrency=9007199254740991 test/*.test.mjs",
	])("accepts scoped Node concurrency metadata: %s", (script) => {
		const files = ["test/one.test.mjs", "test/vitest.test.ts"],
			root = fixture({ test: "vitest run", native: script }, files);
		const result = plan(root, files);
		expect(result.blockedReason).toBeUndefined();
		const calls = result.runnerCommands.filter((c) => c.scope === "targeted");
		expect(calls.map((c) => [c.tool, c.args])).toEqual([
			["run_node_test", [files[0]]],
			["run_vitest", [files[1]]],
		]);
		expect(calls.every((c) => c.blockedReason === undefined)).toBe(true);
	});
	it("preserves selected named-script runtime and package-local paths in a workspace", () => {
		const root = fixture({ test: "vitest run" }, []);
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({
				workspaces: ["packages/*"],
				devDependencies: { vitest: "4.1.12" },
			}),
		);
		const pkg = path.join(root, "packages/a");
		fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
		fs.writeFileSync(
			path.join(pkg, "package.json"),
			JSON.stringify({
				devDependencies: { vitest: "4.1.12" },
				scripts: {
					test: "vitest run",
					"test:node":
						"node --test --import './runtime register.mjs' 'test/node *.test.mjs'",
				},
			}),
		);
		const file = "packages/a/test/node one.test.mjs";
		fs.writeFileSync(path.join(root, file), "");
		const call = plan(root, [file]).runnerCommands.find(
			(c) => c.scope === "targeted",
		);
		expect(call).toMatchObject({
			tool: "run_node_test",
			cwd: pkg,
			args: ["test/node one.test.mjs"],
			import: "./runtime register.mjs",
		});
	});
	it("retains a blocked required call for conflicting matching Node runtimes", () => {
		const files = ["test/one.test.mjs"],
			root = fixture(
				{
					test: "vitest run",
					one: "node --test --import ./one.mjs test/*.test.mjs",
					two: "node --test --import ./two.mjs test/*.test.mjs",
				},
				files,
			);
		const result = plan(root, files);
		expect(
			result.runnerCommands.find((c) => c.scope === "targeted"),
		).toMatchObject({
			tool: "run_node_test",
			args: files,
			blockedReason: expect.stringMatching(/conflict|ambiguous/i),
		});
	});
	it("does not infer a Node loader from neighbouring Vitest TypeScript entries", () => {
		const files = ["test/node.test.mjs", "test/vitest.test.ts"],
			root = fixture(
				{ test: "vitest run", native: "node --test test/node.test.mjs" },
				files,
			);
		const manifest = JSON.parse(
			fs.readFileSync(path.join(root, "package.json"), "utf8"),
		);
		manifest.devDependencies.tsx = "4.20.0";
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
		expect(
			plan(root, files).runnerCommands.find((c) => c.tool === "run_node_test"),
		).not.toHaveProperty("import");
	});
	it("keeps explicit JavaScript runtime independent of other Node TypeScript changes", () => {
		const files = ["test/native.test.mjs", "test/native.test.ts"],
			root = fixture(
				{
					test: "vitest run",
					plain: "node --test test/native.test.mjs",
					typescript: "node --test --import tsx test/native.test.ts",
				},
				files,
			);
		const manifest = JSON.parse(
			fs.readFileSync(path.join(root, "package.json"), "utf8"),
		);
		manifest.devDependencies.tsx = "4.20.0";
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
		const together = plan(root, files).runnerCommands.filter(
			(c) => c.scope === "targeted",
		);
		expect(together[0]).not.toHaveProperty("import");
		expect(together[1]).toMatchObject({ tool: "run_node_test", import: "tsx" });
		expect(together[0]).toEqual(plan(root, [files[0]]).runnerCommands[0]);
	});
	it("selects named child Node declarations before inheriting root Vitest settings", () => {
		const root = fixture({ test: "vitest run" }, []);
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({
				workspaces: ["packages/*"],
				devDependencies: { vitest: "4.1.12" },
				scripts: { test: "vitest run" },
			}),
		);
		const pkg = path.join(root, "packages/a");
		fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
		fs.writeFileSync(
			path.join(pkg, "package.json"),
			JSON.stringify({
				scripts: {
					"test:node": "node --test test/native.test.mjs",
					"test:imported":
						"node --test --import ./register.mjs test/imported.test.mjs",
				},
			}),
		);
		const files = [
			"native.test.mjs",
			"imported.test.mjs",
			"vitest.test.ts",
		].map((file) => `packages/a/test/${file}`);
		for (const file of files) fs.writeFileSync(path.join(root, file), "");
		const calls = plan(root, files).runnerCommands.filter(
			(c) => c.scope === "targeted",
		);
		expect(calls[0]).toMatchObject({
			tool: "run_node_test",
			cwd: pkg,
			args: ["test/native.test.mjs"],
		});
		expect(calls[1]).toMatchObject({
			tool: "run_node_test",
			cwd: pkg,
			args: ["test/imported.test.mjs"],
			import: "./register.mjs",
		});
		expect(calls[2]).toMatchObject({ tool: "run_vitest", args: [files[2]] });
		expect(calls[2]).not.toHaveProperty("cwd");
	});
	it("deduplicates overlapping equivalent declarations, preserves explicit Vitest config routes and file budgets", () => {
		const files = ["test/node.test.mjs", "test/vitest.test.ts"],
			root = fixture(
				{
					test: "vitest run",
					one: "node --test ./test/node*.test.mjs",
					two: "node --test -- test/*.test.mjs",
				},
				[...files, "vitest.custom.ts"],
			);
		fs.mkdirSync(path.join(root, ".pi"));
		fs.writeFileSync(
			path.join(root, ".pi/vitest-routing.json"),
			JSON.stringify({
				version: 1,
				routes: [{ files: [files[1]], config: "vitest.custom.ts" }],
			}),
		);
		const policy = parseReviewValidationPolicy({
			qualityGates: {
				reviewValidation: { repoOverrides: { [root]: { [files[0]]: 900000 } } },
			},
		});
		const result = recommendTestCommands([...files, files[0]], root, policy);
		expect(result.blockedReason).toBeUndefined();
		expect(
			result.runnerCommands.filter((c) => c.tool === "run_node_test"),
		).toHaveLength(1);
		expect(
			result.runnerCommands.find((c) => c.tool === "run_node_test"),
		).toMatchObject({ args: [files[0]], timeoutMs: 900000 });
		expect(
			result.runnerCommands.find((c) => c.tool === "run_vitest"),
		).toMatchObject({ args: [files[1]], config: "vitest.custom.ts" });
	});
	it.each([
		"node --test",
		"node --test --test-concurrency=4",
		"node --test --test-concurrency=4 --",
		"node --test --test-concurrency=4 test",
		"node --test --test-concurrency 4 test/*.test.mjs",
		"node --test --test-concurrency= test/*.test.mjs",
		"node --test --test-concurrency=0 test/*.test.mjs",
		"node --test --test-concurrency=-1 test/*.test.mjs",
		"node --test --test-concurrency=+4 test/*.test.mjs",
		"node --test --test-concurrency=04 test/*.test.mjs",
		"node --test --test-concurrency=1.5 test/*.test.mjs",
		"node --test --test-concurrency=4e0 test/*.test.mjs",
		"node --test --test-concurrency=Infinity test/*.test.mjs",
		"node --test --test-concurrency=9007199254740992 test/*.test.mjs",
		"node --test --test-concurrency=4junk test/*.test.mjs",
		"node --test '--test-concurrency=4\n' test/*.test.mjs",
		"node --test --test-concurrency=4 --test-concurrency=4 test/*.test.mjs",
		"node --test --test-concurrency-force=4 test/*.test.mjs",
		"node --test --test-concurrency=4 --unknown test/*.test.mjs",
		"node --test --test-concurrency=4 ../*.test.mjs",
		"node --test --test-concurrency=4 test/*.test.mjs && echo unsafe",
		"node --test --loader ts-node/esm test/*.test.mjs",
		"node --test ../*.test.mjs",
		"node --test --import ./one.mjs --import ./two.mjs test/*.test.mjs",
		"node --test test/*.test.mjs && echo unsafe",
		'"/usr/local/bin/node" --test test/*.test.mjs && echo unsafe',
	])("fails closed on unsupported ownership: %s", (script) => {
		const files = ["test/one.test.mjs"],
			root = fixture({ test: "vitest run", native: script }, files);
		expect(
			plan(root, files).runnerCommands.find((c) => c.scope === "targeted"),
		).toMatchObject({
			tool: "run_node_test",
			args: files,
			blockedReason: expect.any(String),
		});
	});
	it("does not treat a Node program's argv or quoted documentation as a test declaration", () => {
		const files = ["test/one.test.mjs"],
			root = fixture(
				{
					test: "vitest run",
					program: "node helper.mjs --test test/*.test.mjs",
					shellProgram:
						"node scripts/helper.mjs --test test/*.test.mjs && echo done",
					importedProgram:
						"node --import ./register.mjs helper.mjs --test test/*.test.mjs && echo done",
					quotedProgram:
						'node "helper file.mjs" --test test/*.test.mjs && echo done',
					example: "echo 'node --test test/*.test.mjs'",
				},
				files,
			);
		expect(
			plan(root, files).runnerCommands.find((c) => c.scope === "targeted")
				?.tool,
		).toBe("run_vitest");
	});
	it("bounds metadata and refuses external manifest aliases without executing scripts or configs", () => {
		const files = ["test/one.test.mjs"],
			root = fixture(
				{ test: "vitest run", native: "node --test test/*.test.mjs" },
				files,
			);
		fs.writeFileSync(
			path.join(root, "package.json"),
			fs
				.readFileSync(path.join(root, "package.json"), "utf8")
				.padEnd(65537, " "),
		);
		expect(() => plan(root, files)).toThrow(/bounded/);
		const external = fixture({ test: "vitest run" }, []);
		fs.rmSync(path.join(root, "package.json"));
		fs.symlinkSync(
			path.join(external, "package.json"),
			path.join(root, "package.json"),
		);
		expect(() => plan(root, files)).toThrow(/escapes/);
	});
	it("blocks conflicting ownership before a reviewer can claim PASS and transports valid mixed calls", async () => {
		const files = ["test/one.test.mjs", "test/vitest.test.ts"],
			root = fixture(
				{
					test: "vitest run",
					one: "node --test --import ./one.mjs test/*.test.mjs",
					two: "node --test --import ./two.mjs test/*.test.mjs",
				},
				files,
			);
		const report = parseReviewReport(
			"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** PASS\n- **Summary:** fixture\n### Summary\nfixture",
		);
		if (!report) throw Error("Bad fixture");
		const runAttempt = vi.fn(async (_input: ReviewerAttemptInput) => ({
			report,
			rawOutput: "fixture",
			stderr: "",
			command: "fixture",
			exitCode: 0,
			timedOut: false,
		}));
		const state = createPrGateState();
		const reviewer = createDispatchFixture({
			isWorktreeClean: () => true,
			listChangedFiles: async () => files,
			applyDiffFilters: async (f) => f,
			countDiffLines: async () => 1,
			gatherDiff: async () => ({
				text: "fixture",
				truncated: false,
				omittedLines: 0,
			}),
			reviewerExecution: createFixtureReviewerExecution(runAttempt),
		});
		const input = {
			ctx: createDispatchContext(root),
			state,
			pi: { sendUserMessage: vi.fn() } as never,
		};
		const blocked = await reviewer.dispatch(input);
		expect(blocked.blocked).toBe(true);
		expect(runAttempt).not.toHaveBeenCalled();
		expect(state.tokens.size).toBe(0);
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({
				devDependencies: { vitest: "4.1.12" },
				scripts: { test: "vitest run", native: "node --test test/*.test.mjs" },
			}),
		);
		await reviewer.dispatch(input);
		expect(runAttempt).toHaveBeenCalledOnce();
		const requests = runAttempt.mock.calls[0][0].requiredValidationRequests;
		expect(requests).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					tool: "run_node_test",
					params: expect.objectContaining({ paths: [files[0]] }),
				}),
				expect.objectContaining({
					tool: "run_vitest",
					params: expect.objectContaining({ paths: [files[1]] }),
				}),
			]),
		);
		expect(state.tokens.size).toBe(0); // A model PASS without trusted completion evidence is still refused.
	});
});
