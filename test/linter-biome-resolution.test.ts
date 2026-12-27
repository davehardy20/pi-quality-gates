import { execFileSync } from "node:child_process";
import {
	chmodSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	__test__,
	resolveBiomeExecution,
} from "../src/linter/adapters/biome-command.js";
import { createCliAdapter } from "../src/linter/adapters/cli.js";
import type { CliLinterDefinition } from "../src/linter/types.js";

const fixtureConfig = vi.hoisted(() => ({ path: "" }));

// Use fixture-owned policy, never the developer machine's Biome override.
// Explicit config paths still exercise the real parser and filesystem checks.
vi.mock("../src/shared/toolchain-config.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../src/shared/toolchain-config.js")>();
	return {
		...actual,
		readToolchainConfig: (path?: string) => {
			if (path === undefined && !fixtureConfig.path)
				throw new Error("Toolchain fixture is not initialized");
			return actual.readToolchainConfig(path ?? fixtureConfig.path);
		},
	};
});

const roots: string[] = [];
const nativeVersion: string = JSON.parse(
	readFileSync(
		new URL(
			`../node_modules/${__test__.nativePackageName()}/package.json`,
			import.meta.url,
		),
		"utf8",
	),
).version;
const nativeCommand = realpathSync(
	new URL(
		`../node_modules/${__test__.nativePackageName()}/${process.platform === "win32" ? "biome.exe" : "biome"}`,
		import.meta.url,
	),
);
const biome: CliLinterDefinition = {
	type: "cli",
	command: "biome",
	args: ["check"],
	name: "Biome",
};

function tempRoot() {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "pi-biome-resolution-")),
	);
	roots.push(root);
	return root;
}

function put(file: string, content: string) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

function project(parent: string, name: string, version = "2.3.5") {
	const root = join(parent, name);
	mkdirSync(join(root, ".git"), { recursive: true });
	put(
		join(root, "package.json"),
		JSON.stringify({ devDependencies: { "@biomejs/biome": version } }),
	);
	put(
		join(root, "biome.json"),
		JSON.stringify({
			$schema: `https://biomejs.dev/schemas/${version}/schema.json`,
		}),
	);
	const file = join(root, "src", "index; unexpected.ts");
	put(file, "export const value = 1;\n");
	const packageRoot = join(root, "node_modules", "@biomejs", "biome");
	const nativeName = __test__.nativePackageName();
	const nativeRoot = join(root, "node_modules", nativeName);
	const nativeBinary = join(
		nativeRoot,
		process.platform === "win32" ? "biome.exe" : "biome",
	);
	put(
		join(nativeRoot, "package.json"),
		JSON.stringify({ name: nativeName, version }),
	);
	put(
		nativeBinary,
		"fixture binary; the independently controlled JS entry runs",
	);
	put(
		join(packageRoot, "package.json"),
		JSON.stringify({
			name: "@biomejs/biome",
			version,
			type: "commonjs",
			bin: { biome: "bin/biome" },
			optionalDependencies: { [nativeName]: version },
		}),
	);
	const runner = join(packageRoot, "bin", "biome");
	put(
		runner,
		String.raw`const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Version: ${version}'); process.exit(0); }
process.stdout.write(args.at(-1) + ':1:1 LOCAL_BIOME_${version} ' + JSON.stringify({ cwd: process.cwd(), args }) + '\n');
process.exitCode = 1;
`,
	);
	return { root, file, packageRoot, runner, nativeRoot, nativeBinary };
}

function isolatedResolution(parent: string, target: string): string {
	const probe = join(parent, "probe");
	const source = readFileSync(
		new URL("../src/linter/adapters/biome-command.ts", import.meta.url),
		"utf8",
	);
	put(
		join(probe, "resolver.cjs"),
		transpileModule(source, {
			compilerOptions: {
				module: ModuleKind.CommonJS,
				target: ScriptTarget.ES2022,
			},
		})
			.outputText.replace(
				"../../shared/toolchain-config.js",
				"./toolchain-config.cjs",
			)
			.replace("../owned-command.js", "./owned-command.cjs")
			.replace("../../shared/native-execution.js", "./native-execution.cjs"),
	);
	put(
		join(probe, "native-execution.cjs"),
		transpileModule(
			readFileSync(
				new URL("../src/shared/native-execution.ts", import.meta.url),
				"utf8",
			),
			{
				compilerOptions: {
					module: ModuleKind.CommonJS,
					target: ScriptTarget.ES2022,
				},
			},
		).outputText,
	);
	put(
		join(probe, "toolchain-config.cjs"),
		transpileModule(
			readFileSync(
				new URL("../src/shared/toolchain-config.ts", import.meta.url),
				"utf8",
			),
			{
				compilerOptions: {
					module: ModuleKind.CommonJS,
					target: ScriptTarget.ES2022,
				},
			},
		).outputText,
	);
	put(
		join(probe, "owned-command.cjs"),
		"exports.runOwnedCommand = () => { throw new Error('unexpected probe'); };\n",
	);
	// Reuse the trusted test toolchain, not target-package module loading.
	symlinkSync(
		realpathSync(fileURLToPath(new URL("../node_modules", import.meta.url))),
		join(probe, "node_modules"),
		"junction",
	);
	const driver = join(probe, "driver.cjs");
	put(
		driver,
		`const { resolveBiomeExecution } = require("./resolver.cjs");
resolveBiomeExecution("biome", ["check"], process.argv[2], {configPath: require("node:path").join(__dirname,"absent.json")}).then(
  (result) => process.stdout.write("error" in result ? "tool-error" : "unexpected-success"),
  () => { process.stdout.write("unexpected-rejection"); process.exitCode = 1; },
);
`,
	);
	return execFileSync(process.execPath, [driver, target], {
		encoding: "utf8",
		timeout: 3000,
		killSignal: "SIGKILL",
	}).trim();
}

beforeEach(() => {
	fixtureConfig.path = join(tempRoot(), "toolchain.json");
});

afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("project Biome selection", () => {
	it("reads the fixture-owned default policy through the real configuration parser", async () => {
		const target = project(tempRoot(), "invalid-default-policy");
		put(fixtureConfig.path, "{}");
		expect(
			await resolveBiomeExecution("biome", ["check"], target.root),
		).toMatchObject({
			error: expect.stringContaining("Invalid global toolchain configuration"),
		});
	});

	it("rejects an installed version outside a declared dependency range", async () => {
		const target = project(tempRoot(), "incompatible-range");
		put(
			join(target.root, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "^1.9.4" } }),
		);
		expect(
			await resolveBiomeExecution("biome", ["check"], target.root),
		).toMatchObject({ error: "Invalid project Biome installation" });
	});

	it("records the project wrapper, interpreter and native binary for a compatible range", async () => {
		const target = project(tempRoot(), "compatible-range");
		put(
			join(target.root, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.3.0" } }),
		);
		expect(
			await resolveBiomeExecution("biome", ["check"], target.root),
		).toMatchObject({
			provenance: {
				source: "project",
				version: "2.3.5",
				wrapper: target.runner,
				interpreter: process.execPath,
				nativeBinary: target.nativeBinary,
			},
		});
	});

	it("validates the fake CLI independently of project selection", async () => {
		const target = project(tempRoot(), "control");
		const result = await createCliAdapter({
			linter: {
				...biome,
				command: process.execPath,
				args: [target.runner, "check"],
			},
		}).run([target.file], target.root);
		expect(result.report).toContain("LOCAL_BIOME_2.3.5");
		expect(result.report).not.toContain("SyntaxError");
		expect(result.affectedFiles).toEqual([target.file]);
	});

	it("uses the checked project's installed Biome, not the session's version", async () => {
		const parent = tempRoot();
		const caller = project(parent, "caller", "2.6.6");
		const target = project(parent, "target with spaces");
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			caller.root,
		);
		expect(result.kind).toBe("findings");
		expect(result.report).toContain("LOCAL_BIOME_2.3.5");
		expect(result.report).toContain("Tool execution provenance:");
		expect(result.toolExecutions).toMatchObject([
			{
				source: "project",
				version: "2.3.5",
				wrapper: target.runner,
				nativeBinary: target.nativeBinary,
				configPath: join(target.root, "biome.json"),
			},
		]);
		expect(result.report).toContain(
			JSON.stringify({ cwd: target.root, args: ["check", target.file] }),
		);
		expect(result.affectedFiles).toEqual([target.file]);
		expect(existsSync(join(target.root, "unexpected.ts"))).toBe(false);
	});

	it("selects independently for two projects in one lint batch", async () => {
		const parent = tempRoot();
		const first = project(parent, "first", "2.3.5");
		const second = project(parent, "second", "2.6.6");
		const result = await createCliAdapter({ linter: biome }).run(
			[first.file, second.file],
			parent,
		);
		expect(result.report).toContain("LOCAL_BIOME_2.3.5");
		expect(result.report).toContain("LOCAL_BIOME_2.6.6");
		expect(result.affectedFiles).toEqual([first.file, second.file]);
	});

	it("finds the workspace install above a nested package without changing its cwd", async () => {
		const target = project(tempRoot(), "workspace");
		const nested = join(target.root, "packages", "app");
		put(join(nested, "package.json"), '{"name":"app"}');
		const file = join(nested, "src", "index.ts");
		put(file, "export const value = 1;\n");
		const result = await createCliAdapter({ linter: biome }).run(
			[file],
			target.root,
		);
		expect(result.report).toContain("LOCAL_BIOME_2.3.5");
		expect(result.report).toContain(
			JSON.stringify({ cwd: nested, args: ["check", file] }),
		);
	});

	it("preserves explicitly configured commands", async () => {
		const target = project(tempRoot(), "explicit");
		const explicit = join(target.root, "explicit.cjs");
		put(explicit, 'process.stdout.write("EXPLICIT_COMMAND\\n");');
		const result = await createCliAdapter({
			linter: { ...biome, command: process.execPath, args: [explicit] },
		}).run([target.file], target.root);
		expect(result.report).toContain("EXPLICIT_COMMAND");
		expect(result.report).not.toContain("LOCAL_BIOME");
	});

	it("does not borrow an install from outside a nested repository", async () => {
		const parent = project(tempRoot(), "outer");
		const inner = project(parent.root, "inner", "2.6.6");
		rmSync(join(inner.root, "node_modules"), { recursive: true });
		const result = await createCliAdapter({ linter: biome }).run(
			[inner.file],
			parent.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).toContain("Project Biome is unavailable");
		expect(result.report).not.toContain("LOCAL_BIOME_2.3.5");
	});

	it("rejects unexpected package metadata without leaking it", async () => {
		const target = project(tempRoot(), "invalid");
		put(
			join(target.packageRoot, "package.json"),
			JSON.stringify({ name: "NOT_BIOME_DO_NOT_ECHO", version: "2.3.5" }),
		);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).toContain("Invalid project Biome installation");
		expect(result.report).not.toContain("NOT_BIOME_DO_NOT_ECHO");
	});

	it("rejects an entrypoint symlink escaping the installed package", async () => {
		const target = project(tempRoot(), "escape");
		const outside = join(target.root, "outside.cjs");
		put(outside, 'process.stdout.write("ESCAPED_COMMAND\\n");');
		rmSync(target.runner);
		symlinkSync(outside, target.runner, "file");
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).toContain("Invalid project Biome installation");
		expect(result.report).not.toContain("ESCAPED_COMMAND");
	});

	it("keeps verified PATH fallback when the project has not declared Biome", async () => {
		const target = project(tempRoot(), "undeclared");
		put(join(target.root, "package.json"), '{"name":"no-biome"}');
		const args = ["check", target.file];
		const host = join(tempRoot(), "biome");
		copyFileSync(nativeCommand, host, constants.COPYFILE_FICLONE);
		chmodSync(host, 0o755);
		const before = process.env.PATH;
		try {
			process.env.PATH = dirname(host);
			const result = await resolveBiomeExecution("biome", args, target.root, {
				configPath: join(target.root, "absent.json"),
			});
			expect(result).toMatchObject({
				provenance: {
					source: "path",
					tool: "biome",
					version: nativeVersion,
					nativeBinary: host,
				},
			});
			if (!("error" in result))
				expect(result.args.slice(-args.length)).toEqual(args);
		} finally {
			process.env.PATH = before;
		}
	});

	it("admits an external global npm wrapper without rejecting its node_modules target", async () => {
		const target = project(tempRoot(), "undeclared");
		put(join(target.root, "package.json"), "{}");
		const global = project(tempRoot(), "global", nativeVersion);
		copyFileSync(
			nativeCommand,
			global.nativeBinary,
			constants.COPYFILE_FICLONE,
		);
		chmodSync(global.runner, 0o755);
		const bin = join(tempRoot(), "global-bin");
		mkdirSync(bin);
		symlinkSync(global.runner, join(bin, "biome"));
		const before = process.env.PATH;
		try {
			process.env.PATH = bin;
			expect(
				await resolveBiomeExecution("biome", ["check"], target.root, {
					configPath: join(target.root, "absent.json"),
				}),
			).toMatchObject({
				provenance: {
					source: "path",
					version: nativeVersion,
					wrapper: global.runner,
					nativeBinary: global.nativeBinary,
				},
			});
		} finally {
			process.env.PATH = before;
		}
	});

	it("rejects a host package with a script masquerading as its native dependency before running its wrapper", async () => {
		const target = project(tempRoot(), "undeclared");
		put(join(target.root, "package.json"), "{}");
		const global = project(tempRoot(), "global", "2.6.10");
		const marker = join(target.root, "host-wrapper-executed");
		chmodSync(global.runner, 0o755);
		put(
			global.runner,
			`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); console.log('Version: 2.6.10');`,
		);
		const configPath = join(target.root, "toolchain.json");
		put(
			configPath,
			JSON.stringify({
				schemaVersion: 1,
				biome: { sharedCommand: global.runner, baselineVersion: "2.6.10" },
			}),
		);
		expect(
			await resolveBiomeExecution("biome", [], target.root, { configPath }),
		).toMatchObject({
			error: expect.stringContaining("generic script wrappers are unsupported"),
		});
		expect(existsSync(marker)).toBe(false);
	});
	it("does not treat an arbitrary script beside the official host entrypoint as that entrypoint", async () => {
		const target = project(tempRoot(), "undeclared");
		put(join(target.root, "package.json"), "{}");
		const global = project(tempRoot(), "global", "2.6.10");
		copyFileSync(
			nativeCommand,
			global.nativeBinary,
			constants.COPYFILE_FICLONE,
		);
		const marker = join(target.root, "other-entry-executed");
		const other = join(global.packageRoot, "bin", "other");
		put(
			other,
			`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');console.log('Version: 2.6.10');`,
		);
		chmodSync(other, 0o755);
		const configPath = join(target.root, "toolchain.json");
		put(
			configPath,
			JSON.stringify({
				schemaVersion: 1,
				biome: { sharedCommand: other, baselineVersion: "2.6.10" },
			}),
		);
		expect(
			await resolveBiomeExecution("biome", [], target.root, { configPath }),
		).toMatchObject({ error: "Invalid configured Biome package installation" });
		expect(existsSync(marker)).toBe(false);
	});

	it("rejects an installed version that disagrees with an exact pin", async () => {
		const target = project(tempRoot(), "stale-install");
		put(
			join(target.packageRoot, "package.json"),
			JSON.stringify({
				name: "@biomejs/biome",
				version: "2.6.6",
				bin: { biome: "bin/biome" },
			}),
		);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).not.toContain("LOCAL_BIOME");
	});

	it("rejects a package symlink escaping the repository", async () => {
		const parent = tempRoot();
		const outside = project(parent, "outside");
		const target = project(parent, "target");
		rmSync(target.packageRoot, { recursive: true });
		symlinkSync(outside.packageRoot, target.packageRoot, "junction");
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).not.toContain("LOCAL_BIOME");
	});

	it("bounds manifest reads and returns a safe error", async () => {
		const target = project(tempRoot(), "oversized");
		put(join(target.root, "package.json"), " ".repeat(1024 * 1024 + 1));
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).toContain("Invalid project Biome installation");
	});

	it("normalizes clean output using the Biome command, not the Node launcher", async () => {
		const target = project(tempRoot(), "clean");
		put(
			target.runner,
			'console.log(process.argv.includes("--version") ? "Version: 2.3.5" : "Checked 1 file in 1ms. No fixes applied.");',
		);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("clean");
		expect(result.signature).toBe("");
		expect(result.affectedFiles).toEqual([]);
	});

	it("does not let inherited overrides replace or preload the project CLI", async () => {
		const target = project(tempRoot(), "environment");
		const keys = [
			"BIOME_BINARY",
			"NODE_OPTIONS",
			"NODE_PATH",
			"Biome_Binary",
			"node_options",
			"Node_Path",
		];
		const before = keys.map((key) => process.env[key]);
		put(
			target.runner,
			`if (process.argv.includes("--version")) {console.log("Version: 2.3.5"); process.exit(0);}
const invalid = Object.keys(process.env).some((key) => {
  const name = key.toUpperCase();
  return name === "NODE_OPTIONS" || name === "NODE_PATH" ||
    (name === "BIOME_BINARY" &&
      (key !== "BIOME_BINARY" || process.env[key] !== ${JSON.stringify(target.nativeBinary)}));
});
if (invalid) {
  console.error("CLI_OVERRIDE_VISIBLE");
  process.exitCode = 1;
} else {
  console.log("Checked 1 file in 1ms. No fixes applied.");
}
`,
		);
		try {
			for (const key of keys) process.env[key] = "--invalid-override";
			const result = await createCliAdapter({ linter: biome }).run(
				[target.file],
				target.root,
			);
			expect(result.kind).toBe("clean");
			expect(result.report).not.toContain("CLI_OVERRIDE_VISIBLE");
		} finally {
			for (const [index, key] of keys.entries()) {
				if (before[index] === undefined) delete process.env[key];
				else process.env[key] = before[index];
			}
		}
	});

	it("recognizes a verified workspace owner without Git", async () => {
		const workspace = project(tempRoot(), "workspace");
		rmSync(join(workspace.root, ".git"), { recursive: true });
		put(
			join(workspace.root, "package.json"),
			JSON.stringify({
				workspaces: ["packages/*"],
				devDependencies: { "@biomejs/biome": "2.3.5" },
			}),
		);
		const child = join(workspace.root, "packages/app");
		put(join(child, "package.json"), '{"name":"app"}');
		const directories = await __test__.projectDirectories(
			child,
			async () => false,
		);
		expect(directories.at(-1)).toBe(workspace.root);
	});

	it("does not borrow from an unrelated parent workspace without Git", async () => {
		const workspace = project(tempRoot(), "workspace");
		rmSync(join(workspace.root, ".git"), { recursive: true });
		put(
			join(workspace.root, "package.json"),
			JSON.stringify({ workspaces: ["other/*"] }),
		);
		const child = join(workspace.root, "packages/app");
		put(join(child, "package.json"), '{"name":"app"}');
		expect(await __test__.projectDirectories(child, async () => false)).toEqual(
			[child],
		);
	});

	it("uses the nearest package owner for a nested config without Git", async () => {
		const target = project(tempRoot(), "package");
		rmSync(join(target.root, ".git"), { recursive: true });
		const child = join(target.root, "src");
		put(join(child, "biome.json"), "{}");
		const directories = await __test__.projectDirectories(
			child,
			async () => false,
		);
		expect(directories.at(-1)).toBe(target.root);
	});

	it("rejects non-regular manifests before attempting an open", async () => {
		const target = project(tempRoot(), "non-regular");
		const manifest = join(target.root, "package.json");
		rmSync(manifest);
		mkdirSync(manifest);
		let opened = false;
		await expect(
			__test__.readManifest(manifest, target.root, async () => {
				opened = true;
				throw new Error("unexpected manifest open");
			}),
		).rejects.toThrow();
		expect(opened).toBe(false);
	});

	it("validates workspace membership patterns and exclusions", () => {
		const owns = __test__.workspaceOwns;
		expect(
			owns({ workspaces: { packages: ["./packages/*"] } }, "packages/app"),
		).toBe(true);
		expect(
			owns({ workspaces: ["packages/*", "!packages/app"] }, "packages/app"),
		).toBe(false);
		for (const pattern of ["../*", "/outside/*", "packages\\\\*"]) {
			expect(() => owns({ workspaces: [pattern] }, "packages/app")).toThrow();
		}
	});

	it("reports a real non-regular manifest without blocking", async () => {
		const target = project(tempRoot(), "fifo");
		const manifest = join(target.root, "package.json");
		rmSync(manifest);
		if (process.platform === "win32") mkdirSync(manifest);
		else execFileSync("mkfifo", [manifest], { stdio: "ignore" });
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
	});

	it("rejects a different installed native CLI version", async () => {
		const target = project(tempRoot(), "native-version");
		put(
			join(target.nativeRoot, "package.json"),
			JSON.stringify({ name: __test__.nativePackageName(), version: "2.6.6" }),
		);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
		expect(result.report).not.toContain("LOCAL_BIOME");
	});

	it("rejects an unavailable native CLI", async () => {
		const target = project(tempRoot(), "native-missing");
		rmSync(target.nativeBinary);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
	});

	it("rejects a native package outside the repository", async () => {
		const parent = tempRoot();
		const outside = project(parent, "outside");
		const target = project(parent, "target");
		rmSync(target.nativeRoot, { recursive: true });
		symlinkSync(outside.nativeRoot, target.nativeRoot, "junction");
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
	});

	it("rejects a native binary escaping its package", async () => {
		const parent = tempRoot();
		const target = project(parent, "target");
		const outside = join(parent, "outside-binary");
		put(outside, "outside executable");
		rmSync(target.nativeBinary);
		symlinkSync(outside, target.nativeBinary);
		const result = await createCliAdapter({ linter: biome }).run(
			[target.file],
			target.root,
		);
		expect(result.kind).toBe("tool-error");
	});

	it.each(["non-regular", "oversized"])(
		"bounds native metadata in an isolated process: %s",
		(kind) => {
			const parent = tempRoot();
			const target = project(parent, "target");
			const manifest = join(target.nativeRoot, "package.json");
			if (kind === "non-regular") {
				rmSync(manifest);
				if (process.platform === "win32") mkdirSync(manifest);
				else execFileSync("mkfifo", [manifest], { stdio: "ignore" });
			} else {
				put(manifest, `${" ".repeat(1024 * 1024)}${readFileSync(manifest)}`);
			}
			expect(isolatedResolution(parent, target.root)).toBe("tool-error");
		},
	);

	it("selects platform packages without shell-based libc detection", () => {
		const name = __test__.nativePackageName;
		expect(name("win32", "arm64")).toBe("@biomejs/cli-win32-arm64");
		expect(name("darwin", "x64")).toBe("@biomejs/cli-darwin-x64");
		expect(name("linux", "x64", "glibc")).toBe("@biomejs/cli-linux-x64");
		expect(name("linux", "arm64", "musl")).toBe(
			"@biomejs/cli-linux-arm64-musl",
		);
	});

	it("reports local launcher timeouts as tool errors", async () => {
		const target = project(tempRoot(), "timeout");
		put(target.runner, "setTimeout(() => {}, 5000);");
		const result = await createCliAdapter({
			linter: biome,
			timeoutMs: 50,
		}).run([target.file], target.root);
		expect(result.kind).toBe("tool-error");
		expect(result.report).toContain("timed out");
	});
});
