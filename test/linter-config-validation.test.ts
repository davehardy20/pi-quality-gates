import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLinterConfig } from "../src/linter/config-loader.js";
import {
	LinterConfigurationError,
	validateLinterConfiguration,
} from "../src/linter/config-validation.js";
import {
	createLinterOrchestrator,
	type LinterOrchestratorDependencies,
} from "../src/linter/orchestrator.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";

const roots: string[] = [];
function root() {
	const p = realpathSync(mkdtempSync(join(tmpdir(), "qg-config-")));
	roots.push(p);
	return p;
}
function config(cwd: string, value: string, folder = ".pi") {
	mkdirSync(join(cwd, folder), { recursive: true });
	writeFileSync(join(cwd, folder, "linter.config.json"), value);
}
function cliConfig(cwd: string, extension = ".py") {
	config(
		cwd,
		JSON.stringify({
			reportMode: "report-only",
			cooldownMs: 0,
			linters: {
				[extension]: {
					type: "cli",
					name: "fixture",
					command: process.execPath,
					args: ["-e", "process.exit(0)", "--"],
				},
			},
		}),
	);
}
type PendingFile = {
	file: string;
	kind: "findings" | "tool-error";
	toolError?: boolean;
	requiresFileCheck?: boolean;
	configurationOnly?: true;
	projects?: Array<{ root: string; key: string }>;
};
async function lintSession(
	cwd: string,
	saved?: PendingFile,
	factory?: LinterOrchestratorDependencies["createPipeline"],
) {
	const messages: Array<{
		customType?: string;
		details?: {
			status?: string;
			files?: string[];
			skippedFiles?: string[];
			unresolvedFiles?: PendingFile[];
		};
	}> = saved
		? [
				{
					customType: "post-turn-linter-status",
					details: { status: saved.kind, unresolvedFiles: [saved] },
				},
			]
		: [];
	const ctx = {
		cwd,
		hasUI: false,
		isIdle: () => true,
		sessionManager: {
			getBranch: () => messages.map((m) => ({ type: "custom_message", ...m })),
			getSessionFile: () => null,
		},
	};
	const orchestrator = createLinterOrchestrator(
		{
			sendMessage: (message: (typeof messages)[number]) =>
				messages.push(message),
			sendUserMessage: () => {},
		} as never,
		{
			existsSync,
			statSync,
			loadLinterConfig,
			setTimeout,
			isQualityGatesSubAgentRuntime: () => false,
			stopLspClients: async () => {},
			createPipeline:
				factory ??
				((directory, lspConfig, context, snapshot) =>
					createLinterPipeline({
						cwd: directory,
						lspConfig,
						lspContext: context,
						config: snapshot,
					})),
			writeLinterReportSidecar: async () => {
				throw new Error("fixture sidecar unavailable");
			},
			recoverLinterReportSidecar: async () => {
				throw new Error("unused");
			},
		},
	);
	await orchestrator.initialize(ctx as never);
	return {
		orchestrator,
		ctx,
		last: () => messages.at(-1)?.details,
		run: async (file: string) => {
			await orchestrator.onToolExecutionEnd(
				{
					toolCallId: "fixture",
					result: { details: { modifiedFiles: [file] } },
				},
				ctx as never,
			);
			await orchestrator.onTurnEnd(ctx as never);
		},
	};
}

afterEach(() => {
	for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});

describe("linter runtime configuration validation", () => {
	it.each([
		{ cooldownMs: -5 },
		{ cooldownMs: 3_600_001 },
		{ cooldownMs: 0.5 },
		{ timeoutMs: 0 },
		{ timeoutMs: 600_001 },
		{ timeoutMs: Infinity },
		{ reportMode: "nonsense" },
		{ runtimeMode: false },
		{ lsp: { enabled: "false" } },
		{ lsp: { enabled: null } },
		{ lsp: { settleMs: -1 } },
		{ lsp: { maxFilesPerWorkspace: 0 } },
		{ lsp: { minSeverity: "critical" } },
		{ lsp: { extensions: ["ts"] } },
		{ linters: { ".ts": null } },
		{ linters: { ".ts": { type: "api" } } },
		{ linters: { ".ts": { type: "cli", args: [], name: "fixture" } } },
		{ linters: { ".ts": { type: "cli", args: [], command: "node" } } },
		{ linters: { ".ts": { type: "api", name: "unknown" } } },
		{
			linters: {
				".ts": {
					type: "cli",
					name: "fixture",
					command: "node",
					args: "--check",
				},
			},
		},
		{
			linters: {
				".ts": {
					type: "cli",
					name: "fixture",
					command: "node",
					args: [],
					mode: "unknown",
				},
			},
		},
		{ linters: { ".ts": { type: "api", name: "go", runner: "untrusted" } } },
		null,
		[],
		{ unknown: true },
	])("rejects malformed typed data without echoing values (%j)", (value) => {
		expect(() =>
			validateLinterConfiguration(value, "/project/.pi/linter.config.json"),
		).toThrow(LinterConfigurationError);
	});
	it("distinguishes absent config from malformed higher-precedence config", async () => {
		const cwd = root();
		expect((await loadLinterConfig(cwd)).lsp?.enabled).toBe(false);
		config(
			cwd,
			JSON.stringify({ reportMode: "report-only", cooldownMs: 0 }),
			".opencode",
		);
		expect((await loadLinterConfig(cwd)).cooldownMs).toBe(0);
		config(cwd, '{"SECRET-CANARY":');
		await expect(loadLinterConfig(cwd)).rejects.toThrow(
			"must be valid strict JSON",
		);
		await expect(loadLinterConfig(cwd)).rejects.not.toThrow("SECRET-CANARY");
	});
	it("preserves valid custom CLI arguments, defaults, precedence and separate Markdownlint JSONC", async () => {
		const cwd = root();
		config(
			cwd,
			JSON.stringify({
				reportMode: "report-only",
				cooldownMs: 0,
				linters: {
					".custom": {
						type: "cli",
						name: "custom",
						command: "trusted-command",
						args: ["--format", "a b"],
						mode: "project-root",
						rootMarker: "project.json",
					},
				},
				lsp: { enabled: false, settleMs: 0 },
			}),
		);
		config(cwd, JSON.stringify({ reportMode: "auto-follow-up" }), ".opencode");
		writeFileSync(
			join(cwd, ".markdownlint.jsonc"),
			'// separate parser\n{"MD013":{"line_length":90},}\n',
		);
		const result = await loadLinterConfig(cwd);
		expect(result.reportMode).toBe("report-only");
		expect(result.linters[".custom"]).toMatchObject({
			args: ["--format", "a b"],
			rootMarker: "project.json",
		});
		expect(result.linters[".py"]).toBeDefined();
		expect(result.markdownlintConfig?.MD013).toEqual({ line_length: 90 });
		expect(result.lsp?.enabled).toBe(false);
	});
	it("rejects oversize and symlinked config files", async () => {
		const cwd = root();
		config(cwd, " ".repeat(256 * 1024 + 1));
		await expect(loadLinterConfig(cwd)).rejects.toThrow("256 KiB");
		rmSync(join(cwd, ".pi", "linter.config.json"));
		const outside = join(root(), "config.json");
		writeFileSync(outside, "{}");
		symlinkSync(outside, join(cwd, ".pi", "linter.config.json"));
		await expect(loadLinterConfig(cwd)).rejects.toThrow("regular file");
	});
	it.skipIf(process.platform === "win32")(
		"rejects a FIFO without blocking or falling through",
		async () => {
			const cwd = root();
			mkdirSync(join(cwd, ".pi"));
			expect(
				spawnSync("mkfifo", [join(cwd, ".pi", "linter.config.json")]).status,
			).toBe(0);
			config(cwd, "{}", ".opencode");
			await expect(loadLinterConfig(cwd)).rejects.toThrow("regular file");
		},
	);
	it("preserves unresolved identities through invalid initialization, navigation and corrected configuration", async () => {
		const cwd = root(),
			prior = join(cwd, "prior.py"),
			other = join(cwd, "other.py");
		writeFileSync(prior, "x = 1\n");
		writeFileSync(other, "x = 2\n");
		config(cwd, '{"lsp":{"enabled":"false"}}');
		const saved: PendingFile = {
			file: prior,
			kind: "findings",
			toolError: false,
			requiresFileCheck: true,
			projects: [{ root: cwd, key: "prior-project" }],
		};
		const s = await lintSession(cwd, saved);
		expect(s.last()?.unresolvedFiles).toEqual([saved]);
		await s.orchestrator.onSessionTree(s.ctx as never);
		expect(s.last()?.unresolvedFiles).toEqual([saved]);
		cliConfig(cwd);
		await s.orchestrator.initialize(s.ctx as never);
		await s.run(other);
		expect(s.last()?.unresolvedFiles).toEqual([saved]);
		await s.orchestrator.shutdown(s.ctx as never);
	});
	it.each(["none", "file", "project"] as const)(
		"retires only config-created skipped coverage after correction (prior: %s)",
		async (prior) => {
			const cwd = root(),
				file = join(cwd, "file.uncovered");
			writeFileSync(file, "fixture\n");
			config(cwd, '{"lsp":{"enabled":"false"}}');
			const saved: PendingFile | undefined =
				prior === "none"
					? undefined
					: {
							file,
							kind: prior === "project" ? "findings" : "tool-error",
							requiresFileCheck: prior !== "project",
							toolError: prior !== "project",
							projects:
								prior === "project"
									? [{ root: cwd, key: "prior-project" }]
									: undefined,
						};
			const s = await lintSession(cwd, saved);
			await s.run(file);
			expect(s.last()?.files).toEqual([]);
			expect(s.last()?.unresolvedFiles?.[0].configurationOnly).toBe(
				prior === "none" ? true : undefined,
			);
			await s.orchestrator.onSessionTree(s.ctx as never);
			expect(s.last()?.unresolvedFiles?.[0].configurationOnly).toBe(
				prior === "none" ? true : undefined,
			);
			config(cwd, '{"reportMode":"report-only","cooldownMs":0}');
			await s.orchestrator.initialize(s.ctx as never);
			await s.run(file);
			expect(s.last()?.files).toEqual([]);
			expect(s.last()?.skippedFiles).toEqual([file]);
			if (prior === "none") {
				expect(s.last()?.status).toBe("clean");
				expect(s.last()?.unresolvedFiles ?? []).toEqual([]);
			} else {
				expect(s.last()?.status).not.toBe("clean");
				expect(s.last()?.unresolvedFiles?.[0]).toMatchObject(
					saved as PendingFile,
				);
				if (prior === "file") {
					cliConfig(cwd, ".uncovered");
					await s.orchestrator.initialize(s.ctx as never);
					await s.run(file);
					expect(s.last()?.status).toBe("clean");
				}
			}
			await s.orchestrator.shutdown(s.ctx as never);
		},
	);
	it("uses one selected config snapshot for a run and reloads on the next run", async () => {
		const cwd = root(),
			file = join(cwd, "file.py");
		writeFileSync(file, "x = 1\n");
		cliConfig(cwd);
		const s = await lintSession(
			cwd,
			undefined,
			(directory, lspConfig, context, snapshot) => {
				config(cwd, "{invalid");
				return createLinterPipeline({
					cwd: directory,
					lspConfig,
					lspContext: context,
					config: snapshot,
				});
			},
		);
		await s.run(file);
		expect(s.last()?.status).toBe("clean");
		await s.run(file);
		expect(s.last()?.status).toBe("tool-error");
		expect(s.last()?.files).toEqual([]);
		await s.orchestrator.shutdown(s.ctx as never);
	});

	it.each([false, true])(
		"reports config failure safely, including after valid auto-follow-up (%s)",
		async (startedValid) => {
			const cwd = root();
			const file = join(cwd, "x.py");
			writeFileSync(file, "x = 1\n");
			config(
				cwd,
				startedValid
					? JSON.stringify({ reportMode: "auto-follow-up", cooldownMs: 0 })
					: '{"lsp":{"enabled":"false"}}',
			);
			const messages: Array<{
				customType?: string;
				details?: { status?: string };
			}> = [];
			const fixes: string[] = [];
			const ctx = {
				cwd,
				hasUI: false,
				isIdle: () => true,
				sessionManager: {
					getBranch: () =>
						messages.map((m) => ({ type: "custom_message", ...m })),
					getSessionFile: () => null,
				},
			};
			const orchestrator = createLinterOrchestrator({
				sendMessage: (m: (typeof messages)[number]) => messages.push(m),
				sendUserMessage: (m: string) => fixes.push(m),
			} as never);
			await orchestrator.initialize(ctx as never);
			if (startedValid) {
				expect(orchestrator.getStateSnapshot().reportMode).toBe(
					"auto-follow-up",
				);
				config(cwd, '{"lsp":{"enabled":"false"}}');
			} else {
				expect(orchestrator.getStateSnapshot().reportMode).toBe("report-only");
				expect(messages.at(-1)?.details?.status).toBe("tool-error");
			}
			await orchestrator.onToolExecutionEnd(
				{ toolCallId: "write", result: { details: { modifiedFiles: [file] } } },
				ctx as never,
			);
			await orchestrator.onTurnEnd(ctx as never);
			expect(messages.at(-1)?.details?.status).toBe("tool-error");
			expect(fixes).toEqual([]);
			expect(orchestrator.getStateSnapshot().reportMode).toBe("report-only");
			config(
				cwd,
				JSON.stringify({
					reportMode: "report-only",
					linters: {
						".py": {
							type: "cli",
							name: "fixture",
							command: process.execPath,
							args: ["-e", "process.exit(0)", "--"],
						},
					},
				}),
			);
			await orchestrator.initialize(ctx as never);
			await orchestrator.onToolExecutionEnd(
				{ toolCallId: "write", result: { details: { modifiedFiles: [file] } } },
				ctx as never,
			);
			await orchestrator.onTurnEnd(ctx as never);
			expect(messages.at(-1)?.details?.status).toBe("clean");
			await orchestrator.shutdown(ctx as never);
		},
	);
});
