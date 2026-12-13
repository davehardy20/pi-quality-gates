import { type BigIntStats, constants, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from "node:path";
import { minimatch } from "minimatch";
import { satisfies, valid, validRange } from "semver";
import { nativeExecution } from "../../shared/native-execution.js";
import {
	type BiomeToolchainConfig,
	readToolchainConfig,
} from "../../shared/toolchain-config.js";
import { type CleanupNotice, runOwnedCommand } from "../owned-command.js";
import type { ToolExecutionProvenance } from "../types.js";

interface CliExecution {
	command: string;
	args: string[];
	biomeBinary?: string;
	provenance?: ToolExecutionProvenance;
	expectedVersion?: string;
	projectRoot?: string;
	/** Private executable environment; never accepted from model tool parameters. */
	trustedPath?: string;
	hostNative?: boolean;
	hostWrapper?: string;
}

type BiomeResolution = CliExecution | { error: string };
const MAX_MANIFEST_BYTES = 1024 * 1024;
const INVALID_INSTALL = "Invalid project Biome installation";
const UNSUPPORTED_HOST =
	"Biome must be a native executable or verified official npm wrapper; generic script wrappers are unsupported";
const LOADER_ENVIRONMENT_KEYS = new Set([
	"BIOME_BINARY",
	"NODE_OPTIONS",
	"NODE_PATH",
	"BASH_ENV",
	"SHELLOPTS",
	"BASHOPTS",
	"PS4",
	"ENV",
	"ZDOTDIR",
	"PYTHONPATH",
	"PYTHONHOME",
	"PYTHONSTARTUP",
	"PYTHONUSERBASE",
	"RUBYOPT",
	"RUBYLIB",
	"PERL5OPT",
	"PERL5LIB",
	"PERLLIB",
	"GCONV_PATH",
]);

export interface BiomeResolverOptions {
	/** Owner factory/test injection only; not exposed in tool parameters. */
	configPath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	onCleanupUnconfirmed?: CleanupNotice;
}

/** Only the default bare command opts into owner/project tool selection. */
export async function resolveBiomeExecution(
	command: string,
	args: string[],
	cwd: string,
	options: BiomeResolverOptions = {},
): Promise<BiomeResolution> {
	if (command !== "biome") return { command, args };
	let config: BiomeToolchainConfig | undefined;
	try {
		config = await readToolchainConfig(options.configPath);
	} catch {
		return {
			error:
				"Invalid global toolchain configuration; correct ~/.pi/toolchain.json",
		};
	}
	try {
		if (config?.overrideCommand)
			return await hostBiome(
				config.overrideCommand,
				"override",
				args,
				cwd,
				config,
				options,
			);
		const project = await resolveProjectBiome(command, args, cwd);
		if ("error" in project) return project;
		if (project.biomeBinary)
			return await identifyBiome(
				project,
				"project",
				args,
				cwd,
				config,
				options,
			);
		return await hostBiome(
			config?.sharedCommand,
			config ? "shared" : "path",
			args,
			cwd,
			config,
			options,
			project.projectRoot,
		);
	} catch {
		return {
			error:
				"Unable to resolve configured Biome; check toolchain paths and executable permissions",
		};
	}
}

async function hostBiome(
	configured: string | undefined,
	source: "shared" | "override" | "path",
	args: string[],
	cwd: string,
	config: BiomeToolchainConfig | undefined,
	options: BiomeResolverOptions,
	projectRoot?: string,
): Promise<BiomeResolution> {
	const checkedRoot =
		projectRoot ??
		(await projectDirectories(await fs.realpath(cwd))).at(-1) ??
		(await fs.realpath(cwd));
	let selected = configured;
	if (!selected) {
		for (const directory of (process.env.PATH ?? "").split(delimiter)) {
			if (!directory || !isAbsolute(directory)) continue;
			// Preserve raw symlink/.. semantics until provenance has been checked.
			const candidate = `${directory}${sep}${process.platform === "win32" ? "biome.exe" : "biome"}`;
			try {
				await fs.access(candidate, constants.X_OK);
				if (!(await admitHostPath(candidate, checkedRoot))) continue;
				selected = candidate;
				break;
			} catch {
				/* next PATH entry */
			}
		}
	}
	if (!selected)
		return {
			error:
				"Biome is unavailable; install the formatter or configure ~/.pi/toolchain.json",
		};
	const physical = await fs.realpath(selected);
	if (!(await fs.stat(physical)).isFile())
		throw new Error("not a regular executable");
	await fs.access(physical, constants.X_OK);
	// Official npm/Bun launchers are interpreted by this process's Node, with
	// their verified native dependency selected explicitly rather than via env.
	const packageRoot = dirname(dirname(physical));
	if (
		basename(dirname(physical)) === "bin" &&
		basename(packageRoot) === "biome" &&
		basename(dirname(packageRoot)) === "@biomejs"
	) {
		const scope = dirname(dirname(packageRoot));
		const manifest = await readManifest(
			join(packageRoot, "package.json"),
			packageRoot,
		);
		if (manifest?.name === "@biomejs/biome") {
			const bin = isRecord(manifest.bin) ? manifest.bin.biome : manifest.bin;
			if (
				(bin !== "bin/biome" && bin !== "./bin/biome") ||
				physical !== join(packageRoot, "bin", "biome") ||
				!valid(String(manifest.version))
			)
				return { error: "Invalid configured Biome package installation" };
			const biomeBinary = await nativeBinaryFor(physical, scope, manifest);
			if (!(await isNativeExecutable(biomeBinary)))
				return { error: UNSUPPORTED_HOST };
			return identifyBiome(
				{
					command: biomeBinary,
					args,
					hostNative: true,
					hostWrapper: physical,
					expectedVersion: String(manifest.version),
					projectRoot: checkedRoot,
				},
				source,
				args,
				cwd,
				config,
				options,
			);
		}
	}
	if (!(await isNativeExecutable(physical))) return { error: UNSUPPORTED_HOST };
	return identifyBiome(
		{ command: physical, args, projectRoot: checkedRoot, hostNative: true },
		source,
		args,
		cwd,
		config,
		options,
	);
}

/**
 * Package-local adaptation of safe-tools' bounded executable provenance walk.
 * Every link/component is admitted before following it, including raw '..'.
 */
interface HostPathFileSystem {
	stat(path: string): Promise<BigIntStats>;
	lstat(path: string): Promise<BigIntStats>;
	readlink(path: string): Promise<string>;
}
const HOST_PATH_FILE_SYSTEM: HostPathFileSystem = {
	stat: (path) => fs.stat(path, { bigint: true }),
	lstat: (path) => fs.lstat(path, { bigint: true }),
	readlink: (path) => fs.readlink(path),
};
export async function admitHostPath(
	candidate: string,
	projectRoot: string,
	fileSystem: HostPathFileSystem = HOST_PATH_FILE_SYSTEM,
): Promise<boolean> {
	const separators = process.platform === "win32" ? /[\\/]/ : /\//;
	if (!isAbsolute(candidate)) return false;
	// The kernel follows preceding links before '..'; resolve() would erase them.
	const logical = candidate;
	const forbidden = (target: string) =>
		target === projectRoot ||
		contains(projectRoot, target) ||
		target
			.split(separators)
			.some(
				(part, index, parts) =>
					part.toLowerCase() === "node_modules" &&
					parts[index + 1]?.toLowerCase() === ".bin",
			);
	if (forbidden(logical)) return false;
	let resolved = parse(logical).root;
	let remaining = logical.slice(resolved.length).split(separators);
	let components = 0;
	let symlinks = 0;
	const directoryIdentity = (stats: BigIntStats) =>
		stats.isDirectory() &&
		typeof stats.dev === "bigint" &&
		stats.dev >= 0n &&
		typeof stats.ino === "bigint" &&
		stats.ino !== 0n;
	try {
		const workspace = await fileSystem.stat(projectRoot);
		if (!directoryIdentity(workspace)) return false;
		const controlledDirectory = async (
			directory: string,
			stats?: BigIntStats,
		) => {
			const observed = stats ?? (await fileSystem.stat(directory));
			return (
				!directoryIdentity(observed) ||
				(observed.dev === workspace.dev && observed.ino === workspace.ino)
			);
		};
		if (forbidden(resolved) || (await controlledDirectory(resolved)))
			return false;
		while (remaining.length) {
			if (++components > 256) return false;
			const component = remaining.shift();
			if (!component || component === ".") continue;
			if (component === "..") {
				resolved = dirname(resolved);
				if (forbidden(resolved) || (await controlledDirectory(resolved)))
					return false;
				continue;
			}
			const next = join(resolved, component);
			if (forbidden(next)) return false;
			const stats = await fileSystem.lstat(next);
			if (stats.isSymbolicLink()) {
				if (++symlinks > 40) return false;
				const target = await fileSystem.readlink(next);
				const absolute = isAbsolute(target);
				if (absolute) {
					resolved = parse(target).root;
					if (forbidden(resolved) || (await controlledDirectory(resolved)))
						return false;
				}
				// Do not normalize '..' before preceding symbolic links resolve.
				remaining = [
					...target.slice(absolute ? resolved.length : 0).split(separators),
					...remaining,
				];
			} else {
				if (stats.isDirectory()) {
					if (await controlledDirectory(next, stats)) return false;
				} else if (remaining.length) return false;
				resolved = next;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/** The same sanitized environment is used for identity probing and checks. */
export function biomeEnvironment(
	biomeBinary?: string,
	trustedPath?: string,
): NodeJS.ProcessEnv {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => {
			const name = key.toUpperCase();
			return (
				!LOADER_ENVIRONMENT_KEYS.has(name) &&
				!["LD_", "DYLD_", "BASH_FUNC_"].some((prefix) =>
					name.startsWith(prefix),
				)
			);
		}),
	);
	if (biomeBinary) env.BIOME_BINARY = biomeBinary;
	if (trustedPath !== undefined) {
		for (const key of Object.keys(env))
			if (key.toUpperCase() === "PATH") delete env[key];
		env.PATH = trustedPath;
	}
	return env;
}

export async function trustedBiomePath(projectRoot: string): Promise<string> {
	const directories = new Set([dirname(process.execPath)]);
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (
			directory &&
			isAbsolute(directory) &&
			(await admitHostPath(directory, projectRoot))
		)
			directories.add(directory);
	}
	return [...directories].join(delimiter);
}

async function identifyBiome(
	execution: CliExecution,
	source: ToolExecutionProvenance["source"],
	args: string[],
	cwd: string,
	config: BiomeToolchainConfig | undefined,
	options: BiomeResolverOptions,
): Promise<BiomeResolution> {
	const checkedRoot = execution.projectRoot ?? (await fs.realpath(cwd));
	const trustedPath = await trustedBiomePath(checkedRoot);
	const probeArgs = execution.biomeBinary
		? [execution.args[0], "--version"]
		: ["--version"];
	const probe = await runOwnedCommand({
		...(execution.hostNative
			? nativeExecution(execution.command, probeArgs)
			: { command: execution.command, args: probeArgs }),
		cwd,
		env: biomeEnvironment(execution.biomeBinary, trustedPath),
		timeoutMs: Math.min(options.timeoutMs ?? 5000, 5000),
		signal: options.signal,
		onCleanupUnconfirmed: options.onCleanupUnconfirmed,
	});
	const match = /^Version: (\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/.exec(
		probe.output.trim(),
	);
	if (probe.exitCode === null)
		return {
			error: `Biome identity/version check ${probe.output.includes("timed out") ? "timed out" : "failed or was cancelled"}`,
		};
	if (
		probe.exitCode !== 0 ||
		!match ||
		!valid(match[1]) ||
		(execution.expectedVersion && execution.expectedVersion !== match[1])
	) {
		return {
			error:
				"Biome identity/version could not be verified; install the official formatter",
		};
	}
	const {
		expectedVersion: _expected,
		projectRoot,
		hostNative,
		hostWrapper,
		...selected
	} = execution;
	const configPath = await biomeConfigPath(args, cwd);
	const native =
		!execution.biomeBinary && (await isNativeExecutable(execution.command));
	return {
		...selected,
		...(hostNative ? nativeExecution(execution.command, execution.args) : {}),
		trustedPath,
		provenance: {
			tool: "biome",
			source,
			executable: execution.command,
			version: match[1],
			projectRoot: projectRoot ?? (await fs.realpath(cwd)),
			...(execution.biomeBinary
				? {
						wrapper: execution.args[0],
						interpreter: process.execPath,
						nativeBinary: execution.biomeBinary,
					}
				: {}),
			...(!execution.biomeBinary
				? native
					? { nativeBinary: execution.command }
					: { wrapper: execution.command }
				: {}),
			...(hostWrapper ? { wrapper: hostWrapper } : {}),
			...(config
				? {
						baselineVersion: config.baselineVersion,
						baselineDrift: config.baselineVersion !== match[1],
					}
				: {}),
			...(configPath ? { configPath } : {}),
		},
	};
}

export async function isNativeExecutable(path: string): Promise<boolean> {
	const file = await fs.open(
		path,
		constants.O_RDONLY |
			(constants.O_NONBLOCK ?? 0) |
			(constants.O_NOFOLLOW ?? 0),
	);
	try {
		const bytes = Buffer.alloc(4);
		await file.read(bytes, 0, 4, 0);
		if (process.platform === "win32")
			return bytes.subarray(0, 2).toString() === "MZ";
		if (process.platform === "linux")
			return bytes.toString("hex") === "7f454c46";
		return (
			process.platform === "darwin" &&
			[
				"cffaedfe",
				"cefaedfe",
				"feedfacf",
				"feedface",
				"cafebabe",
				"bebafeca",
			].includes(bytes.toString("hex"))
		);
	} finally {
		await file.close();
	}
}

async function biomeConfigPath(
	args: string[],
	cwd: string,
): Promise<string | undefined> {
	const inline = args.find((arg) => arg.startsWith("--config-path="));
	const index = args.indexOf("--config-path");
	const explicit =
		inline?.slice("--config-path=".length) ??
		(index >= 0 ? args[index + 1] : undefined);
	if (explicit) return resolve(cwd, explicit);
	for (let directory = cwd; ; directory = dirname(directory)) {
		for (const name of ["biome.json", "biome.jsonc"]) {
			const candidate = join(directory, name);
			if (await exists(candidate)) return candidate;
		}
		if (
			(await exists(join(directory, ".git"))) ||
			dirname(directory) === directory
		)
			return undefined;
	}
}

/** Only the default bare command opts into project dependency resolution. */
async function resolveProjectBiome(
	command: string,
	args: string[],
	cwd: string,
): Promise<BiomeResolution> {
	const original = { command, args };
	if (command !== "biome") return original;
	try {
		const directories = await projectDirectories(await fs.realpath(cwd));
		const scope = directories.at(-1);
		if (!scope) return { error: INVALID_INSTALL };
		let spec: string | undefined;
		for (const directory of directories) {
			const manifest = await readManifest(
				join(directory, "package.json"),
				scope,
			);
			if (!manifest) continue;
			for (const field of [
				"optionalDependencies",
				"dependencies",
				"devDependencies",
			]) {
				const dependencies = manifest[field];
				if (!isRecord(dependencies)) continue;
				const value = dependencies["@biomejs/biome"];
				if (value === undefined) continue;
				if (typeof value !== "string" || !value || value.length > 4096) {
					return { error: INVALID_INSTALL };
				}
				spec = value;
				break;
			}
			if (spec !== undefined) break;
		}
		if (spec === undefined) return { ...original, projectRoot: scope };

		for (const directory of directories) {
			const candidate = join(directory, "node_modules", "@biomejs", "biome");
			if (!(await exists(candidate))) continue;
			const packageRoot = await fs.realpath(candidate);
			if (!contains(scope, packageRoot)) return { error: INVALID_INSTALL };
			const manifest = await readManifest(
				join(packageRoot, "package.json"),
				packageRoot,
			);
			const bin = isRecord(manifest?.bin) ? manifest.bin.biome : manifest?.bin;
			if (
				manifest?.name !== "@biomejs/biome" ||
				typeof manifest.version !== "string" ||
				!manifest.version ||
				manifest.version.length > 128 ||
				(bin !== "bin/biome" && bin !== "./bin/biome") ||
				!validRange(spec) ||
				!valid(manifest.version) ||
				!satisfies(manifest.version, spec)
			) {
				return { error: INVALID_INSTALL };
			}
			const entry = await fs.realpath(join(packageRoot, "bin", "biome"));
			if (!contains(packageRoot, entry) || !(await fs.stat(entry)).isFile()) {
				return { error: INVALID_INSTALL };
			}
			// Run the known package entrypoint with this process's Node, not a
			// caller-controlled .bin shim or shell/cmd wrapper (also works on Windows).
			const biomeBinary = await nativeBinaryFor(entry, scope, manifest);
			return {
				command: process.execPath,
				args: [entry, ...args],
				biomeBinary,
				expectedVersion: manifest.version,
				projectRoot: scope,
			};
		}
		return {
			error: "Project Biome is unavailable; install its pinned dependency",
		};
	} catch {
		// Never include manifest contents or filesystem errors in the report.
		return { error: INVALID_INSTALL };
	}
}

async function nativeBinaryFor(
	entry: string,
	scope: string,
	manifest: Record<string, unknown>,
): Promise<string> {
	const name = nativePackageName();
	if (
		!isRecord(manifest.optionalDependencies) ||
		manifest.optionalDependencies[name] !== manifest.version
	) {
		throw new Error(INVALID_INSTALL);
	}
	// Compute search paths only: resolve() itself can read untrusted JSON
	// before our file-type/size guards. Every candidate uses bounded I/O here.
	const searchPaths = createRequire(entry).resolve.paths(name) ?? [];
	for (const searchPath of searchPaths) {
		const candidate = join(searchPath, name);
		if (!contains(scope, candidate) || !(await exists(candidate))) continue;
		const nativeRoot = await fs.realpath(candidate);
		if (!contains(scope, nativeRoot)) throw new Error(INVALID_INSTALL);
		const installed = await readManifest(
			join(nativeRoot, "package.json"),
			nativeRoot,
		);
		if (installed?.name !== name || installed.version !== manifest.version) {
			throw new Error(INVALID_INSTALL);
		}
		const filename = process.platform === "win32" ? "biome.exe" : "biome";
		const binary = await fs.realpath(join(nativeRoot, filename));
		if (!contains(nativeRoot, binary) || !(await fs.stat(binary)).isFile()) {
			throw new Error(INVALID_INSTALL);
		}
		return binary;
	}
	throw new Error(INVALID_INSTALL);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contains(root: string, file: string): boolean {
	const path = relative(root, file);
	return (
		!!path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
	);
}

async function exists(path: string): Promise<boolean> {
	try {
		await fs.lstat(path);
		return true;
	} catch (error) {
		if (missing(error)) return false;
		throw error;
	}
}

function missing(error: unknown): boolean {
	return (
		isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

/** Bound lookup by Git, or a verified package/workspace owner without Git. */
export async function projectDirectories(
	start: string,
	hasGitMarker = (directory: string) => exists(join(directory, ".git")),
): Promise<string[]> {
	const directories: string[] = [];
	for (let dir = start; ; dir = dirname(dir)) {
		directories.push(dir);
		if (await hasGitMarker(dir)) return directories;
		if (dirname(dir) === dir) break;
	}
	let ownerIndex = -1;
	for (const [index, directory] of directories.entries()) {
		const manifest = await readManifest(
			join(directory, "package.json"),
			directory,
		);
		if (!manifest) continue;
		if (ownerIndex < 0) ownerIndex = index;
		if (index === ownerIndex) continue;
		const owner = directories[ownerIndex];
		if (workspaceOwns(manifest, relative(directory, owner))) {
			return directories.slice(0, index + 1);
		}
	}
	return directories.slice(0, ownerIndex < 0 ? 1 : ownerIndex + 1);
}

function workspaceOwns(
	manifest: Record<string, unknown>,
	packagePath: string,
): boolean {
	const value = manifest.workspaces;
	if (value === undefined) return false;
	const patterns = isRecord(value) ? value.packages : value;
	if (!Array.isArray(patterns) || patterns.length > 128) {
		throw new Error(INVALID_INSTALL);
	}
	const path = packagePath.split(sep).join("/");
	let included = false;
	for (const pattern of patterns) {
		if (typeof pattern !== "string" || !pattern || pattern.length > 512) {
			throw new Error(INVALID_INSTALL);
		}
		const excluded = pattern.startsWith("!");
		let glob = excluded ? pattern.slice(1) : pattern;
		if (
			!glob ||
			isAbsolute(glob) ||
			glob.includes("\\") ||
			glob.split("/").includes("..")
		) {
			throw new Error(INVALID_INSTALL);
		}
		while (glob.startsWith("./")) glob = glob.slice(2);
		if (minimatch(path, glob, { dot: true, nonegate: true, nocomment: true })) {
			if (excluded) return false;
			included = true;
		}
	}
	return included;
}

async function readManifest(
	path: string,
	scope: string,
	open = fs.open,
): Promise<Record<string, unknown> | undefined> {
	let physical: string;
	try {
		physical = await fs.realpath(path);
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
	if (!contains(scope, physical)) throw new Error(INVALID_INSTALL);
	const metadata = await fs.lstat(physical);
	if (!metadata.isFile() || metadata.size > MAX_MANIFEST_BYTES) {
		throw new Error(INVALID_INSTALL);
	}
	const file = await open(
		physical,
		constants.O_RDONLY |
			(constants.O_NONBLOCK ?? 0) |
			(constants.O_NOFOLLOW ?? 0),
	);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
			throw new Error(INVALID_INSTALL);
		}
		// Read from one handle with a hard bound even if the file grows after stat.
		const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await file.read(
				buffer,
				length,
				buffer.length - length,
				length,
			);
			if (!bytesRead) break;
			length += bytesRead;
		}
		if (length > MAX_MANIFEST_BYTES) throw new Error(INVALID_INSTALL);
		const value: unknown = JSON.parse(
			buffer.subarray(0, length).toString("utf8"),
		);
		if (!isRecord(value)) throw new Error(INVALID_INSTALL);
		return value;
	} finally {
		await file.close();
	}
}

function nativePackageName(
	platform = process.platform,
	arch = process.arch,
	libc?: "glibc" | "musl",
): string {
	if (platform === "linux" && !libc) {
		const report: unknown = process.report.getReport();
		libc =
			isRecord(report) &&
			isRecord(report.header) &&
			typeof report.header.glibcVersionRuntime === "string"
				? "glibc"
				: "musl";
	}
	return `@biomejs/cli-${platform}-${arch}${platform === "linux" && libc === "musl" ? "-musl" : ""}`;
}

export const __test__ = {
	admitHostPath,
	projectDirectories,
	readManifest,
	workspaceOwns,
	nativePackageName,
};
