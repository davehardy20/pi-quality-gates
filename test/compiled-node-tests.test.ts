import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
	hasCompiledNodeTests,
	mapCompiledNodeTest,
} from "../src/pr-gate/compiled-node-tests.js";
import {
	createCompilerSelectionBudget,
	matchesCompilerSelection,
} from "../src/pr-gate/compiler-selection.js";
import {
	formatTestExecutionPlan,
	recommendTestCommands,
} from "../src/pr-gate/test-execution.js";
import { parseReviewValidationPolicy } from "../src/shared/review-validation-policy.js";

const roots: string[] = [];
function put(root: string, file: string, content = ""): void {
	const target = path.join(root, file);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, content);
}
function fixture(options: Record<string, unknown> = {}) {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "qg-node-compiler-")),
	);
	roots.push(root);
	put(
		root,
		"package.json",
		JSON.stringify({
			scripts: { test: "tsc && node --test 'build/test/**/*.test.js'" },
			devDependencies: { typescript: "fixture", tsx: "fixture" },
		}),
	);
	put(
		root,
		"tsconfig.json",
		JSON.stringify({
			compilerOptions: { rootDir: ".", outDir: "build", ...options },
			include: ["src/**/*", "test/**/*"],
		}),
	);
	put(root, "test/a.test.ts", "export {};");
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});
const policy = parseReviewValidationPolicy({});

describe("static compiled Node review plans", () => {
	it("keeps outside-rootDir JS direct while imported emit would fail the required prebuild", () => {
		const root = fixture();
		const file = "test/direct.test.js";
		put(root, file, "export {};");
		put(root, "src/index.ts", "import '../test/direct.test.js';");
		put(
			root,
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: {
					rootDir: "src",
					outDir: "build",
					allowJs: true,
					types: [],
					module: "NodeNext",
					target: "ES2022",
				},
				include: ["src/**/*"],
			}),
		);
		const parsed = ts.getParsedCommandLineOfConfigFile(
			path.join(root, "tsconfig.json"),
			{},
			{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
		);
		const program = ts.createProgram(
			parsed?.fileNames ?? [],
			parsed?.options ?? {},
		);
		expect(program.getSourceFile(path.join(root, file))).toBeDefined();
		expect(
			ts
				.getPreEmitDiagnostics(program)
				.some((diagnostic) => diagnostic.code === 6059),
		).toBe(true);
		expect(mapCompiledNodeTest(root, root, file)).toBe(file);
	});
	it("refuses import-reachable JavaScript whose emit cannot be proved from compiler roots", () => {
		const root = fixture();
		const file = "test/imported.test.js";
		put(root, "test/index.ts", "import './imported.test.js';");
		put(
			root,
			file,
			"import {value} from './value.js'; export const observed = value;",
		);
		put(root, "test/value.ts", "export const value = 42;");
		put(
			root,
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: {
					rootDir: ".",
					outDir: "build",
					allowJs: true,
					types: [],
					module: "NodeNext",
					target: "ES2022",
				},
				files: ["test/index.ts"],
			}),
		);
		const parsed = ts.getParsedCommandLineOfConfigFile(
			path.join(root, "tsconfig.json"),
			{},
			{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
		);
		expect(parsed?.fileNames).not.toContain(path.join(root, file));
		const program = ts.createProgram(
			parsed?.fileNames ?? [],
			parsed?.options ?? {},
		);
		expect(program.getSourceFile(path.join(root, file))).toBeDefined();
		expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
		const emitted: string[] = [];
		const output = program.emit(undefined, (file) => {
			emitted.push(path.relative(root, file));
		});
		expect(output.emitSkipped).toBe(false);
		expect(emitted).toContain("build/test/imported.test.js");
		expect(() => mapCompiledNodeTest(root, root, file)).toThrow(/ambiguous/);
	});
	it.each(["include", "exclude", "files"])(
		"refuses null %s instead of guessing compiler defaults",
		(field) => {
			const root = fixture();
			const file = "types/a.test.js";
			put(root, file, "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: {
						rootDir: ".",
						outDir: "build",
						declaration: true,
						declarationDir: "types",
						allowJs: true,
					},
					[field]: null,
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.errors).toEqual([]);
			expect(parsed?.fileNames).not.toContain(path.join(root, file));
			expect(() => mapCompiledNodeTest(root, root, file)).toThrow(
				/selection.*unsupported/,
			);
		},
	);
	it("treats metacharacters in the declaring directory as literal paths", () => {
		const root = fixture();
		const selected = path.join(root, "project[1]");
		put(
			root,
			"project[1]/tsconfig.json",
			'{"compilerOptions":{"rootDir":".","outDir":"build"},"include":["test/**/*"]}',
		);
		put(root, "project[1]/test/a.test.ts", "export {};");
		const parsed = ts.getParsedCommandLineOfConfigFile(
			path.join(selected, "tsconfig.json"),
			{},
			{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
		);
		expect(parsed?.fileNames).toContain(path.join(selected, "test/a.test.ts"));
		expect(mapCompiledNodeTest(root, selected, "test/a.test.ts")).toBe(
			"build/test/a.test.js",
		);
	});
	it.each([
		["test/a.min.js", ["test/**/*"], undefined, false],
		["test/a.min.js", ["test/*.min.js"], [], true],
		["test/a.min.js", ["test/a.min.*"], [], true],
		["test/node_modules/a.test.js", ["test/**/*"], undefined, false],
		["test/nested/bower_components/a.test.js", ["test/**/*"], [], false],
		[
			"test/nested/jspm_packages/a.test.js",
			["test/n?sted/**/*"],
			["test/.hidden/**/*"],
			false,
		],
		["test/nested/node_modules/a.test.js", ["test/**/a.test.js"], [], false],
		["test/node_modules/a.test.js", ["test/node_modules/**/*"], [], true],
		["node_modules/a.test.js", ["node_modules/**/*"], undefined, true],
	] as const)(
		"matches compiler wildcard rules for %s (%j,%j)",
		(file, include, exclude, input) => {
			const root = fixture({ allowJs: true });
			put(root, file, "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: { rootDir: ".", outDir: "build", allowJs: true },
					include,
					...(exclude ? { exclude } : {}),
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames.includes(path.join(root, file))).toBe(input);
			if (input)
				expect(mapCompiledNodeTest(root, root, file)).toBe(`build/${file}`);
			else
				expect(() => mapCompiledNodeTest(root, root, file)).toThrow(
					/ambiguous/,
				);
		},
	);
	it("literal files explicitly include minified/dependency entries", () => {
		const root = fixture({ allowJs: true });
		const file = "node_modules/a.min.js";
		put(root, file, "export {};");
		put(
			root,
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { rootDir: ".", outDir: "build", allowJs: true },
				files: [file],
				include: [],
			}),
		);
		const parsed = ts.getParsedCommandLineOfConfigFile(
			path.join(root, "tsconfig.json"),
			{},
			{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
		);
		expect(parsed?.fileNames).toContain(path.join(root, file));
		expect(mapCompiledNodeTest(root, root, file)).toBe(`build/${file}`);
	});
	it.each([undefined, []])(
		"preserves default declaration-output exclusions unless explicitly replaced (%j)",
		(exclude) => {
			const root = fixture();
			const file = "types/a.test.ts";
			put(root, file, "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: {
						rootDir: ".",
						outDir: "build",
						declaration: true,
						declarationDir: "types",
					},
					include: ["types/**/*"],
					...(exclude ? { exclude } : {}),
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames.includes(path.join(root, file))).toBe(
				exclude !== undefined,
			);
			if (exclude)
				expect(mapCompiledNodeTest(root, root, file)).toBe(
					"build/types/a.test.js",
				);
			else
				expect(() => mapCompiledNodeTest(root, root, file)).toThrow(/excluded/);
		},
	);
	it("refuses trailing recursive includes and parent traversal after recursive wildcards", () => {
		const root = fixture();
		for (const include of [["test/**"], ["test/**/../test/*"]]) {
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: { rootDir: ".", outDir: "build" },
					include,
				}),
			);
			expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow(
				/recursive/,
			);
		}
	});
	it("bounds adversarial wildcard work with one shared plan budget", () => {
		const root = fixture();
		const budget = createCompilerSelectionBudget();
		expect(() =>
			matchesCompilerSelection(
				`${"*a".repeat(400)}.ts`,
				root,
				path.join(root, `${"a".repeat(4000)}.ts`),
				"include",
				budget,
			),
		).toThrow(/work budget/);
		const shared = { remaining: 1 };
		expect(() =>
			mapCompiledNodeTest(root, root, "test/a.test.ts", shared),
		).toThrow();
	});
	it("shares the work bound across all changed tests instead of resetting for each file", () => {
		const root = fixture();
		put(
			root,
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: { rootDir: ".", outDir: "build" },
				// Exceed the shared quota even with CI's shallow temporary roots.
				include: Array.from({ length: 64 }, () => "test/**/fixture*.test.ts"),
			}),
		);
		const files = Array.from(
			{ length: 200 },
			(_, i) => `test/fixture${i}.test.ts`,
		);
		for (const file of files) put(root, file, "export {};");
		expect(mapCompiledNodeTest(root, root, files[0])).toBe(
			"build/test/fixture0.test.js",
		);
		expect(() => recommendTestCommands(files, root, policy)).toThrow(
			/work budget/,
		);
	});
	it.each(["test/*", "test/nested", "**/nested", "test/n*"])(
		"excludes descendants of directory pattern %s like TypeScript",
		(pattern) => {
			const root = fixture({ allowJs: true });
			put(root, "test/nested/a.test.js", "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: { rootDir: ".", outDir: "build", allowJs: true },
					include: ["test/**/*"],
					exclude: [pattern],
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames).not.toContain(
				path.join(root, "test/nested/a.test.js"),
			);
			expect(() =>
				mapCompiledNodeTest(root, root, "test/nested/a.test.js"),
			).toThrow(/ambiguous/);
		},
	);
	it.each([
		[".js", ".ts", false],
		[".js", ".tsx", false],
		[".js", ".d.ts", true],
		[".mjs", ".mts", false],
		[".mjs", ".d.mts", false],
		[".cjs", ".cts", false],
		[".cjs", ".d.cts", false],
		[".tsx", ".ts", false],
	] as const)(
		"honors compiler input precedence %s beside %s",
		(extension, sibling, included) => {
			const root = fixture({ allowJs: true, jsx: "react-jsx" });
			const file = `test/priority.test${extension}`;
			put(root, file, "export {};");
			put(root, `test/priority.test${sibling}`, "export {};");
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames.includes(path.join(root, file))).toBe(included);
			if (included)
				expect(mapCompiledNodeTest(root, root, file)).toBe(
					"build/test/priority.test.js",
				);
			else if (extension === ".tsx")
				expect(() => mapCompiledNodeTest(root, root, file)).toThrow(/excluded/);
			else
				expect(() => mapCompiledNodeTest(root, root, file)).toThrow(
					/ambiguous/,
				);
		},
	);
	it.each([false, true])(
		"keeps compiler-explicit JS and nonincluded TS sibling semantics (explicit=%s)",
		(explicit) => {
			const root = fixture({ allowJs: true });
			const file = "test/specific.test.js";
			put(root, file, "export {};");
			put(root, "test/specific.test.ts", "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: { rootDir: ".", outDir: "build", allowJs: true },
					...(explicit
						? { files: [file, "test/specific.test.ts"], include: [] }
						: { include: ["test/*.js"] }),
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames).toContain(path.join(root, file));
			expect(mapCompiledNodeTest(root, root, file)).toBe(
				"build/test/specific.test.js",
			);
		},
	);
	it.each([
		[{ include: ["**/*"] }, false],
		[{ include: [".hidden/**/*"] }, true],
		[{ include: [".hidden/**/*"], exclude: ["**/*"] }, false],
		[{ files: [".hidden/a.test.ts"], include: [], exclude: ["**/*"] }, true],
	] as const)(
		"matches TypeScript's hidden include/exclude semantics %j",
		(selection, included) => {
			const root = fixture();
			const file = ".hidden/a.test.ts";
			put(root, file, "export {};");
			put(
				root,
				"tsconfig.json",
				JSON.stringify({
					compilerOptions: { rootDir: ".", outDir: "build" },
					...selection,
				}),
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(parsed?.fileNames.includes(path.join(root, file))).toBe(included);
			if (included)
				expect(mapCompiledNodeTest(root, root, file)).toBe(
					"build/.hidden/a.test.js",
				);
			else
				expect(() => mapCompiledNodeTest(root, root, file)).toThrow(/excluded/);
		},
	);
	it.each([
		[{ checkJs: true }, true],
		[{ checkJs: true, allowJs: false }, false],
		[{ checkJs: false }, false],
	] as const)(
		"uses TypeScript's effective JavaScript input option %j",
		(options, compiled) => {
			const root = fixture(options);
			put(root, "test/check.test.js", "// @ts-nocheck\nexport {};\n");
			const parsed = ts.getParsedCommandLineOfConfigFile(
				path.join(root, "tsconfig.json"),
				{},
				{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
			);
			expect(
				parsed?.fileNames.includes(path.join(root, "test/check.test.js")),
			).toBe(compiled);
			expect(mapCompiledNodeTest(root, root, "test/check.test.js")).toBe(
				compiled ? "build/test/check.test.js" : "test/check.test.js",
			);
		},
	);
	it("refuses a direct JavaScript test inside compiler output", () => {
		const root = fixture({ rootDir: "src", outDir: "dist" });
		put(root, "dist/a.test.mjs");
		expect(() => mapCompiledNodeTest(root, root, "dist/a.test.mjs")).toThrow(
			/compiler source scope/,
		);
	});
	it.each(["js", "mjs", "cjs"])(
		"preserves direct .%s tests while prebuilding their TypeScript dependencies",
		(extension) => {
			const root = fixture();
			const file = `test/direct.test.${extension}`;
			put(root, file, "import '../dist/value.js';");
			put(root, "src/value.ts", "export const value = 1;");
			for (const allowJs of [false, true]) {
				put(
					root,
					"tsconfig.json",
					JSON.stringify({
						compilerOptions: { rootDir: "src", outDir: "dist", allowJs },
						include: ["src/**/*"],
					}),
				);
				const parsed = ts.getParsedCommandLineOfConfigFile(
					path.join(root, "tsconfig.json"),
					{},
					{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
				);
				expect(parsed?.fileNames).not.toContain(path.join(root, file));
				expect(
					recommendTestCommands([file], root, policy).runnerCommands.find(
						(call) => call.tool === "run_node_test",
					),
				).toMatchObject({ args: [file], prebuild: "tsc" });
			}
		},
	);
	it.each(["vitest run", "node --test"])(
		"ignores unused unsupported root prebuild for a package-owned %s test",
		(script) => {
			const root = fixture();
			put(
				root,
				"package.json",
				JSON.stringify({
					workspaces: ["packages/*"],
					scripts: {
						test: "tsc -p tsconfig.build.json && node --test test/*.mjs",
					},
				}),
			);
			put(
				root,
				"packages/host/package.json",
				JSON.stringify({ scripts: { test: script } }),
			);
			put(
				root,
				"packages/host/tsconfig.json",
				'{"compilerOptions":{"noEmit":true},"include":["test/**/*"]}',
			);
			put(root, "packages/host/test/a.test.mjs");
			const plan = recommendTestCommands(
				["packages/host/test/a.test.mjs"],
				root,
				policy,
			);
			expect(
				plan.runnerCommands.find(
					(call) =>
						call.tool ===
						(script === "vitest run" ? "run_vitest" : "run_node_test"),
				),
			).toMatchObject({
				cwd: path.join(root, "packages/host"),
				args: ["test/a.test.mjs"],
			});
			expect(plan.runnerCommands.every((call) => !call.prebuild)).toBe(true);
		},
	);
	it.each(["./test/**/*", "test/../test/**/*", "test//**/*", "./test", "."])(
		"matches TypeScript include/exclude normalization for %s",
		(pattern) => {
			const root = fixture();
			for (const excluded of [false, true]) {
				put(
					root,
					"tsconfig.json",
					JSON.stringify({
						compilerOptions: { rootDir: ".", outDir: "build" },
						include: excluded ? ["test/**/*"] : [pattern],
						exclude: excluded ? [pattern] : [],
					}),
				);
				const parsed = ts.getParsedCommandLineOfConfigFile(
					path.join(root, "tsconfig.json"),
					{},
					{ ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
				);
				expect(
					parsed?.fileNames.includes(path.join(root, "test/a.test.ts")),
				).toBe(!excluded);
				if (excluded)
					expect(() =>
						mapCompiledNodeTest(root, root, "test/a.test.ts"),
					).toThrow(/excluded/);
				else
					expect(mapCompiledNodeTest(root, root, "test/a.test.ts")).toBe(
						"build/test/a.test.js",
					);
			}
		},
	);
	it("reproduces the repo-intelligence build/test layout with prebuild and no inferred tsx", () => {
		const root = fixture();
		const plan = recommendTestCommands(["test/a.test.ts"], root, policy);
		expect(
			plan.runnerCommands.find((call) => call.tool === "run_node_test"),
		).toMatchObject({
			args: ["build/test/a.test.js"],
			prebuild: "tsc",
			sourceFile: "test/a.test.ts",
		});
		const line = formatTestExecutionPlan(plan)
			.split("\n")
			.find((line) => line.startsWith("- run_node_test"));
		expect(JSON.parse(line?.slice(line.indexOf("{")) ?? "null")).toEqual({
			paths: ["build/test/a.test.js"],
			prebuild: "tsc",
			timeoutMs: 300000,
		});
		expect(fs.existsSync(path.join(root, "build"))).toBe(false);
	});
	it.each([
		[".ts", ".js", {}],
		[".mts", ".mjs", {}],
		[".cts", ".cjs", {}],
		[".tsx", ".js", { jsx: "react-jsx" }],
		[".js", ".js", { allowJs: true }],
	] as const)(
		"maps %s to %s only with proven emit options",
		(extension, output, options) => {
			const root = fixture(options);
			const file = `test/file.test${extension}`;
			put(root, file);
			expect(mapCompiledNodeTest(root, root, file)).toBe(
				`build/test/file.test${output}`,
			);
		},
	);
	it("resolves JSONC inherited directories and selection relative to the declaring configuration", () => {
		const root = fixture();
		put(
			root,
			"config/base.json",
			'{ // comment\n"compilerOptions":{"rootDir":"..","outDir":"../build",},"include":["../test/**/*",],}',
		);
		put(
			root,
			"tsconfig.json",
			'{"extends":"./config/base.json", "compilerOptions":{"strict":true,},}',
		);
		expect(mapCompiledNodeTest(root, root, "test/a.test.ts")).toBe(
			"build/test/a.test.js",
		);
	});
	it("supports a shared repository config and shared captured inputs with package-local emit", () => {
		const root = fixture();
		const packageRoot = path.join(root, "packages/host");
		put(root, "packages/host/test/a.test.ts");
		put(root, "shared/value.ts", "export const shared = 1;");
		put(
			root,
			"config/shared.json",
			JSON.stringify({
				compilerOptions: { rootDir: "..", outDir: "../packages/host/build" },
				include: ["../packages/host/test/**/*", "../shared/**/*"],
			}),
		);
		put(
			root,
			"packages/host/tsconfig.json",
			'{"extends":"../../config/shared.json"}',
		);
		expect(mapCompiledNodeTest(root, packageRoot, "test/a.test.ts")).toBe(
			"build/packages/host/test/a.test.js",
		);
	});
	it("keeps source paths as trusted timeout override keys", () => {
		const root = fixture();
		const trusted = parseReviewValidationPolicy({
			qualityGates: {
				reviewValidation: {
					repoOverrides: {
						[root]: { "test/a.test.ts": 900000 },
					},
				},
			},
		});
		expect(
			recommendTestCommands(
				["test/a.test.ts"],
				root,
				trusted,
			).runnerCommands.find((call) => call.tool === "run_node_test")?.timeoutMs,
		).toBe(900000);
	});
	it("preserves package-local cwd, compiler and source ownership in workspaces", () => {
		const root = fixture();
		put(root, "package.json", '{"workspaces":["packages/*"]}');
		const packageRoot = path.join(root, "packages/host");
		put(
			root,
			"packages/host/package.json",
			'{"scripts":{"test":"tsc && node --test build/test/a.test.js"}}',
		);
		put(
			root,
			"packages/host/tsconfig.json",
			'{"compilerOptions":{"rootDir":".","outDir":"build"},"include":["test/**/*"]}',
		);
		put(root, "packages/host/test/a.test.ts");
		const plan = recommendTestCommands(
			["packages/host/test/a.test.ts"],
			root,
			policy,
		);
		expect(
			plan.runnerCommands.find((call) => call.tool === "run_node_test"),
		).toMatchObject({
			cwd: packageRoot,
			args: ["build/test/a.test.js"],
			prebuild: "tsc",
			sourceFile: "packages/host/test/a.test.ts",
		});
	});
	it.each(["declarationDir", "tsBuildInfoFile"])(
		"refuses sibling-package auxiliary output %s",
		(option) => {
			const root = fixture();
			const packageRoot = path.join(root, "packages/host");
			put(root, "packages/host/test/a.test.ts");
			put(
				root,
				"packages/host/tsconfig.json",
				JSON.stringify({
					compilerOptions: {
						rootDir: ".",
						outDir: "build",
						[option]: "../other/output",
					},
					include: ["test/**/*"],
				}),
			);
			expect(() =>
				mapCompiledNodeTest(root, packageRoot, "test/a.test.ts"),
			).toThrow(/escapes|escaping/);
		},
	);
	it.each([
		{ noEmit: true },
		{ emitDeclarationOnly: true },
		{ outFile: "bundle.js" },
		{ rootDir: "src" },
		{ outDir: "../../outside" },
		{ jsx: "preserve" },
		{ incremental: true },
		{ declarationDir: "../../outside" },
		{ tsBuildInfoFile: "../../outside" },
	])("refuses unproven compiler mapping %j", (options) => {
		const root = fixture(options);
		const file = options.jsx ? "test/a.test.tsx" : "test/a.test.ts";
		put(root, file);
		expect(() => mapCompiledNodeTest(root, root, file)).toThrow();
		expect(fs.existsSync(path.join(root, "build"))).toBe(false);
	});
	it.each([
		{ exclude: ["test"] },
		{ include: ["src/**/*"] },
		{ references: [{ path: "./other" }] },
		{ extends: "package-config" },
		{ extends: "/absolute/tsconfig.json" },
		{ extends: ["./base.json"] },
		{ compilerOptions: { outDir: "build" } },
		{ compilerOptions: { rootDir: "." } },
	])("refuses excluded or unsupported metadata %j", (patch) => {
		const root = fixture();
		const config = JSON.parse(
			fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"),
		);
		put(root, "tsconfig.json", JSON.stringify({ ...config, ...patch }));
		expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow();
	});
	it("refuses escaping, cyclic, excessive and oversized inheritance", () => {
		const root = fixture();
		put(root, "base.json", '{"extends":"./tsconfig.json"}');
		put(root, "tsconfig.json", '{"extends":"./base.json"}');
		expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow(
			/cyclic|bounds/,
		);
		for (let i = 0; i < 9; i++)
			put(
				root,
				`config${i}.json`,
				JSON.stringify({ extends: `./config${i + 1}.json` }),
			);
		put(root, "tsconfig.json", '{"extends":"./config0.json"}');
		expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow(
			/bounds/,
		);
		put(root, "tsconfig.json", " ".repeat(65537));
		expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow(
			/bounds/,
		);
	});
	it("refuses linked config declarations whose logical and canonical directories differ", () => {
		const root = fixture();
		const packageRoot = path.join(root, "packages/host");
		const physical = path.join(root, "shared/deep/deeper/base.json");
		put(
			root,
			"shared/deep/deeper/base.json",
			JSON.stringify({
				compilerOptions: {
					rootDir: "../../..",
					outDir: "../../../packages/host/build",
				},
			}),
		);
		put(root, "packages/host/test/a.test.ts");
		const entry = path.join(packageRoot, "tsconfig.json");
		put(
			root,
			"packages/host/tsconfig.json",
			JSON.stringify({
				extends: "../../shared/deep/deeper/base.json",
				include: ["test/**/*"],
			}),
		);
		// Direct inheritance is valid and package-contained. The old mapper
		// incorrectly used this same directory when reached through an alias.
		expect(mapCompiledNodeTest(root, packageRoot, "test/a.test.ts")).toBe(
			"build/packages/host/test/a.test.js",
		);
		fs.symlinkSync(physical, path.join(packageRoot, "alias.json"));
		put(
			root,
			"packages/host/tsconfig.json",
			JSON.stringify({ extends: "./alias.json", include: ["test/**/*"] }),
		);
		const actual = ts.getParsedCommandLineOfConfigFile(
			entry,
			{},
			{ ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} },
		);
		expect(actual?.fileNames).toEqual([
			path.join(packageRoot, "test/a.test.ts"),
		]);
		expect(actual?.options.outDir).toBe(
			path.resolve(packageRoot, "../../../packages/host/build"),
		);
		expect(actual?.options.outDir).not.toBe(path.join(packageRoot, "build"));
		expect(
			path
				.relative(root, actual?.options.outDir ?? "")
				.startsWith(`..${path.sep}`),
		).toBe(true);
		expect(() =>
			mapCompiledNodeTest(root, packageRoot, "test/a.test.ts"),
		).toThrow(/Symlinked.*config/);
	});

	it("refuses test-source aliases rather than guessing another emitted filename", () => {
		const root = fixture();
		put(root, "test/actual.ts", "export {};");
		fs.symlinkSync("actual.ts", path.join(root, "test/alias.test.ts"));
		expect(() => mapCompiledNodeTest(root, root, "test/alias.test.ts")).toThrow(
			/Symlinked.*sources/,
		);
	});
	it("does not follow an output-directory link outside the repository", () => {
		const root = fixture();
		const outside = fixture();
		fs.symlinkSync(outside, path.join(root, "build"), "dir");
		expect(() => mapCompiledNodeTest(root, root, "test/a.test.ts")).toThrow(
			/escaping/,
		);
	});
	it.each([
		"tsc -p alternate.json && node --test build/test.js",
		"tsc && node --test build/test.js && touch marker",
		"tsc && node --test --require unsafe",
		"npm run build && node --test build/test.js",
		"tsc && node --import tsx --test build/test.js",
	])("never evaluates or guesses unsupported build script %s", (script) => {
		const root = fixture();
		put(root, "package.json", JSON.stringify({ scripts: { test: script } }));
		expect(() => hasCompiledNodeTests(root)).toThrow();
		expect(fs.existsSync(path.join(root, "marker"))).toBe(false);
	});
	it("preserves explicit source loaders and direct JavaScript even when the file is named tsc", () => {
		const root = fixture();
		put(
			root,
			"package.json",
			'{"scripts":{"test":"node --import tsx --test test/*.ts"}}',
		);
		const call = recommendTestCommands(
			["test/a.test.ts"],
			root,
			policy,
		).runnerCommands.find((call) => call.tool === "run_node_test");
		expect(call).toMatchObject({ args: ["test/a.test.ts"], import: "tsx" });
		expect(call?.prebuild).toBeUndefined();
		put(
			root,
			"package.json",
			'{"scripts":{"test":"node --test test/tsc.test.js"}}',
		);
		put(root, "test/tsc.test.js");
		expect(
			recommendTestCommands(
				["test/tsc.test.js"],
				root,
				policy,
			).runnerCommands.find((call) => call.tool === "run_node_test")?.args,
		).toEqual(["test/tsc.test.js"]);
	});
});
