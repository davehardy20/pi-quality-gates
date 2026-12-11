import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
	createOverflowQueueStore,
	type OverflowQueueStore,
	type OverflowReference,
} from "./overflow-queue.js";

export interface OverflowLedgerHead {
	version: 1;
	root: string;
	owner: string;
	generation: number;
	identity: string;
	epochs: number;
	total: number;
	remaining: number;
	ready: number;
	file?: string;
	sha256?: string;
	error?: string;
	cleanupPending?: boolean;
}
const seed = createHash("sha256")
	.update("linter-overflow-ledger-v1")
	.digest("hex");
function appendIdentity(
	prior: string,
	identity: string,
	total: number,
): string {
	return createHash("sha256")
		.update(`${prior}\n${identity}:${total}\n`)
		.digest("hex");
}
function summary(
	root: string,
	generation: number,
	epochs: OverflowReference[],
	owner: string,
): OverflowLedgerHead {
	let identity = seed;
	for (const epoch of epochs)
		identity = appendIdentity(identity, epoch.identity, epoch.total);
	return {
		version: 1,
		owner,
		root,
		generation,
		identity,
		epochs: epochs.length,
		total: epochs.reduce((n, e) => n + e.total, 0),
		remaining: epochs.reduce((n, e) => n + e.remaining, 0),
		ready: epochs.reduce(
			(n, e) => n + (e.error ? 0 : e.remaining - e.blocked),
			0,
		),
	};
}

/**
 * Persistent obligations. Completing an earlier epoch never covers later edits.
 * Snapshot reads (including next/ids/complete) reject corruption and retain the
 * current head. Callers must markFailed(root, generation) and persist the returned
 * unknown-coverage head; only complete original-manifest recovery can repair it.
 */
export function createOverflowLedger(
	store: OverflowQueueStore = createOverflowQueueStore(),
) {
	async function save(
		root: string,
		generation: number,
		epochs: OverflowReference[],
		ledgerOwner = epochs[0]?.owner ?? store.owner,
	): Promise<OverflowLedgerHead | null> {
		const head = summary(root, generation, epochs, ledgerOwner);
		let written: OverflowLedgerHead;
		try {
			if (epochs.length > 10000) throw new Error("ledger capacity");
			written = {
				...head,
				...(await store.saveMetadata({
					version: 1,
					root,
					owner: ledgerOwner,
					epochs,
				})),
			};
		} catch {
			return {
				...head,
				ready: 0,
				error:
					"Queue ledger unavailable; replay the complete outstanding epoch manifests",
			};
		}
		try {
			await store.retireScope(
				ledgerOwner,
				root,
				epochs.length
					? [
							written.file ?? "",
							...epochs.flatMap((e) => (e.file ? [e.file] : [])),
						]
					: [],
			);
		} catch {
			return {
				...written,
				ready: 0,
				cleanupPending: true,
				error: "Queue retirement unconfirmed; repair storage before recovery",
			};
		}
		return epochs.length ? written : null;
	}
	async function read(head: OverflowLedgerHead): Promise<OverflowReference[]> {
		if (head.error) throw new Error(head.error);
		const raw = await store.readMetadata(head);
		if (
			!raw ||
			typeof raw !== "object" ||
			!("version" in raw) ||
			raw.version !== 1 ||
			!("root" in raw) ||
			raw.root !== head.root ||
			!("owner" in raw) ||
			raw.owner !== head.owner ||
			!("epochs" in raw) ||
			!Array.isArray(raw.epochs) ||
			raw.epochs.length > 10000
		)
			throw new Error("Invalid queue ledger");
		const epochs = raw.epochs as OverflowReference[];
		if (
			!epochs.every(
				(e) =>
					e &&
					e.version === 1 &&
					typeof e.id === "string" &&
					typeof e.identity === "string" &&
					/^[a-f0-9]{64}$/.test(e.identity) &&
					e.root === head.root &&
					e.owner === head.owner &&
					Number.isSafeInteger(e.total) &&
					e.total > 0 &&
					Number.isSafeInteger(e.remaining) &&
					e.remaining > 0 &&
					e.remaining <= e.total &&
					Number.isSafeInteger(e.blocked) &&
					e.blocked >= 0 &&
					e.blocked <= e.remaining,
			)
		)
			throw new Error("Invalid queue epoch descriptor");
		const expected = summary(head.root, head.generation, epochs, head.owner);
		if (
			expected.identity !== head.identity ||
			expected.epochs !== head.epochs ||
			expected.total !== head.total ||
			expected.remaining !== head.remaining ||
			expected.ready !== head.ready
		)
			throw new Error("Queue ledger identity mismatch");
		return epochs;
	}
	function failed(head: OverflowLedgerHead): OverflowLedgerHead {
		return {
			...head,
			ready: 0,
			error:
				"Queue coverage is unknown; replay all outstanding original epoch manifests",
		};
	}
	async function ingestUncoordinated(
		head: OverflowLedgerHead | null,
		root: string,
		generation: number,
		paths: Iterable<string>,
	): Promise<OverflowLedgerHead> {
		const epoch = await store.create(
			root,
			generation,
			paths,
			false,
			!head?.error,
			head?.owner ?? store.owner,
		);
		if (!head) {
			const saved = await save(root, generation, [epoch]);
			if (!saved) throw new Error("Empty overflow epoch");
			return saved;
		}
		if (head.root !== root) throw new Error("Cannot combine queue roots");
		try {
			if (head.error) throw new Error(head.error);
			const saved = await save(root, generation, [
				...(await read(head)),
				epoch,
			]);
			if (!saved) throw new Error("Empty overflow ledger");
			return saved;
		} catch {
			return {
				version: 1,
				owner: head.owner,
				root,
				generation,
				identity: appendIdentity(head.identity, epoch.identity, epoch.total),
				epochs: head.epochs + 1,
				total: head.total + epoch.total,
				remaining: head.remaining + epoch.remaining,
				ready: 0,
				error:
					"Queue ledger unavailable; replay every outstanding epoch, including later edits",
			};
		}
	}
	async function next(
		head: OverflowLedgerHead,
		includeBlocked = false,
	): Promise<string[]> {
		for (const epoch of await read(head)) {
			if (epoch.error) continue;
			const paths = await store.next(epoch, includeBlocked);
			if (paths.length) return paths;
		}
		return [];
	}
	async function ids(head: OverflowLedgerHead): Promise<string[]> {
		return (await read(head)).map((e) => e.id);
	}
	async function completeUncoordinated(
		head: OverflowLedgerHead,
		snapshotIds: string[],
		attempted: string[],
		verified: string[],
		deleted: string[],
		generation: number,
	): Promise<OverflowLedgerHead | null> {
		const eligible = new Set(snapshotIds);
		const epochs: OverflowReference[] = [];
		for (const epoch of await read(head)) {
			if (!eligible.has(epoch.id) || epoch.error) {
				epochs.push(epoch);
				continue;
			}
			const result = await store.complete(epoch, attempted, verified, deleted);
			if (result) epochs.push(result);
		}
		return save(head.root, generation, epochs, head.owner);
	}
	async function recoverUncoordinated(
		head: OverflowLedgerHead,
		manifest: string,
		generation: number,
		epochId?: string,
		signal?: AbortSignal,
	): Promise<OverflowLedgerHead | null> {
		if (epochId) {
			const epochs = await read(head);
			const index = epochs.findIndex((e) => e.id === epochId);
			if (index < 0) throw new Error("Unknown overflow epoch");
			const recovered = await store.recover(
				epochs[index],
				manifest,
				generation,
				signal,
			);
			return save(
				head.root,
				generation,
				[...epochs.slice(0, index), ...recovered, ...epochs.slice(index + 1)],
				head.owner,
			);
		}
		// Full ledger recovery is a streamed sequence of original epoch manifests.
		// {"epoch":true} separates epochs; a one-epoch manifest needs no header.
		let identity = seed;
		let count = 0;
		let epochs = 0;
		let leafCount = 0;
		let leaf = createHash("sha256");
		let started = false;
		let chunk: string[] = [];
		const recovered: OverflowReference[] = [];
		async function flush() {
			if (!chunk.length) return;
			const ref = await store.create(
				head.root,
				generation,
				chunk,
				true,
				true,
				head.owner,
			);
			if (ref.error) throw new Error(ref.error);
			recovered.push(ref);
			chunk = [];
			if (recovered.length > 10000)
				throw new Error("Recovery chunk count exceeded");
		}
		function finishEpoch() {
			if (!started) return;
			identity = appendIdentity(identity, leaf.digest("hex"), leafCount);
			epochs++;
			leaf = createHash("sha256");
			leafCount = 0;
			started = false;
		}
		try {
			for await (const line of store.manifestLines(manifest, signal)) {
				let raw: unknown;
				try {
					raw = JSON.parse(line);
				} catch {
					throw new Error("Malformed JSONL recovery manifest");
				}
				if (
					raw &&
					typeof raw === "object" &&
					"epoch" in raw &&
					raw.epoch === true
				) {
					finishEpoch();
					continue;
				}
				if (
					typeof raw !== "string" ||
					raw.length > 4096 ||
					resolve(raw) !== raw
				)
					throw new Error("Recovery requires absolute JSON-string paths");
				const path = resolve(raw);
				started = true;
				leaf.update(`${JSON.stringify(path)}\n`);
				leafCount++;
				count++;
				chunk.push(path);
				if (chunk.length === 1000) await flush();
			}
			finishEpoch();
			await flush();
			signal?.throwIfAborted();
			if (
				identity !== head.identity ||
				epochs !== head.epochs ||
				count !== head.total
			)
				throw new Error("Recovery does not cover all outstanding epochs");
		} catch (error) {
			await store.discard(recovered);
			throw error;
		}
		return save(head.root, generation, recovered, head.owner);
	}
	const roots = new Map<
		string,
		{ generation: number; head: OverflowLedgerHead | null }
	>();
	const tails = new Map<string, Promise<unknown>>();
	async function locked<T>(
		root: string,
		operation: () => Promise<T>,
	): Promise<T> {
		const pending = (tails.get(root) ?? Promise.resolve())
			.catch(() => undefined)
			.then(operation);
		tails.set(root, pending);
		try {
			return await pending;
		} finally {
			if (tails.get(root) === pending) tails.delete(root);
		}
	}
	async function attach(
		root: string,
		generation: number,
		head: OverflowLedgerHead | null,
	): Promise<void> {
		await locked(root, async () => {
			if (head && head.root !== root)
				throw new Error("Cannot attach foreign queue root");
			const prior = roots.get(root);
			if (prior && generation < prior.generation)
				throw new Error("Stale queue generation");
			if (prior && generation === prior.generation) {
				if (JSON.stringify(head) !== JSON.stringify(prior.head))
					throw new Error("Cannot replace an attached queue generation");
				return;
			}
			roots.set(root, { generation, head });
		});
	}

	function current(
		root: string,
		generation: number,
	): OverflowLedgerHead | null {
		const state = roots.get(root);
		if (!state || state.generation !== generation)
			throw new Error("Stale queue generation");
		return state.head;
	}
	async function transition(
		root: string,
		generation: number,
		operation: (
			head: OverflowLedgerHead | null,
		) => Promise<OverflowLedgerHead | null>,
	): Promise<OverflowLedgerHead | null> {
		return locked(root, async () => {
			const state = roots.get(root);
			if (!state)
				throw new Error("Queue root must be attached before transitions");
			if (state.generation !== generation)
				throw new Error("Stale queue generation");
			state.head = await operation(state.head);
			roots.set(root, state);
			return state.head;
		});
	}
	async function ingest(
		head: OverflowLedgerHead | null,
		root: string,
		generation: number,
		paths: Iterable<string>,
	): Promise<OverflowLedgerHead> {
		if (head && head.root !== root)
			throw new Error("Cannot combine queue roots");
		const result = await transition(root, generation, (current) =>
			ingestUncoordinated(current, root, generation, paths),
		);
		if (!result) throw new Error("Empty ingested ledger");
		return result;
	}
	async function complete(
		head: OverflowLedgerHead,
		snapshotIds: string[],
		attempted: string[],
		verified: string[],
		deleted: string[],
		generation: number,
	): Promise<OverflowLedgerHead | null> {
		return transition(head.root, generation, (current) =>
			current
				? completeUncoordinated(
						current,
						snapshotIds,
						attempted,
						verified,
						deleted,
						generation,
					)
				: Promise.resolve(null),
		);
	}
	async function recover(
		head: OverflowLedgerHead,
		manifest: string,
		generation: number,
		epochId?: string,
		signal?: AbortSignal,
	): Promise<OverflowLedgerHead | null> {
		return transition(head.root, generation, (current) =>
			current
				? recoverUncoordinated(current, manifest, generation, epochId, signal)
				: Promise.resolve(null),
		);
	}
	async function markFailed(
		root: string,
		generation: number,
	): Promise<OverflowLedgerHead | null> {
		return transition(root, generation, (head) =>
			Promise.resolve(head ? failed(head) : null),
		);
	}
	return {
		ingest,
		next,
		ids,
		complete,
		recover,
		failed,
		read,
		attach,
		current,
		markFailed,
	};
}
export type OverflowLedger = ReturnType<typeof createOverflowLedger>;
