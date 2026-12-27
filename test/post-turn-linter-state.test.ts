import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/linter/config-loader.js";
import { createLinterOrchestrator } from "../src/linter/orchestrator.js";
import {
	createOverflowLedger,
	type OverflowLedger,
} from "../src/linter/overflow-ledger.js";
import { createOverflowQueueStore } from "../src/linter/overflow-queue.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";
import type {
	CombinedValidationOutcome,
	LinterConfig,
} from "../src/linter/types.js";
import { isLinterClean } from "../src/pr-gate/pr-review-dispatch.js";

const a = "/repo/bad.ts";
const b = "/repo/other.py";
const clean = (files: string[]): CombinedValidationOutcome => ({
	kind: "clean",
	report: "",
	affectedFiles: [],
	signature: "clean",
	checkedFiles: files,
	skippedFiles: [],
	reportMode: "report-only",
});
const findings = (files: string[]): CombinedValidationOutcome => ({
	...clean(files),
	kind: "findings",
	report: `${a}:1:1 ERROR fixture`,
	affectedFiles: [a],
	signature: "finding",
});

const queueRoots: string[] = [];
function queueLedger() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-state-queue-")));
	queueRoots.push(root);
	return createOverflowLedger(createOverflowQueueStore(join(root, "queue")));
}
afterEach(() => {
	vi.useRealTimers();
	for (const root of queueRoots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

async function fixture(
	run: (files: string[]) => Promise<CombinedValidationOutcome>,
	cooldownMs = 0,
	options?: {
		cwd?: string;
		overflowLedger?: OverflowLedger;
		stat?: (path: string) => { mtimeMs: number; size: number };
		exists?: () => boolean;
		loadConfig?: () => Promise<LinterConfig>;
		stopLspClients?: () => Promise<void>;
	},
) {
	const messages: Array<{
		customType?: string;
		content?: string;
		details?: unknown;
	}> = [];
	const reports: string[] = [];
	const fixes: string[] = [];
	const commands = new Map<
		string,
		{ handler(args: string, ctx: unknown): Promise<void> }
	>();
	const runChecks = vi.fn(run);
	const roots: string[] = [];
	const ctx = {
		cwd: options?.cwd ?? "/repo",
		hasUI: false,
		isIdle: () => true,
		sessionManager: {
			getBranch: () => messages.map((m) => ({ type: "custom_message", ...m })),
			getSessionFile: () => null,
		},
	};
	const orchestrator = createLinterOrchestrator(
		{
			sendMessage: (m: (typeof messages)[number]) => messages.push(m),
			sendUserMessage: (message: string) => fixes.push(message),
			registerCommand: (
				name: string,
				command: { handler(args: string, ctx: unknown): Promise<void> },
			) => commands.set(name, command),
		} as never,
		{
			existsSync: options?.exists ?? (() => true),
			overflowLedger: options?.overflowLedger,
			stopLspClients: options?.stopLspClients,
			loadLinterConfig: async (root) => {
				roots.push(root);
				if (options?.loadConfig) return options.loadConfig();
				return {
					...DEFAULT_CONFIG,
					cooldownMs,
					reportMode: "report-only",
				};
			},
			createPipeline: () => ({ runChecks }) as never,
			setTimeout,
			statSync: options?.stat ?? (() => ({ mtimeMs: 1, size: 1 })),
			writeLinterReportSidecar: async ({ report }) => {
				reports.push(report);
				throw new Error("fixture sidecar unavailable");
			},
			recoverLinterReportSidecar: async () => {
				throw new Error("unused");
			},
			isQualityGatesSubAgentRuntime: () => false,
		},
	);
	orchestrator.registerCommands({
		registerCommand: (
			name: string,
			command: { handler(args: string, ctx: unknown): Promise<void> },
		) => commands.set(name, command),
	} as never);
	await orchestrator.initialize(ctx as never);
	const queue = async (files: string[]) =>
		orchestrator.onToolExecutionEnd(
			{ toolCallId: "fixture", result: { details: { modifiedFiles: files } } },
			ctx as never,
		);
	const turn = async (files: string[]) => {
		await queue(files);
		await orchestrator.onTurnEnd(ctx as never);
	};
	return {
		orchestrator,
		roots,
		ctx,
		messages,
		runChecks,
		queue,
		turn,
		fixes,
		reports,
		manual: (args: string) =>
			commands.get("post-turn-linter-run")?.handler(args, ctx),
	};
}

describe("post-turn linter state transitions", () => {
	it.each(["clean", "findings", "tool-error"] as const)(
		"persists observed tool identity in %s session reports",
		async (kind) => {
			const tool = {
				tool: "biome" as const,
				source: "shared" as const,
				executable: "/opt/biome",
				nativeBinary: "/opt/biome",
				version: "2.6.10",
				projectRoot: "/repo",
			};
			const f = await fixture(async (files) => ({
				...(kind === "findings" ? findings(files) : clean(files)),
				kind,
				toolExecutions: [tool],
			}));
			await f.turn([a]);
			const status = f.messages
				.filter((message) => message.customType === "post-turn-linter-status")
				.at(-1);
			expect(status?.details).toMatchObject({
				status: kind,
				toolExecutions: [tool],
			});
			if (kind === "findings")
				expect(
					f.messages.find(
						(message) => message.customType === "post-turn-linter",
					)?.details,
				).toMatchObject({ summary: { toolExecutions: [tool] } });
		},
	);

	it("uses the initialized context root for config, relative tool paths and manual runs", async () => {
		const f = await fixture(async (files) => clean(files), 0, {
			cwd: "/different/project",
		});
		expect(f.roots).toEqual(["/different/project"]);
		f.orchestrator.onToolExecutionStart(
			{ toolCallId: "relative", toolName: "write", args: { path: "x.ts" } },
			f.ctx as never,
		);
		await f.orchestrator.onToolExecutionEnd(
			{ toolCallId: "relative" },
			f.ctx as never,
		);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[0]?.[0]).toEqual(["/different/project/x.ts"]);
		await f.manual("y.ts --no-fix");
		expect(f.runChecks.mock.calls[1]?.[0]).toEqual(["/different/project/y.ts"]);
	});

	it.each([false, true])(
		"requeues writes during validation even when stats stay equal (%s)",
		async (pending) => {
			vi.useFakeTimers();
			let finish!: (value: CombinedValidationOutcome) => void;
			const f = await fixture(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			);
			const run = f.turn([a]);
			await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
			f.orchestrator.onToolExecutionStart(
				{ toolCallId: "late", toolName: "write", args: { path: a } },
				f.ctx as never,
			);
			if (!pending)
				await f.orchestrator.onToolExecutionEnd(
					{ toolCallId: "late" },
					f.ctx as never,
				);
			finish(clean([a]));
			await run;
			expect(isLinterClean(f.ctx as never)).toBe(false);
			expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
			if (pending)
				await f.orchestrator.onToolExecutionEnd(
					{ toolCallId: "late" },
					f.ctx as never,
				);
			expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it("requeues an externally changed fingerprint instead of caching post-run stats", async () => {
		vi.useFakeTimers();
		let mtimeMs = 1;
		let finish!: (value: CombinedValidationOutcome) => void;
		const f = await fixture(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			0,
			{ stat: () => ({ mtimeMs, size: 1 }) },
		);
		const run = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		mtimeMs = 2;
		finish(clean([a]));
		await run;
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("clears project findings only after the same validator checks that project clean", async () => {
		const project = { root: "/repo", key: "project-validator", clean: false };
		let stage = 0;
		const f = await fixture(async (files) =>
			stage === 0
				? {
						...findings(files),
						affectedFiles: [b],
						report: `${b}:1:1 PROJECT-FINDING`,
						projectValidations: [project],
					}
				: stage === 1
					? clean(files)
					: {
							...clean(files),
							projectValidations: [{ ...project, clean: true }],
						},
		);
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		stage = 1;
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		stage = 2;
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it("retains file-local Go failure when only the project validator later succeeds", async () => {
		const local = "/repo/a.go",
			projectFile = "/repo/b.go",
			other = "/repo/c.go";
		const project = { root: "/repo", key: "go-vet", clean: false };
		let first = true;
		const f = await fixture(async (files) =>
			first
				? {
						...findings(files),
						affectedFiles: [local, projectFile],
						report: `${local}:1:1 GOFMT formatting\n${projectFile}:1:1 VET project issue`,
						projectValidations: [project],
					}
				: {
						...clean(files),
						projectValidations: [{ ...project, clean: true }],
					},
		);
		await f.turn([local]);
		first = false;
		await f.turn([other]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(f.reports.at(-1)).toContain("GOFMT formatting");
		expect(f.reports.at(-1)).not.toContain("VET project issue");
		await f.orchestrator.onSessionTree(f.ctx as never);
		await f.turn([other]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.turn([local]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("excludes built-in ignored plan artifacts before creating overflow obligations", async () => {
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
		});
		const ignored = Array.from(
			{ length: 1001 },
			(_, i) => `/repo/agent/plans/plan-${i}.md`,
		);
		await f.queue([...ignored, a]);
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[0]?.[0]).toEqual([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("drains a 1001-path event in bounded batches without an intermediate clean status", async () => {
		vi.useFakeTimers();
		const files = Array.from(
			{ length: 1001 },
			(_, i) => `/repo/${String(i).padStart(4, "0")}.ts`,
		);
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
		});
		await f.queue(files);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1000);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[0]?.[0]).toHaveLength(1000);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[1]?.[0]).toHaveLength(1);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		await f.orchestrator.shutdown(f.ctx as never);
	});
	it("routes a large event waiting on held initialization through durable bounded overflow", async () => {
		vi.useFakeTimers();
		let finish!: (value: CombinedValidationOutcome) => void;
		let first = true;
		const f = await fixture(
			async (files) => {
				if (first) {
					first = false;
					return new Promise((resolve) => {
						finish = resolve;
					});
				}
				return clean(files);
			},
			0,
			{ cwd: "/repo", overflowLedger: queueLedger() },
		);
		const old = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const init = f.orchestrator.initialize(f.ctx as never);
		await vi.advanceTimersByTimeAsync(1500);
		await init;
		const files = Array.from({ length: 1001 }, (_, i) => `/repo/fresh-${i}.ts`);
		let accepted = false;
		const event = f.queue(files).then(() => {
			accepted = true;
		});
		await Promise.resolve();
		expect(accepted).toBe(false);
		finish(clean([a]));
		await old;
		await event;
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1001);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1000);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[1]?.[0]).toHaveLength(1000);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[2]?.[0]).toHaveLength(1);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("defers manual lint until a held retry finishes ledger attachment", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			attach: async (...args) => {
				if (hold) {
					entered();
					await gate;
				}
				return store.attach(...args);
			},
		};
		let finish!: (value: CombinedValidationOutcome) => void;
		let first = true;
		const f = await fixture(
			async (files) => {
				if (first) {
					first = false;
					return new Promise((resolve) => {
						finish = resolve;
					});
				}
				return clean(files);
			},
			0,
			{ cwd: "/repo", overflowLedger: ledger },
		);
		const old = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const init = f.orchestrator.initialize(f.ctx as never);
		await vi.advanceTimersByTimeAsync(1500);
		await init;
		hold = true;
		finish(clean([a]));
		await old;
		await entering;
		let completed = false;
		const manual = f.manual(`${b} --no-fix`)?.then(() => {
			completed = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(completed).toBe(false);
		expect(f.runChecks).toHaveBeenCalledOnce();
		release();
		await manual;
		expect(f.runChecks.mock.calls[1]?.[0]).toEqual([b]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("restores pending overflow for its root and never merges another root's obligations", async () => {
		vi.useFakeTimers();
		const files = Array.from({ length: 1001 }, (_, i) => `/repo/${i}.ts`);
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
		});
		await f.queue(files);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onSessionTree(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		f.ctx.cwd = "/other";
		await f.orchestrator.initialize(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		f.ctx.cwd = "/repo";
		await f.orchestrator.initialize(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});
	it("retains failed overflow coverage and retries only after fresh positive validation", async () => {
		vi.useFakeTimers();
		let fail = true;
		const files = Array.from({ length: 1001 }, (_, i) => `/repo/${i}.ts`);
		const f = await fixture(
			async (paths) =>
				fail
					? {
							...clean(paths),
							kind: "tool-error",
							report: "engine unavailable",
							cleanFiles: [],
							toolErrorFiles: paths,
							hasToolErrors: true,
						}
					: clean(paths),
			0,
			{ cwd: "/repo", overflowLedger: queueLedger() },
		);
		await f.queue(files);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(0);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		fail = false;
		await f.manual("--retry-overflow --no-fix");
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.manual("--retry-overflow --no-fix");
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});
	it("keeps a later same-stat overflow edit unresolved after the older run completes", async () => {
		vi.useFakeTimers();
		let finish!: (value: CombinedValidationOutcome) => void;
		let first = true;
		const files = Array.from(
			{ length: 1001 },
			(_, i) => `/repo/${String(i).padStart(4, "0")}.ts`,
		);
		const f = await fixture(
			async (paths) => {
				if (first) {
					first = false;
					return new Promise((resolve) => {
						finish = resolve;
					});
				}
				return clean(paths);
			},
			0,
			{ cwd: "/repo", overflowLedger: queueLedger() },
		);
		await f.queue(files);
		const run = f.orchestrator.onTurnEnd(f.ctx as never);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		await f.queue([files[0]]);
		finish(clean(files.slice(0, 1000)));
		await run;
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(
			f.orchestrator.getStateSnapshot().overflow?.remaining,
		).toBeGreaterThan(1);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("requires complete hard-cap recovery including later mutation epochs", async () => {
		vi.useFakeTimers();
		const files = Array.from(
			{ length: 10001 },
			(_, i) => `/repo/${String(i).padStart(5, "0")}.ts`,
		);
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
		});
		await f.queue(files);
		await f.queue([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "qg-manifest-")));
		queueRoots.push(dir);
		const manifest = join(dir, "recovery.jsonl");
		writeFileSync(
			manifest,
			`${files.map((file) => JSON.stringify(file)).join("\n")}\n`,
		);
		await f.manual(`--recover-overflow=${manifest} --no-fix`);
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(10002);
		writeFileSync(
			manifest,
			files.map((file) => JSON.stringify(file)).join("\n") +
				'\n{"epoch":true}\n' +
				JSON.stringify(b) +
				"\n",
		);
		await f.manual(`--recover-overflow=${manifest} --no-fix`);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		for (let i = 0; i < 11; i++) await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		expect(isLinterClean(f.ctx as never)).toBe(true);
		expect(
			f.runChecks.mock.calls.every(([paths]) => paths.length <= 1000),
		).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});
	it.each([false, true])(
		"invalidates project authority and retains prior findings across queue finalization (%s)",
		async (priorFinding) => {
			vi.useFakeTimers();
			const files = Array.from(
				{ length: 1001 },
				(_, i) => `/repo/${String(i).padStart(4, "0")}.ts`,
			);
			const store = queueLedger();
			let hold = false;
			let entered!: () => void;
			let release!: () => void;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ledger: OverflowLedger = {
				...store,
				complete: async (...args) => {
					const next = await store.complete(...args);
					if (hold) {
						entered();
						await gate;
					}
					return next;
				},
			};
			let wholeProject = !priorFinding;
			let seedFinding = priorFinding;
			const f = await fixture(
				async (paths) =>
					seedFinding
						? {
								...findings(paths),
								cleanFiles: paths,
								affectedFiles: [b],
								report: `${b}:1:1 PRIOR-PROJECT`,
								projectValidations: [
									{ root: "/repo", key: "project", clean: false },
								],
							}
						: {
								...clean(paths),
								projectValidations: wholeProject
									? [{ root: "/repo", key: "project", clean: true }]
									: [],
							},
				0,
				{ cwd: "/repo", overflowLedger: ledger },
			);
			if (priorFinding) {
				await f.turn([a]);
				seedFinding = false;
			}
			await f.queue(files);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			wholeProject = true;
			hold = true;
			const finishing = f.orchestrator.onTurnEnd(f.ctx as never);
			await entering;
			await f.orchestrator.onToolExecutionStart(
				{
					toolCallId: "late-project-write",
					toolName: "write",
					args: { path: "/repo/unsubmitted.ts" },
				},
				f.ctx as never,
			);
			release();
			await finishing;
			hold = false;
			expect(isLinterClean(f.ctx as never)).toBe(false);
			if (priorFinding)
				expect(f.messages.at(-1)?.details).toMatchObject({
					unresolvedFiles: expect.arrayContaining([
						expect.objectContaining({
							file: b,
							projects: [{ root: "/repo", key: "project" }],
						}),
					]),
				});
			wholeProject = false;
			await f.manual(`${files[1000]} --no-fix`);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.orchestrator.onToolExecutionEnd(
				{ toolCallId: "late-project-write" },
				f.ctx as never,
			);
			wholeProject = true;
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it("rechecks file stats after asynchronous queue finalization", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		let mtimeMs = 1;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			complete: async (...args) => {
				const next = await store.complete(...args);
				if (hold) {
					entered();
					await gate;
				}
				return next;
			},
		};
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: ledger,
			stat: () => ({ mtimeMs, size: 1 }),
		});
		await f.queue(Array.from({ length: 1001 }, (_, i) => `/repo/${i}.ts`));
		await f.orchestrator.onTurnEnd(f.ctx as never);
		hold = true;
		const finishing = f.orchestrator.onTurnEnd(f.ctx as never);
		await entering;
		mtimeMs = 2;
		release();
		await finishing;
		hold = false;
		expect(isLinterClean(f.ctx as never)).toBe(false);
		// The stat-only change was detected for the verified files, so the drained
		// queue is refilled from the saturated batch instead of waiting for a turn.
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1000);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("recovers skipped overflow paths only after configuring and executing their validator", async () => {
		vi.useFakeTimers();
		const root = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-uncovered-overflow-")),
		);
		queueRoots.push(root);
		mkdirSync(join(root, ".pi"));
		const selectedConfig = join(root, ".pi", "linter.config.json");
		const selected = {
			cooldownMs: 0,
			reportMode: "report-only",
			lsp: { enabled: false },
			linters: {},
		};
		writeFileSync(selectedConfig, JSON.stringify(selected));
		const files = Array.from({ length: 1001 }, (_, i) =>
			join(root, `${i}.uncovered`),
		);
		for (const file of files) writeFileSync(file, "owned fixture\n");
		const f = await fixture(
			async (paths) => createLinterPipeline({ cwd: root }).runChecks(paths),
			0,
			{ cwd: root, overflowLedger: queueLedger() },
		);
		const notifications: string[] = [];
		Object.assign(f.ctx, {
			hasUI: true,
			ui: {
				notify: (message: string) => notifications.push(message),
				setStatus: () => {},
			},
		});
		await f.queue(files);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1001);
		expect(f.messages.at(-1)?.details).toMatchObject({
			status: "tool-error",
			files: [],
			skippedFiles: expect.any(Array),
		});
		expect(
			notifications.some((message) =>
				message.includes("Configure a trusted validator"),
			),
		).toBe(true);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow?.ready).toBe(0);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		writeFileSync(
			selectedConfig,
			JSON.stringify({
				...selected,
				linters: {
					".uncovered": {
						type: "cli",
						name: "owned fixture",
						command: process.execPath,
						args: ["-e", "process.exit(0)", "--"],
					},
				},
			}),
		);
		// Real subprocess settlement uses native timers.
		vi.useRealTimers();
		try {
			await f.manual("--retry-overflow --no-fix");
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.manual("--retry-overflow --no-fix");
			expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
			expect(isLinterClean(f.ctx as never)).toBe(true);
		} finally {
			await f.orchestrator.shutdown(f.ctx as never);
		}
	});

	it("carries every ready file into the first late-edit overflow epoch", async () => {
		vi.useFakeTimers();
		const waiting = Array.from(
			{ length: 1000 },
			(_, i) => `/repo/waiting-${i}.ts`,
		);
		let mtimeMs = 1;
		let seed = true;
		const f = await fixture(
			async (paths) => {
				if (seed) {
					seed = false;
					await f.queue(waiting);
					mtimeMs++;
				}
				return clean(paths);
			},
			0,
			{
				cwd: "/repo",
				overflowLedger: queueLedger(),
				stat: () => ({ mtimeMs, size: 1 }),
			},
		);
		await f.turn([a]);
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1001);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBeLessThanOrEqual(
			1000,
		);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		const checked = new Set(
			f.runChecks.mock.calls.slice(1).flatMap(([paths]) => paths),
		);
		expect(checked).toEqual(new Set([a, ...waiting]));
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it.each(["queued", "writing", "other-root"])(
		"settles a handed-off overflow ingest before reinitialization (%s)",
		async (phase) => {
			vi.useFakeTimers();
			const store = queueLedger();
			let entered!: () => void;
			let release!: () => void;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ledger: OverflowLedger = {
				...store,
				ingest: async (...args) => {
					entered();
					if (phase !== "queued") await gate;
					return store.ingest(...args);
				},
			};
			const f = await fixture(async (paths) => clean(paths), 0, {
				cwd: "/repo",
				overflowLedger: ledger,
			});
			const files = Array.from(
				{ length: 1001 },
				(_, i) => `/repo/handed-${i}.ts`,
			);
			const ingesting = f.queue(files);
			if (phase !== "queued") await entering;
			if (phase === "other-root") f.ctx.cwd = "/other";
			const resetting = f.orchestrator.initialize(f.ctx as never);
			release();
			await Promise.all([ingesting, resetting]);
			if (phase === "other-root") {
				expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
				f.ctx.cwd = "/repo";
				await f.orchestrator.initialize(f.ctx as never);
			}
			expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1001);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			expect(
				new Set(f.runChecks.mock.calls.flatMap(([paths]) => paths)),
			).toEqual(new Set(files));
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it.each(["same-root", "other-root", "shutdown"])(
		"finishes late-edit validation before lifecycle reset (%s)",
		async (transition) => {
			vi.useFakeTimers();
			const store = queueLedger();
			let hold = false;
			let entered!: () => void;
			let release!: () => void;
			let mtimeMs = 1;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ledger: OverflowLedger = {
				...store,
				complete: async (...args) => {
					const next = await store.complete(...args);
					if (hold) {
						entered();
						await gate;
					}
					return next;
				},
			};
			const f = await fixture(async (paths) => clean(paths), 0, {
				cwd: "/repo",
				overflowLedger: ledger,
				stat: () => ({ mtimeMs, size: 1 }),
			});
			await f.queue(
				Array.from({ length: 1001 }, (_, i) => `/repo/final-${i}.ts`),
			);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			hold = true;
			const finishing = f.orchestrator.onTurnEnd(f.ctx as never);
			await entering;
			mtimeMs++;
			if (transition === "other-root") f.ctx.cwd = "/other";
			const resetting =
				transition === "shutdown"
					? f.orchestrator.shutdown(f.ctx as never)
					: f.orchestrator.initialize(f.ctx as never);
			release();
			await Promise.all([finishing, resetting]);
			hold = false;
			if (transition !== "same-root") {
				f.ctx.cwd = "/repo";
				await f.orchestrator.initialize(f.ctx as never);
			}
			expect(f.orchestrator.getStateSnapshot().overflow).toMatchObject({
				remaining: 1,
				ready: 1,
			});
			expect(f.orchestrator.getStateSnapshot().overflow?.error).toBeUndefined();
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
			expect(isLinterClean(f.ctx as never)).toBe(true);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it.each(["tool-event", "late-finalization"])(
		"retains concurrent small events during the first overflow write (%s)",
		async (phase) => {
			vi.useFakeTimers();
			const store = queueLedger();
			let entered!: () => void;
			let release!: () => void;
			let first = true;
			let seed = true;
			let mtimeMs = 1;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ledger: OverflowLedger = {
				...store,
				ingest: async (...args) => {
					if (first) {
						first = false;
						entered();
						await gate;
					}
					return store.ingest(...args);
				},
			};
			const files = Array.from(
				{ length: 1001 },
				(_, i) => `/repo/concurrent-${i}.ts`,
			);
			const f = await fixture(
				async (paths) => {
					if (phase === "late-finalization" && seed) {
						seed = false;
						await f.queue(files.slice(1));
						mtimeMs++;
					}
					return clean(paths);
				},
				0,
				{
					cwd: "/repo",
					overflowLedger: ledger,
					stat: () => ({ mtimeMs, size: 1 }),
				},
			);
			const writing =
				phase === "tool-event" ? f.queue(files) : f.turn([files[0]]);
			await entering;
			const small = f.queue([b]);
			release();
			await Promise.all([writing, small]);
			expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1002);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			for (
				let attempt = 0;
				attempt < 3 && f.orchestrator.getStateSnapshot().overflow;
				attempt++
			)
				await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			expect(
				new Set(f.runChecks.mock.calls.flatMap(([paths]) => paths)),
			).toEqual(new Set([...files, b]));
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it("holds the manual run slot while loading a retry chunk", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let entered!: () => void;
		let release!: () => void;
		let retrying = false;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			next: async (...args) => {
				if (args[1] && retrying) {
					entered();
					await gate;
				}
				return store.next(...args);
			},
		};
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: ledger,
		});
		await f.queue(
			Array.from({ length: 1001 }, (_, i) => `/repo/retry-${i}.ts`),
		);
		retrying = true;
		const first = f.manual("--retry-overflow --no-fix");
		await entering;
		const second = f.manual(`${a} --no-fix`);
		release();
		await Promise.all([first, second]);
		expect(f.runChecks).toHaveBeenCalledTimes(1);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it.each(["abort", "held", "late-success", "late-failure"])(
		"cancels recovery before lifecycle drain and rejects stale command continuation (%s)",
		async (mode) => {
			vi.useFakeTimers();
			const store = queueLedger();
			let entered!: () => void;
			let release!: () => void;
			let signal!: AbortSignal;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ledger: OverflowLedger = {
				...store,
				recover: async (...args) => {
					const recoverySignal = args[4];
					if (!recoverySignal) throw new Error("Missing owned recovery signal");
					signal = recoverySignal;
					entered();
					if (mode === "abort")
						await Promise.race([
							gate,
							new Promise<never>((_, reject) =>
								signal.addEventListener(
									"abort",
									() => reject(new Error("owned recovery aborted")),
									{ once: true },
								),
							),
						]);
					else await gate;
					if (mode === "late-failure")
						throw new Error("stale recovery failure");
					return args[0];
				},
			};
			const f = await fixture(async (paths) => clean(paths), 0, {
				cwd: "/repo",
				overflowLedger: ledger,
			});
			await f.queue(
				Array.from({ length: 1001 }, (_, i) => `/repo/recovery-${i}.ts`),
			);
			const recovering = f.manual("--recover-overflow=/owned.jsonl --no-fix");
			await entering;
			if (mode === "late-success") f.ctx.cwd = "/other";
			const resetting = f.orchestrator.initialize(f.ctx as never);
			try {
				expect(signal.aborted).toBe(true);
				if (mode === "held") {
					await vi.advanceTimersByTimeAsync(1501);
					await resetting;
					expect(f.roots).toHaveLength(1);
				}
			} finally {
				release();
			}
			await Promise.all([recovering, resetting]);
			await vi.waitFor(() => expect(f.roots).toHaveLength(2));
			expect(f.runChecks).not.toHaveBeenCalled();
			expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(
				mode === "late-success" ? undefined : 1001,
			);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it.each([false, true])(
		"persists handed-off overflow before shutting down an active validator (held: %s)",
		async (held) => {
			vi.useFakeTimers();
			const store = queueLedger();
			let entered!: () => void;
			let releaseWrite!: () => void;
			let releaseRun!: () => void;
			let closed!: () => void;
			const entering = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const writeGate = new Promise<void>((resolve) => {
				releaseWrite = resolve;
			});
			const runGate = new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			const closing = new Promise<void>((resolve) => {
				closed = resolve;
			});
			let first = true;
			const ledger: OverflowLedger = {
				...store,
				ingest: async (...args) => {
					entered();
					await writeGate;
					return store.ingest(...args);
				},
			};
			const f = await fixture(
				async (paths) => {
					if (first) {
						first = false;
						await runGate;
					}
					return clean(paths);
				},
				0,
				{ cwd: "/repo", overflowLedger: ledger },
			);
			Object.assign(f.ctx, {
				hasUI: true,
				ui: {
					notify: () => {},
					setStatus: (_key: string, text: string) => {
						if (!text) closed();
					},
				},
			});
			const running = f.turn([a]);
			await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
			const files = Array.from(
				{ length: 1001 },
				(_, i) => `/repo/shutdown-${i}.ts`,
			);
			const writing = f.queue(files);
			await entering;
			const stopping = f.orchestrator.shutdown(f.ctx as never);
			if (held) {
				await vi.advanceTimersByTimeAsync(1501);
				await stopping;
			}
			releaseRun();
			releaseWrite();
			await Promise.all([running, writing, stopping, closing]);
			await f.orchestrator.initialize(f.ctx as never);
			expect(f.orchestrator.getStateSnapshot().overflow).toMatchObject({
				remaining: 1001,
				ready: 1001,
			});
			expect(f.orchestrator.getStateSnapshot().overflow?.error).toBeUndefined();
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it("publishes committed manifest recovery before a lifecycle reset", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let entered!: () => void;
		let release!: () => void;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			recover: async (...args) => {
				const next = await store.recover(...args);
				entered();
				await gate;
				return next;
			},
		};
		const files = Array.from(
			{ length: 1001 },
			(_, i) => `/repo/committed-${i}.ts`,
		);
		const dir = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-committed-recovery-")),
		);
		queueRoots.push(dir);
		const manifest = join(dir, "recovery.jsonl");
		writeFileSync(
			manifest,
			`${files.map((file) => JSON.stringify(file)).join("\n")}\n`,
		);
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: ledger,
		});
		await f.queue(files);
		const recovering = f.manual(`--recover-overflow=${manifest} --no-fix`);
		await entering;
		const resetting = f.orchestrator.initialize(f.ctx as never);
		release();
		await Promise.all([recovering, resetting]);
		expect(f.runChecks).not.toHaveBeenCalled();
		expect(f.orchestrator.getStateSnapshot().overflow).toMatchObject({
			remaining: 1001,
			ready: 1001,
		});
		expect(f.orchestrator.getStateSnapshot().overflow?.error).toBeUndefined();
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("retains project-associated file failure after a late stat-only edit", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let hold = false;
		let seed = true;
		let entered!: () => void;
		let release!: () => void;
		let mtimeMs = 1;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			complete: async (...args) => {
				const next = await store.complete(...args);
				if (hold) {
					entered();
					await gate;
				}
				return next;
			},
		};
		const f = await fixture(
			async (paths) => ({
				...(seed ? findings(paths) : clean(paths)),
				projectValidations: [{ root: "/repo", key: "project", clean: !seed }],
			}),
			0,
			{
				cwd: "/repo",
				overflowLedger: ledger,
				stat: () => ({ mtimeMs, size: 1 }),
			},
		);
		await f.turn([a]);
		seed = false;
		await f.queue([
			...Array.from({ length: 1000 }, (_, i) => `/repo/a-${i}.ts`),
			a,
		]);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		hold = true;
		const finishing = f.orchestrator.onTurnEnd(f.ctx as never);
		await entering;
		mtimeMs++;
		release();
		await finishing;
		hold = false;
		expect(f.messages.at(-1)?.details).toMatchObject({
			unresolvedFiles: expect.arrayContaining([
				expect.objectContaining({
					file: a,
					requiresFileCheck: true,
					projects: [{ root: "/repo", key: "project" }],
				}),
			]),
		});
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("restores the current overflow head after identical findings are deduplicated", async () => {
		vi.useFakeTimers();
		let failing = true;
		const files = Array.from(
			{ length: 1001 },
			(_, i) => `/repo/dedup-${String(i).padStart(4, "0")}.ts`,
		);
		const f = await fixture(
			async (paths) =>
				failing
					? {
							...findings(paths),
							report: "stable finding",
							signature: "stable finding",
							affectedFiles: paths,
						}
					: clean(paths),
			0,
			{ cwd: "/repo", overflowLedger: queueLedger() },
		);
		await f.queue(files);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		const visible = f.messages.filter(
			(message) => message.customType === "post-turn-linter",
		).length;
		await f.queue([files[1000]]);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(
			f.messages.filter((message) => message.customType === "post-turn-linter"),
		).toHaveLength(visible);
		await f.orchestrator.initialize(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow?.error).toBeUndefined();
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1002);
		failing = false;
		for (let attempt = 0; attempt < 3; attempt++)
			await f.manual("--retry-overflow --no-fix");
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it.each(["initialize", "shutdown"])(
		"does not start a validator after lifecycle cancellation snapshots startup (%s)",
		async (operation) => {
			vi.useFakeTimers();
			let enteredConfig!: () => void;
			let releaseConfig!: () => void;
			let enteredCleanup!: () => void;
			let releaseCleanup!: () => void;
			let releaseRun!: () => void;
			let loads = 0;
			let holdCleanup = false;
			const loading = new Promise<void>((resolve) => {
				enteredConfig = resolve;
			});
			const configGate = new Promise<void>((resolve) => {
				releaseConfig = resolve;
			});
			const cleaning = new Promise<void>((resolve) => {
				enteredCleanup = resolve;
			});
			const cleanupGate = new Promise<void>((resolve) => {
				releaseCleanup = resolve;
			});
			const runGate = new Promise<void>((resolve) => {
				releaseRun = resolve;
			});
			const f = await fixture(
				async (paths) => {
					await runGate;
					return clean(paths);
				},
				0,
				{
					cwd: "/repo",
					loadConfig: async () => {
						if (++loads === 2) {
							enteredConfig();
							await configGate;
						}
						return {
							...DEFAULT_CONFIG,
							cooldownMs: 0,
							reportMode: "report-only",
						};
					},
					stopLspClients: async () => {
						if (holdCleanup) {
							enteredCleanup();
							await cleanupGate;
						}
					},
				},
			);
			const running = f.turn([a]);
			await loading;
			holdCleanup = true;
			const transition =
				operation === "initialize"
					? f.orchestrator.initialize(f.ctx as never)
					: f.orchestrator.shutdown(f.ctx as never);
			await cleaning;
			releaseConfig();
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(f.runChecks).not.toHaveBeenCalled();
			} finally {
				releaseCleanup();
				releaseRun();
			}
			await Promise.all([running, transition]);
			expect(f.runChecks).not.toHaveBeenCalled();
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);

	it("does not start a queued recovery after lifecycle cancellation takes ownership", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const recover = vi.fn(async () => {
			throw new Error("Recovery must not start after cancellation");
		});
		const ledger: OverflowLedger = {
			...store,
			recover,
			ingest: async (...args) => {
				if (hold) {
					entered();
					await gate;
				}
				return store.ingest(...args);
			},
		};
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: ledger,
		});
		await f.queue(
			Array.from({ length: 1001 }, (_, i) => `/repo/queued-recovery-${i}.ts`),
		);
		hold = true;
		const writing = f.queue([b]);
		await entering;
		const recovering = f.manual("--recover-overflow=/not-read.jsonl --no-fix");
		const resetting = f.orchestrator.initialize(f.ctx as never);
		release();
		await Promise.all([writing, recovering, resetting]);
		expect(recover).not.toHaveBeenCalled();
		expect(f.runChecks).not.toHaveBeenCalled();
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1002);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("settles queued persistence before installing a replacement context root", async () => {
		vi.useFakeTimers();
		const store = queueLedger();
		let entered!: () => void;
		let release!: () => void;
		const entering = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ledger: OverflowLedger = {
			...store,
			complete: async (...args) => {
				const next = await store.complete(...args);
				entered();
				await gate;
				return next;
			},
		};
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: ledger,
		});
		await f.queue(Array.from({ length: 1001 }, (_, i) => `/repo/${i}.ts`));
		const finishing = f.orchestrator.onTurnEnd(f.ctx as never);
		await entering;
		f.ctx.cwd = "/other";
		const moving = f.orchestrator.initialize(f.ctx as never);
		const settled = Promise.allSettled([moving, finishing]);
		await vi.advanceTimersByTimeAsync(50);
		const movedEarly = f.roots.includes("/other");
		release();
		const results = await settled;
		expect(movedEarly).toBe(false);
		expect(results[0].status).toBe("fulfilled");
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		f.ctx.cwd = "/repo";
		await f.orchestrator.initialize(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow).not.toBeNull();
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("does not mistake permission failures for confirmed overflow deletion", async () => {
		vi.useFakeTimers();
		let mode = "present";
		const files = Array.from({ length: 1001 }, (_, i) => `/repo/${i}.ts`);
		const f = await fixture(async (paths) => clean(paths), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
			exists: () => mode === "present",
			stat: () => {
				if (mode !== "present")
					throw Object.assign(new Error("unavailable"), {
						code: mode === "permission" ? "EACCES" : "ENOENT",
					});
				return { mtimeMs: 1, size: 1 };
			},
		});
		await f.queue(files);
		mode = "permission";
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().overflow?.remaining).toBe(1001);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		mode = "deleted";
		await f.manual("--retry-overflow --no-fix");
		await f.manual("--retry-overflow --no-fix");
		expect(f.orchestrator.getStateSnapshot().overflow).toBeNull();
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("removes a fixed file's diagnostics and excerpts from retained summaries and sidecars", async () => {
		let first = true;
		const f = await fixture(async (files) => {
			if (!first) return clean(files);
			first = false;
			return {
				...findings(files),
				affectedFiles: [a, b],
				report: `--- fixture (2 files) ---\n${a}:1:1 ERROR fixed-issue\n  fixed-detail\n${b}:2:1 ERROR pending-issue\n  pending-detail\n\n--- Code excerpts ---\n${a}:1-3\n\`\`\`text\n> 1 | fixed-source\n\`\`\`\n\n${b}:1-4\n\`\`\`text\n> 2 | pending-source\n\`\`\``,
			};
		});
		await f.turn([a, b]);
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		const report = f.reports.at(-1);
		expect(report).toContain("pending-issue");
		expect(report).toContain("pending-detail");
		expect(report).toContain("pending-source");
		expect(report).not.toContain("fixed-");
		expect(report).not.toContain(a);
		const summary = f.messages
			.filter((m) => m.customType === "post-turn-linter")
			.at(-1);
		expect(summary?.content).toContain("pending-issue");
		expect(summary?.content).not.toContain("fixed-issue");
	});

	it("retains earlier findings when an unrelated batch is clean, then clears them after verification", async () => {
		let fail = true;
		const f = await fixture(async (files) =>
			files.includes(a) && fail ? findings(files) : clean(files),
		);
		await f.turn([a]);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		fail = false;
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"retains physical-project findings reached through a lexical alias",
		async () => {
			const root = realpathSync(
				mkdtempSync(join(tmpdir(), "qg-project-alias-")),
			);
			try {
				const physical = join(root, "project");
				const alias = join(root, "alias");
				mkdirSync(physical);
				symlinkSync(physical, alias);
				writeFileSync(join(physical, "a.ts"), "const a=1;\n");
				writeFileSync(join(physical, "b.ts"), "const b=1;\n");
				const input = join(alias, "a.ts");
				const diagnostic = join(alias, "b.ts");
				let stage = 0;
				const project = { root: physical, key: "project", clean: false };
				const f = await fixture(
					async (files) =>
						stage === 0
							? {
									...findings(files),
									affectedFiles: [diagnostic],
									report: `${diagnostic}:1:1 PROJECT`,
									projectValidations: [project],
								}
							: stage === 1
								? clean(files)
								: {
										...clean(files),
										projectValidations: [{ ...project, clean: true }],
									},
					0,
					{ cwd: root },
				);
				await f.turn([input]);
				stage = 1;
				await f.turn([diagnostic]);
				expect(isLinterClean(f.ctx as never)).toBe(false);
				stage = 2;
				await f.turn([input]);
				expect(isLinterClean(f.ctx as never)).toBe(true);
				await f.orchestrator.shutdown(f.ctx as never);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("does not cache a failed adapter's files as clean when another adapter finds issues", async () => {
		const pipeline = createLinterPipeline({
			cwd: "/repo",
			loadConfig: () => ({
				...DEFAULT_CONFIG,
				linters: {
					".ts": { type: "api" as const, name: "markdownlint" },
					".py": { type: "api" as const, name: "go" },
				},
			}),
			adapters: [
				{
					name: "findings",
					key: "api:markdownlint",
					run: async (files) => findings(files),
				},
				{
					name: "missing",
					key: "api:go",
					run: async () => ({
						kind: "tool-error",
						report: "tool missing",
						affectedFiles: [],
						signature: "missing",
					}),
				},
			],
		});
		const f = await fixture(pipeline.runChecks);
		await f.turn([a, b]);
		await f.queue([b]);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
	});

	it("does not retain a valid sibling after only the offending file is fixed", async () => {
		let fail = true;
		const pipeline = createLinterPipeline({
			cwd: "/repo",
			adapters: [
				{
					name: "fixture",
					key: "api:markdownlint",
					run: async (files) => (fail ? findings(files) : clean(files)),
				},
			],
			loadConfig: () => ({
				...DEFAULT_CONFIG,
				linters: { ".ts": { type: "api" as const, name: "markdownlint" } },
			}),
		});
		const f = await fixture(pipeline.runChecks);
		await f.turn([a, "/repo/valid.ts"]);
		fail = false;
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it.each(["findings", "tool-error"] as const)(
		"does not let clean LSP mask CLI %s",
		async (kind) => {
			const pipeline = createLinterPipeline({
				cwd: "/repo",
				adapters: [
					{
						name: "cli",
						key: "api:markdownlint",
						run: async (files) =>
							kind === "findings"
								? findings(files)
								: {
										...clean(files),
										kind,
										report: "tool failed",
										signature: "error",
									},
					},
					{ name: "lsp", key: "lsp", run: async (files) => clean(files) },
				],
				loadConfig: () => ({
					...DEFAULT_CONFIG,
					linters: { ".ts": { type: "api" as const, name: "markdownlint" } },
				}),
			});
			const f = await fixture(pipeline.runChecks);
			await f.turn([a]);
			await f.turn([b]);
			expect(isLinterClean(f.ctx as never)).toBe(false);
			await f.queue([a]);
			expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
		},
	);

	it("retains a failed LSP-only file alongside an unrelated successful CLI file", async () => {
		const yaml = "/repo/settings.yaml";
		const pipeline = createLinterPipeline({
			cwd: "/repo",
			adapters: [
				{
					name: "cli",
					key: "api:markdownlint",
					run: async (files) => clean(files),
				},
				{
					name: "lsp",
					key: "lsp",
					run: async (files) =>
						files.includes(yaml)
							? {
									...clean([]),
									kind: "tool-error",
									hasToolErrors: true,
									toolErrorFiles: [yaml],
									report: "LSP sync failed",
									signature: "lsp-error",
								}
							: clean([]),
				},
			],
			loadConfig: () => ({
				...DEFAULT_CONFIG,
				linters: { ".ts": { type: "api" as const, name: "markdownlint" } },
			}),
		});
		const f = await fixture(pipeline.runChecks);
		await f.turn([a, yaml]);
		await f.turn(["/repo/notes.txt"]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
	});

	it("keeps actionable findings and auto-fix when the same file also has a tool failure", async () => {
		vi.useFakeTimers();
		const f = await fixture(async (files) => ({
			...findings(files),
			hasToolErrors: true,
			toolErrorFiles: files,
			reportMode: "auto-follow-up",
		}));
		await f.turn([a]);
		await vi.advanceTimersByTimeAsync(0);
		expect(
			f.messages.some((message) => message.customType === "post-turn-linter"),
		).toBe(true);
		expect(f.orchestrator.getStateSnapshot().latestReportId).toBe(1);
		expect(f.fixes).toHaveLength(1);
		expect(isLinterClean(f.ctx as never)).toBe(false);
	});

	it("runs queued changes after cooldown without requiring another turn", async () => {
		vi.useFakeTimers();
		const f = await fixture(async (files) => clean(files), 15_000);
		await f.turn([a]);
		await f.turn([b]);
		expect(f.runChecks).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(f.runChecks).toHaveBeenCalledTimes(2);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(0);
	});

	it("keeps thrown validation failures blocked after an unrelated clean batch", async () => {
		const f = await fixture(async (files) => {
			if (files.includes(a)) throw new Error("validator crashed");
			return clean(files);
		});
		await f.turn([a]);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
	});

	it.each(["unresolvedFiles", "affectedFiles", "files"] as const)(
		"does not restore foreign-workspace failures from %s into the active workspace",
		async (field) => {
			const foreign = "/repo-neighbor/bad.ts";
			const f = await fixture(async (files) => clean(files));
			const persisted = {
				customType: "post-turn-linter-status",
				details: {
					status: "tool-error",
					root: "/repo",
					[field]:
						field === "unresolvedFiles"
							? [{ file: foreign, kind: "tool-error", toolError: true }]
							: [foreign],
				},
			};
			f.messages.push(persisted);
			await f.orchestrator.initialize(f.ctx as never);
			await f.turn([b]);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			expect(f.runChecks).toHaveBeenCalledTimes(1);
			expect(f.runChecks.mock.calls[0][0]).toEqual([b]);
			// Preserve the original report; do not validate or rewrite the other workspace.
			expect(f.messages).toContain(persisted);
		},
	);

	it("reports fresh foreign failures without latching them onto unrelated workspace checks", async () => {
		const foreign = "/elsewhere/bad.ts";
		let failCurrent = true;
		const f = await fixture(async (files) =>
			files.includes(foreign)
				? {
						...clean(files),
						kind: "findings",
						report: `${foreign}:1:1 ERROR fixture`,
						affectedFiles: [foreign],
						signature: "foreign-finding",
					}
				: files.includes(a) && failCurrent
					? findings(files)
					: clean(files),
		);
		await f.turn([foreign]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(f.messages.at(-1)?.details).toMatchObject({
			affectedFiles: [a],
			unresolvedFiles: expect.arrayContaining([
				expect.objectContaining({ file: a }),
				expect.objectContaining({ file: foreign }),
			]),
		});
		await f.orchestrator.initialize(f.ctx as never);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		failCurrent = false;
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it.each([
		{ cwd: "/repo", projectRoot: "/repo" },
		{ cwd: "/repo", projectRoot: "/repo/nested" },
		{ cwd: "/repo/module", projectRoot: "/repo" },
	])(
		"keeps external diagnostics blocking for project $projectRoot from workspace $cwd",
		async ({ cwd, projectRoot }) => {
			const f = await fixture(async (files) => clean(files), 0, { cwd });
			f.messages.push({
				customType: "post-turn-linter-status",
				details: {
					status: "tool-error",
					root: cwd,
					unresolvedFiles: [
						{
							file: "/elsewhere/dependency.go",
							kind: "tool-error",
							toolError: true,
							requiresFileCheck: false,
							projects: [{ root: projectRoot, key: "go-vet" }],
						},
					],
				},
			});
			await f.orchestrator.initialize(f.ctx as never);
			await f.turn([b]);
			expect(isLinterClean(f.ctx as never)).toBe(false);
		},
	);

	it.each(["root-alias", "file-escape"] as const)(
		"uses physical workspace ownership for %s diagnostics",
		async (kind) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-workspace-")));
			queueRoots.push(root);
			const workspace = join(root, "workspace");
			mkdirSync(workspace);
			const target = join(root, "alias");
			const original = join(workspace, "bad.ts");
			writeFileSync(original, "const bad = true;\n");
			const sibling = join(workspace, "other.ts");
			writeFileSync(sibling, "const other = true;\n");
			let cwd = workspace;
			let file = original;
			if (kind === "root-alias") {
				symlinkSync(workspace, target, "dir");
				cwd = target;
			} else {
				writeFileSync(target, "const external = true;\n");
				file = join(workspace, "escape.ts");
				symlinkSync(target, file);
			}
			const f = await fixture(async (files) => clean(files), 0, { cwd });
			f.messages.push({
				customType: "post-turn-linter-status",
				details: {
					status: "tool-error",
					root: cwd,
					unresolvedFiles: [{ file, kind: "tool-error", toolError: true }],
				},
			});
			await f.orchestrator.initialize(f.ctx as never);
			await f.turn([sibling]);
			expect(isLinterClean(f.ctx as never)).toBe(kind === "file-escape");
		},
	);

	it("restores unresolved per-file status after session initialization", async () => {
		let fail = true;
		const f = await fixture(async (files) =>
			files.includes(a) && fail ? findings(files) : clean(files),
		);
		await f.turn([a]);
		await f.orchestrator.initialize(f.ctx as never);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
		fail = false;
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it("restores only the active branch when navigating the session tree", async () => {
		const f = await fixture(async (files) =>
			files.includes(a) ? findings(files) : clean(files),
		);
		await f.turn([a]);
		const previous = [...f.messages];
		f.messages.splice(0);
		await f.orchestrator.onSessionTree(f.ctx as never);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		f.messages.splice(0, f.messages.length, ...previous);
		await f.orchestrator.onSessionTree(f.ctx as never);
		await f.turn([b]);
		expect(isLinterClean(f.ctx as never)).toBe(false);
	});

	it("drains remaining queued files after a manual run overlaps the cooldown", async () => {
		vi.useFakeTimers();
		let finish!: (result: CombinedValidationOutcome) => void;
		const manualPath = "/repo/manual.ts";
		const f = await fixture(
			async (files) =>
				files.includes(manualPath)
					? new Promise<CombinedValidationOutcome>((resolve) => {
							finish = resolve;
						})
					: clean(files),
			15_000,
		);
		await f.turn([a]);
		await f.turn([b]);
		const manual = f.manual(`${manualPath} --no-fix`);
		await vi.advanceTimersByTimeAsync(15_000);
		finish(clean([manualPath]));
		await manual;
		await vi.advanceTimersByTimeAsync(15_000);
		expect(f.runChecks).toHaveBeenCalledTimes(3);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(0);
	});

	it("cancels deferred lint on shutdown", async () => {
		vi.useFakeTimers();
		const f = await fixture(async (files) => clean(files), 15_000);
		await f.turn([a]);
		await f.turn([b]);
		await f.orchestrator.shutdown(f.ctx as never);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(f.runChecks).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("returns an actionable cleanup failure while retaining an unsettled run slot", async () => {
		vi.useFakeTimers();
		let finish!: (value: CombinedValidationOutcome) => void;
		const f = await fixture(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const run = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const stopping = f.orchestrator.shutdown(f.ctx as never);
		await vi.advanceTimersByTimeAsync(1500);
		await stopping;
		expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(true);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks).toHaveBeenCalledOnce();
		finish(findings([a]));
		await run;
		expect(f.messages).toEqual([]);
		await f.orchestrator.initialize(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(false);
	});

	it("automatically resumes the latest initialize intent after held cleanup settles", async () => {
		vi.useFakeTimers();
		let finish!: (value: CombinedValidationOutcome) => void;
		const f = await fixture(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			0,
			{ cwd: "/repo" },
		);
		const running = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const initializing = f.orchestrator.initialize({
			...f.ctx,
			cwd: "/latest",
		} as never);
		await vi.advanceTimersByTimeAsync(1500);
		await initializing;
		expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(true);
		expect(f.roots).not.toContain("/latest");
		finish(clean([a]));
		await running;
		await vi.waitFor(() => expect(f.roots.at(-1)).toBe("/latest"));
		expect(f.roots.at(-1)).toBe("/latest");
		expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(false);
		expect(f.messages).toEqual([]);
	});

	it.each(["during", "before-wait", "before-resume", "branch", "branch-wait"])(
		"preserves a write across held initialization (%s)",
		async (phase) => {
			const before = phase !== "during";
			vi.useFakeTimers();
			let finish!: (value: CombinedValidationOutcome) => void;
			let first = true;
			const f = await fixture(
				async (files) => {
					if (first) {
						first = false;
						return new Promise((resolve) => {
							finish = resolve;
						});
					}
					return clean(files);
				},
				0,
				{ cwd: "/repo" },
			);
			const old = f.turn([a]);
			await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
			const start = {
				toolCallId: "deferred-write",
				toolName: "write",
				args: { path: b },
			};
			if (before)
				await f.orchestrator.onToolExecutionStart(start, f.ctx as never);
			const initializing = phase.startsWith("branch")
				? f.orchestrator.onSessionTree(f.ctx as never)
				: f.orchestrator.initialize(f.ctx as never);
			await vi.advanceTimersByTimeAsync(1500);
			await initializing;
			if (phase === "before-resume" || phase === "branch") {
				finish(clean([a]));
				await old;
				await vi.waitFor(() =>
					expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(false),
				);
			}
			let accepted = false;
			const write = (async () => {
				if (!before)
					await f.orchestrator.onToolExecutionStart(start, f.ctx as never);
				await f.orchestrator.onToolExecutionEnd(
					{ toolCallId: start.toolCallId },
					f.ctx as never,
				);
				accepted = true;
			})();
			await Promise.resolve();
			const acceptedEarly = accepted;
			finish(clean([a]));
			await old;
			await write;
			if (phase.startsWith("branch")) {
				expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(0);
				await f.orchestrator.shutdown(f.ctx as never);
				return;
			}
			if (phase !== "before-resume") expect(acceptedEarly).toBe(false);
			expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);
			await f.orchestrator.onTurnEnd(f.ctx as never);
			expect(f.runChecks.mock.calls[1]?.[0]).toEqual([b]);
			expect(isLinterClean(f.ctx as never)).toBe(true);
			await f.orchestrator.shutdown(f.ctx as never);
		},
	);
	it.each([false, true])(
		"resumes deferred mutations only for their exact latest intent (same root: %s)",
		async (sameRoot) => {
			vi.useFakeTimers();
			let finish!: (value: CombinedValidationOutcome) => void;
			let first = true;
			const f = await fixture(
				async (files) => {
					if (first) {
						first = false;
						return new Promise((resolve) => {
							finish = resolve;
						});
					}
					return clean(files);
				},
				0,
				{ cwd: "/repo" },
			);
			const old = f.turn([a]);
			await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
			await f.orchestrator.onToolExecutionStart(
				{ toolCallId: "pre-hold", toolName: "write", args: { path: b } },
				f.ctx as never,
			);
			const init = f.orchestrator.initialize(f.ctx as never);
			await vi.advanceTimersByTimeAsync(1500);
			await init;
			const oldEdit = f.orchestrator.onToolExecutionEnd(
				{
					toolCallId: "old-context",
					result: { details: { modifiedFiles: [b] } },
				},
				f.ctx as never,
			);
			const other = { ...f.ctx, cwd: sameRoot ? "/repo" : "/other" };
			const newer = f.orchestrator.initialize(other as never);
			await vi.advanceTimersByTimeAsync(1500);
			await newer;
			const preHoldEnd = f.orchestrator.onToolExecutionEnd(
				{ toolCallId: "pre-hold" },
				other as never,
			);
			const fresh = `${other.cwd}/fresh.ts`;
			const newEdit = f.orchestrator.onToolExecutionEnd(
				{
					toolCallId: "new-context",
					result: { details: { modifiedFiles: [fresh] } },
				},
				other as never,
			);
			finish(clean([a]));
			await old;
			await Promise.all([oldEdit, newEdit, preHoldEnd]);
			await f.orchestrator.onTurnEnd(other as never);
			expect(f.runChecks.mock.calls[1]?.[0]).toEqual([fresh]);
			await f.orchestrator.shutdown(other as never);
		},
	);

	it("settles deferred tool callbacks on shutdown without accepting mutations", async () => {
		vi.useFakeTimers();
		let finish!: (value: CombinedValidationOutcome) => void;
		const f = await fixture(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			0,
			{ cwd: "/repo" },
		);
		const running = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const init = f.orchestrator.initialize(f.ctx as never);
		await vi.advanceTimersByTimeAsync(1500);
		await init;
		const waiting = f.orchestrator.onToolExecutionEnd(
			{
				toolCallId: "shutdown-wait",
				result: { details: { modifiedFiles: [b] } },
			},
			f.ctx as never,
		);
		const stopping = f.orchestrator.shutdown(f.ctx as never);
		await waiting;
		finish(clean([a]));
		await running;
		await stopping;
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(0);
		expect(f.messages).toEqual([]);
	});

	it("does not publish late lint completion after shutdown", async () => {
		let finish!: (value: CombinedValidationOutcome) => void;
		const f = await fixture(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const running = f.turn([a]);
		await vi.waitFor(() => expect(f.runChecks).toHaveBeenCalledOnce());
		const stopping = f.orchestrator.shutdown(f.ctx as never);
		expect(f.orchestrator.getStateSnapshot().runInProgress).toBe(true);
		finish(findings([a]));
		await running;
		await stopping;
		expect(f.messages).toHaveLength(0);
	});
});

describe("verdicts invalidated by out-of-band edits", () => {
	// A shell formatter (biome --write through bash) or an external editor rewrites
	// file bytes without emitting details.modifiedFiles, so nothing enters the queue
	// and the previous verdict is re-emitted for bytes that no longer exist.
	function mutableStats(
		initial: Array<[string, { mtimeMs: number; size: number }]>,
	) {
		const stats = new Map(initial);
		const missing = new Set<string>();
		return {
			stat: (path: string) => {
				if (missing.has(path)) throw new Error(`ENOENT: ${path}`);
				return stats.get(path) ?? { mtimeMs: 1, size: 1 };
			},
			rewrite: (path: string, next: { mtimeMs: number; size: number }) =>
				stats.set(path, next),
			remove: (path: string) => {
				missing.add(path);
				stats.delete(path);
			},
		};
	}

	async function twoPassFixture(
		first: "clean" | "findings",
		second: "clean" | "findings",
	) {
		const counters = mutableStats([[a, { mtimeMs: 1, size: 10 }]]);
		let pass = 0;
		const f = await fixture(
			async (files) => {
				const kind = pass === 0 ? first : second;
				pass += 1;
				return kind === "findings" ? findings(files) : clean(files);
			},
			0,
			{ stat: counters.stat },
		);
		return { f, counters };
	}

	it("re-checks a file a shell formatter fixed after a findings verdict", async () => {
		const { f, counters } = await twoPassFixture("findings", "clean");
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(false);

		// The fix happens outside the editor tools: new bytes, no tool event.
		counters.rewrite(a, { mtimeMs: 2, size: 9 });
		await f.orchestrator.onTurnEnd(f.ctx as never);

		expect(f.runChecks).toHaveBeenCalledTimes(2);
		expect(f.runChecks.mock.calls[1]?.[0]).toEqual([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it("re-checks a file a shell formatter broke after a clean verdict", async () => {
		const { f, counters } = await twoPassFixture("clean", "findings");
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);

		counters.rewrite(a, { mtimeMs: 2, size: 12 });
		await f.orchestrator.onTurnEnd(f.ctx as never);

		expect(f.runChecks).toHaveBeenCalledTimes(2);
		expect(isLinterClean(f.ctx as never)).toBe(false);
	});

	it("does not re-check verified files whose bytes are unchanged", async () => {
		const f = await fixture(async (files) => clean(files), 0, {
			stat: () => ({ mtimeMs: 1, size: 10 }),
		});
		await f.turn([a]);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);

		expect(f.runChecks).toHaveBeenCalledTimes(1);
	});

	it("re-checks out-of-band edits through the manual recovery command", async () => {
		// The gate tells users to run /post-turn-linter-run when it sees a non-clean
		// verdict, so a bare run must not answer "no files to lint" after a shell
		// formatter rewrote the file.
		const counters = mutableStats([[a, { mtimeMs: 1, size: 10 }]]);
		let pass = 0;
		const f = await fixture(
			async (files) => {
				const kind = pass === 0 ? "findings" : "clean";
				pass += 1;
				return kind === "findings" ? findings(files) : clean(files);
			},
			0,
			{ stat: counters.stat },
		);
		await f.turn([a]);
		expect(isLinterClean(f.ctx as never)).toBe(false);

		counters.rewrite(a, { mtimeMs: 2, size: 9 });
		await f.manual("--no-fix");

		expect(f.runChecks).toHaveBeenCalledTimes(2);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it("drops a verified file that disappeared out of band", async () => {
		const counters = mutableStats([[a, { mtimeMs: 1, size: 10 }]]);
		const f = await fixture(async (files) => clean(files), 0, {
			stat: counters.stat,
		});
		await f.turn([a]);

		counters.remove(a);
		await f.orchestrator.onTurnEnd(f.ctx as never);
		await f.orchestrator.onTurnEnd(f.ctx as never);

		expect(f.runChecks).toHaveBeenCalledTimes(1);
		expect(isLinterClean(f.ctx as never)).toBe(true);
	});

	it("keeps detected drift through baseline trimming when 1000 new files saturate the queue", async () => {
		vi.useFakeTimers();
		const counters = mutableStats([[a, { mtimeMs: 1, size: 10 }]]);
		const f = await fixture(async (files) => clean(files), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
			stat: counters.stat,
		});
		await f.turn([a]);
		expect(f.runChecks).toHaveBeenCalledTimes(1);

		const bulk = Array.from(
			{ length: 1000 },
			(_, i) => `/repo/bulk-${String(i).padStart(4, "0")}.ts`,
		);
		await f.queue(bulk);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1000);

		// The rewrite lands while the queue is full, so the file cannot be queued.
		counters.rewrite(a, { mtimeMs: 2, size: 9 });
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[1]?.[0]).toEqual(bulk);
		// The clean bulk pass must not mask the unvalidated out-of-band change.
		expect(isLinterClean(f.ctx as never)).toBe(false);
		expect(f.orchestrator.getStateSnapshot().queuedFiles).toBe(1);

		// Recording 1000 fresh baselines trims the map; the pending drift survives
		// and is re-queued as soon as the queue has room.
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[2]?.[0]).toEqual([a]);
		expect(f.runChecks).toHaveBeenCalledTimes(3);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("prefers recently re-verified baselines when trimming to MAX_MODIFIED_FILES", async () => {
		vi.useFakeTimers();
		const bulk = Array.from(
			{ length: 999 },
			(_, i) => `/repo/bulk-${String(i).padStart(4, "0")}.ts`,
		);
		const extra = "/repo/z-extra.ts";
		const counters = mutableStats([
			[a, { mtimeMs: 1, size: 10 }],
			...bulk.map((file): [string, { mtimeMs: number; size: number }] => [
				file,
				{ mtimeMs: 1, size: 10 },
			]),
			[extra, { mtimeMs: 1, size: 10 }],
		]);
		const f = await fixture(async (files) => clean(files), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
			stat: counters.stat,
		});
		await f.turn([a, ...bulk]);
		expect(f.runChecks).toHaveBeenCalledTimes(1);

		// Re-verifying the oldest baseline must refresh its retention order.
		await f.turn([a]);
		expect(f.runChecks).toHaveBeenCalledTimes(2);
		await f.turn([extra]);
		expect(f.runChecks).toHaveBeenCalledTimes(3);

		counters.rewrite(a, { mtimeMs: 2, size: 11 });
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks).toHaveBeenCalledTimes(4);
		expect(f.runChecks.mock.calls[3]?.[0]).toEqual([a]);
		await f.orchestrator.shutdown(f.ctx as never);
	});

	it("re-queues pending drift when stats return to the recorded baseline", async () => {
		vi.useFakeTimers();
		const counters = mutableStats([[a, { mtimeMs: 1, size: 10 }]]);
		const f = await fixture(async (files) => clean(files), 0, {
			cwd: "/repo",
			overflowLedger: queueLedger(),
			stat: counters.stat,
		});
		await f.turn([a]);

		const bulk = Array.from(
			{ length: 1000 },
			(_, i) => `/repo/bulk-${String(i).padStart(4, "0")}.ts`,
		);
		await f.queue(bulk);
		counters.rewrite(a, { mtimeMs: 2, size: 9 });
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[1]?.[0]).toEqual(bulk);
		expect(isLinterClean(f.ctx as never)).toBe(false);

		// The already detected change must still be revalidated even if the stats
		// happen to match the recorded baseline again by the recovery sweep.
		counters.rewrite(a, { mtimeMs: 1, size: 10 });
		await f.orchestrator.onTurnEnd(f.ctx as never);
		expect(f.runChecks.mock.calls[2]?.[0]).toEqual([a]);
		expect(isLinterClean(f.ctx as never)).toBe(true);
		await f.orchestrator.shutdown(f.ctx as never);
	});
});
