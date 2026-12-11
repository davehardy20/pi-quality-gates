import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isWithinDirectory } from "../shared/path-utils.js";
import { createQueueStorage } from "./queue-storage.js";

const NORMAL_FILES = 10_000;
const NORMAL_BYTES = 4 * 1024 * 1024;
const RECOVERY_FILES = 100_000;
const RECOVERY_BYTES = 32 * 1024 * 1024;

export interface OverflowReference {
	version: 1;
	id: string;
	owner: string;
	root: string;
	generation: number;
	identity: string;
	total: number;
	remaining: number;
	blocked: number;
	recovery: boolean;
	file?: string;
	sha256?: string;
	error?: string;
}
interface Epoch {
	id: string;
	owner: string;
	root: string;
	generation: number;
	identity: string;
	original: string[];
	remaining: string[];
	blocked: string[];
	recovery: boolean;
}
const digest = (bytes: string | Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

export function createOverflowQueueStore(
	directory = join(homedir(), ".pi", "agent", "linter-queue"),
	dependencies?: { removeDirectory?: (path: string) => Promise<void> },
) {
	async function base(): Promise<string> {
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		const stat = await fs.lstat(directory);
		if (
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			(process.platform !== "win32" && stat.mode & 0o077)
		)
			throw new Error("Queue directory is not private");
		return fs.realpath(directory);
	}
	const storage = createQueueStorage(base, dependencies);
	const owner: string = randomUUID();

	async function boundedRead(file: string, max: number): Promise<Buffer> {
		const handle = await fs.open(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const before = await handle.stat();
			if (!before.isFile() || before.size > max)
				throw new Error("Queue source exceeds its bounds or is not regular");
			const bytes = Buffer.alloc(before.size + 1);
			let count = 0;
			while (count < bytes.length) {
				const read = await handle.read(
					bytes,
					count,
					bytes.length - count,
					count,
				);
				if (!read.bytesRead) break;
				count += read.bytesRead;
			}
			const after = await handle.stat();
			if (
				count !== before.size ||
				before.size !== after.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.ctimeMs !== after.ctimeMs
			)
				throw new Error("Queue source changed while reading");
			return bytes.subarray(0, count);
		} finally {
			await handle.close();
		}
	}
	async function save(epoch: Epoch): Promise<OverflowReference> {
		const bytes = JSON.stringify(epoch);
		const max = epoch.recovery ? RECOVERY_BYTES : NORMAL_BYTES;
		if (Buffer.byteLength(bytes) > max)
			throw new Error("Queue snapshot byte limit exceeded");
		const written = await storage.write(
			"epoch",
			epoch.owner,
			epoch.root,
			bytes,
		);
		return {
			version: 1,
			id: epoch.id,
			owner: epoch.owner,
			root: epoch.root,
			generation: epoch.generation,
			identity: epoch.identity,
			total: epoch.original.length,
			remaining: epoch.remaining.length,
			blocked: epoch.blocked.length,
			recovery: epoch.recovery,
			...written,
		};
	}
	function failed(ref: OverflowReference, error: string): OverflowReference {
		return { ...ref, error, remaining: Math.max(1, ref.remaining) };
	}
	async function create(
		root: string,
		generation: number,
		paths: Iterable<string>,
		recovery = false,
		persist = true,
		epochOwner = owner,
	): Promise<OverflowReference> {
		const hash = createHash("sha256");
		const original: string[] = [];
		let total = 0;
		let size = 0;
		let overflow = false;
		for (const path of paths) {
			const file = resolve(root, path);
			const row = `${JSON.stringify(file)}\n`;
			hash.update(row);
			total++;
			size += Buffer.byteLength(row);
			if (
				total > (recovery ? RECOVERY_FILES : NORMAL_FILES) ||
				size > (recovery ? RECOVERY_BYTES / 3 : NORMAL_BYTES / 3) ||
				file.length > 4096
			)
				overflow = true;
			if (!overflow) original.push(file);
		}
		if (total === 0)
			throw new Error("Overflow epoch requires at least one path");
		const identity = hash.digest("hex");
		const ref: OverflowReference = {
			version: 1,
			id: randomUUID(),
			owner: epochOwner,
			root,
			generation,
			identity,
			total,
			remaining: total,
			blocked: 0,
			recovery,
		};
		if (!persist)
			return failed(
				ref,
				"Snapshot deferred until incomplete coverage is recovered",
			);
		if (overflow)
			return failed(
				ref,
				"Queue capacity exceeded; recover the complete original path manifest",
			);
		const unique = [...new Set(original)].sort();
		try {
			return await save({
				id: ref.id,
				owner: ref.owner,
				root,
				generation,
				identity,
				original,
				remaining: unique,
				blocked: [],
				recovery,
			});
		} catch {
			return failed(
				ref,
				"Queue snapshot could not be saved; recover the complete original path manifest",
			);
		}
	}
	async function read(ref: OverflowReference): Promise<Epoch> {
		if (ref.error || !ref.file || !ref.sha256 || ref.version !== 1)
			throw new Error(
				"Queue coverage is incomplete; original manifest recovery required",
			);
		const root = await base();
		if (
			!isWithinDirectory(ref.file, root) ||
			(await fs.realpath(ref.file)) !== ref.file
		)
			throw new Error("Queue snapshot escaped private storage");
		const bytes = await boundedRead(
			ref.file,
			ref.recovery ? RECOVERY_BYTES : NORMAL_BYTES,
		);
		if (digest(bytes) !== ref.sha256)
			throw new Error("Queue snapshot integrity mismatch");
		const value: Epoch = JSON.parse(bytes.toString("utf8"));
		const limit = ref.recovery ? RECOVERY_FILES : NORMAL_FILES;
		if (
			value.id !== ref.id ||
			value.owner !== ref.owner ||
			value.root !== ref.root ||
			value.generation !== ref.generation ||
			value.identity !== ref.identity ||
			value.recovery !== ref.recovery ||
			!Array.isArray(value.original) ||
			value.original.length !== ref.total ||
			value.original.length > limit ||
			!Array.isArray(value.remaining) ||
			value.remaining.length !== ref.remaining ||
			!Array.isArray(value.blocked) ||
			value.blocked.length !== ref.blocked ||
			![...value.original, ...value.remaining, ...value.blocked].every(
				(path) =>
					typeof path === "string" &&
					path.length <= 4096 &&
					isAbsolute(path) &&
					resolve(path) === path,
			)
		)
			throw new Error("Invalid queue snapshot");
		const identity = createHash("sha256");
		for (const path of value.original)
			identity.update(`${JSON.stringify(path)}\n`);
		const originals = new Set(value.original);
		const remaining = new Set(value.remaining);
		if (
			identity.digest("hex") !== ref.identity ||
			value.remaining.some((path) => !originals.has(path)) ||
			value.blocked.some((path) => !remaining.has(path)) ||
			remaining.size !== value.remaining.length
		)
			throw new Error("Invalid queue coverage identity");
		return value;
	}
	async function next(
		ref: OverflowReference,
		includeBlocked = false,
	): Promise<string[]> {
		const epoch = await read(ref);
		const blocked = new Set(epoch.blocked);
		return epoch.remaining
			.filter((path) => includeBlocked || !blocked.has(path))
			.slice(0, 1000);
	}
	async function complete(
		ref: OverflowReference,
		attempted: string[],
		verified: string[],
		deleted: string[],
	): Promise<OverflowReference | null> {
		const epoch = await read(ref);
		const done = new Set([...verified, ...deleted]);
		const tried = new Set(attempted);
		epoch.remaining = epoch.remaining.filter((path) => !done.has(path));
		epoch.blocked = [
			...new Set([
				...epoch.blocked.filter((path) => !done.has(path)),
				...epoch.remaining.filter((path) => tried.has(path)),
			]),
		];
		if (!epoch.remaining.length) return null;
		return save(epoch);
	}
	async function saveMetadata(
		value: unknown,
	): Promise<{ file: string; sha256: string }> {
		const bytes = JSON.stringify(value);
		if (Buffer.byteLength(bytes) > 16 * 1024 * 1024)
			throw new Error("Queue ledger byte limit exceeded");
		if (
			!value ||
			typeof value !== "object" ||
			!("owner" in value) ||
			typeof value.owner !== "string" ||
			!("root" in value) ||
			typeof value.root !== "string"
		)
			throw new Error("Invalid queue ledger owner");
		return storage.write("ledger", value.owner, value.root, bytes);
	}
	async function readMetadata(ref: {
		file?: string;
		sha256?: string;
	}): Promise<unknown> {
		if (!ref.file || !ref.sha256) throw new Error("Queue ledger unavailable");
		const root = await base();
		if (
			!isWithinDirectory(ref.file, root) ||
			(await fs.realpath(ref.file)) !== ref.file
		)
			throw new Error("Queue ledger escaped private storage");
		const bytes = await boundedRead(ref.file, 16 * 1024 * 1024);
		if (digest(bytes) !== ref.sha256)
			throw new Error("Queue ledger integrity mismatch");
		return JSON.parse(bytes.toString("utf8"));
	}
	async function* manifestLines(
		file: string,
		signal?: AbortSignal,
	): AsyncGenerator<string> {
		signal?.throwIfAborted();
		const handle = await fs.open(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const before = await handle.stat();
			if (!before.isFile())
				throw new Error("Recovery manifest must be regular");
			const decoder = new StringDecoder("utf8");
			const buffer = Buffer.alloc(65536);
			let pending = "";
			let position = 0;
			while (true) {
				signal?.throwIfAborted();
				const { bytesRead } = await handle.read(
					buffer,
					0,
					buffer.length,
					position,
				);
				if (!bytesRead) break;
				position += bytesRead;
				pending += decoder.write(buffer.subarray(0, bytesRead));
				let end = pending.indexOf("\n");
				while (end >= 0) {
					const line = pending.slice(0, end).replace(/\r$/, "");
					if (line.length > 32768)
						throw new Error("Recovery line limit exceeded");
					if (line) {
						signal?.throwIfAborted();
						yield line;
					}
					pending = pending.slice(end + 1);
					end = pending.indexOf("\n");
				}
				if (pending.length > 32768)
					throw new Error("Recovery line limit exceeded");
			}
			pending += decoder.end();
			if (pending.length > 32768)
				throw new Error("Recovery line limit exceeded");
			if (pending.trim()) yield pending.replace(/\r$/, "");
			const after = await handle.stat();
			if (
				before.size !== after.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.ctimeMs !== after.ctimeMs ||
				position !== before.size
			)
				throw new Error("Recovery manifest changed during replay");
		} finally {
			await handle.close();
		}
	}
	async function discard(refs: OverflowReference[]): Promise<void> {
		const groups = new Map<string, OverflowReference[]>();
		for (const ref of refs) {
			const key = `${ref.owner}:${ref.root}`;
			const group = groups.get(key) ?? [];
			group.push(ref);
			groups.set(key, group);
		}
		for (const group of groups.values())
			await storage.discard(
				group[0].owner,
				group[0].root,
				group.flatMap((ref) => (ref.file ? [ref.file] : [])),
			);
	}

	async function replayEpoch(
		ref: OverflowReference,
		manifest: string,
		generation: number,
		signal?: AbortSignal,
	): Promise<OverflowReference[]> {
		const hash = createHash("sha256");
		let count = 0;
		let chunk: string[] = [];
		const chunks: OverflowReference[] = [];
		async function flush() {
			if (!chunk.length) return;
			const saved = await create(
				ref.root,
				generation,
				chunk,
				true,
				true,
				ref.owner,
			);
			if (saved.error) throw new Error(saved.error);
			chunks.push(saved);
			chunk = [];
			if (chunks.length > 10000)
				throw new Error("Recovery chunk limit exceeded");
		}
		try {
			for await (const line of manifestLines(manifest, signal)) {
				let raw: unknown;
				try {
					raw = JSON.parse(line);
				} catch {
					throw new Error("Malformed JSONL recovery manifest");
				}
				if (typeof raw !== "string" || raw.length > 4096 || !isAbsolute(raw))
					throw new Error("Recovery requires absolute JSON-string paths");
				const path = resolve(raw);
				hash.update(`${JSON.stringify(path)}\n`);
				count++;
				chunk.push(path);
				if (chunk.length === 1000) await flush();
			}
			await flush();
			if (count !== ref.total || hash.digest("hex") !== ref.identity)
				throw new Error("Recovery manifest does not cover the original epoch");
		} catch (error) {
			await discard(chunks);
			throw error;
		}
		return chunks;
	}
	return {
		create,
		read,
		next,
		complete,
		recover: replayEpoch,
		failed,
		saveMetadata,
		readMetadata,
		manifestLines,
		discard,
		owner,
		retireScope: storage.retireScope,
	};
}
export type OverflowQueueStore = ReturnType<typeof createOverflowQueueStore>;
export const overflowQueueLimits = {
	normalFiles: NORMAL_FILES,
	normalBytes: NORMAL_BYTES,
	recoveryFiles: RECOVERY_FILES,
	recoveryBytes: RECOVERY_BYTES,
} as const;
