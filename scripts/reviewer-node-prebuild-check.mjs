// Optional cross-repository contract, after BOTH repositories are built.
// Requires the exact merged safe-tools SHA; never installs dependencies or
// uses production credentials/models. Fixtures are repository-owned literals.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createImmutableReviewCheckout } from "../dist/pr-gate/immutable-review-checkout.js";
import { recommendTestCommands } from "../dist/pr-gate/test-execution.js";
import { createReviewDeadline } from "../dist/shared/review-deadline.js";
import { parseReviewValidationPolicy } from "../dist/shared/review-validation-policy.js";

const qualityRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const safeRoot = realpathSync(
	process.env.PI_SAFE_TOOLS_ROOT ??
		fileURLToPath(new URL("../../pi-safe-tools", import.meta.url)),
);
const expected = process.env.PI_SAFE_TOOLS_EXPECTED_HEAD;
assert.match(
	expected ?? "",
	/^[a-f0-9]{40}$/,
	"Set PI_SAFE_TOOLS_EXPECTED_HEAD to the merged prerequisite commit.",
);
const git = (cwd, args) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
		},
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
assert.equal(git(safeRoot, ["rev-parse", "HEAD"]), expected);
git(safeRoot, ["diff", "--quiet", "HEAD", "--"]);
const { runSafeCommand } = await import(
	pathToFileURL(join(safeRoot, "dist/shared/safe-command-runner.js")).href
);
const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-emitted-contract-")));
const previousPath = process.env.PATH;
const previousSidecar = process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR;
const cases = [];
try {
	// Resolve the already-installed compiler outside every owned fixture.
	process.env.PATH = `${join(qualityRoot, "node_modules/.bin")}${process.platform === "win32" ? ";" : ":"}${previousPath ?? ""}`;
	process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR = join(root, "sidecars");
	for (const mode of [
		"compiled-pass",
		"compiled-fail",
		"direct-js",
		"check-js",
		"shadowed-js",
		"imported-js",
	]) {
		const failure = mode === "compiled-fail";
		const direct = mode === "direct-js";
		const checkJs = mode === "check-js";
		const shadowed = mode === "shadowed-js";
		const imported = mode === "imported-js";
		const source = join(root, mode);
		const testFile = direct
			? "test/a.test.mjs"
			: checkJs || shadowed || imported
				? "test/a.test.js"
				: "test/a.test.ts";
		const outputFile = direct ? "build/value.js" : "build/test/a.test.js";
		mkdirSync(join(source, "test"), { recursive: true });
		writeFileSync(
			join(source, "package.json"),
			JSON.stringify({
				type: "module",
				scripts: { test: "tsc && node --test 'build/test/**/*.test.js'" },
			}),
		);
		writeFileSync(join(source, ".gitignore"), "build/\n");
		writeFileSync(
			join(source, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					rootDir: ".",
					outDir: "build",
					module: "NodeNext",
					target: "ES2022",
					types: [],
					noEmitOnError: true,
					...(checkJs ? { checkJs: true } : {}),
					...(shadowed || imported ? { allowJs: true } : {}),
				},
				...(imported
					? { files: ["test/index.ts"] }
					: {
							include: direct
								? ["value.ts"]
								: checkJs
									? ["test/**/*", "value.ts"]
									: ["test/**/*"],
						}),
			}),
		);
		const content = shadowed
			? 'import test from "node:test"; import assert from "node:assert/strict"; test("changed JS must be executed", () => assert.fail("intentional direct-JS failure"));\n'
			: checkJs || imported
				? '// @ts-nocheck\nimport test from "node:test"; import assert from "node:assert/strict"; import {value} from "../value.js"; test("checkJs consumes emitted entry", () => assert.equal(value, 42));\n'
				: direct
					? 'import test from "node:test"; import assert from "node:assert/strict"; import {value} from "../build/value.js"; test("direct JS consumes compiled TS", () => assert.equal(value, 42));\n'
					: failure
						? 'export const broken: number = "intentional compiler failure";\n'
						: '// @ts-nocheck\nimport test from "node:test"; import assert from "node:assert/strict"; test("captured emitted test", () => assert.ok(new URL(import.meta.url).pathname.endsWith("/build/test/a.test.js")));\n';
		writeFileSync(join(source, testFile), content);
		if (shadowed)
			writeFileSync(
				join(source, "test/a.test.ts"),
				'// @ts-nocheck\nimport test from "node:test"; test("unrelated TS sibling passes", () => {});\n',
			);
		if (imported)
			writeFileSync(join(source, "test/index.ts"), "import './a.test.js';\n");
		if (direct || checkJs || imported)
			writeFileSync(join(source, "value.ts"), "export const value = 42;\n");
		const digest = createHash("sha256").update(content).digest("hex");
		git(source, ["init", "--quiet"]);
		git(source, ["add", "."]);
		git(source, [
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--quiet",
			"-m",
			"audited compiler fixture",
		]);
		const head = git(source, ["rev-parse", "HEAD"]);
		const captured = await createImmutableReviewCheckout(
			source,
			head,
			createReviewDeadline(30000),
		);
		try {
			if (shadowed || imported) {
				assert.throws(
					() =>
						recommendTestCommands(
							[testFile],
							captured.cwd,
							parseReviewValidationPolicy({}),
						),
					/ambiguous/,
				);
				assert.equal(existsSync(join(captured.cwd, "build")), false);
				// Controls demonstrate why refusal is necessary, not a proposed
				// validation plan: emitted and source entries have different outcomes.
				const emitted = await runSafeCommand(
					"run_node_test",
					{ paths: [outputFile], prebuild: "tsc", timeoutMs: 300000 },
					captured.cwd,
				);
				assert.equal(emitted.exitCode, 0);
				assert.equal(emitted.nodeTestPhases.prebuild.status, "passed");
				const original = await runSafeCommand(
					"run_node_test",
					{ paths: [testFile], timeoutMs: 300000 },
					captured.cwd,
				);
				assert.equal(original.exitCode, 1);
				assert.equal(existsSync(join(source, "build")), false);
				assert.equal(
					createHash("sha256")
						.update(readFileSync(join(source, testFile)))
						.digest("hex"),
					digest,
				);
				await captured.assertUnchanged();
				cases.push({
					name: imported
						? "ambiguous-import-reachable-javascript-refused"
						: "ambiguous-shadowed-javascript-refused",
					fixtureHead: head,
					plannerRefused: true,
					sourceBuildAbsent: true,
					emittedControlExitCode: emitted.exitCode,
					directControlExitCode: original.exitCode,
					phases: emitted.nodeTestPhases,
				});
				continue;
			}
			const plan = recommendTestCommands(
				[testFile],
				captured.cwd,
				parseReviewValidationPolicy({}),
			);
			const call = plan.runnerCommands.find(
				(call) => call.tool === "run_node_test",
			);
			assert.equal(call?.prebuild, "tsc");
			assert.deepEqual(call.args, [direct ? testFile : outputFile]);
			assert.equal(call.import, undefined);
			assert.equal(existsSync(join(source, "build")), false);
			assert.equal(existsSync(join(captured.cwd, "build")), false);
			const result = await runSafeCommand(
				call.tool,
				{
					paths: call.args,
					prebuild: call.prebuild,
					timeoutMs: call.timeoutMs,
				},
				captured.cwd,
			);
			assert.equal(result.nodeTestPhases.version, 1);
			assert.equal(
				result.nodeTestPhases.prebuild.status,
				failure ? "failed" : "passed",
			);
			assert.equal(
				result.nodeTestPhases.test.status,
				failure ? "not-run" : "passed",
			);
			assert.equal(result.exitCode, failure ? null : 0);
			assert.equal(existsSync(join(source, "build")), false);
			assert.equal(
				createHash("sha256")
					.update(readFileSync(join(source, testFile)))
					.digest("hex"),
				digest,
			);
			await captured.assertUnchanged();
			cases.push({
				name: checkJs
					? "checkjs-implies-compiled-javascript"
					: direct
						? "direct-javascript-consumes-captured-emit"
						: failure
							? "compiler-failure-prevents-tests"
							: "fresh-captured-emit-and-test",
				fixtureHead: head,
				sourceBuildAbsent: true,
				capturedOutputExists: existsSync(join(captured.cwd, outputFile)),
				exitCode: result.exitCode,
				phases: result.nodeTestPhases,
			});
		} finally {
			await captured.dispose();
		}
	}
	console.log(
		JSON.stringify(
			{
				version: 1,
				safeToolsHead: expected,
				qualityGatesHead: git(qualityRoot, ["rev-parse", "HEAD"]),
				cases,
			},
			null,
			2,
		),
	);
} finally {
	if (previousPath === undefined) delete process.env.PATH;
	else process.env.PATH = previousPath;
	if (previousSidecar === undefined)
		delete process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR;
	else process.env.PI_SAFE_TOOLS_OUTPUT_SIDECAR_DIR = previousSidecar;
	rmSync(root, { recursive: true, force: true });
}
