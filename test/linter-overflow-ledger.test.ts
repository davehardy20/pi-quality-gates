import {
	promises as fs,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOverflowLedger } from "../src/linter/overflow-ledger.js";
import { createOverflowQueueStore } from "../src/linter/overflow-queue.js";

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Fixture requires a value");
	return value;
}

const roots: string[] = [];
async function fixture(dependencies?: {
	removeDirectory?: (path: string) => Promise<void>;
}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-overflow-")));
	roots.push(root);
	const directory = join(root, "private");
	const store = createOverflowQueueStore(directory, dependencies);
	const ledger = createOverflowLedger(store);
	await ledger.attach(root, 1, null);
	return { root, directory, store, ledger };
}
function manifest(file: string, paths: string[]) {
	writeFileSync(
		file,
		paths.map((path) => `${JSON.stringify(path)}\n`).join(""),
	);
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("bounded overflow coverage ledger", () => {
	it("rejects empty ingestion without persisting or changing existing obligations", async () => {
		const f = await fixture();
		await expect(f.ledger.ingest(null, f.root, 1, [])).rejects.toThrow(
			"at least one path",
		);
		expect(f.ledger.current(f.root, 1)).toBeNull();
		await expect(fs.access(f.directory)).rejects.toMatchObject({
			code: "ENOENT",
		});
		const file = join(f.root, "a.ts");
		const head = await f.ledger.ingest(null, f.root, 1, [file]);
		const before = await fs.readdir(f.directory, { recursive: true });
		await expect(f.ledger.ingest(head, f.root, 1, [])).rejects.toThrow(
			"at least one path",
		);
		expect(f.ledger.current(f.root, 1)).toEqual(head);
		expect(await fs.readdir(f.directory, { recursive: true })).toEqual(before);
		expect(await f.ledger.next(head)).toEqual([file]);
	});
	it("retains the head on corrupt epoch reads until the caller marks unknown coverage and replays", async () => {
		const f = await fixture();
		const file = join(f.root, "a.ts");
		let head = await f.ledger.ingest(null, f.root, 1, [file]);
		const ids = await f.ledger.ids(head);
		const epoch = (await f.ledger.read(head))[0];
		writeFileSync(required(epoch.file), "corrupt epoch");
		await expect(f.ledger.next(head)).rejects.toThrow();
		await expect(
			f.ledger.complete(head, ids, [file], [file], [], 1),
		).rejects.toThrow();
		expect(f.ledger.current(f.root, 1)).toEqual(head);
		head = required(await f.ledger.markFailed(f.root, 1));
		expect(head.error).toBeDefined();
		expect(head.remaining).toBe(1);
		expect(head.ready).toBe(0);
		const replay = join(f.root, "replay.jsonl");
		manifest(replay, [file]);
		head = required(await f.ledger.recover(head, replay, 1));
		expect(await f.ledger.next(head)).toEqual([file]);
		expect(
			await f.ledger.complete(
				head,
				await f.ledger.ids(head),
				[file],
				[file],
				[],
				1,
			),
		).toBeNull();
	});

	it("discards the last staged recovery chunk when cancellation arrives during its write", async () => {
		const f = await fixture();
		const abort = new AbortController();
		let cancelAtFlush = false;
		const ledger = createOverflowLedger({
			...f.store,
			create: async (...args: Parameters<typeof f.store.create>) => {
				const ref = await f.store.create(...args);
				if (cancelAtFlush && args[3]) abort.abort();
				return ref;
			},
		});
		await ledger.attach(f.root, 1, null);
		const file = join(f.root, "a.ts");
		let head = await ledger.ingest(null, f.root, 1, [file]);
		head = required(await ledger.markFailed(f.root, 1));
		const replay = join(f.root, "replay.jsonl");
		manifest(replay, [file]);
		const before = readdirSync(f.directory)
			.filter((name) => !name.startsWith("."))
			.sort();
		cancelAtFlush = true;
		await expect(
			ledger.recover(head, replay, 1, undefined, abort.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(ledger.current(f.root, 1)).toEqual(head);
		expect(
			readdirSync(f.directory)
				.filter((name) => !name.startsWith("."))
				.sort(),
		).toEqual(before);
		cancelAtFlush = false;
		head = required(await ledger.recover(head, replay, 1));
		expect(await ledger.next(head)).toEqual([file]);
	});

	it("preserves original duplicate/order identity and drains bounded unique paths", async () => {
		const f = await fixture();
		const a = join(f.root, "a.ts"),
			b = join(f.root, "b.ts");
		const ref = await f.store.create(f.root, 1, [b, a, b]);
		expect((await f.store.read(ref)).original).toEqual([b, a, b]);
		expect(await f.store.next(ref)).toEqual([a, b]);
		expect(statSync(required(ref.file)).mode & 0o777).toBe(0o600);
		expect(statSync(join(required(ref.file), "..")).mode & 0o777).toBe(0o700);
		const updated = await f.store.complete(ref, [a], [a], []);
		expect(updated?.remaining).toBe(1);
		expect(await f.store.next(required(updated))).toEqual([b]);
		expect(await f.store.next(ref)).toEqual([a, b]);
	});
	it("never lets older clean evidence discharge a later same-path edit", async () => {
		const f = await fixture();
		const file = join(f.root, "a.ts");
		const first = await f.ledger.ingest(null, f.root, 1, [file]);
		const captured = await f.ledger.ids(first);
		const second = await f.ledger.ingest(first, f.root, 1, [file]);
		const remaining = await f.ledger.complete(
			second,
			captured,
			[file],
			[file],
			[],
			1,
		);
		expect(remaining?.epochs).toBe(1);
		expect(remaining?.remaining).toBe(1);
	});
	it("recovers a failed E0 without removing a later E1 obligation", async () => {
		const f = await fixture();
		const original = Array.from({ length: 10001 }, (_, i) =>
			join(f.root, `a${i}.ts`),
		);
		const extra = join(f.root, "later.ts");
		let head = await f.ledger.ingest(null, f.root, 1, original);
		const e0 = (await f.ledger.read(head))[0];
		expect(e0.error).toBeDefined();
		head = await f.ledger.ingest(head, f.root, 1, [extra]);
		const e1 = (await f.ledger.read(head))[1];
		const path = join(f.root, "manifest.jsonl");
		manifest(path, original);
		head = required(await f.ledger.recover(head, path, 1, e0.id));
		const eligible = (await f.ledger.ids(head)).filter((id) => id !== e1.id);
		const remaining = await f.ledger.complete(
			head,
			eligible,
			original,
			original,
			[],
			1,
		);
		expect(remaining?.epochs).toBe(1);
		expect(await f.ledger.next(required(remaining))).toEqual([extra]);
	});
	it("holds failed attempts until affirmative coverage or observed deletion", async () => {
		const f = await fixture();
		const file = join(f.root, "failed.ts");
		let head = await f.ledger.ingest(null, f.root, 1, [file]);
		head = required(
			await f.ledger.complete(
				head,
				await f.ledger.ids(head),
				[file],
				[],
				[],
				1,
			),
		);
		expect(head.remaining).toBe(1);
		expect(head.ready).toBe(0);
		expect(await f.ledger.next(head)).toEqual([]);
		expect(await f.ledger.next(head, true)).toEqual([file]);
		expect(
			await f.ledger.complete(
				head,
				await f.ledger.ids(head),
				[file],
				[],
				[file],
				1,
			),
		).toBeNull();
	});
	it("retains barriers across snapshot corruption and complete replay, including later failures", async () => {
		const f = await fixture();
		const a = join(f.root, "a.ts"),
			b = join(f.root, "b.ts");
		let head = await f.ledger.ingest(null, f.root, 1, [a]);
		writeFileSync(required(head.file), "corrupt");
		head = await f.ledger.ingest(head, f.root, 1, [b]);
		expect(head.error).toBeDefined();
		expect(head.epochs).toBe(2);
		const incomplete = join(f.root, "incomplete.jsonl");
		manifest(incomplete, [a]);
		await expect(f.ledger.recover(head, incomplete, 1)).rejects.toThrow(
			"all outstanding epochs",
		);
		const complete = join(f.root, "complete.jsonl");
		writeFileSync(
			complete,
			`${JSON.stringify({ epoch: true })}\n${JSON.stringify(a)}\n${JSON.stringify({ epoch: true })}\n${JSON.stringify(b)}\n`,
		);
		const recovered = required(await f.ledger.recover(head, complete, 1));
		expect(recovered.remaining).toBe(2);
		expect(
			await f.ledger.complete(
				recovered,
				await f.ledger.ids(recovered),
				[a, b],
				[a, b],
				[],
				1,
			),
		).toBeNull();
	});
	it("keeps digest/count obligations when snapshots cannot be written", async () => {
		const f = await fixture();
		writeFileSync(f.directory, "not a directory");
		const file = join(f.root, "a.ts");
		const head = await f.ledger.ingest(null, f.root, 1, [file]);
		expect(head.error).toBeDefined();
		rmSync(f.directory);
		mkdirSync(f.directory, { mode: 0o700 });
		const path = join(f.root, "replay.jsonl");
		manifest(path, [file]);
		await f.ledger.attach(f.root, 2, head);
		const recovered = await f.ledger.recover(head, path, 2);
		expect(recovered?.remaining).toBe(1);
	});
	it("streams recovery beyond the old100000-path bound in fixed chunks", async () => {
		const f = await fixture();
		const paths = Array.from({ length: 100001 }, (_, i) =>
			join(f.root, `${i}.ts`),
		);
		const head = await f.ledger.ingest(null, f.root, 1, paths);
		const path = join(f.root, "large.jsonl");
		manifest(path, paths);
		await f.ledger.attach(f.root, 2, head);
		const recovered = required(await f.ledger.recover(head, path, 2));
		expect(recovered.remaining).toBe(100001);
		expect((await f.ledger.next(recovered)).length).toBeLessThanOrEqual(1000);
		expect(recovered.epochs).toBe(101);
	}, 15000);
	it("binds roots while preserving explicitly submitted scratch paths", async () => {
		const f = await fixture();
		const scratch = "/external/scratch.py";
		const head = await f.ledger.ingest(null, f.root, 1, [scratch]);
		expect(await f.ledger.next(head)).toEqual([scratch]);
		await expect(
			f.ledger.ingest(head, "/other/root", 2, [scratch]),
		).rejects.toThrow("roots");
	});
	it("serializes a late same-path ingest against older completion", async () => {
		const f = await fixture();
		const path = join(f.root, "a.ts");
		const head = await f.ledger.ingest(null, f.root, 1, [path]);
		const ids = await f.ledger.ids(head);
		await Promise.all([
			f.ledger.ingest(head, f.root, 1, [path]),
			f.ledger.complete(head, ids, [path], [path], [], 1),
		]);
		const current = required(f.ledger.current(f.root, 1));
		expect(current.epochs).toBe(1);
		expect(current.remaining).toBe(1);
		await f.ledger.attach(f.root, 2, current);
		await expect(f.ledger.ingest(current, f.root, 1, [path])).rejects.toThrow(
			"Stale queue generation",
		);
	});
	it("serializes recovery with later ingestion without dropping either obligation", async () => {
		const f = await fixture();
		const a = join(f.root, "a.ts"),
			b = join(f.root, "b.ts");
		const head = await f.ledger.ingest(null, f.root, 1, [a]);
		const id = (await f.ledger.ids(head))[0];
		const path = join(f.root, "recovery.jsonl");
		manifest(path, [a]);
		await Promise.all([
			f.ledger.recover(head, path, 1, id),
			f.ledger.ingest(head, f.root, 1, [b]),
		]);
		expect(f.ledger.current(f.root, 1)?.epochs).toBe(2);
		expect(f.ledger.current(f.root, 1)?.remaining).toBe(2);
	});
	it("retires superseded snapshots only after durable replacement and stops writing on failed cleanup", async () => {
		let fail = false;
		const f = await fixture({
			removeDirectory: async (path) => {
				if (fail) throw Object.assign(new Error("denied"), { code: "EACCES" });
				await fs.rm(path, { recursive: true, force: false });
			},
		});
		const a = join(f.root, "a.ts"),
			b = join(f.root, "b.ts"),
			c = join(f.root, "c.ts");
		let head = await f.ledger.ingest(null, f.root, 1, [a]);
		for (let i = 0; i < 10; i++) {
			head = await f.ledger.ingest(head, f.root, 1, [b]);
			head = required(
				await f.ledger.complete(
					head,
					await f.ledger.ids(head),
					[b],
					[b],
					[],
					1,
				),
			);
			expect(readdirSync(f.directory).length).toBe(2);
		}
		fail = true;
		head = await f.ledger.ingest(head, f.root, 1, [b]);
		expect(head.cleanupPending).toBe(true);
		const count = readdirSync(f.directory).length;
		for (let i = 0; i < 5; i++)
			head = await f.ledger.ingest(head, f.root, 1, [c]);
		expect(readdirSync(f.directory).length).toBe(count);
		fail = false;
		const path = join(f.root, "all.jsonl");
		writeFileSync(
			path,
			[a, b, c, c, c, c, c]
				.map(
					(file) =>
						`${JSON.stringify({ epoch: true })}\n${JSON.stringify(file)}\n`,
				)
				.join(""),
		);
		const recovered = required(await f.ledger.recover(head, path, 1));
		expect(readdirSync(f.directory).length).toBe(2);
		expect(
			await f.ledger.complete(
				recovered,
				await f.ledger.ids(recovered),
				[a, b, c],
				[a, b, c],
				[],
				1,
			),
		).toBeNull();
		expect(readdirSync(f.directory)).toEqual([]);
	});

	it("rejects stale and same-generation replacement attachments and unattached transitions", async () => {
		const f = await fixture();
		const path = join(f.root, "a.ts");
		const head = await f.ledger.ingest(null, f.root, 1, [path]);
		await f.ledger.attach(f.root, 2, head);
		await expect(f.ledger.attach(f.root, 1, head)).rejects.toThrow(
			"Stale queue generation",
		);
		await expect(f.ledger.attach(f.root, 2, null)).rejects.toThrow(
			"replace an attached queue generation",
		);
		const fresh = createOverflowLedger(f.store);
		await expect(
			fresh.complete(head, ["stale"], [path], [path], [], 1),
		).rejects.toThrow("must be attached");
		await expect(
			fresh.recover(head, join(f.root, "missing"), 1),
		).rejects.toThrow("must be attached");
	});

	it("does not disclose malformed recovery content", async () => {
		const f = await fixture();
		const head = await f.ledger.ingest(null, f.root, 1, [join(f.root, "a.ts")]);
		const path = join(f.root, "bad.jsonl");
		writeFileSync(path, "SECRET-CANARY");
		await expect(f.ledger.recover(head, path, 1)).rejects.toThrow(
			"Malformed JSONL",
		);
		expect(readFileSync(required(head.file), "utf8")).not.toContain(
			"SECRET-CANARY",
		);
	});
});
