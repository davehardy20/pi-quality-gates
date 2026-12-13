import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
	deniedHostCandidate,
	hostProbeEnvironment,
	projectBoundary,
} from "./host-node-path.js";
import {
	type HostToolDescriptor,
	parseHostToolsRegistry,
} from "./host-tools-registry.js";

export interface OfficialNodeHostToolOptions {
	cwd?: string;
	excludedRoots?: string[];
	env?: NodeJS.ProcessEnv;
}
export interface ResolvedOfficialNodeHostTool {
	tool: string;
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	requestedCommand: string;
	entryPath: string;
	interpreter: string;
	packageRoot: string;
	packageName: string;
	packageVersion: string;
	versionEvidence: "package-manifest";
	baselineVersion: string;
	baselineDrift: boolean;
	companion?: ResolvedOfficialNodeHostTool;
}

export const NODE_HOST_TOOL_IDS = Object.freeze([
	"pyright",
	"pyright-langserver",
	"typescript-language-server",
]);
const protocols: Readonly<
	Record<string, { packageName: string; entries: string[] }>
> = Object.freeze({
	pyright: { packageName: "pyright", entries: ["index.js"] },
	"pyright-langserver": {
		packageName: "pyright",
		entries: ["langserver.index.js"],
	},
	"typescript-language-server": {
		packageName: "typescript-language-server",
		entries: ["lib/cli.mjs", "lib/cli.js"],
	},
});
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][\w.-]+)?$/;
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const safePath = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= 4096 &&
	isAbsolute(value) &&
	![...value].some(
		(char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
	);
const fail = (
	message = "Invalid official Node host tool package",
	code = "HOST_NODE_INVALID",
) => Object.assign(Error(message), { code });

function packageManifest(path: string): Record<string, unknown> {
	let fd: number | undefined;
	try {
		const before = lstatSync(path);
		if (!before.isFile() || before.size > 65536) throw fail();
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const start = fstatSync(fd),
			same = (a: Stats, b: Stats) =>
				a.dev === b.dev &&
				a.ino === b.ino &&
				a.size === b.size &&
				a.mtimeMs === b.mtimeMs;
		if (!start.isFile() || !same(before, start)) throw fail();
		const bytes = Buffer.alloc(65537);
		let size = 0;
		while (size < bytes.length) {
			const count = readSync(fd, bytes, size, bytes.length - size, size);
			if (!count) break;
			size += count;
		}
		const after = fstatSync(fd),
			current = lstatSync(path);
		if (
			size > 65536 ||
			size !== start.size ||
			!after.isFile() ||
			!current.isFile() ||
			!same(start, after) ||
			!same(after, current)
		)
			throw fail();
		const value: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
		if (!record(value)) throw fail();
		return value;
	} catch {
		throw fail();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function resolveEntry(
	id: string,
	descriptor: HostToolDescriptor,
	options: OfficialNodeHostToolOptions,
): ResolvedOfficialNodeHostTool {
	const protocol = protocols[id];
	const cwdRoot = projectBoundary(options.cwd ?? process.cwd());
	const roots = [
		...(options.excludedRoots ?? []),
		...(cwdRoot === parse(cwdRoot).root ? [] : [cwdRoot]),
	].map((root) => {
		try {
			return realpathSync.native(root);
		} catch {
			return resolve(root);
		}
	});
	const admitted = (path: string) =>
		!deniedHostCandidate(path) &&
		!roots.some((root) => deniedHostCandidate(path, root));
	if (!admitted(descriptor.sharedCommand))
		throw fail(
			"Node host tool path is controlled by a project or untrusted bin directory",
		);
	const entryPath = realpathSync.native(descriptor.sharedCommand);
	if (!safePath(entryPath) || !lstatSync(entryPath).isFile()) throw fail();
	const relativeEntry = protocol.entries.find((entry) =>
		entryPath.endsWith(`${sep}${entry.split("/").join(sep)}`),
	);
	if (!relativeEntry) throw fail();
	let packageRoot = entryPath;
	for (let index = 0; index < relativeEntry.split("/").length; index++)
		packageRoot = dirname(packageRoot);
	const manifest = packageManifest(join(packageRoot, "package.json"));
	const declared =
		record(manifest?.bin) && Object.hasOwn(manifest.bin, id)
			? manifest.bin[id]
			: typeof manifest?.bin === "string" && id === protocol.packageName
				? manifest.bin
				: undefined;
	if (
		manifest?.name !== protocol.packageName ||
		typeof manifest.version !== "string" ||
		manifest.version.length > 64 ||
		!VERSION.test(manifest.version) ||
		typeof declared !== "string" ||
		![relativeEntry, `./${relativeEntry}`].includes(declared)
	)
		throw fail();
	const declaredPath = `${packageRoot}${sep}${declared}`;
	if (
		!admitted(declaredPath) ||
		realpathSync.native(declaredPath) !== entryPath ||
		entryPath !== join(packageRoot, ...relativeEntry.split("/"))
	)
		throw fail();
	accessSync(entryPath, constants.R_OK);
	return {
		tool: id,
		command: process.execPath,
		args: [entryPath],
		env: hostProbeEnvironment(options.env ?? process.env),
		requestedCommand: descriptor.sharedCommand,
		entryPath,
		interpreter: process.execPath,
		packageRoot,
		packageName: protocol.packageName,
		packageVersion: manifest.version,
		versionEvidence: "package-manifest",
		baselineVersion: descriptor.baselineVersion,
		baselineDrift: descriptor.baselineVersion !== manifest.version,
	};
}

/** Known IDs only. Callers append their original LSP arguments to the returned base args. */
export function resolveOfficialNodeHostTool(
	id: string,
	registry: unknown,
	options: OfficialNodeHostToolOptions = {},
): ResolvedOfficialNodeHostTool {
	if (!Object.hasOwn(protocols, id))
		throw fail("Unsupported official Node host tool protocol");
	const validated = parseHostToolsRegistry(registry),
		descriptor = validated.tools[id];
	if (!descriptor) throw fail("Official Node host tool is not managed");
	const result = resolveEntry(id, descriptor, options);
	if (id === "pyright" || id === "pyright-langserver") {
		const companionId = id === "pyright" ? "pyright-langserver" : "pyright";
		const companion = resolveEntry(
			companionId,
			validated.tools[companionId],
			options,
		);
		if (
			result.packageRoot !== companion.packageRoot ||
			result.packageVersion !== companion.packageVersion
		)
			throw fail(
				"Pyright CLI and language server must use the same physical package",
				"HOST_NODE_PAIR_MISMATCH",
			);
		result.companion = companion;
	}
	return result;
}
