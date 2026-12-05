import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PR_REVIEWER_TOOLS } from "../src/pr-gate/pr-review-config.js";
import {
	recommendTestCommands as buildTestPlan,
	detectNodeTestLoader,
	detectProjectEcosystem,
	detectTypeScriptTestFramework,
	formatTestExecutionPlan,
	type TestExecutionPlan,
} from "../src/pr-gate/test-execution.js";
import {
	parseReviewValidationPolicy,
	reviewerTimeoutForPlan,
} from "../src/shared/review-validation-policy.js";

// Planner unit fixtures must never consult Dave's live global settings.
function recommendTestCommands(
	files: string[],
	cwd: string,
	policy = parseReviewValidationPolicy({}),
): TestExecutionPlan {
	return buildTestPlan(files, cwd, policy);
}

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..");
const fixtureRoots: string[] = [];

function withTestFiles(root: string, files: string[]): string {
	if (!fixtureRoots.includes(root)) fixtureRoots.push(root);
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), "");
	}
	return root;
}

function changedFilesFixture(files: string[]): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-plan-"));
	fs.writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ devDependencies: { vitest: "^3.2.4" } }),
	);
	return withTestFiles(root, files);
}

afterEach(() => {
	for (const root of fixtureRoots.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

describe("trusted per-file validation budgets", () => {
	it("preserves distinct Python file budgets and the broad suite call", () => {
		const files = [
			"pkg/tests/test_slow.py",
			"pkg/tests/test_other.py",
			"pkg/tests/test_fast.py",
			"pkg/helper.py",
		];
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-python-plan-"));
		fs.writeFileSync(path.join(root, "pyproject.toml"), "");
		const cwd = fs.realpathSync(withTestFiles(root, files));
		const policy = parseReviewValidationPolicy({
			qualityGates: {
				reviewValidation: {
					repoOverrides: {
						[cwd]: {
							[files[0]]: 1_200_000,
							[files[1]]: 900_000,
						},
					},
				},
			},
		});
		const plan = recommendTestCommands([...files, files[0]], cwd, policy);
		expect(plan.ecosystem).toBe("python");
		expect(plan.runnerCommands.map((call) => call.tool)).toEqual([
			"run_pytest",
			"run_pytest",
			"run_pytest",
			"run_pytest",
			"run_ruff",
		]);
		expect(plan.runnerCommands.map((call) => call.args)).toEqual([
			[files[0]],
			[files[1]],
			[files[2]],
			[],
			files,
		]);
		expect(plan.runnerCommands.map((call) => call.scope)).toEqual([
			"targeted",
			"targeted",
			"targeted",
			"broad",
			"format-lint",
		]);
		expect(plan.runnerCommands.map((call) => call.timeoutMs)).toEqual([
			1_200_000, 900_000, 300_000, 300_000, 300_000,
		]);
		expect(plan.recommendedCommands).toEqual([
			`run_pytest ${files[0]}`,
			`run_pytest ${files[1]}`,
			`run_pytest ${files[2]}`,
			"run_pytest",
			`run_ruff ${files.join(" ")}`,
		]);
		expect(reviewerTimeoutForPlan(plan.runnerCommands, policy, 2_700_000)).toBe(
			3_600_000,
		);
		const rendered = formatTestExecutionPlan(plan);
		expect(rendered).toContain(
			`run_pytest {"paths":["${files[0]}"],"timeoutMs":1200000}`,
		);
		expect(rendered).toContain(
			`run_pytest {"paths":["${files[1]}"],"timeoutMs":900000}`,
		);
		expect(rendered).toContain('run_pytest {"timeoutMs":300000}');
	});

	it("applies exact repo+file override without shortening calls or lint scope", () => {
		const files = ["test/slow.test.ts", "test/fast.test.ts", "src/helper.ts"];
		const cwd = fs.realpathSync(changedFilesFixture(files));
		const policy = parseReviewValidationPolicy({
			qualityGates: {
				reviewValidation: {
					repoOverrides: { [cwd]: { "test/slow.test.ts": 1_200_000 } },
				},
			},
		});
		const plan = recommendTestCommands(files, cwd, policy);
		expect(plan.runnerCommands.map((call) => call.timeoutMs)).toEqual([
			1_200_000, 300_000, 300_000, 300_000,
		]);
		expect(plan.runnerCommands[0].args).toEqual(["test/slow.test.ts"]);
		expect(plan.runnerCommands.at(-1)?.args).toEqual(files);
		const other = changedFilesFixture(files);
		expect(
			recommendTestCommands(files, other, policy).runnerCommands[0].timeoutMs,
		).toBe(300_000);
		const rendered = formatTestExecutionPlan(plan);
		expect(rendered).toContain('"timeoutMs":1200000');
		expect(rendered).toContain("requested/effective/elapsed");
		expect(rendered).toContain("bounded redacted progress");
		expect(rendered).toContain("unknown");
		expect(rendered).toContain("every required call");
	});
});

describe("detectProjectEcosystem", () => {
	it("detects TypeScript from package.json", () => {
		expect(detectProjectEcosystem(REPO_ROOT)).toBe("typescript");
	});

	it("returns unknown when no manifest is present", () => {
		expect(detectProjectEcosystem(`/tmp/not-a-repo-${Date.now()}`)).toBe(
			"unknown",
		);
	});
});

describe("detectTypeScriptTestFramework", () => {
	it("detects Vitest when vitest is a devDependency", () => {
		expect(detectTypeScriptTestFramework(REPO_ROOT)).toBe("vitest");
	});

	it("detects node --test from a test script with no vitest", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-fw-node-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test" } }),
		);
		expect(detectTypeScriptTestFramework(cwd)).toBe("node-test");
	});

	it("prefers Vitest when both vitest and a node --test script exist", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-fw-mixed-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				devDependencies: { vitest: "^3.0.0" },
				scripts: { test: "node --test" },
			}),
		);
		expect(detectTypeScriptTestFramework(cwd)).toBe("vitest");
	});

	it("does not treat --test-name-pattern as a node --test signal", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-fw-pattern-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test-name-pattern foo" } }),
		);
		expect(detectTypeScriptTestFramework(cwd)).toBe("vitest");
	});

	it("falls back to Vitest when no package.json is present", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-fw-none-"));
		expect(detectTypeScriptTestFramework(cwd)).toBe("vitest");
	});
});

describe("detectNodeTestLoader", () => {
	it("runs the preserved quoted runtime path with real Node", () => {
		const cwd = changedFilesFixture(["a.test.mjs"]);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				scripts: { test: "node --test --import './runtime loader.mjs'" },
			}),
		);
		fs.writeFileSync(
			path.join(cwd, "runtime loader.mjs"),
			"process.env.QG_LITERAL_LOADER = 'loaded';",
		);
		fs.writeFileSync(
			path.join(cwd, "a.test.mjs"),
			"import test from 'node:test'; import assert from 'node:assert/strict'; test('runtime', () => assert.equal(process.env.QG_LITERAL_LOADER, 'loaded'));",
		);
		const call = recommendTestCommands(["a.test.mjs"], cwd).runnerCommands.find(
			(call) => call.tool === "run_node_test",
		);
		if (!call?.import) throw new Error("Missing runtime");
		const result = spawnSync(
			process.execPath,
			["--test", "--import", call.import, ...call.args],
			{ cwd, encoding: "utf8", timeout: 10_000 },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("pass 1");
	});
	it.each([
		["node --test --import 'tsx'", "tsx"],
		['node --test --import="./runtime loader.mjs"', "./runtime loader.mjs"],
		["node --test --import ./runtime\\ loader.mjs", "./runtime loader.mjs"],
	])("preserves the literal import token from %s", (script, loader) => {
		const cwd = changedFilesFixture(["a.test.js", "b.test.ts"]);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: script } }),
		);
		expect(detectNodeTestLoader(cwd)).toBe(loader);
		const calls = recommendTestCommands(
			["a.test.js", "b.test.ts"],
			cwd,
		).runnerCommands.filter((call) => call.tool === "run_node_test");
		expect(calls.map((call) => call.import)).toEqual([loader, loader]);
	});

	it.each([
		"node --test --import tsx --import other",
		"node --test --import",
		"node --test --import ''",
		"node --test --import $RUNTIME",
		"node --test --import $(touch marker)",
		"node --test --import `touch marker`",
		"node --test --import tsx && node other.js",
		"node --test --import 'unterminated",
		"node --test --loader ts-node/esm",
		"node --test --import ~/runtime.mjs",
		"node --test --import tsx # --import other",
	])("fails closed on unsupported required runtime grammar: %s", (script) => {
		const cwd = changedFilesFixture(["a.test.ts"]);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: script } }),
		);
		expect(() => detectNodeTestLoader(cwd)).toThrow(/runtime|import|script/i);
		expect(fs.existsSync(path.join(cwd, "marker"))).toBe(false);
	});
	it("detects the loader from a --import spec in the test script", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-script-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test --import tsx" } }),
		);
		expect(detectNodeTestLoader(cwd)).toBe("tsx");
	});

	it("infers tsx when tsx is a devDependency", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-devdep-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				devDependencies: { tsx: "^4.0.0" },
				scripts: { test: "node --test" },
			}),
		);
		expect(detectNodeTestLoader(cwd)).toBe("tsx");
	});

	it("does not infer from ts-node alone (it registers via --loader, not --import)", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-tsnode-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				devDependencies: { "ts-node": "^10.0.0" },
				scripts: { test: "node --test" },
			}),
		);
		expect(detectNodeTestLoader(cwd)).toBeUndefined();
	});

	it("detects the loader from a --import=spec (equals form) in the test script", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-equals-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test --import=tsx" } }),
		);
		expect(detectNodeTestLoader(cwd)).toBe("tsx");
	});

	it("returns undefined for build-then-test projects", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-none-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				scripts: { test: "tsc && node --test build/**/*.test.js" },
			}),
		);
		expect(detectNodeTestLoader(cwd)).toBeUndefined();
	});

	it("returns undefined when no package.json is present", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-nopkg-"));
		expect(detectNodeTestLoader(cwd)).toBeUndefined();
	});
});

describe("Python test entry selection", () => {
	it("selects Python entry basenames and retains broad discovery for helpers", () => {
		const files = [
			"tests/test_worker.py",
			"worker_test.py",
			"src/tests/helpers/util.py",
			"tests/conftest.py",
		];
		const cwd = changedFilesFixture(files);
		fs.rmSync(path.join(cwd, "package.json"));
		fs.writeFileSync(path.join(cwd, "pyproject.toml"), "");
		const plan = recommendTestCommands(files, cwd);
		expect(
			plan.runnerCommands
				.filter((call) => call.scope === "targeted")
				.map((call) => call.args),
		).toEqual([[files[0]], [files[1]]]);
		expect(
			plan.runnerCommands
				.filter((call) => call.scope === "broad")
				.map((call) => call.args),
		).toEqual([[]]);
	});
});

describe("recommendTestCommands", () => {
	it("recommends host Vitest, typecheck and scoped lint", () => {
		const files = ["src/a.ts", "src/a.test.ts"];
		const plan = recommendTestCommands(files, changedFilesFixture(files));
		expect(plan.ecosystem).toBe("typescript");
		expect(plan.executionSandbox).toBe("repository-checkout");
		expect(plan.containerTool).toBe("container_safe");
		expect(plan.recommendedCommands).toContain("run_vitest src/a.test.ts");
		expect(plan.recommendedCommands).toContain("run_typecheck");
		expect(
			plan.runnerCommands.find((cmd) => cmd.tool === "run_biome")?.args,
		).toEqual(files);
		expect(plan.runnerCommands.map((cmd) => cmd.tool)).toEqual([
			"run_vitest",
			"run_typecheck",
			"run_biome",
		]);
	});

	it("recommends run_node_test for a node --test project", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-node-test-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				name: "node-test-project",
				scripts: { test: "node --test" },
			}),
		);

		const plan = recommendTestCommands(
			["src/a.test.ts"],
			withTestFiles(cwd, ["src/a.test.ts"]),
		);

		expect(plan.ecosystem).toBe("typescript");
		expect(plan.recommendedCommands).toContain("run_node_test src/a.test.ts");
		expect(plan.recommendedCommands).toContain("run_typecheck");
		expect(plan.recommendedCommands).not.toContain("run_biome src test");
		expect(plan.runnerCommands.map((cmd) => cmd.tool)).toEqual([
			"run_node_test",
			"run_typecheck",
			"run_biome",
		]);
		expect(plan.discoveryCommand).toContain("node --test");
	});

	it("surfaces the tsx loader for .test.ts files in a node --test project", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-rec-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				devDependencies: { tsx: "^4.0.0" },
				scripts: { test: "node --test" },
			}),
		);
		const plan = recommendTestCommands(
			["src/a.test.ts"],
			withTestFiles(cwd, ["src/a.test.ts"]),
		);
		expect(plan.recommendedCommands).toContain(
			"run_node_test --import tsx src/a.test.ts",
		);
		const nodeCmd = plan.runnerCommands.find((c) => c.tool === "run_node_test");
		expect(nodeCmd?.import).toBe("tsx");
		expect(nodeCmd?.args).toEqual(["src/a.test.ts"]);
		expect(plan.discoveryCommand).toContain("--import tsx");
	});

	it("does not infer tsx for compiled JS-only suites", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-loader-js-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				devDependencies: { tsx: "^4.0.0" },
				scripts: { test: "node --test" },
			}),
		);
		const plan = recommendTestCommands(
			["build/a.test.js"],
			withTestFiles(cwd, ["build/a.test.js"]),
		);
		expect(plan.recommendedCommands).toContain("run_node_test build/a.test.js");
		const nodeCmd = plan.runnerCommands.find((c) => c.tool === "run_node_test");
		expect(nodeCmd?.import).toBeUndefined();
	});

	it("plans bounded per-file Vitest calls without duplicates", () => {
		const files = [
			"test/slow.test.ts",
			"test/other.test.ts",
			"agent/worker.ts",
		];
		const plan = recommendTestCommands(
			[...files, files[0]],
			changedFilesFixture(files),
		);
		expect(
			plan.runnerCommands
				.filter((cmd) => cmd.tool === "run_vitest")
				.map((cmd) => cmd.args),
		).toEqual([[files[0]], [files[1]]]);
		for (const cmd of plan.runnerCommands) {
			expect(cmd).toHaveProperty("timeoutMs", 300_000);
		}
	});

	it("selects Vitest entry basenames, not nested helpers or test-like paths", () => {
		const entries = [
			"src/tests/worker.test.ts",
			"src/tests/worker.spec.mts",
			"src/tests/helpers/nested.test.ts",
		];
		const helpers = [
			"src/tests/helpers/setup.ts",
			"src/tests/fixtures/data.mjs",
			"src/tests/worker.test.fixture.ts",
			"src/worker.spec.helpers.ts",
			"src/test-like.test.directory/helper.ts",
			"src/test-worker.js",
			"src/worker_test.js",
		];
		const files = [...helpers, ...entries];
		const plan = recommendTestCommands(files, changedFilesFixture(files));
		expect(
			plan.runnerCommands
				.filter((cmd) => cmd.tool === "run_vitest")
				.map((cmd) => cmd.args),
		).toEqual(entries.map((entry) => [entry]));
		expect(
			plan.runnerCommands.find((cmd) => cmd.tool === "run_biome")?.args,
		).toEqual(files);
		const tools = plan.runnerCommands.map((cmd) => cmd.tool);
		expect(tools).toContain("run_typecheck");
	});

	it("keeps Node entry conventions and imports without directory helpers", () => {
		const entries = [
			"src/tests/test-worker.ts",
			"src/worker-test.mjs",
			"src/worker_test.cjs",
			"src/test.js",
			"src/worker.test.ts",
			"src/worker.spec.mjs",
		];
		const helpers = [
			"src/tests/helpers/setup.ts",
			"src/tests/worker.test.fixture.ts",
			"src/test-like.test.directory/helper.ts",
		];
		const files = [...helpers, ...entries];
		const cwd = changedFilesFixture(files);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test --import tsx" } }),
		);
		const plan = recommendTestCommands(files, cwd);
		const calls = plan.runnerCommands.filter(
			(cmd) => cmd.tool === "run_node_test",
		);
		expect(calls.map((cmd) => cmd.args)).toEqual(
			entries.map((entry) => [entry]),
		);
		expect(calls.every((cmd) => cmd.import === "tsx")).toBe(true);
		expect(
			plan.runnerCommands.find((cmd) => cmd.tool === "run_biome")?.args,
		).toEqual(files);
	});

	it("does not infer a Node loader from changed TS helpers", () => {
		const files = ["src/tests/helpers/setup.ts", "src/worker.test.js"];
		const cwd = changedFilesFixture(files);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				scripts: { test: "node --test" },
				devDependencies: { tsx: "^4.0.0" },
			}),
		);
		const plan = recommendTestCommands(files, cwd);
		const calls = plan.runnerCommands.filter(
			(cmd) => cmd.tool === "run_node_test",
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].args).toEqual([files[1]]);
		expect(calls[0].import).toBeUndefined();
	});

	it("preserves Vitest entry suffixes across supported JS/TS extensions", () => {
		const extensions = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];
		const files = extensions.flatMap((ext) => [
			`src/worker.test.${ext}`,
			`src/worker.spec.${ext}`,
		]);
		const plan = recommendTestCommands(files, changedFilesFixture(files));
		expect(
			plan.runnerCommands
				.filter((cmd) => cmd.tool === "run_vitest")
				.map((cmd) => cmd.args),
		).toEqual(files.map((file) => [file]));
	});

	it("lints only existing changed supported files", () => {
		const files = [
			"agent/worker.ts",
			"test/worker.test.ts",
			"config.json",
			"config.jsonc",
			"module.mts",
			"module.cts",
			"web.jsx",
			"README.md",
		];
		const cwd = changedFilesFixture([...files, "test/unrelated.test.ts"]);
		const plan = recommendTestCommands([...files, "deleted.ts"], cwd);
		expect(
			plan.runnerCommands.find((cmd) => cmd.tool === "run_biome")?.args,
		).toEqual(files.slice(0, -1));
		expect(
			plan.runnerCommands.find((cmd) => cmd.tool === "run_vitest")?.args,
		).toEqual(["test/worker.test.ts"]);
	});

	it("does not expand unsupported or deleted-only changes to broad lint", () => {
		const cwd = changedFilesFixture(["README.md"]);
		const plan = recommendTestCommands(["README.md", "removed.test.ts"], cwd);
		expect(plan.runnerCommands.map((cmd) => cmd.tool)).toEqual([
			"run_typecheck",
		]);
	});

	it("rejects symlink escapes in changed files", () => {
		const outside = changedFilesFixture(["outside.ts"]);
		const cwd = changedFilesFixture([]);
		fs.symlinkSync(outside, path.join(cwd, "redirect"), "junction");
		expect(() => recommendTestCommands(["redirect/outside.ts"], cwd)).toThrow(
			/escapes the workspace/,
		);
	});

	it.each([
		"../escape.ts",
		"/outside.ts",
		"src/../escape.ts",
		`bad${String.fromCharCode(0)}.ts`,
		"C:/outside.ts",
		"dir\\escape.ts",
	])("rejects unsafe changed path %j", (file) => {
		const cwd = changedFilesFixture([]);
		expect(() => recommendTestCommands([file], cwd)).toThrow(/changed.*path/i);
	});

	it("preserves project Node imports on every per-file call", () => {
		const files = ["test/a.test.ts", "test/b.test.mjs"];
		const cwd = changedFilesFixture(files);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test --import tsx" } }),
		);
		const plan = recommendTestCommands(files, cwd);
		const commands = plan.runnerCommands.filter(
			(cmd) => cmd.tool === "run_node_test",
		);
		expect(commands).toMatchObject([
			{ args: [files[0]], import: "tsx", timeoutMs: 300_000 },
			{ args: [files[1]], import: "tsx", timeoutMs: 300_000 },
		]);
		const calls = formatTestExecutionPlan(plan)
			.split("\n")
			.filter((line) => line.startsWith("- run_node_test "));
		for (const call of calls) {
			expect(JSON.parse(call.slice(call.indexOf("{"))).import).toBe("tsx");
		}
	});

	it("preserves inferred tsx across mixed per-file Node calls", () => {
		const files = ["test/a.test.ts", "test/b.test.mjs"];
		const cwd = changedFilesFixture(files);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				scripts: { test: "node --test" },
				devDependencies: { tsx: "^4.0.0" },
			}),
		);
		const commands = recommendTestCommands(files, cwd).runnerCommands.filter(
			(cmd) => cmd.tool === "run_node_test",
		);
		expect(commands).toHaveLength(2);
		expect(commands.map((cmd) => cmd.import)).toEqual(["tsx", "tsx"]);
	});

	it("executes a JS-only test importing loader-dependent code", () => {
		const file = "test/loader.test.mjs";
		const cwd = changedFilesFixture([
			file,
			"src/value.fixture",
			"register.mjs",
			"hooks.mjs",
		]);
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({
				type: "module",
				scripts: { test: "node --test --import ./register.mjs" },
			}),
		);
		fs.writeFileSync(
			path.join(cwd, "register.mjs"),
			'import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n',
		);
		fs.writeFileSync(
			path.join(cwd, "hooks.mjs"),
			[
				'import { readFile } from "node:fs/promises";',
				"export async function load(url, context, nextLoad) {",
				'  if (url.endsWith(".fixture")) {',
				'    return { format: "module", shortCircuit: true,',
				'      source: await readFile(new URL(url), "utf8") };',
				"  }",
				"  return nextLoad(url, context);",
				"}",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(cwd, "src/value.fixture"),
			"export const value = 42;\n",
		);
		fs.writeFileSync(
			path.join(cwd, file),
			[
				'import { strictEqual } from "node:assert";',
				'import { test } from "node:test";',
				'import { value } from "../src/value.fixture";',
				'test("transitive loader dependency", () => strictEqual(value, 42));',
			].join("\n"),
		);
		const plan = recommendTestCommands([file], cwd);
		const commands = plan.runnerCommands.filter(
			(cmd) => cmd.tool === "run_node_test",
		);
		expect(commands).toHaveLength(1);
		const cmd = commands[0];
		const options = {
			cwd,
			encoding: "utf8" as const,
			env: { NODE_OPTIONS: "", NODE_PATH: "" },
			timeout: 5_000,
			maxBuffer: 64 * 1024,
		};
		// Execute the generated structured arguments, never the display string.
		const result = spawnSync(
			process.execPath,
			["--test", ...(cmd.import ? ["--import", cmd.import] : []), ...cmd.args],
			options,
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		// Negative control: native JS execution cannot load this dependency.
		const withoutImport = spawnSync(
			process.execPath,
			["--test", ...cmd.args],
			options,
		);
		expect(withoutImport.status).toBe(1);
		expect(withoutImport.stdout + withoutImport.stderr).toContain(
			"ERR_UNKNOWN_FILE_EXTENSION",
		);
	});

	it("only emits tools granted to the reviewer (node-test path)", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-grant-node-"));
		fs.writeFileSync(
			path.join(cwd, "package.json"),
			JSON.stringify({ scripts: { test: "node --test" } }),
		);
		const plan = recommendTestCommands(
			["src/a.test.ts"],
			withTestFiles(cwd, ["src/a.test.ts"]),
		);
		for (const cmd of plan.runnerCommands) {
			expect(PR_REVIEWER_TOOLS.has(cmd.tool)).toBe(true);
		}
	});

	it("only emits tools granted to the reviewer (vitest path)", () => {
		const files = ["src/a.test.ts"];
		const plan = recommendTestCommands(files, changedFilesFixture(files));
		for (const cmd of plan.runnerCommands) {
			expect(PR_REVIEWER_TOOLS.has(cmd.tool)).toBe(true);
		}
	});

	it("does not map Go to an unsupported safe runner", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-go-"));
		fs.writeFileSync(path.join(cwd, "go.mod"), "module example.test\n");

		const plan = recommendTestCommands(["main_test.go"], cwd);

		expect(plan.ecosystem).toBe("go");
		expect(plan.recommendedCommands).toEqual([]);
		expect(plan.discoveryCommand).toBe("go test -list .");
	});

	it("returns empty recommendations for unknown ecosystems", () => {
		const cwd = withTestFiles(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-qg-unknown-")),
			["src/a.unknown"],
		);
		const plan = recommendTestCommands(["src/a.unknown"], cwd);
		expect(plan.ecosystem).toBe("unknown");
		expect(plan.recommendedCommands).toEqual([]);
		expect(plan.executionSandbox).toBe("repository-checkout");
	});
});

describe("formatTestExecutionPlan", () => {
	it("renders encoded JSON tool arguments with explicit budgets", () => {
		const files = ["test/slow case.test.ts", 'src/quote"file.ts'];
		const plan = recommendTestCommands(files, changedFilesFixture(files));
		const formatted = formatTestExecutionPlan(plan);
		const calls = formatted.split("\n").filter((line) => /^- run_/.test(line));
		expect(calls).toHaveLength(plan.runnerCommands.length);
		for (const [index, line] of calls.entries()) {
			const cmd = plan.runnerCommands[index];
			const args = JSON.parse(line.slice(line.indexOf("{")));
			expect(args.timeoutMs).toBe(300_000);
			if (cmd.args.length) expect(args.paths).toEqual(cmd.args);
		}
		expect(formatted).toContain("tool arguments");
	});
	it("renders the ecosystem and commands", () => {
		const plan: TestExecutionPlan = {
			ecosystem: "typescript",
			recommendedCommands: ["run_vitest src/a.test.ts", "run_typecheck"],
			runnerCommands: [],
			discoveryCommand: "npx vitest run --reporter=dot",
			executionSandbox: "repository-checkout",
			containerTool: "container_safe",
			resultContract: "bounded summary only",
		};
		const formatted = formatTestExecutionPlan(plan);
		expect(formatted).toContain("typescript");
		expect(formatted).toContain("repository checkout");
		// Both bridges validate on the host, never in an Apple container.
		expect(formatted).toContain("on the host");
		expect(formatted).not.toContain("Apple container");
		expect(formatted).not.toContain("host bridge only");
		expect(formatted).not.toContain("PI_PR_REVIEW_BRIDGE");
		expect(formatted).toContain("run_vitest src/a.test.ts");
		expect(formatted).toContain("run_typecheck");
		expect(formatted).toContain("npx vitest run --reporter=dot");
		expect(formatted).toContain("### Test execution");
	});

	it("renders a fallback for unknown ecosystems", () => {
		const plan: TestExecutionPlan = {
			ecosystem: "unknown",
			recommendedCommands: [],
			runnerCommands: [],
			executionSandbox: "repository-checkout",
			containerTool: "container_safe",
			resultContract: "bounded summary only",
		};
		expect(formatTestExecutionPlan(plan)).toContain(
			"No validation calls are proposed",
		);
	});
});
