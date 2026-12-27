import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { stopAllLspClients } from "../shared/lsp-service.js";
import { isWithinDirectory } from "../shared/path-utils.js";
import { isQualityGatesSubAgentRuntime } from "../shared/runtime-detection.js";
import { LinterConfigurationError } from "./config-validation.js";
import {
	DEFAULT_CONFIG,
	loadLinterConfig,
	MAX_MODIFIED_FILES,
} from "./core.js";
import {
	createOverflowLedger,
	type OverflowLedger,
	type OverflowLedgerHead,
} from "./overflow-ledger.js";
import {
	createLinterPipeline,
	isBuiltInIgnoredAgentArtifact,
	type LinterPipeline,
} from "./pipeline.js";
import { retainFileReport } from "./report-builder.js";
import {
	buildSummaryFirstLintMessage,
	deriveSessionId,
	type LinterReportSidecarMetadata,
	type LinterReportSidecarWriteResult,
	parseReportRecoveryArgs,
	recoverLinterReportSidecar,
	writeLinterReportSidecar,
} from "./report-hygiene.js";
import type {
	CombinedValidationOutcome,
	LinterConfig,
	LspDiagnosticsConfig,
	ReportMode,
} from "./types.js";

export interface LinterOrchestratorDependencies {
	stopLspClients?: typeof stopAllLspClients;
	overflowLedger?: OverflowLedger;
	existsSync: typeof existsSync;
	loadLinterConfig: typeof loadLinterConfig;
	createPipeline: (
		cwd: string,
		lspConfig: LspDiagnosticsConfig,
		ctx: ExtensionContext,
		config?: LinterConfig,
	) => LinterPipeline;
	setTimeout: (callback: () => void, ms?: number) => unknown;
	clearTimeout?: (timer: unknown) => void;
	statSync: (path: string) => { mtimeMs: number; size: number };
	writeLinterReportSidecar: typeof writeLinterReportSidecar;
	recoverLinterReportSidecar: typeof recoverLinterReportSidecar;
	isQualityGatesSubAgentRuntime: typeof isQualityGatesSubAgentRuntime;
}

interface LinterControllerState {
	modifiedFiles: Set<string>;
	pendingToolFiles: Map<string, string[]>;
	lastRunAt: number;
	runInProgress: boolean;
	shutDown: boolean;
	lastReportedSignature: string | null;
	latestLintMessage: string | null;
	latestFiles: string[];
	latestReportId: number;
	latestReportSidecar: LinterReportSidecarMetadata | null;
	pendingFixReportId: number | null;
	cooldownMs: number;
	reportMode: ReportMode;
	lspConfig: LspDiagnosticsConfig;
	isSubAgentRuntime: boolean;
}

export interface LinterStateSnapshot {
	overflow?: {
		epochs: number;
		remaining: number;
		ready: number;
		error?: string;
	} | null;
	queuedFiles: number;
	cooldownMs: number;
	reportMode: ReportMode;
	runInProgress: boolean;
	latestReportId: number;
	pendingFixReportId: number | null;
	latestReportSidecar: LinterReportSidecarMetadata | null;
	isSubAgentRuntime: boolean;
}

export interface LinterToolExecutionEvent {
	toolCallId: string;
	toolName?: string;
	args?: Record<string, unknown>;
	input?: Record<string, unknown>;
	result?: Record<string, unknown>;
	isError?: boolean;
}

export interface LinterOrchestrator {
	initialize(ctx: ExtensionContext): Promise<void>;
	onSessionTree(ctx: ExtensionContext): Promise<void>;
	shutdown(ctx: ExtensionContext): Promise<void>;
	onToolExecutionStart(
		event: LinterToolExecutionEvent,
		ctx?: ExtensionContext,
	): Promise<void>;
	onToolExecutionEnd(
		event: LinterToolExecutionEvent,
		ctx: ExtensionContext,
	): Promise<void>;
	onTurnEnd(ctx: ExtensionContext): Promise<void>;
	registerCommands(api: ExtensionAPI): void;
	getStateSnapshot(): LinterStateSnapshot;
}

function normalizeFilePath(
	path: string | undefined,
	cwd = process.cwd(),
): string | null {
	if (!path) return null;
	try {
		return resolve(cwd, path);
	} catch {
		return null;
	}
}

function detectModifiedFilesFromToolEvent(
	event: {
		toolName?: string;
		args?: Record<string, unknown>;
		input?: Record<string, unknown>;
	},
	cwd = process.cwd(),
): string[] {
	const params = event.args ?? event.input;
	switch (event.toolName) {
		case "write":
		case "edit":
		case "create_text_file": {
			const path = typeof params?.path === "string" ? params.path : undefined;
			const normalized = normalizeFilePath(path, cwd);
			return normalized ? [normalized] : [];
		}
		case "hashline_edit": {
			const path =
				typeof params?.filePath === "string" ? params.filePath : undefined;
			const rename =
				typeof params?.rename === "string" ? params.rename : undefined;
			if (rename) {
				const renamed = normalizeFilePath(rename, cwd);
				return renamed ? [renamed] : [];
			}
			const normalized = normalizeFilePath(path, cwd);
			return normalized ? [normalized] : [];
		}
		case "lsp_rename": {
			const path =
				typeof params?.filePath === "string" ? params.filePath : undefined;
			const normalized = normalizeFilePath(path, cwd);
			return normalized ? [normalized] : [];
		}
		case "ast_grep_replace": {
			const paths = params?.paths;
			if (Array.isArray(paths)) {
				return paths
					.map((p) =>
						typeof p === "string" ? normalizeFilePath(p, cwd) : null,
					)
					.filter((p): p is string => Boolean(p));
			}
			return [];
		}
		default:
			return [];
	}
}

function detectModifiedFilesFromToolResult(
	event: {
		toolName?: string;
		result?: Record<string, unknown>;
	},
	cwd = process.cwd(),
): string[] | null {
	// Shared contract: any mutating tool can emit details.modifiedFiles
	if (event.result?.details) {
		const details = event.result.details as Record<string, unknown>;
		const modifiedFiles = details.modifiedFiles;
		if (Array.isArray(modifiedFiles)) {
			return modifiedFiles
				.map((p) => (typeof p === "string" ? normalizeFilePath(p, cwd) : null))
				.filter((p): p is string => Boolean(p));
		}
	}

	// Legacy fallback for lsp_rename before shared contract adoption
	if (event.toolName === "lsp_rename" && event.result?.details) {
		const details = event.result.details as Record<string, unknown>;
		const edit = details.edit as Record<string, unknown> | undefined;
		if (edit?.changes) {
			const changes = edit.changes as Record<string, unknown[]>;
			return Object.keys(changes)
				.map((uri) => {
					try {
						return normalizeFilePath(new URL(uri).pathname, cwd);
					} catch {
						return null;
					}
				})
				.filter((p): p is string => Boolean(p));
		}
	}
	return null;
}

function buildReportSignature(files: string[], report: string): string {
	return JSON.stringify({ files: [...files].sort(), report });
}

function getFileStats(
	filePath: string,
	statFn: LinterOrchestratorDependencies["statSync"],
): { mtimeMs: number; size: number } | null {
	try {
		const s = statFn(filePath);
		return { mtimeMs: s.mtimeMs, size: s.size };
	} catch {
		return null;
	}
}

function physicalPath(file: string): string {
	try {
		return realpathSync(file);
	} catch {
		return file;
	}
}

function diagnosticBelongsToRoot(
	file: string,
	root: string,
	projects: Array<{ root: string; key: string }> = [],
): boolean {
	// Ambiguous legacy paths must remain blocking, not be silently excluded.
	if (typeof file !== "string" || !isAbsolute(file)) return true;
	const physicalRoot = physicalPath(root);
	const physicalFile = physicalPath(file);
	if (
		physicalFile === physicalRoot ||
		isWithinDirectory(physicalFile, physicalRoot)
	)
		return true;
	return projects.some((project) => {
		if (typeof project.root !== "string" || !isAbsolute(project.root))
			return true;
		const projectRoot = physicalPath(project.root);
		return (
			projectRoot === physicalRoot ||
			isWithinDirectory(projectRoot, physicalRoot) ||
			isWithinDirectory(physicalRoot, projectRoot)
		);
	});
}

function combineProjects(
	...groups: Array<Array<{ root: string; key: string }> | undefined>
): Array<{ root: string; key: string }> {
	return [
		...new Map(
			groups
				.flatMap((group) => group ?? [])
				.map((project) => [
					JSON.stringify([project.root, project.key]),
					project,
				]),
		).values(),
	];
}

function parseFixReportId(args: string | undefined): number | null {
	const match = (args || "").match(/(?:^|\s)--report-id=(\d+)(?:\s|$)/);
	if (!match) return null;
	const reportId = Number.parseInt(match[1], 10);
	return Number.isFinite(reportId) ? reportId : null;
}

function reconstructLspConfig(
	ctx: ExtensionContext,
): LspDiagnosticsConfig | null {
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom_message") continue;
		if (entry.customType !== "post-turn-linter") continue;
		const details = entry.details as
			| { lspConfig?: LspDiagnosticsConfig }
			| undefined;
		if (details?.lspConfig) {
			return details.lspConfig;
		}
	}
	return null;
}

function reconstructLatestReport(ctx: ExtensionContext): {
	reportId: number;
	sidecar: LinterReportSidecarMetadata | null;
	affectedFiles: string[];
	message: string | null;
} | null {
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom_message") continue;
		if (
			entry.customType === "post-turn-linter-status" &&
			(entry.details as { status?: string })?.status === "clean"
		)
			return null;
		if (entry.customType !== "post-turn-linter") continue;
		const details = entry.details as
			| {
					summary?: {
						reportId?: number;
						sidecar?: LinterReportSidecarMetadata;
						affectedFiles?: string[];
					};
			  }
			| undefined;
		const reportId = details?.summary?.reportId;
		if (typeof reportId !== "number" || !Number.isFinite(reportId)) {
			continue;
		}
		const content = (entry as { content?: unknown }).content;
		return {
			reportId,
			sidecar: details?.summary?.sidecar ?? null,
			affectedFiles: details?.summary?.affectedFiles ?? [],
			message: typeof content === "string" ? content : null,
		};
	}
	return null;
}

function tokenizeArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inQuote = false;
	let quoteChar = "";

	for (let i = 0; i < input.length; i++) {
		const char = input[i];

		if (inQuote) {
			if (char === quoteChar) {
				inQuote = false;
				quoteChar = "";
				tokens.push(current);
				current = "";
			} else {
				current += char;
			}
			continue;
		}

		if (char === '"' || char === "'") {
			inQuote = true;
			quoteChar = char;
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}

		if (/\s/.test(char)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}

		current += char;
	}

	if (current) tokens.push(current);
	return tokens;
}

export function createLinterOrchestrator(
	pi: ExtensionAPI,
	deps: LinterOrchestratorDependencies = {
		existsSync,
		loadLinterConfig,
		createPipeline: (cwd, lspConfig, ctx, config) =>
			createLinterPipeline({ cwd, config, lspConfig, lspContext: ctx }),
		setTimeout,
		statSync,
		writeLinterReportSidecar,
		recoverLinterReportSidecar,
		isQualityGatesSubAgentRuntime,
	},
): LinterOrchestrator {
	const state: LinterControllerState = {
		modifiedFiles: new Set<string>(),
		pendingToolFiles: new Map<string, string[]>(),
		lastRunAt: 0,
		runInProgress: false,
		shutDown: false,
		lastReportedSignature: null,
		latestLintMessage: null,
		latestFiles: [],
		latestReportId: 0,
		latestReportSidecar: null,
		pendingFixReportId: null,
		cooldownMs: DEFAULT_CONFIG.cooldownMs ?? 15_000,
		reportMode: DEFAULT_CONFIG.reportMode ?? "report-only",
		lspConfig: DEFAULT_CONFIG.lsp ?? { enabled: false },
		isSubAgentRuntime: deps.isQualityGatesSubAgentRuntime(),
	};

	let activeRoot = process.cwd();
	const cwd = () => activeRoot;
	const editVersions = new Map<string, number>();
	let validatingFiles = new Set<string>();
	let editEpoch = 0;
	const pendingRoots = new Map<string, { root: string; generation: number }>();
	function invalidate(file: string): void {
		editEpoch++;
		if (validatingFiles.has(file))
			editVersions.set(file, (editVersions.get(file) ?? 0) + 1);
	}
	// Baseline of the bytes each file's latest verdict was computed from. Editor
	// tools queue their own files, so this map is what catches edits that arrive
	// without a tool event: a bash formatter, an external editor, a git operation.
	const verifiedStats = new Map<string, { mtimeMs: number; size: number }>();
	// Files whose bytes changed out of band while the modified queue was full. Their
	// baseline is the only record of the change, so baseline trimming must never
	// evict them before they are re-queued and re-verified.
	const pendingDrift = new Set<string>();
	const unresolved = new Map<
		string,
		{
			kind: "findings" | "tool-error";
			report: string;
			toolError?: boolean;
			requiresFileCheck?: boolean;
			configurationOnly?: true;
			projects?: Array<{ root: string; key: string }>;
		}
	>();
	const overflowLedger = deps.overflowLedger ?? createOverflowLedger();
	let overflowHead: OverflowLedgerHead | null = null;
	let pendingOverflowIngests = 0;
	let overflowTail: Promise<unknown> = Promise.resolve();
	let finalization: Promise<void> | null = null;
	async function settleOverflowFinalization(): Promise<void> {
		let tail: Promise<unknown>;
		do {
			tail = overflowTail;
			await Promise.all([tail.catch(() => undefined), finalization]);
		} while (tail !== overflowTail || finalization);
	}
	function queueOperation(operation: () => Promise<void>): Promise<void> {
		const expectedGeneration = generation;
		const root = cwd();
		const next = overflowTail
			.catch(() => undefined)
			.then(async () => {
				if (
					state.shutDown ||
					generation !== expectedGeneration ||
					cwd() !== root
				)
					return;
				await operation();
			});
		overflowTail = next;
		return next;
	}
	async function queueIngestOperation(
		operation: () => Promise<void>,
	): Promise<void> {
		const expected = generation;
		pendingOverflowIngests++;
		try {
			await queueOperation(operation);
		} finally {
			if (generation === expected) pendingOverflowIngests--;
		}
	}
	function coverageStatus(ctx: ExtensionContext): void {
		if (!overflowHead) return;
		safeSetStatus(ctx, "post-turn-linter: incomplete coverage");
		pi.sendMessage({
			customType: "post-turn-linter-status",
			content: `post-turn-linter: incomplete coverage (${overflowHead.remaining} pending obligations)`,
			display: false,
			details: {
				status: "tool-error",
				root: cwd(),
				files: [],
				overflowHead,
				unresolvedFiles: [...unresolved].map(([file, value]) => ({
					file,
					kind: value.kind,
					toolError: value.toolError,
					projects: value.projects,
					requiresFileCheck: value.requiresFileCheck,

					configurationOnly: value.configurationOnly,
				})),
			},
		});
	}
	async function refreshOverflow(
		ctx: ExtensionContext,
		includeBlocked = false,
	): Promise<void> {
		if (!overflowHead) return;
		const expected = generation;
		try {
			const files = await overflowLedger.next(overflowHead, includeBlocked);
			if (generation !== expected || state.shutDown) return;
			state.modifiedFiles.clear();
			for (const file of files) state.modifiedFiles.add(file);
		} catch {
			if (generation !== expected || state.shutDown) return;
			overflowHead = await overflowLedger.markFailed(cwd(), generation);
			state.modifiedFiles.clear();
			coverageStatus(ctx);
		}
	}
	let generation = 0;
	type InitializationIntent = {
		root: string;
		generation: number;
		shutdown?: true;
		completed: boolean;
		held: boolean;
		carriedPending: Map<string, string[]>;
		ready: Promise<void>;
		release: () => void;
	};
	let initializing: InitializationIntent | null = null;
	async function awaitInitialization(
		root: string,
		intent: InitializationIntent,
	): Promise<boolean> {
		if (intent.shutdown) return false;
		await intent.ready;
		return (
			intent.completed &&
			intent.generation === generation &&
			!initializing &&
			!state.shutDown &&
			root === cwd()
		);
	}
	let activeRun: { abort: AbortController; settled: Promise<unknown> } | null =
		null;
	async function cancelActiveRun(
		ctx: ExtensionContext,
		retry: () => Promise<void>,
	): Promise<boolean> {
		const previous = activeRun;
		const expectedGeneration = generation;
		previous?.abort.abort();
		// LSP shutdown must start alongside cancellation: it can settle a waiter
		// which does not itself observe the run signal.
		const run = {
			abort: new AbortController(),
			settled: Promise.allSettled([
				previous?.settled,
				(deps.stopLspClients ?? stopAllLspClients)(ctx),
				// Queue finalization also owns the old root until persistence settles.
				overflowTail,
			]),
		};
		activeRun = run;
		safeSetStatus(ctx, "post-turn-linter: waiting for validation cleanup");
		run.abort.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settled = await Promise.race([
			run.settled.then(
				() => true,
				() => true,
			),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), 1500);
			}),
		]);
		if (timer) clearTimeout(timer);
		if (!settled) {
			safeSetStatus(
				ctx,
				"post-turn-linter: cleanup unconfirmed; run slot held",
			);
			safeNotify(
				ctx,
				"Linter cleanup is unconfirmed. No replacement run can start until owned work settles; the pending lifecycle operation will resume automatically.",
				"error",
			);
			void run.settled
				.then(async () => {
					if (activeRun === run) activeRun = null;
					if (generation === expectedGeneration) await retry();
				})
				.catch((error) =>
					safeNotify(
						ctx,
						`Linter lifecycle recovery failed: ${String(error)}`,
						"error",
					),
				);
			return false;
		}
		if (activeRun === run) activeRun = null;
		return true;
	}
	let deferredLint: unknown = null;
	function cancelDeferredLint(): void {
		if (deferredLint !== null) {
			(
				deps.clearTimeout ??
				((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
			)(deferredLint);
			deferredLint = null;
		}
	}
	function scheduleLint(ctx: ExtensionContext, delay: number): void {
		if (deferredLint !== null || state.shutDown) return;
		const scheduledGeneration = generation;
		deferredLint = deps.setTimeout(
			() => {
				deferredLint = null;
				if (state.shutDown || generation !== scheduledGeneration) return;
				if (state.runInProgress || !ctx.isIdle()) {
					scheduleLint(ctx, 250);
					return;
				}
				void onTurnEnd(ctx);
			},
			Math.max(0, delay),
		);
	}

	function safeNotify(
		ctx: ExtensionContext,
		message: string,
		level: "error" | "warning" | "info",
	) {
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		}
	}

	function safeSetStatus(ctx: ExtensionContext, text: string) {
		if (ctx.hasUI) {
			ctx.ui.setStatus("post-turn-linter", text);
		}
	}

	function buildFixInstruction(): string {
		const sidecarHint = !state.latestReportSidecar
			? "No linter sidecar is available; use the concise summary already in session context."
			: state.isSubAgentRuntime
				? "Full redacted report recovery is available inside this sub-agent with /post-turn-linter-report full. Keep any response to the parent bounded and summary-first."
				: "Full redacted report recovery is available with /post-turn-linter-report preview or /post-turn-linter-report slice --offset=0 --length=4000 if the concise summary is insufficient.";
		return [
			"Fix the issues reported by the most recent post-turn-linter summary.",
			"",
			"Bounded post-turn-linter summary:",
			state.latestLintMessage,
			"",
			`Affected files: ${state.latestFiles.join(", ") || "unknown"}`,
			sidecarHint,
			"After fixing the linter findings, continue the active user task.",
		].join("\n");
	}

	function requestFixTurn(
		ctx: ExtensionContext,
		reportId = state.latestReportId,
	): boolean {
		if (!state.latestLintMessage || reportId !== state.latestReportId) {
			return false;
		}
		if (state.pendingFixReportId === reportId) {
			return false;
		}

		state.pendingFixReportId = reportId;
		const fixGeneration = generation;
		const tryStartFixTurn = () => {
			if (state.shutDown || generation !== fixGeneration) return;
			if (state.pendingFixReportId !== reportId) {
				return;
			}
			if (!state.latestLintMessage || reportId !== state.latestReportId) {
				state.pendingFixReportId = null;
				return;
			}
			if (!ctx.isIdle()) {
				deps.setTimeout(tryStartFixTurn, 250);
				return;
			}

			state.pendingFixReportId = null;
			safeNotify(ctx, "post-turn-linter: starting fix turn", "info");
			pi.sendUserMessage(buildFixInstruction());
		};

		deps.setTimeout(tryStartFixTurn, 0);
		return true;
	}

	function reportLintFindings(
		filesToLint: string[],
		ctx: ExtensionContext,
		options?: { forceTriggerTurn?: boolean; skipDedup?: boolean },
	): Promise<void> {
		let release!: () => void;
		const completion = new Promise<void>((resolve) => {
			release = resolve;
		});
		return reportLintFindingsOwned(
			filesToLint,
			ctx,
			options,
			completion,
		).finally(() => {
			if (finalization === completion) finalization = null;
			release();
		});
	}
	async function reportLintFindingsOwned(
		filesToLint: string[],
		ctx: ExtensionContext,
		options: { forceTriggerTurn?: boolean; skipDedup?: boolean } | undefined,
		completion: Promise<void>,
	) {
		if (state.shutDown || initializing) return;
		safeSetStatus(ctx, "post-turn-linter: running");

		const runGeneration = generation;
		const runRoot = cwd();
		validatingFiles = new Set(filesToLint);
		editVersions.clear();
		let epochIds: string[] = [];
		await queueOperation(async () => {
			if (!overflowHead) return;
			try {
				epochIds = await overflowLedger.ids(overflowHead);
			} catch {
				overflowHead = await overflowLedger.markFailed(runRoot, runGeneration);
			}
		});
		if (state.shutDown || initializing || generation !== runGeneration) return;
		const runEditEpoch = editEpoch;
		const pendingAtStart = [...state.pendingToolFiles.values()].flat();
		const snapshots = new Map(
			filesToLint.map((file) => [
				file,
				{
					stats: getFileStats(file, deps.statSync),
					version: editVersions.get(file) ?? 0,
					pending: [...state.pendingToolFiles.values()].some((files) =>
						files.includes(file),
					),
				},
			]),
		);
		let result: CombinedValidationOutcome;
		let configurationFailed = false;
		try {
			const config = await deps.loadLinterConfig(runRoot);
			if (state.shutDown || initializing || generation !== runGeneration)
				return;
			state.lspConfig = config.lsp ?? { enabled: false };
			state.reportMode = config.reportMode ?? "report-only";
			const pipeline = deps.createPipeline(
				runRoot,
				state.lspConfig,
				ctx,
				config,
			);
			const abort = new AbortController();
			const settled = pipeline.runChecks(
				filesToLint.filter((file) => deps.existsSync(file)),
				abort.signal,
				(message) => {
					safeSetStatus(
						ctx,
						"post-turn-linter: cleanup unconfirmed; run slot held",
					);
					safeNotify(ctx, message, "error");
				},
			);
			const owned = { abort, settled };
			activeRun = owned;
			try {
				result = await settled;
			} finally {
				if (activeRun === owned) activeRun = null;
			}
		} catch (error) {
			configurationFailed = error instanceof LinterConfigurationError;
			if (configurationFailed) {
				state.reportMode = "report-only";
				state.lspConfig = { enabled: false };
			}
			const report = `Linter failed: ${error instanceof Error ? error.message : String(error)}`;
			result = {
				kind: "tool-error",
				report,
				signature: report,
				affectedFiles: [],
				checkedFiles: configurationFailed ? [] : filesToLint,
				toolErrorFiles: configurationFailed ? filesToLint : undefined,
				skippedFiles: [],
				cleanFiles: [],
				reportMode: state.reportMode,
			};
		}
		if (state.shutDown || initializing || generation !== runGeneration) return;
		finalization = completion;

		const racedProject = result.projectValidations?.some(
			(project) =>
				(editEpoch !== runEditEpoch ||
					pendingAtStart.some((file) =>
						isWithinDirectory(physicalPath(file), project.root),
					)) &&
				project.clean,
		);
		const changed = filesToLint.filter((file) => {
			if (!deps.existsSync(file)) return false;
			const before = snapshots.get(file);
			const after = getFileStats(file, deps.statSync);
			return (
				!!racedProject ||
				!before?.stats ||
				!after ||
				before.pending ||
				before.version !== (editVersions.get(file) ?? 0) ||
				before.stats.mtimeMs !== after.mtimeMs ||
				before.stats.size !== after.size ||
				[...state.pendingToolFiles.values()].some((files) =>
					files.includes(file),
				)
			);
		});
		if (changed.length) {
			for (const file of changed) {
				state.modifiedFiles.add(file);
			}
			result = {
				...result,
				kind: result.kind === "findings" ? "findings" : "tool-error",
				report: [
					result.report,
					"Files changed during validation; a fresh check is required.",
				]
					.filter(Boolean)
					.join("\n"),
				cleanFiles: (
					result.cleanFiles ??
					(result.kind === "clean" ? result.checkedFiles : [])
				).filter((file) => !changed.includes(file)),
				hasToolErrors: true,
				projectValidations: result.projectValidations?.map((project) => ({
					...project,
					clean: false,
				})),
				toolErrorFiles: [
					...new Set([...(result.toolErrorFiles ?? []), ...changed]),
				],
			};
		}
		const checked = result.checkedFiles ?? filesToLint;
		const verifiedClean =
			result.cleanFiles ?? (result.kind === "clean" ? checked : []);

		// Record the exact bytes this verdict describes, so a later turn can tell
		// whether the file it is about to trust is still the file it checked.
		// Files re-queued above were proven unstable; drop their baseline so the
		// next pass re-establishes it.
		const unstable = new Set(changed);
		for (const file of new Set([...checked, ...verifiedClean])) {
			if (unstable.has(file)) {
				verifiedStats.delete(file);
				pendingDrift.delete(file);
				continue;
			}
			const baseline = getFileStats(file, deps.statSync);
			if (baseline) {
				// Re-verify refreshes retention order: trimming evicts oldest-verified
				// baselines, not whichever key happened to be inserted first long ago.
				verifiedStats.delete(file);
				verifiedStats.set(file, baseline);
				pendingDrift.delete(file);
			} else {
				verifiedStats.delete(file);
				pendingDrift.delete(file);
			}
		}
		while (verifiedStats.size > MAX_MODIFIED_FILES) {
			const evictable = [...verifiedStats.keys()].find(
				(file) => !pendingDrift.has(file),
			);
			if (!evictable) break;
			verifiedStats.delete(evictable);
		}
		for (const file of unresolved.keys()) {
			if (!deps.existsSync(file)) unresolved.delete(file);
		}

		for (const file of verifiedClean) {
			if (!unresolved.get(file)?.projects?.length) unresolved.delete(file);
		}
		if (result.kind !== "clean") {
			const cleanSet = new Set(verifiedClean);
			const failedCoverage = [
				...new Set([
					...checked,
					...result.affectedFiles,
					...(result.toolErrorFiles ?? []),
				]),
			];
			for (const file of failedCoverage.length ? failedCoverage : filesToLint) {
				if (cleanSet.has(file)) continue;
				const prior = unresolved.get(file);
				if (configurationFailed && prior && !prior.configurationOnly) continue;
				unresolved.set(file, {
					configurationOnly: configurationFailed ? true : undefined,
					kind:
						result.kind === "findings" &&
						(!result.affectedFiles.length ||
							result.affectedFiles.includes(file))
							? "findings"
							: result.toolErrorFiles?.includes(file)
								? "tool-error"
								: result.kind,
					report: result.affectedFiles.length
						? retainFileReport(result.report, file, cwd())
						: result.report,
					requiresFileCheck:
						(configurationFailed
							? filesToLint.includes(file)
							: checked.includes(file)) ||
						(unresolved.has(file) &&
							unresolved.get(file)?.requiresFileCheck !== false),
					projects: combineProjects(
						unresolved.get(file)?.projects,
						result.projectValidations
							?.filter(
								(project) =>
									!project.clean &&
									isWithinDirectory(physicalPath(file), project.root),
							)
							.map(({ root, key }) => ({ root, key })),
					),
					toolError:
						result.kind === "tool-error" ||
						result.toolErrorFiles?.includes(file),
				});
			}
		}

		await queueOperation(async () => {
			if (!overflowHead || !epochIds.length) return;
			const deleted = filesToLint.filter((file) => {
				try {
					deps.statSync(file);
					return false;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ENOENT";
				}
			});
			try {
				overflowHead = await overflowLedger.complete(
					overflowHead,
					epochIds,
					filesToLint,
					verifiedClean,
					deleted,
					runGeneration,
				);
			} catch {
				overflowHead = await overflowLedger.markFailed(runRoot, runGeneration);
			}
		});
		if (state.shutDown || generation !== runGeneration) return;
		const lateProjects =
			editEpoch !== runEditEpoch
				? (result.projectValidations ?? []).filter((project) => project.clean)
				: [];
		const localChanges = new Set(
			filesToLint.filter((file) => {
				if (!deps.existsSync(file)) return false;
				const before = snapshots.get(file);
				const after = getFileStats(file, deps.statSync);
				return (
					!before?.stats ||
					!after ||
					before.pending ||
					before.version !== (editVersions.get(file) ?? 0) ||
					before.stats.mtimeMs !== after.mtimeMs ||
					before.stats.size !== after.size ||
					[...state.pendingToolFiles.values()].some((files) =>
						files.includes(file),
					)
				);
			}),
		);
		const lateFiles = filesToLint.filter(
			(file) =>
				localChanges.has(file) ||
				lateProjects.some((project) =>
					isWithinDirectory(physicalPath(file), project.root),
				),
		);

		if (lateFiles.length) {
			for (const file of lateFiles) {
				const projects = new Map(
					[
						...(unresolved.get(file)?.projects ?? []),
						...lateProjects
							.filter((project) =>
								isWithinDirectory(physicalPath(file), project.root),
							)
							.map(({ root, key }) => ({ root, key })),
					].map((project) => [
						JSON.stringify([project.root, project.key]),
						project,
					]),
				);
				unresolved.set(file, {
					kind: "tool-error",
					report:
						"File or project changed while validation was being finalized; a fresh check is required.",
					toolError: true,
					requiresFileCheck:
						localChanges.has(file) || !verifiedClean.includes(file),
					projects: [...projects.values()],
				});
			}
			await queueIngestOperation(async () => {
				if (
					overflowHead ||
					epochIds.length > 0 ||
					state.modifiedFiles.size + lateFiles.length > MAX_MODIFIED_FILES
				) {
					const prior = overflowHead ? [] : [...state.modifiedFiles];
					overflowHead = await overflowLedger.ingest(
						overflowHead,
						runRoot,
						runGeneration,
						new Set([...prior, ...lateFiles]),
					);
				} else for (const file of lateFiles) state.modifiedFiles.add(file);
			});
			result = {
				...result,
				kind: result.kind === "findings" ? "findings" : "tool-error",
				hasToolErrors: true,
				cleanFiles: result.cleanFiles?.filter(
					(file) => !lateFiles.includes(file),
				),
				toolErrorFiles: [
					...new Set([...(result.toolErrorFiles ?? []), ...lateFiles]),
				],
				projectValidations: result.projectValidations?.map((project) =>
					lateProjects.includes(project)
						? { ...project, clean: false }
						: project,
				),
				report: [
					result.report,
					"Files or projects changed during validation finalization; a fresh check is required.",
				]
					.filter(Boolean)
					.join("\n"),
			};
		}
		if (state.shutDown || generation !== runGeneration) return;
		for (const [file, prior] of unresolved) {
			if (
				!configurationFailed &&
				prior.configurationOnly &&
				prior.kind === "tool-error" &&
				!prior.projects?.length &&
				!changed.includes(file) &&
				!lateFiles.includes(file) &&
				result.skippedFiles.includes(file)
			) {
				unresolved.delete(file);
				continue;
			}
			if (
				prior.projects?.length &&
				!lateFiles.includes(file) &&
				(prior.requiresFileCheck === false || verifiedClean.includes(file)) &&
				prior.projects.every((project) =>
					result.projectValidations?.some(
						(check) =>
							check.clean &&
							check.root === project.root &&
							check.key === project.key,
					),
				)
			)
				unresolved.delete(file);
		}
		// Explicit external checks still report their failures in this run, but
		// their retained diagnostics must not contaminate unrelated workspace runs.
		const runOwned = new Set([
			...filesToLint,
			...checked,
			...result.affectedFiles,
			...(result.toolErrorFiles ?? []),
		]);
		const entries = [...unresolved.entries()].filter(
			([file, value]) =>
				runOwned.has(file) ||
				diagnosticBelongsToRoot(file, runRoot, value.projects),
		);
		if (entries.length > 0) {
			const affectedFiles = entries
				.filter(([, value]) => value.kind === "findings")
				.map(([file]) => file);
			const report = [
				...new Set([
					...(configurationFailed ? [result.report] : []),
					...entries.map(([, value]) => value.report),
				]),
			].join("\n\n");
			result = {
				...result,
				kind: affectedFiles.length ? "findings" : "tool-error",
				report,
				affectedFiles,
				signature: JSON.stringify(entries),
				hasToolErrors:
					configurationFailed ||
					entries.some(
						([, value]) => value.toolError || value.kind === "tool-error",
					),
				toolErrorFiles: entries
					.filter(([, value]) => value.toolError || value.kind === "tool-error")
					.map(([file]) => file),
			};
		}
		if (
			(overflowHead || pendingOverflowIngests > 0 || pendingDrift.size > 0) &&
			result.kind === "clean"
		)
			result = {
				...result,
				kind: "tool-error",
				hasToolErrors: true,
				report: [
					overflowHead
						? `Validation coverage incomplete: ${overflowHead.remaining} pending obligations. Use --retry-overflow or a verified --recover-overflow manifest.`
						: pendingOverflowIngests > 0
							? "Validation coverage incomplete: unknown pending obligations."
							: `Validation coverage incomplete: ${pendingDrift.size} detected out-of-band change(s) still need revalidation.`,
					result.skippedFiles?.length
						? "Skipped overflow paths remain unverified. Configure a trusted validator for their extensions (or a supported LSP server), then use --retry-overflow --no-fix. A manifest replay alone does not validate skipped paths."
						: "",
				]
					.filter(Boolean)
					.join("\n"),
			};

		state.reportMode = result.reportMode;
		const checkedFiles = result.checkedFiles ?? filesToLint;
		const skippedFiles = result.skippedFiles ?? [];
		const coverageSummary = `${checkedFiles.length} file(s) checked${
			skippedFiles.length > 0 ? `, ${skippedFiles.length} skipped` : ""
		}`;

		if (result.kind === "tool-error") {
			safeSetStatus(ctx, "post-turn-linter: tool error");
			safeNotify(ctx, `post-turn-linter: ${result.report}`, "error");
			state.lastReportedSignature = null;
			state.latestLintMessage = null;
			state.latestFiles = [];
			state.pendingFixReportId = null;
			state.latestReportSidecar = null;

			pi.sendMessage({
				customType: "post-turn-linter-status",
				content: `post-turn-linter: tool error (${coverageSummary})`,
				display: false,
				details: {
					status: "tool-error",
					root: runRoot,
					overflowHead,
					files: checkedFiles,
					skippedFiles,
					toolExecutions: result.toolExecutions,
					unresolvedFiles: [...unresolved].map(([file, value]) => ({
						file,
						kind: value.kind,
						toolError: value.toolError,
						projects: value.projects,
						requiresFileCheck: value.requiresFileCheck,
						configurationOnly: value.configurationOnly,
					})),
				},
			});

			return;
		}

		if (result.kind === "clean") {
			safeSetStatus(ctx, "post-turn-linter: clean");
			safeNotify(ctx, "post-turn-linter: no lint findings", "info");
			state.lastReportedSignature = null;
			state.latestLintMessage = null;
			state.latestFiles = [];
			state.pendingFixReportId = null;
			state.latestReportSidecar = null;

			pi.sendMessage({
				customType: "post-turn-linter-status",
				content: `post-turn-linter: clean (${coverageSummary})`,
				display: false,
				details: {
					status: "clean",
					root: runRoot,
					overflowHead,
					files: checkedFiles,
					skippedFiles,
					toolExecutions: result.toolExecutions,
				},
			});

			return;
		}

		function publishFindingsStatus(
			summary?: ReturnType<typeof buildSummaryFirstLintMessage>["details"],
		): void {
			pi.sendMessage({
				customType: "post-turn-linter-status",
				content: `post-turn-linter: findings (${result.affectedFiles.length} file(s) affected; ${coverageSummary})`,
				display: false,
				details: {
					status: "findings",
					root: runRoot,
					overflowHead,
					files: checkedFiles,
					skippedFiles,
					toolExecutions: result.toolExecutions,
					affectedFiles: result.affectedFiles,
					unresolvedFiles: [...unresolved].map(([file, value]) => ({
						file,
						kind: value.kind,
						toolError: value.toolError,
						projects: value.projects,
						requiresFileCheck: value.requiresFileCheck,
						configurationOnly: value.configurationOnly,
					})),
					summary,
				},
			});
		}

		const report = result.report;
		const signature = buildReportSignature(filesToLint, result.signature);
		if (!options?.skipDedup && signature === state.lastReportedSignature) {
			publishFindingsStatus();
			safeNotify(
				ctx,
				"post-turn-linter: same findings already reported",
				"info",
			);
			safeSetStatus(ctx, "post-turn-linter: same findings already reported");
			return;
		}
		state.lastReportedSignature = signature;

		state.latestReportId += 1;
		const reportId = state.latestReportId;
		let sidecar: LinterReportSidecarWriteResult | null = null;
		try {
			sidecar = await deps.writeLinterReportSidecar({
				report,
				sessionId: deriveSessionId(ctx),
			});
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			safeNotify(
				ctx,
				`post-turn-linter: failed to write report sidecar: ${errorMessage}`,
				"warning",
			);
		}

		if (state.shutDown || generation !== runGeneration) return;

		const summary = buildSummaryFirstLintMessage({
			toolExecutions: result.toolExecutions,
			report,
			filesChecked: checkedFiles,
			skippedFiles,
			affectedFiles: result.affectedFiles,
			cwd: cwd(),
			reportId,
			sidecar,
		});
		const message = summary.message;
		state.latestLintMessage = message;
		state.latestFiles = result.affectedFiles;
		state.latestReportSidecar = summary.details.sidecar ?? null;
		state.pendingFixReportId = null;
		const shouldTriggerTurn =
			!configurationFailed &&
			(options?.forceTriggerTurn ?? result.reportMode === "auto-follow-up");

		pi.sendMessage({
			customType: "post-turn-linter",
			content: message,
			display: true,
			details: { lspConfig: state.lspConfig, summary: summary.details },
		});

		publishFindingsStatus(summary.details);

		if (shouldTriggerTurn) {
			const queued = requestFixTurn(ctx, state.latestReportId);
			safeNotify(
				ctx,
				queued
					? "post-turn-linter: requesting auto-fix turn"
					: "post-turn-linter: auto-fix already pending",
				"info",
			);
		}

		safeSetStatus(ctx, "post-turn-linter: findings reported");
	}

	async function initialize(
		ctx: ExtensionContext,
		existing?: InitializationIntent,
		preservePending = true,
	): Promise<void> {
		let intent = existing;
		if (!intent) {
			let release!: () => void;
			const ready = new Promise<void>((resolve) => {
				release = resolve;
			});
			intent = {
				root: resolve(ctx.cwd || process.cwd()),
				generation: 0,
				completed: false,
				held: false,
				carriedPending: new Map(
					preservePending && !initializing
						? [...pendingRoots].flatMap(([id, pending]) => {
								const files = state.pendingToolFiles.get(id);
								return files &&
									pending.root === resolve(ctx.cwd || process.cwd()) &&
									pending.generation === generation
									? [[id, files] as const]
									: [];
							})
						: [],
				),
				ready,
				release,
			};
			const prior = initializing;
			initializing = intent;
			prior?.carriedPending.clear();
			prior?.release();
		}
		if (initializing !== intent) return;
		try {
			await initializeOwned(ctx, intent);
		} catch (error) {
			if (initializing === intent) {
				state.shutDown = true;
				initializing = null;
				intent.release();
			}
			throw error;
		}
	}
	async function initializeOwned(
		ctx: ExtensionContext,
		intent: InitializationIntent,
	): Promise<void> {
		// Recovery owns the queue tail, so abort it before waiting on that tail.
		// Keep authority intact until handed-off writes and publication settle.
		intent.generation = generation;
		cancelDeferredLint();
		const finishing = finalization;
		if (
			!finishing &&
			!(await cancelActiveRun(ctx, () => initialize(ctx, intent)))
		) {
			intent.held = true;
			return;
		}
		await settleOverflowFinalization();
		if (initializing !== intent) return;
		const initGeneration = ++generation;
		intent.generation = initGeneration;
		state.shutDown = true;
		cancelDeferredLint();
		if (
			finishing &&
			!(await cancelActiveRun(ctx, () => initialize(ctx, intent)))
		) {
			intent.held = true;
			return;
		}
		if (generation !== initGeneration) return;
		activeRoot = intent.root;
		editVersions.clear();
		validatingFiles.clear();
		pendingRoots.clear();
		let config: LinterConfig;
		let configurationError: string | null = null;
		try {
			config = await deps.loadLinterConfig(cwd());
		} catch (error) {
			configurationError =
				error instanceof Error
					? error.message
					: "Linter configuration unavailable";
			config = {
				linters: {},
				reportMode: "report-only",
				lsp: { enabled: false },
			};
		}
		if (generation !== initGeneration) return;
		const persistedLspConfig = reconstructLspConfig(ctx);
		const persistedLatestReport = reconstructLatestReport(ctx);
		state.modifiedFiles.clear();
		verifiedStats.clear();
		pendingDrift.clear();
		state.pendingToolFiles.clear();
		state.lastRunAt = 0;
		state.runInProgress = false;
		state.shutDown = false;
		state.lastReportedSignature = null;
		state.cooldownMs = config.cooldownMs ?? DEFAULT_CONFIG.cooldownMs ?? 15_000;
		state.latestLintMessage = persistedLatestReport?.message ?? null;
		state.latestFiles = persistedLatestReport?.affectedFiles ?? [];
		state.latestReportId = persistedLatestReport?.reportId ?? 0;
		state.latestReportSidecar = persistedLatestReport?.sidecar ?? null;
		state.pendingFixReportId = null;
		overflowHead = null;
		pendingOverflowIngests = 0;
		unresolved.clear();
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (
				entry.type !== "custom_message" ||
				entry.customType !== "post-turn-linter-status"
			)
				continue;
			const details = entry.details as
				| {
						status?: string;
						root?: string;
						overflowHead?: OverflowLedgerHead | null;
						files?: string[];
						affectedFiles?: string[];
						unresolvedFiles?: Array<{
							file: string;
							kind: "findings" | "tool-error";
							toolError?: boolean;
							requiresFileCheck?: boolean;
							configurationOnly?: true;
							projects?: Array<{ root: string; key: string }>;
						}>;
				  }
				| undefined;
			if (details?.root && details.root !== cwd()) continue;
			if (details?.overflowHead && details.overflowHead.root === cwd())
				overflowHead = details.overflowHead;
			if (details?.status === "clean") break;
			const saved =
				details?.unresolvedFiles ??
				(details?.affectedFiles ?? details?.files ?? []).map((file) => ({
					file,
					kind:
						details?.status === "findings"
							? ("findings" as const)
							: ("tool-error" as const),
				}));
			for (const item of saved) {
				const projects =
					"projects" in item && Array.isArray(item.projects)
						? item.projects.filter(
								(p): p is { root: string; key: string } =>
									typeof p?.root === "string" && typeof p?.key === "string",
							)
						: undefined;
				// Foreign diagnostics remain in branch history, not this root's latch.
				if (!diagnosticBelongsToRoot(item.file, cwd(), projects)) continue;
				unresolved.set(item.file, {
					kind: item.kind,
					configurationOnly:
						"configurationOnly" in item && item.configurationOnly === true
							? true
							: undefined,
					requiresFileCheck:
						!("requiresFileCheck" in item) || item.requiresFileCheck !== false,
					projects,
					toolError:
						"toolError" in item
							? item.toolError === true
							: item.kind === "tool-error",
					report: `Prior validation for ${item.file} is unresolved; rerun this file to refresh diagnostics.`,
				});
			}
			break;
		}
		await overflowTail.catch(() => undefined);
		if (generation !== initGeneration) return;
		await overflowLedger.attach(cwd(), generation, overflowHead);
		if (generation !== initGeneration) return;
		await refreshOverflow(ctx);
		if (generation !== initGeneration) return;

		state.reportMode =
			config.reportMode ?? DEFAULT_CONFIG.reportMode ?? "report-only";
		state.lspConfig = configurationError
			? { enabled: false }
			: (persistedLspConfig ??
				config.lsp ??
				DEFAULT_CONFIG.lsp ?? { enabled: false });
		state.isSubAgentRuntime = deps.isQualityGatesSubAgentRuntime(
			process.env,
			config.runtimeMode ?? DEFAULT_CONFIG.runtimeMode ?? "auto",
		);

		if (configurationError) {
			safeSetStatus(ctx, "post-turn-linter: configuration error");
			safeNotify(ctx, configurationError, "error");
			pi.sendMessage({
				customType: "post-turn-linter-status",
				content: "post-turn-linter: configuration error",
				display: false,
				details: {
					status: "tool-error",
					root: cwd(),
					overflowHead,
					files: [],
					configurationError,
					unresolvedFiles: [...unresolved].map(([file, value]) => ({
						file,
						kind: value.kind,
						toolError: value.toolError,
						projects: value.projects,
						requiresFileCheck: value.requiresFileCheck,
						configurationOnly: value.configurationOnly,
					})),
				},
			});
		} else if (overflowHead) {
			coverageStatus(ctx);
			if (state.modifiedFiles.size) scheduleLint(ctx, 0);
		} else safeSetStatus(ctx, "post-turn-linter: ready");
		if (initializing === intent) {
			if (intent.held) {
				for (const [id, files] of intent.carriedPending) {
					state.pendingToolFiles.set(id, files);
					pendingRoots.set(id, { root: intent.root, generation });
				}
			}
			intent.carriedPending.clear();
			intent.completed = true;
			initializing = null;
			intent.release();
		}
	}

	async function onSessionTree(ctx: ExtensionContext): Promise<void> {
		// Branch navigation changes the persisted validation authority too.
		// Reset timers/epochs before restoring the newly active branch.
		await initialize(ctx, undefined, false);
	}

	async function shutdown(
		ctx: ExtensionContext,
		intent?: InitializationIntent,
	): Promise<void> {
		if (!intent) {
			let release!: () => void;
			const ready = new Promise<void>((resolve) => {
				release = resolve;
			});
			intent = {
				root: cwd(),
				generation,
				shutdown: true,
				completed: false,
				held: false,
				carriedPending: new Map(),
				ready,
				release,
			};
			const prior = initializing;
			initializing = intent;
			prior?.carriedPending.clear();
			prior?.release();
		}
		if (initializing !== intent) return;
		const closing = intent;
		cancelDeferredLint();
		const finishing = finalization;
		if (
			!finishing &&
			!(await cancelActiveRun(ctx, () => shutdown(ctx, closing)))
		) {
			closing.held = true;
			return;
		}
		await settleOverflowFinalization();
		if (initializing !== closing) return;
		if (
			finishing &&
			!(await cancelActiveRun(ctx, () => shutdown(ctx, closing)))
		) {
			closing.held = true;
			return;
		}
		if (initializing !== closing) return;
		state.shutDown = true;
		initializing = null;
		closing.carriedPending.clear();
		closing.release();
		generation += 1;
		unresolved.clear();
		verifiedStats.clear();
		pendingDrift.clear();
		state.modifiedFiles.clear();
		state.pendingToolFiles.clear();
		state.runInProgress = false;
		state.latestLintMessage = null;
		state.latestFiles = [];
		state.latestReportId = 0;
		state.pendingFixReportId = null;
		state.latestReportSidecar = null;
		safeSetStatus(ctx, "");
	}

	async function onToolExecutionStart(
		event: LinterToolExecutionEvent,
		ctx?: ExtensionContext,
	): Promise<void> {
		const root = resolve(ctx?.cwd || cwd());
		const filePaths = detectModifiedFilesFromToolEvent(event, root).filter(
			(file) => !isBuiltInIgnoredAgentArtifact(file),
		);
		let transition = initializing;
		if (ctx?.cwd && root !== cwd() && transition?.root !== root) {
			const operation = initialize(ctx);
			transition = initializing;
			await operation;
		}
		if (transition && !(await awaitInitialization(root, transition))) return;
		if (state.shutDown || root !== cwd()) return;
		if (filePaths.length === 0) return;
		for (const file of filePaths) invalidate(file);
		state.pendingToolFiles.set(event.toolCallId, filePaths);
		pendingRoots.set(event.toolCallId, { root, generation });
	}

	async function onToolExecutionEnd(
		event: LinterToolExecutionEvent,
		ctx: ExtensionContext,
	): Promise<void> {
		const root = resolve(ctx.cwd || cwd());
		const transition = initializing;
		const priorRoot = pendingRoots.get(event.toolCallId);
		const priorFiles = state.pendingToolFiles.get(event.toolCallId);
		const resultFiles = detectModifiedFilesFromToolResult(event, root);
		const ready = transition
			? await awaitInitialization(root, transition)
			: !state.shutDown;
		const pendingRoot = pendingRoots.get(event.toolCallId) ?? priorRoot;
		pendingRoots.delete(event.toolCallId);
		if (
			!ready ||
			root !== cwd() ||
			(pendingRoot &&
				(pendingRoot.root !== root || pendingRoot.generation !== generation))
		) {
			state.pendingToolFiles.delete(event.toolCallId);
			safeNotify(
				ctx,
				"post-turn-linter: context changed; reinitialize before checking files",
				"error",
			);
			return;
		}
		let filePaths: string[];
		if (resultFiles) {
			state.pendingToolFiles.delete(event.toolCallId);
			filePaths = resultFiles;
		} else {
			filePaths =
				state.pendingToolFiles.get(event.toolCallId) ?? priorFiles ?? [];
			state.pendingToolFiles.delete(event.toolCallId);
		}
		filePaths = filePaths.filter(
			(file) => !isBuiltInIgnoredAgentArtifact(file),
		);
		for (const file of filePaths) invalidate(file);
		if (event.isError || filePaths.length === 0) return;

		const queued = new Set(state.modifiedFiles);
		for (const file of filePaths) {
			queued.add(file);
			if (queued.size > MAX_MODIFIED_FILES) break;
		}
		if (
			overflowHead ||
			pendingOverflowIngests > 0 ||
			queued.size > MAX_MODIFIED_FILES
		) {
			const expected = generation;
			pendingOverflowIngests++;
			try {
				await queueOperation(async () => {
					const hadHead = !!overflowHead;
					const prior = hadHead ? [] : [...state.modifiedFiles];
					function* paths() {
						if (!hadHead) yield* prior;
						yield* filePaths;
					}
					const next = await overflowLedger.ingest(
						overflowHead,
						root,
						expected,
						paths(),
					);
					if (generation !== expected || state.shutDown) return;
					overflowHead = next;
					if (!state.runInProgress) await refreshOverflow(ctx);
					coverageStatus(ctx);
				});
			} finally {
				if (generation === expected) pendingOverflowIngests--;
			}
			return;
		}
		const beforeSize = state.modifiedFiles.size;
		for (const filePath of filePaths) {
			if (!deps.existsSync(filePath)) {
				state.modifiedFiles.delete(filePath);
				if (unresolved.has(filePath)) state.modifiedFiles.add(filePath);
				continue;
			}
			if (state.modifiedFiles.size >= MAX_MODIFIED_FILES) break;

			state.modifiedFiles.add(filePath);
		}

		if (state.modifiedFiles.size !== beforeSize) {
			safeSetStatus(
				ctx,
				`post-turn-linter: queued ${state.modifiedFiles.size} file(s)`,
			);
		}
	}

	function sweepOutOfBandChanges(): void {
		// A verdict only ever described the bytes it was computed from. If a file
		// changed since then without a tool event, that verdict is stale and must
		// not be re-emitted as if it were current.
		if (verifiedStats.size === 0) return;
		for (const [file, baseline] of verifiedStats) {
			const current = getFileStats(file, deps.statSync);
			if (!current) {
				// No verdict can describe a file that is gone.
				verifiedStats.delete(file);
				pendingDrift.delete(file);
				continue;
			}
			if (
				!pendingDrift.has(file) &&
				current.mtimeMs === baseline.mtimeMs &&
				current.size === baseline.size
			)
				continue;
			if (state.modifiedFiles.size >= MAX_MODIFIED_FILES) {
				// Saturated queue: remember the detection so a later verification pass
				// cannot trim this baseline and erase the only record of the change.
				pendingDrift.add(file);
				continue;
			}
			pendingDrift.delete(file);
			verifiedStats.delete(file);
			state.modifiedFiles.add(file);
		}
	}

	async function onTurnEnd(ctx: ExtensionContext): Promise<void> {
		const root = resolve(ctx.cwd || cwd());
		let transition = initializing;
		if (ctx.cwd && root !== cwd() && transition?.root !== root) {
			const operation = initialize(ctx);
			transition = initializing;
			await operation;
		}
		if (transition && !(await awaitInitialization(root, transition))) return;
		if (state.runInProgress) return;
		if (state.shutDown) return;
		sweepOutOfBandChanges();
		if (state.modifiedFiles.size === 0) return;

		const now = Date.now();
		if (now - state.lastRunAt < state.cooldownMs) {
			scheduleLint(ctx, state.cooldownMs - (now - state.lastRunAt));
			return;
		}
		cancelDeferredLint();
		const runGeneration = generation;
		const filesToLint = Array.from(state.modifiedFiles).sort();

		state.runInProgress = true;
		state.lastRunAt = now;

		try {
			state.modifiedFiles.clear();
			await reportLintFindings(filesToLint, ctx);
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			safeNotify(ctx, `post-turn-linter failed: ${errorMessage}`, "error");
			safeSetStatus(ctx, "post-turn-linter: error");
		} finally {
			if (generation === runGeneration) {
				state.runInProgress = false;
				validatingFiles.clear();
				editVersions.clear();
				await queueOperation(() => refreshOverflow(ctx));
				// Detected out-of-band changes that could not be queued during a
				// saturated batch are drained as soon as the queue has room again.
				if (state.modifiedFiles.size < MAX_MODIFIED_FILES)
					sweepOutOfBandChanges();
				if (state.modifiedFiles.size > 0)
					scheduleLint(ctx, state.cooldownMs - (Date.now() - state.lastRunAt));
			}
		}
	}

	function registerCommands(api: ExtensionAPI): void {
		api.registerCommand("post-turn-linter-run", {
			description:
				"Run lint on optional file paths. --no-fix reports only; --retry-overflow retries blocked coverage; --recover-overflow=JSONL [--epoch=ID] replays a complete original manifest.",
			handler: async (args, ctx) => {
				const root = resolve(ctx.cwd || cwd());
				let transition = initializing;
				if (ctx.cwd && root !== cwd() && transition?.root !== root) {
					const operation = initialize(ctx);
					transition = initializing;
					await operation;
				}
				if (transition && !(await awaitInitialization(root, transition)))
					return;
				if (root !== cwd()) return;
				if (state.runInProgress) {
					safeNotify(
						ctx,
						"post-turn-linter: lint run already in progress",
						"info",
					);
					return;
				}
				if (state.shutDown) {
					safeNotify(ctx, "post-turn-linter: session is shutting down", "info");
					return;
				}

				const commandGeneration = generation;
				const rawArgs = (args || "").trim();
				const shouldTriggerFixTurn = !rawArgs.includes("--no-fix");
				const parts = tokenizeArgs(rawArgs);
				const recovery = parts
					.find((part) => part.startsWith("--recover-overflow="))
					?.slice("--recover-overflow=".length);
				const epoch = parts
					.find((part) => part.startsWith("--epoch="))
					?.slice("--epoch=".length);
				if (recovery && overflowHead) {
					const expected = generation;
					state.runInProgress = true;
					try {
						await queueOperation(async () => {
							if (!overflowHead || initializing) return;
							const abort = new AbortController();
							const settled = overflowLedger.recover(
								overflowHead,
								resolve(cwd(), recovery),
								generation,
								epoch,
								abort.signal,
							);
							const owned = { abort, settled };
							activeRun = owned;
							try {
								const next = await settled;
								if (generation === expected && !state.shutDown)
									overflowHead = next;
							} finally {
								if (activeRun === owned) activeRun = null;
							}
							if (generation === expected && !state.shutDown) {
								await refreshOverflow(ctx, true);
								coverageStatus(ctx);
							}
						});
					} catch {
						if (
							generation !== expected ||
							initializing ||
							state.shutDown ||
							root !== cwd()
						)
							return;
						safeNotify(
							ctx,
							"Overflow recovery refused; the original coverage barrier remains. Check the complete manifest and private storage.",
							"error",
						);
						coverageStatus(ctx);
						return;
					} finally {
						if (generation === expected) state.runInProgress = false;
					}
				}
				if (
					generation !== commandGeneration ||
					initializing ||
					state.shutDown ||
					root !== cwd()
				)
					return;
				if (parts.includes("--retry-overflow") && overflowHead) {
					const expected = generation;
					state.runInProgress = true;
					try {
						await queueOperation(() => refreshOverflow(ctx, true));
					} finally {
						if (generation === expected) state.runInProgress = false;
					}
					if (
						generation !== expected ||
						initializing ||
						state.shutDown ||
						root !== cwd()
					)
						return;
				}
				const requestedFiles = parts
					.filter((part) => !part.startsWith("--"))
					.map((filePath) => normalizeFilePath(filePath, ctx.cwd || cwd()))
					.filter((filePath): filePath is string => Boolean(filePath))
					.filter((filePath) => deps.existsSync(filePath));

				// A bare manual run is the documented recovery step when the gate
				// reports a stale verdict, so it must pick up edits that arrived
				// without a tool event instead of answering "no files to lint".
				if (requestedFiles.length === 0) sweepOutOfBandChanges();

				const filesToLint =
					requestedFiles.length > 0
						? Array.from(new Set(requestedFiles)).sort()
						: Array.from(state.modifiedFiles).sort();
				for (const file of filesToLint) state.modifiedFiles.delete(file);

				if (filesToLint.length === 0) {
					safeNotify(
						ctx,
						"post-turn-linter: no files to lint. Pass paths or modify files in-session first.",
						"info",
					);
					return;
				}

				cancelDeferredLint();
				const runGeneration = generation;
				state.lastRunAt = Date.now();
				state.runInProgress = true;
				try {
					safeNotify(
						ctx,
						`post-turn-linter: linting ${filesToLint.length} file(s)`,
						"info",
					);
					await reportLintFindings(filesToLint, ctx, {
						forceTriggerTurn: shouldTriggerFixTurn,
						skipDedup: true,
					});
				} catch (error) {
					const errorMessage =
						error instanceof Error ? error.message : String(error);
					safeNotify(ctx, `post-turn-linter failed: ${errorMessage}`, "error");
					safeSetStatus(ctx, "post-turn-linter: error");
				} finally {
					if (generation === runGeneration) {
						state.runInProgress = false;
						validatingFiles.clear();
						editVersions.clear();
						await queueOperation(() => refreshOverflow(ctx));
						if (state.modifiedFiles.size > 0)
							scheduleLint(
								ctx,
								state.cooldownMs - (Date.now() - state.lastRunAt),
							);
					}
				}
			},
		});

		api.registerCommand("post-turn-linter-fix", {
			description:
				"Start an agent turn to fix the most recent post-turn-linter findings",
			handler: async (args, ctx) => {
				const requestedReportId = parseFixReportId(args);
				if (
					requestedReportId !== null &&
					state.pendingFixReportId === requestedReportId
				) {
					state.pendingFixReportId = null;
				}

				if (
					requestedReportId !== null &&
					requestedReportId !== state.latestReportId
				) {
					safeNotify(
						ctx,
						"post-turn-linter: ignoring stale fix follow-up",
						"info",
					);
					return;
				}

				if (!state.latestLintMessage) {
					safeNotify(
						ctx,
						"post-turn-linter: no prior lint findings to fix",
						"info",
					);
					return;
				}

				if (!ctx.isIdle()) {
					const queued = requestFixTurn(
						ctx,
						requestedReportId ?? state.latestReportId,
					);
					safeNotify(
						ctx,
						queued
							? "post-turn-linter: agent busy, deferring fix turn until idle"
							: "post-turn-linter: fix turn already pending",
						"info",
					);
					return;
				}

				safeNotify(ctx, "post-turn-linter: starting fix turn", "info");
				pi.sendUserMessage(buildFixInstruction());
			},
		});

		api.registerCommand("post-turn-linter-report", {
			description:
				"Recover the latest redacted post-turn-linter sidecar. Usage: /post-turn-linter-report [metadata|preview|slice|full] [--offset=N] [--length=N] [--ack-context-cost]. Full mode requires ack in parent sessions but is allowed in sub-agent runtime mode.",
			handler: async (args, ctx) => {
				if (!state.latestReportSidecar) {
					safeNotify(
						ctx,
						"post-turn-linter-report: no latest report sidecar is available",
						"info",
					);
					return;
				}

				const parsed = parseReportRecoveryArgs(args);
				try {
					const recovered = await deps.recoverLinterReportSidecar({
						recordPath: state.latestReportSidecar.path,
						mode: parsed.mode,
						acknowledgeContextCost: parsed.acknowledgeContextCost,
						allowFullWithoutAck: state.isSubAgentRuntime,
						offset: parsed.offset,
						length: parsed.length,
					});

					pi.sendMessage({
						customType: "post-turn-linter-report",
						content: recovered.content,
						display: true,
						details: {
							mode: recovered.mode,
							reportId: state.latestReportId,
							sidecar: recovered.metadata,
						},
					});
				} catch (error) {
					const errorMessage =
						error instanceof Error ? error.message : String(error);
					safeNotify(ctx, `post-turn-linter-report: ${errorMessage}`, "error");
					pi.sendMessage({
						customType: "post-turn-linter-report-status",
						content: `post-turn-linter-report: ${errorMessage}`,
						display: false,
						details: {
							status: "error",
							mode: parsed.mode,
							reportId: state.latestReportId,
							sidecar: state.latestReportSidecar,
						},
					});
				}
			},
		});

		api.registerCommand("post-turn-linter-status", {
			description: "Show post-turn-linter state",
			handler: async (_args, ctx) => {
				safeNotify(
					ctx,
					[
						`queued files: ${state.modifiedFiles.size}`,
						...(overflowHead
							? [
									`overflow: ${overflowHead.remaining} pending, ${overflowHead.ready} ready, ${overflowHead.epochs} epoch(s)`,
									`overflow identity: ${overflowHead.identity} (${overflowHead.total} original paths)`,
									`overflow ledger: ${overflowHead.file ?? "unavailable"}`,
									`overflow error: ${overflowHead.error ?? "none"}`,
									"overflow recovery: --retry-overflow or --recover-overflow=JSONL [--epoch=ID] (see OpenWiki linter)",
								]
							: []),
						`cooldownMs: ${state.cooldownMs}`,
						`reportMode: ${state.reportMode}`,
						`runInProgress: ${state.runInProgress}`,
						`latestReportId: ${state.latestReportId}`,
						`pendingFixReportId: ${state.pendingFixReportId ?? "none"}`,
						`latestReportSidecar: ${state.latestReportSidecar?.id ?? "none"}`,
						`subAgentRuntime: ${state.isSubAgentRuntime}`,
					].join(" | "),
					"info",
				);
			},
		});
	}

	function getStateSnapshot(): LinterStateSnapshot {
		return {
			queuedFiles: state.modifiedFiles.size,
			overflow: overflowHead
				? {
						epochs: overflowHead.epochs,
						remaining: overflowHead.remaining,
						ready: overflowHead.ready,
						error: overflowHead.error,
					}
				: null,
			cooldownMs: state.cooldownMs,
			reportMode: state.reportMode,
			runInProgress: state.runInProgress,
			latestReportId: state.latestReportId,
			pendingFixReportId: state.pendingFixReportId,
			latestReportSidecar: state.latestReportSidecar,
			isSubAgentRuntime: state.isSubAgentRuntime,
		};
	}

	return {
		initialize,
		onSessionTree,
		shutdown,
		onToolExecutionStart,
		onToolExecutionEnd,
		onTurnEnd,
		registerCommands,
		getStateSnapshot,
	};
}

export const __test__ = {
	detectModifiedFilesFromToolEvent,
	detectModifiedFilesFromToolResult,
	createLinterOrchestrator,
	tokenizeArgs,
};
