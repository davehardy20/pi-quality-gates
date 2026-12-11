import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";

const tails = new Map<string, Promise<unknown>>();
const pendingMemory = new Map<string, string[]>();
async function locked<T>(key: string, operation: () => Promise<T>): Promise<T> {
	const next = (tails.get(key) ?? Promise.resolve())
		.catch(() => undefined)
		.then(operation);
	tails.set(key, next);
	try {
		return await next;
	} finally {
		if (tails.get(key) === next) tails.delete(key);
	}
}
const hash = (root: string) =>
	createHash("sha256").update(root).digest("hex").slice(0, 12);
interface Scope {
	root: string;
	key: string;
	suffix: string;
	journal: string;
	temporary: string;
}

/** One logical coordinator per head. Journaled retirement precedes deletion;
 * pending retirement blocks later writes for that queue owner/root. */
export function createQueueStorage(
	base: () => Promise<string>,
	dependencies?: { removeDirectory?: (path: string) => Promise<void> },
) {
	async function scope(owner: string, directory: string): Promise<Scope> {
		if (!/^[a-f0-9-]{36}$/.test(owner)) throw new Error("Invalid queue owner");
		const root = await base();
		const suffix = `${owner}-${hash(directory)}`;
		const key = join(root, suffix);
		return {
			root,
			key,
			suffix,
			journal: join(root, `.retirements-${suffix}.json`),
			temporary: join(root, `.retirements-${suffix}.pending`),
		};
	}
	function owned(value: Scope, path: string): boolean {
		return (
			dirname(path) === value.root &&
			new RegExp(`^(epoch|ledger)-${value.suffix}-[A-Za-z0-9]+$`).test(
				basename(path),
			)
		);
	}
	async function pending(value: Scope): Promise<string[]> {
		let handle: Awaited<ReturnType<typeof fs.open>>;
		try {
			handle = await fs.open(
				value.journal,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		try {
			const before = await handle.stat();
			if (!before.isFile() || before.size > 32 * 1024 * 1024)
				throw new Error("Invalid queue retirement journal");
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
				throw new Error("Queue retirement journal changed");
			const data: unknown = JSON.parse(
				bytes.subarray(0, count).toString("utf8"),
			);
			if (
				!Array.isArray(data) ||
				data.length > 20002 ||
				!data.every((path) => typeof path === "string" && owned(value, path))
			)
				throw new Error("Foreign queue retirement target");
			return data;
		} finally {
			await handle.close();
		}
	}
	async function journal(value: Scope, dirs: string[]): Promise<void> {
		const data = JSON.stringify(dirs);
		if (Buffer.byteLength(data) > 32 * 1024 * 1024)
			throw new Error("Queue retirement journal limit exceeded");
		const handle = await fs.open(
			value.temporary,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK,
			0o600,
		);
		try {
			if (!(await handle.stat()).isFile())
				throw new Error("Nonregular retirement journal");
			await handle.truncate(0);
			await handle.writeFile(data);
		} finally {
			await handle.close();
		}
		await fs.rename(value.temporary, value.journal);
	}
	async function drain(value: Scope): Promise<void> {
		const disk = await pending(value);
		const memory = pendingMemory.get(value.key) ?? [];
		const dirs = [...new Set([...disk, ...memory])];
		if (dirs.length > 20002 || dirs.some((dir) => !owned(value, dir)))
			throw new Error("Queue retirement bounds exceeded");
		if (memory.length) await journal(value, dirs);
		for (const dir of dirs) {
			try {
				const stat = await fs.lstat(dir);
				if (
					!stat.isDirectory() ||
					stat.isSymbolicLink() ||
					(await fs.realpath(dir)) !== dir
				)
					throw new Error("Foreign queue retirement target");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			await (
				dependencies?.removeDirectory ??
				((path: string) => fs.rm(path, { recursive: true, force: false }))
			)(dir);
		}
		if (dirs.length) await fs.unlink(value.journal);
		pendingMemory.delete(value.key);
	}
	async function retire(value: Scope, dirs: string[]): Promise<void> {
		pendingMemory.set(value.key, [
			...new Set([...(pendingMemory.get(value.key) ?? []), ...dirs]),
		]);
		await drain(value);
	}
	async function write(
		kind: "epoch" | "ledger",
		owner: string,
		directory: string,
		bytes: string,
	): Promise<{ file: string; sha256: string }> {
		const value = await scope(owner, directory);
		return locked(value.key, async () => {
			await drain(value);
			const dir = await fs.mkdtemp(
				join(value.root, `${kind}-${value.suffix}-`),
			);
			try {
				const file = join(dir, "state.json");
				await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
				return {
					file,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				};
			} catch (error) {
				try {
					await retire(value, [dir]);
				} catch {
					/* ownership remains in pendingMemory/journal; future writes refuse */
				}
				throw error;
			}
		});
	}
	async function retireScope(
		owner: string,
		directory: string,
		keepFiles: string[],
	): Promise<void> {
		const value = await scope(owner, directory);
		await locked(value.key, async () => {
			await drain(value);
			const keep = new Set(keepFiles.map((file) => dirname(file)));
			const directoryHandle = await fs.opendir(value.root);
			let batch: string[] = [];
			for await (const entry of directoryHandle) {
				const dir = join(value.root, entry.name);
				if (!owned(value, dir) || keep.has(dir)) continue;
				batch.push(dir);
				if (batch.length === 1000) {
					await retire(value, batch);
					batch = [];
				}
			}
			if (batch.length) await retire(value, batch);
		});
	}
	async function discard(
		owner: string,
		directory: string,
		files: string[],
	): Promise<void> {
		const value = await scope(owner, directory);
		await locked(value.key, () =>
			retire(
				value,
				files.map((file) => dirname(file)),
			),
		);
	}
	return { write, retireScope, discard };
}
