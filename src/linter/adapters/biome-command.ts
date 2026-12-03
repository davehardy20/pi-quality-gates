import { constants, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { minimatch } from "minimatch";

interface CliExecution {
	command: string;
	args: string[];
	biomeBinary?: string;
}

type BiomeResolution = CliExecution | { error: string };
const MAX_MANIFEST_BYTES = 1024 * 1024;
const INVALID_INSTALL = "Invalid project Biome installation";

/** Only the default bare command opts into project dependency resolution. */
export async function resolveBiomeExecution(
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
		if (spec === undefined) return original;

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
				(/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(spec) &&
					manifest.version !== spec)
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
			return { command: process.execPath, args: [entry, ...args], biomeBinary };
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
async function projectDirectories(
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
	projectDirectories,
	readManifest,
	workspaceOwns,
	nativePackageName,
};
