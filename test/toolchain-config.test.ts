import {
	type BigIntStats,
	chmodSync,
	existsSync,
	promises as fs,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	biomeEnvironment,
	__test__ as biomeTest,
	resolveBiomeExecution,
} from "../src/linter/adapters/biome-command.js";
import { __test__ as cliTest } from "../src/linter/adapters/cli.js";
import {
	parseToolchainConfig,
	readToolchainConfig,
} from "../src/shared/toolchain-config.js";

const roots: string[] = [];
const nativeVersion: string = JSON.parse(
	readFileSync(
		new URL(
			`../node_modules/${biomeTest.nativePackageName()}/package.json`,
			import.meta.url,
		),
		"utf8",
	),
).version;
const nativeCommand = realpathSync(
	new URL(
		`../node_modules/${biomeTest.nativePackageName()}/${process.platform === "win32" ? "biome.exe" : "biome"}`,
		import.meta.url,
	),
);
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-toolchain-")));
	roots.push(root);
	mkdirSync(join(root, ".git"));
	writeFileSync(join(root, "package.json"), "{}");
	const command = join(root, "host-biome");
	writeFileSync(
		command,
		`#!${process.execPath}\nconsole.log(process.argv.includes('--version') ? 'Version: 2.6.10' : 'Checked 1 file in 1ms. No fixes applied.');\n`,
	);
	chmodSync(command, 0o755);
	const configPath = join(root, "toolchain.json");
	const config = {
		schemaVersion: 1,
		biome: { sharedCommand: command, baselineVersion: "2.6.10" },
	};
	writeFileSync(configPath, JSON.stringify(config));
	return { root, command, configPath, config };
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("owner toolchain configuration", () => {
	it.skipIf(process.platform !== "linux")(
		"rejects ELF-magic text through execve after it passes host format admission",
		async () => {
			const f = fixture();
			const marker = join(f.root, "elf-executed");
			writeFileSync(
				f.command,
				`\x7fELF\nprintf called > '${marker}'\nprintf 'Version: 2.6.10\\n'\n`,
			);
			expect(
				await resolveBiomeExecution("biome", ["check"], f.root, {
					configPath: f.configPath,
				}),
			).toMatchObject({
				error: expect.stringContaining("Biome identity/version"),
			});
			expect(existsSync(marker)).toBe(false);
		},
	);
	it.each(["path", "shared", "override"])(
		"rejects generic wrappers before an external interpreter symlink can enter the project: %s",
		async (source) => {
			const f = fixture();
			const outside = fixture();
			const marker = join(f.root, "interpreter-executed");
			const interpreter = join(f.root, "bash");
			writeFileSync(
				interpreter,
				`#!/bin/sh\nprintf called > '${marker}'\nprintf 'Version: 2.6.10\\n'\n`,
			);
			chmodSync(interpreter, 0o755);
			const hostBin = join(outside.root, "bin");
			mkdirSync(hostBin);
			symlinkSync(interpreter, join(hostBin, "bash"));
			const wrapper = join(hostBin, "biome");
			writeFileSync(
				wrapper,
				"#!/usr/bin/env bash\nprintf 'Version: 2.6.10\\n'\n",
			);
			chmodSync(wrapper, 0o755);
			expect(await biomeTest.admitHostPath(hostBin, f.root)).toBe(true);
			expect(await biomeTest.admitHostPath(join(hostBin, "bash"), f.root)).toBe(
				false,
			);
			const configPath =
				source === "path" ? join(f.root, "absent.json") : f.configPath;
			if (source !== "path")
				writeFileSync(
					configPath,
					JSON.stringify({
						schemaVersion: 1,
						biome: {
							sharedCommand: wrapper,
							baselineVersion: "2.6.10",
							...(source === "override" ? { overrideCommand: wrapper } : {}),
						},
					}),
				);
			const previous = process.env.PATH;
			try {
				process.env.PATH = hostBin;
				const result = await resolveBiomeExecution("biome", ["check"], f.root, {
					configPath,
				});
				expect(result).toMatchObject({
					error: expect.stringContaining(
						"generic script wrappers are unsupported",
					),
				});
				expect(existsSync(marker)).toBe(false);
			} finally {
				process.env.PATH = previous;
			}
		},
	);
	it.each(["path", "shared", "override"])(
		"rejects raw symlink-plus-parent PATH traversal during probe and check: %s",
		async (source) => {
			const f = fixture();
			const outside = fixture();
			const cwd = join(f.root, "sub");
			mkdirSync(cwd);
			const projectBin = join(f.root, "bin");
			mkdirSync(projectBin);
			const marker = join(f.root, "project-bash-executed");
			const bash = join(projectBin, "bash");
			writeFileSync(
				bash,
				`#!/bin/sh\nprintf called > '${marker}'\nprintf 'Version: 2.6.10\\n'\n`,
			);
			chmodSync(bash, 0o755);
			mkdirSync(join(outside.root, "bin"));
			symlinkSync(cwd, join(outside.root, "route"), "dir");
			const rawPath = `${outside.root}/route/../bin`;
			expect(realpathSync.native(rawPath)).toBe(projectBin);
			expect(await biomeTest.admitHostPath(rawPath, f.root)).toBe(false);
			const hostBin = join(outside.root, "host");
			mkdirSync(hostBin);
			const wrapper = join(hostBin, "biome");
			const observed = join(outside.root, "observed");
			writeFileSync(
				wrapper,
				`#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> '${observed}'\nif [ "$1" = '--version' ]; then printf 'Version: 2.6.10\\n'; else printf 'Checked 1 file in 1ms. No fixes applied.\\n'; fi\n`,
			);
			chmodSync(wrapper, 0o755);
			const configPath =
				source === "path" ? join(f.root, "absent.json") : f.configPath;
			if (source !== "path")
				writeFileSync(
					configPath,
					JSON.stringify({
						schemaVersion: 1,
						biome: {
							sharedCommand: wrapper,
							baselineVersion: "2.6.10",
							...(source === "override" ? { overrideCommand: wrapper } : {}),
						},
					}),
				);
			const file = join(cwd, "index.ts");
			writeFileSync(file, "export const value = 1;\n");
			const previous = process.env.PATH;
			try {
				process.env.PATH = [rawPath, hostBin, "/bin"].join(delimiter);
				const result = await cliTest.executeCliCommand(
					[file],
					{ type: "cli", command: "biome", args: ["check"], name: "Biome" },
					1000,
					cwd,
					false,
					undefined,
					undefined,
					configPath,
				);
				expect(existsSync(marker)).toBe(false);
				expect(result.kind).toBe("tool-error");
				expect(result.output).toContain(
					"generic script wrappers are unsupported",
				);
				expect(existsSync(observed)).toBe(false);
			} finally {
				process.env.PATH = previous;
			}
		},
	);
	it("does not activate inherited shell tracing during probes or checks", async () => {
		const f = fixture();
		const outside = fixture();
		const marker = join(f.root, "shell-trace-executed");
		const observed = join(outside.root, "observed");
		writeFileSync(
			outside.command,
			`#!/bin/bash\nif [ -n "\${ShellOpts-}\${BashOpts-}\${Ps4-}" ]; then exit 2; fi\nprintf '%s\\n' "$1" >> '${observed}'\nif [ "$1" = '--version' ]; then printf 'Version: 2.6.10\\n'; else printf 'Checked 1 file in 1ms. No fixes applied.\\n'; fi\n`,
		);
		writeFileSync(
			f.configPath,
			JSON.stringify({
				schemaVersion: 1,
				biome: { sharedCommand: outside.command, baselineVersion: "2.6.10" },
			}),
		);
		const file = join(f.root, "index.ts");
		writeFileSync(file, "export const value = 1;\n");
		const values = {
			SHELLOPTS: "xtrace",
			BASHOPTS: "extglob",
			PS4: `$(printf x >> '${marker}') `,
			ShellOpts: "xtrace",
			BashOpts: "extglob",
			Ps4: `$(printf x >> '${marker}') `,
		};
		const previous = Object.fromEntries(
			Object.keys(values).map((key) => [key, process.env[key]]),
		);
		try {
			Object.assign(process.env, values);
			const result = await cliTest.executeCliCommand(
				[file],
				{ type: "cli", command: "biome", args: ["check"], name: "Biome" },
				1000,
				f.root,
				false,
				undefined,
				undefined,
				f.configPath,
			);
			expect(existsSync(marker)).toBe(false);
			expect(result.kind).toBe("tool-error");
			expect(result.output).toContain(
				"generic script wrappers are unsupported",
			);
			expect(existsSync(observed)).toBe(false);
			for (const key of Object.keys(values))
				expect(biomeEnvironment()).not.toHaveProperty(key);
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
	it("does not source project shell loaders during host-wrapper probes or checks", async () => {
		const f = fixture();
		const outside = fixture();
		const marker = join(f.root, "shell-loader-executed");
		const loader = join(f.root, "loader.sh");
		writeFileSync(loader, `printf called >> '${marker}'\n`);
		const observed = join(outside.root, "observed");
		writeFileSync(
			outside.command,
			`#!/bin/bash\nif [ "$BIOME_LOG_LEVEL" != info ]; then exit 2; fi\nprintf '%s\\n' "$1" >> '${observed}'\nif [ "$1" = '--version' ]; then printf 'Version: 2.6.10\\n'; else printf 'Checked 1 file in 1ms. No fixes applied.\\n'; fi\n`,
		);
		writeFileSync(
			f.configPath,
			JSON.stringify({
				schemaVersion: 1,
				biome: { sharedCommand: outside.command, baselineVersion: "2.6.10" },
			}),
		);
		const file = join(f.root, "index.ts");
		writeFileSync(file, "export const value = 1;\n");
		const keys = ["BASH_ENV", "ENV", "Bash_Env", "Env", "BIOME_LOG_LEVEL"];
		const previous = keys.map((key) => process.env[key]);
		try {
			for (const key of keys)
				process.env[key] = key === "BIOME_LOG_LEVEL" ? "info" : loader;
			const result = await cliTest.executeCliCommand(
				[file],
				{ type: "cli", command: "biome", args: ["check"], name: "Biome" },
				1000,
				f.root,
				false,
				undefined,
				undefined,
				f.configPath,
			);
			expect(existsSync(marker)).toBe(false);
			expect(result.kind).toBe("tool-error");
			expect(result.output).toContain(
				"generic script wrappers are unsupported",
			);
			expect(existsSync(observed)).toBe(false);
			expect(biomeEnvironment()).toHaveProperty("BIOME_LOG_LEVEL", "info");
			for (const key of keys.filter((key) => key !== "BIOME_LOG_LEVEL"))
				expect(biomeEnvironment()).not.toHaveProperty(key);
		} finally {
			for (const [index, key] of keys.entries()) {
				if (previous[index] === undefined) delete process.env[key];
				else process.env[key] = previous[index];
			}
		}
	});
	it.each(["path", "shared", "override"])(
		"protects both probe and check interpreters for an external env-node wrapper: %s",
		async (source) => {
			const f = fixture();
			const outside = fixture();
			const cwd = join(f.root, "src");
			mkdirSync(cwd);
			const file = join(cwd, "index.ts");
			writeFileSync(file, "export const value = 1;\n");
			const marker = join(f.root, "project-node-executed");
			const observed = join(outside.root, "wrapper-observed");
			const projectBin = join(f.root, "bin");
			mkdirSync(projectBin);
			const fakeNode = join(projectBin, "node");
			writeFileSync(
				fakeNode,
				`#!/bin/sh\nprintf called > '${marker}'\nprintf 'Version: 2.6.10\\n'\n`,
			);
			chmodSync(fakeNode, 0o755);
			const hostBin = join(outside.root, "bin");
			mkdirSync(hostBin);
			const wrapper = join(hostBin, "biome");
			writeFileSync(
				wrapper,
				`#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(observed)}, (process.argv.includes('--version')?'probe:':'check:')+process.execPath+'\\n');console.log(process.argv.includes('--version')?'Version: 2.6.10':'Checked 1 file in 1ms. No fixes applied.');\n`,
			);
			chmodSync(wrapper, 0o755);
			const configPath =
				source === "path" ? join(f.root, "absent.json") : f.configPath;
			if (source !== "path")
				writeFileSync(
					configPath,
					JSON.stringify({
						schemaVersion: 1,
						biome: {
							sharedCommand: wrapper,
							baselineVersion: "2.6.10",
							...(source === "override" ? { overrideCommand: wrapper } : {}),
						},
					}),
				);
			const previous = process.env.PATH;
			try {
				process.env.PATH = `${projectBin}${delimiter}${hostBin}`;
				const result = await cliTest.executeCliCommand(
					[file],
					{ type: "cli", command: "biome", args: ["check"], name: "Biome" },
					1000,
					cwd,
					false,
					undefined,
					undefined,
					configPath,
				);
				expect(existsSync(marker)).toBe(false);
				expect(result.kind).toBe("tool-error");
				expect(result.output).toContain(
					"generic script wrappers are unsupported",
				);
				expect(existsSync(observed)).toBe(false);
			} finally {
				process.env.PATH = previous;
			}
		},
	);
	it.each([0n, 1, -1])(
		"refuses zero or non-bigint directory identity: %s",
		async (inode) => {
			const f = fixture();
			const outside = fixture();
			const fileSystem = {
				stat: async (path: string): Promise<BigIntStats> =>
					Object.assign(
						Object.create(
							Object.getPrototypeOf(await fs.stat(path, { bigint: true })),
						),
						await fs.stat(path, { bigint: true }),
						{ ino: inode },
					),
				lstat: (path: string) => fs.lstat(path, { bigint: true }),
				readlink: (path: string) => fs.readlink(path),
			};
			expect(
				await biomeTest.admitHostPath(outside.command, f.root, fileSystem),
			).toBe(false);
		},
	);
	it.each([false, true])(
		"uses signed inode identities without losing project-alias rejection: %s",
		async (projectAlias) => {
			const f = fixture();
			const outside = fixture();
			const owner = await fs.stat(f.root, { bigint: true });
			const negative = (value: bigint) => (value > 0n ? -value : value);
			let observations = 0;
			const signed = (path: string, stats: BigIntStats): BigIntStats => {
				observations++;
				return Object.assign(
					Object.create(Object.getPrototypeOf(stats)),
					stats,
					{
						ino:
							projectAlias && path === outside.root
								? negative(owner.ino)
								: negative(stats.ino),
						dev: projectAlias && path === outside.root ? owner.dev : stats.dev,
					},
				);
			};
			const fileSystem = {
				stat: async (path: string) =>
					signed(path, await fs.stat(path, { bigint: true })),
				lstat: async (path: string) =>
					signed(path, await fs.lstat(path, { bigint: true })),
				readlink: (path: string) => fs.readlink(path),
			};
			expect(
				await biomeTest.admitHostPath(outside.command, f.root, fileSystem),
			).toBe(!projectAlias);
			expect(observations).toBeGreaterThan(1);
		},
	);
	it("bounds provenance traversal and rejects missing chains", async () => {
		const f = fixture();
		const outside = fixture();
		for (let index = 0; index < 42; index++)
			symlinkSync(
				index === 41 ? "host-biome" : `chain-${index + 1}`,
				join(outside.root, `chain-${index}`),
			);
		expect(
			await biomeTest.admitHostPath(join(outside.root, "chain-0"), f.root),
		).toBe(false);
		const long = join(outside.root, "long-route");
		symlinkSync(`${"./".repeat(260)}host-biome`, long);
		expect(await biomeTest.admitHostPath(long, f.root)).toBe(false);
		expect(
			await biomeTest.admitHostPath(join(outside.root, "absent"), f.root),
		).toBe(false);
		expect(await biomeTest.admitHostPath(outside.command, f.root)).toBe(true);
	});
	it.each([
		"project-bin",
		"ancestor-bin",
		"external-link",
		"outside-node-bin",
		"outside-node-bin-alias",
		"outside-node-bin-target",
		"project-file-chain",
		"outside-bin-file-chain",
		"relative-parent-chain",
		"directory-alias",
	])("never probes an undeclared project PATH executable: %s", async (kind) => {
		const f = fixture();
		const outside = fixture();
		const marker = join(f.root, "executed");
		const projectBin = join(f.root, "bin");
		mkdirSync(projectBin);
		const executable = join(projectBin, "biome");
		writeFileSync(
			executable,
			`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); console.log('Version: 2.6.10');\n`,
		);
		chmodSync(executable, 0o755);
		let directory = projectBin;
		let cwd = f.root;
		if (kind === "ancestor-bin") {
			cwd = join(f.root, "src", "nested");
			mkdirSync(cwd, { recursive: true });
		}
		if (kind === "external-link") {
			directory = join(outside.root, "bin");
			mkdirSync(directory);
			symlinkSync(executable, join(directory, "biome"));
		}
		if (kind === "outside-node-bin") {
			directory = join(outside.root, "node_modules", ".bin");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "biome"), readFileSync(executable));
			chmodSync(join(directory, "biome"), 0o755);
		}
		if (
			kind === "outside-node-bin-alias" ||
			kind === "outside-node-bin-target"
		) {
			const dependencyBin = join(outside.root, "node_modules", ".bin");
			mkdirSync(dependencyBin, { recursive: true });
			const externalExecutable = join(outside.root, "actual-biome");
			writeFileSync(externalExecutable, readFileSync(executable));
			chmodSync(externalExecutable, 0o755);
			directory = join(outside.root, "alias");
			if (kind === "outside-node-bin-alias") {
				symlinkSync(externalExecutable, join(dependencyBin, "biome"));
				symlinkSync(dependencyBin, directory, "dir");
			} else {
				mkdirSync(directory);
				writeFileSync(join(dependencyBin, "biome"), readFileSync(executable));
				chmodSync(join(dependencyBin, "biome"), 0o755);
				symlinkSync(join(dependencyBin, "biome"), join(directory, "biome"));
			}
		}
		if (kind === "directory-alias") {
			const externalExecutable = join(outside.root, "actual-biome");
			writeFileSync(externalExecutable, readFileSync(executable));
			chmodSync(externalExecutable, 0o755);
			rmSync(executable);
			symlinkSync(externalExecutable, executable);
			directory = join(outside.root, "alias");
			symlinkSync(projectBin, directory, "dir");
		}
		if (
			[
				"project-file-chain",
				"outside-bin-file-chain",
				"relative-parent-chain",
			].includes(kind)
		) {
			const actual = join(outside.root, "actual-biome");
			writeFileSync(actual, readFileSync(executable));
			chmodSync(actual, 0o755);
			directory = join(outside.root, "bin");
			mkdirSync(directory);
			if (kind === "project-file-chain") {
				rmSync(executable);
				symlinkSync(actual, executable);
				symlinkSync(executable, join(directory, "biome"));
			} else if (kind === "outside-bin-file-chain") {
				const dependencyBin = join(outside.root, "node_modules", ".bin");
				mkdirSync(dependencyBin, { recursive: true });
				symlinkSync(actual, join(dependencyBin, "biome"));
				symlinkSync(join(dependencyBin, "biome"), join(directory, "biome"));
			} else {
				symlinkSync(projectBin, join(outside.root, "route"), "dir");
				symlinkSync(
					`../route/../../${basename(outside.root)}/actual-biome`,
					join(directory, "biome"),
				);
			}
		}
		const before = process.env.PATH;
		try {
			process.env.PATH = directory;
			expect(
				await resolveBiomeExecution("biome", [], cwd, {
					configPath: join(f.root, "absent.json"),
				}),
			).toHaveProperty("error");
			expect(existsSync(marker)).toBe(false);
		} finally {
			process.env.PATH = before;
		}
	});
	const cases: Array<{ name: string; valid: boolean; value: unknown }> =
		JSON.parse(
			readFileSync(
				new URL("./fixtures/toolchain-config-cases.json", import.meta.url),
				"utf8",
			),
		);
	it.each(cases)("shared contract: $name", ({ valid, value }) => {
		if (valid) expect(() => parseToolchainConfig(value)).not.toThrow();
		else
			expect(() => parseToolchainConfig(value)).toThrow(
				"Invalid global toolchain configuration",
			);
	});
	it("accepts the closed machine-level contract and absent configuration", async () => {
		const f = fixture();
		expect(await readToolchainConfig(f.configPath)).toEqual(f.config.biome);
		expect(
			await readToolchainConfig(join(f.root, "absent.json")),
		).toBeUndefined();
	});
	it.each([
		{
			schemaVersion: 2,
			biome: { sharedCommand: "/tool", baselineVersion: "2.6.10" },
		},
		{
			schemaVersion: 1,
			extra: true,
			biome: { sharedCommand: "/tool", baselineVersion: "2.6.10" },
		},
		{
			schemaVersion: 1,
			biome: { sharedCommand: "biome", baselineVersion: "2.6.10" },
		},
		{
			schemaVersion: 1,
			biome: { sharedCommand: "/tool", baselineVersion: "latest" },
		},
		{
			schemaVersion: 1,
			biome: {
				sharedCommand: "/tool",
				baselineVersion: "2.6.10",
				args: ["--write"],
			},
		},
	])(
		"rejects invalid/unknown fields without echoing contents",
		async (config) => {
			const f = fixture();
			writeFileSync(f.configPath, JSON.stringify(config));
			await expect(readToolchainConfig(f.configPath)).rejects.toThrow(
				"Invalid global toolchain configuration",
			);
		},
	);
	it("rejects symlinks and oversized configuration", async () => {
		const f = fixture();
		const link = join(f.root, "link.json");
		symlinkSync(f.configPath, link);
		await expect(readToolchainConfig(link)).rejects.toThrow();
		writeFileSync(f.configPath, " ".repeat(64 * 1024 + 1));
		await expect(readToolchainConfig(f.configPath)).rejects.toThrow();
	});
	it("selects the shared tool for an undeclared project and records actual version", async () => {
		const f = fixture();
		writeFileSync(
			f.configPath,
			JSON.stringify({
				...f.config,
				biome: {
					...f.config.biome,
					sharedCommand: nativeCommand,
					baselineVersion: nativeVersion,
				},
			}),
		);
		const result = await resolveBiomeExecution("biome", ["check"], f.root, {
			configPath: f.configPath,
		});
		expect(result).toMatchObject({
			provenance: {
				executable: nativeCommand,
				tool: "biome",
				source: "shared",
				version: nativeVersion,
				baselineVersion: nativeVersion,
				baselineDrift: false,
			},
		});
	});
	it.each(["path", "shared", "override"])(
		"runs native host probes and checks successfully: %s",
		async (source) => {
			const f = fixture();
			const outside = fixture();
			const hostBin = join(outside.root, "bin");
			mkdirSync(hostBin);
			symlinkSync(nativeCommand, join(hostBin, "biome"));
			const file = join(f.root, "index.json");
			writeFileSync(file, "{}\n");
			const configPath =
				source === "path" ? join(f.root, "absent.json") : f.configPath;
			if (source !== "path")
				writeFileSync(
					configPath,
					JSON.stringify({
						schemaVersion: 1,
						biome: {
							sharedCommand: nativeCommand,
							baselineVersion: nativeVersion,
							...(source === "override"
								? { overrideCommand: nativeCommand }
								: {}),
						},
					}),
				);
			const previous = process.env.PATH;
			try {
				process.env.PATH = hostBin;
				const result = await cliTest.executeCliCommand(
					[file],
					{ type: "cli", command: "biome", args: ["check"], name: "Biome" },
					5000,
					f.root,
					false,
					undefined,
					undefined,
					configPath,
				);
				expect(result.kind).toBe("clean");
				expect(result.toolExecutions?.[0]).toMatchObject({
					source,
					version: nativeVersion,
					nativeBinary: nativeCommand,
				});
			} finally {
				process.env.PATH = previous;
			}
		},
	);
	it("rejects the unrelated npm program instead of treating its version as Biome", async () => {
		const f = fixture();
		writeFileSync(f.command, `#!${process.execPath}\nconsole.log('0.3.3');\n`);
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({
			error: expect.stringContaining("generic script wrappers are unsupported"),
		});
	});
	it("does not fall through a malformed config or missing configured tool", async () => {
		const f = fixture();
		writeFileSync(f.configPath, "{");
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({ error: expect.stringContaining("global toolchain") });
		writeFileSync(f.configPath, JSON.stringify(f.config));
		rmSync(f.command);
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({ error: expect.stringContaining("configured Biome") });
	});
	it("rejects a native executable whose version output is not Biome", async () => {
		const f = fixture();
		writeFileSync(
			f.configPath,
			JSON.stringify({
				...f.config,
				biome: { ...f.config.biome, sharedCommand: process.execPath },
			}),
		);
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({
			error: expect.stringContaining("Biome identity/version"),
		});
	});
	it("owner override wins over a broken declared project installation", async () => {
		const f = fixture();
		writeFileSync(
			join(f.root, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "2.5.8" } }),
		);
		writeFileSync(
			f.configPath,
			JSON.stringify({
				...f.config,
				biome: { ...f.config.biome, overrideCommand: nativeCommand },
			}),
		);
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({ provenance: { source: "override" } });
	});
	it("a broken declared project installation cannot borrow the shared tool", async () => {
		const f = fixture();
		writeFileSync(
			join(f.root, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "^2.5.8" } }),
		);
		expect(
			await resolveBiomeExecution("biome", [], f.root, {
				configPath: f.configPath,
			}),
		).toMatchObject({
			error: expect.stringContaining("Project Biome is unavailable"),
		});
	});
});
