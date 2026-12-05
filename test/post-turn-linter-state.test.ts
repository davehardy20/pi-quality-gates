import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/linter/config-loader.js";
import { createLinterOrchestrator } from "../src/linter/orchestrator.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";
import type { CombinedValidationOutcome } from "../src/linter/types.js";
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

afterEach(() => vi.useRealTimers());

async function fixture(
	run: (files: string[]) => Promise<CombinedValidationOutcome>,
	cooldownMs = 0,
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
	const ctx = {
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
			existsSync: () => true,
			loadLinterConfig: async () => ({
				...DEFAULT_CONFIG,
				cooldownMs,
				reportMode: "report-only",
			}),
			createPipeline: () => ({ runChecks }) as never,
			setTimeout,
			statSync: () => ({ mtimeMs: 1, size: 1 }),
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
		await f.orchestrator.shutdown(f.ctx as never);
		finish(findings([a]));
		await running;
		expect(f.messages).toHaveLength(0);
	});
});
