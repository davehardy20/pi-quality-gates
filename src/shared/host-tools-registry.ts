import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const MAX_BYTES = 64 * 1024;
const INVALID =
	"Invalid global host tool registry; correct ~/.pi/host-tools.json";
const RESERVED = new Set(["__proto__", "prototype", "constructor"]);
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (
	value: unknown,
	keys: string[],
): value is Record<string, unknown> =>
	record(value) &&
	Object.keys(value).length === keys.length &&
	keys.every((key) => Object.hasOwn(value, key));
const version = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= 64 &&
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
const command = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= 4096 &&
	isAbsolute(value) &&
	![...value].some(
		(char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
	);

export function defaultHostToolsRegistryPath() {
	return join(homedir(), ".pi", "host-tools.json");
}

/** Unknown valid identifiers remain inert metadata, never executable protocols. */
export interface HostToolDescriptor {
	sharedCommand: string;
	baselineVersion: string;
}
export interface HostToolsRegistry {
	schemaVersion: 1;
	tools: Record<string, HostToolDescriptor>;
}

export function parseHostToolsRegistry(value: unknown): HostToolsRegistry {
	if (
		!exact(value, ["schemaVersion", "tools"]) ||
		value.schemaVersion !== 1 ||
		!record(value.tools)
	)
		throw Error(INVALID);
	const entries = Object.entries(value.tools);
	if (entries.length > 32) throw Error(INVALID);
	for (const [id, entry] of entries) {
		if (
			!/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
			RESERVED.has(id) ||
			!exact(entry, ["sharedCommand", "baselineVersion"]) ||
			!command(entry.sharedCommand) ||
			!version(entry.baselineVersion)
		)
			throw Error(INVALID);
	}
	const tools = value.tools as Record<string, HostToolDescriptor>;
	const cli = Object.hasOwn(value.tools, "pyright"),
		server = Object.hasOwn(value.tools, "pyright-langserver");
	if (
		cli !== server ||
		(cli &&
			tools.pyright.baselineVersion !==
				tools["pyright-langserver"].baselineVersion)
	)
		throw Error(INVALID);
	return {
		schemaVersion: 1,
		tools: Object.fromEntries(
			Object.entries(tools).map(([id, entry]) => [
				id,
				{
					sharedCommand: entry.sharedCommand,
					baselineVersion: entry.baselineVersion,
				},
			]),
		),
	};
}

/** No-follow, nonblocking reads bind the pathname and both descriptor snapshots. */
export function readHostToolsRegistry(
	path = defaultHostToolsRegistryPath(),
): HostToolsRegistry | undefined {
	let file: number | undefined;
	try {
		let before: Stats;
		try {
			before = lstatSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		if (!before.isFile() || before.size > MAX_BYTES) throw Error(INVALID);
		const uid =
			typeof process.getuid === "function" ? process.getuid() : undefined;
		if (
			process.platform === "win32" ||
			typeof uid !== "number" ||
			!Number.isSafeInteger(uid) ||
			uid < 0
		)
			throw Object.assign(
				Error(
					"Host tool registry ownership verification is unavailable on this platform",
				),
				{ code: "HOST_REGISTRY_OWNERSHIP_UNAVAILABLE" },
			);
		const owned = (stat: Stats) =>
			stat.uid === uid && (stat.mode & 0o022) === 0;
		if (!owned(before)) throw Error(INVALID);
		file = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const start = fstatSync(file);
		const same = (a: Stats, b: Stats) =>
			a.dev === b.dev &&
			a.ino === b.ino &&
			a.size === b.size &&
			a.mtimeMs === b.mtimeMs &&
			a.uid === b.uid &&
			a.mode === b.mode;
		if (!start.isFile() || !owned(start) || !same(before, start))
			throw Error(INVALID);
		const bytes = Buffer.alloc(MAX_BYTES + 1);
		let size = 0;
		while (size < bytes.length) {
			const count = readSync(file, bytes, size, bytes.length - size, size);
			if (!count) break;
			size += count;
		}
		const after = fstatSync(file),
			current = lstatSync(path);
		if (
			size > MAX_BYTES ||
			size !== start.size ||
			!after.isFile() ||
			!current.isFile() ||
			!owned(after) ||
			!owned(current) ||
			!same(start, after) ||
			!same(after, current)
		)
			throw Error(INVALID);
		return parseHostToolsRegistry(
			JSON.parse(bytes.subarray(0, size).toString("utf8")),
		);
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code ===
			"HOST_REGISTRY_OWNERSHIP_UNAVAILABLE"
		)
			throw error;
		throw Error(INVALID);
	} finally {
		if (file !== undefined) closeSync(file);
	}
}
