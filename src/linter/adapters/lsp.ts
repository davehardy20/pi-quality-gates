import { findWorkspaceRoot } from "../../shared/lsp-server-resolver.js";
import {
	getLspClient,
	type LspServiceContext,
} from "../../shared/lsp-service.js";
import {
	filterLspEligibleFiles,
	groupFilesByServerAndWorkspace,
} from "../../shared/lsp-utils.js";
import { normalizeAndSortPaths } from "../../shared/path-utils.js";
import { mergeValidationOutcomes } from "../outcome-merger.js";
import type {
	LspDiagnosticsConfig,
	ToolExecutionProvenance,
	ValidationOutcome,
} from "../types.js";
import type { LinterAdapter } from "./types.js";

export interface LspAdapterOptions {
	config: LspDiagnosticsConfig;
	ctx: LspServiceContext;
}

export function createLspAdapter(options: LspAdapterOptions): LinterAdapter {
	const { config, ctx } = options;
	return {
		name: "LSP diagnostics",
		key: "lsp",
		run: async (
			filePaths: string[],
			cwd: string,
			signal?: AbortSignal,
		): Promise<ValidationOutcome> => {
			return runQueuedLspChecks(
				{ filePaths, cwd, ctx, config, signal },
				{ getLspClient },
			);
		},
	};
}

const SEVERITY_ORDER: Record<
	NonNullable<LspDiagnosticsConfig["minSeverity"]>,
	number
> = {
	error: 1,
	warning: 2,
	info: 3,
	hint: 4,
};

export function resolveMinSeverity(
	value: LspDiagnosticsConfig["minSeverity"],
): NonNullable<LspDiagnosticsConfig["minSeverity"]> {
	if (value && value in SEVERITY_ORDER) return value;
	return "warning";
}

export function severityAtLeast(
	diagnostic: import("../../shared/lsp-client.js").LSPDiagnostic,
	minSeverity: NonNullable<LspDiagnosticsConfig["minSeverity"]>,
): boolean {
	const diagSeverity = diagnostic.severity ?? 1;
	return diagSeverity <= SEVERITY_ORDER[minSeverity];
}

function severityLabel(severity?: number): string {
	switch (severity) {
		case 1:
			return "error";
		case 2:
			return "warning";
		case 3:
			return "info";
		case 4:
			return "hint";
		default:
			return "error";
	}
}

export function formatLspDiagnostic(
	filePath: string,
	diagnostic: import("../../shared/lsp-client.js").LSPDiagnostic,
): string {
	const line = diagnostic.range.start.line + 1;
	const col = diagnostic.range.start.character + 1;
	const severity = severityLabel(diagnostic.severity);
	const code =
		diagnostic.code !== undefined ? ` (${String(diagnostic.code)})` : "";
	return `${filePath}:${line}:${col} [${severity}] ${diagnostic.message}${code}`;
}

export interface LspCheckDependencies {
	getLspClient: typeof getLspClient;
}

export async function runQueuedLspChecks(
	args: {
		filePaths: string[];
		cwd: string;
		ctx: LspServiceContext;
		config: LspDiagnosticsConfig;
		signal?: AbortSignal;
	},
	deps: LspCheckDependencies = { getLspClient },
): Promise<ValidationOutcome> {
	const { filePaths, ctx, config, signal } = args;
	signal?.throwIfAborted();

	if (!config.enabled) {
		return {
			kind: "clean",
			report: "",
			affectedFiles: [],
			signature: JSON.stringify({ lsp: "disabled" }),
			checkedFiles: [],
		};
	}

	const eligibleFiles = normalizeAndSortPaths(
		filterLspEligibleFiles(filePaths, config.extensions),
	);
	if (eligibleFiles.length === 0) {
		return {
			kind: "clean",
			report: "",
			affectedFiles: [],
			signature: JSON.stringify({ lsp: "no-eligible-files" }),
			checkedFiles: [],
		};
	}

	const grouped = groupFilesByServerAndWorkspace(eligibleFiles);
	const maxFiles = config.maxFilesPerWorkspace ?? 100;
	const outcomes: ValidationOutcome[] = [];

	for (const files of grouped.values()) {
		signal?.throwIfAborted();
		const filesToSync = files
			.slice()
			.sort((a, b) => a.localeCompare(b))
			.slice(0, maxFiles);
		const omitted = files.filter((file) => !filesToSync.includes(file));
		if (omitted.length)
			outcomes.push(
				lspError(
					omitted,
					"workspace file cap exceeded; remaining LSP coverage unverified",
				),
			);
		const deadline = AbortSignal.timeout(config.timeoutMs ?? 15_000);
		const operationSignal = signal
			? AbortSignal.any([signal, deadline])
			: deadline;
		const expiresAt = Date.now() + (config.timeoutMs ?? 15_000);
		let client: Awaited<ReturnType<typeof getLspClient>> = null;
		let versions: Map<string, number> | undefined;
		try {
			client = await deps.getLspClient(filesToSync[0], ctx, {
				timeoutMs: config.timeoutMs ?? 15_000,
				signal: operationSignal,
				allowInstall: false,
			});
			if (!client)
				throw new Error(
					"configured language server unavailable or failed to start",
				);
			const identity = client.getHostToolIdentity?.();
			if (
				identity &&
				(identity.tool === "pyright-langserver" ||
					identity.tool === "typescript-language-server")
			) {
				const tool: ToolExecutionProvenance = {
					tool: identity.tool,
					source: "shared" as const,
					executable: identity.entryPath,
					interpreter: identity.interpreter,
					version: identity.packageVersion,
					versionEvidence: "package-manifest" as const,
					packageName: identity.packageName,
					packageRoot: identity.packageRoot,
					packageVersion: identity.packageVersion,
					serverInfoVersion: client.getServerInfoVersion(),
					baselineVersion: identity.baselineVersion,
					baselineDrift: identity.baselineDrift,
					projectRoot: findWorkspaceRoot(filesToSync[0]),
				};
				outcomes.push({
					kind: "clean",
					report: "",
					affectedFiles: [],
					checkedFiles: [],
					cleanFiles: [],
					signature: JSON.stringify(tool),
					toolExecutions: [tool],
				});
			}
			operationSignal.throwIfAborted();
			versions = await client.syncFiles(filesToSync, operationSignal);
			const current = await client.waitForCurrentDiagnostics(versions, {
				timeoutMs: Math.max(0, expiresAt - Date.now()),
				settleMs: config.settleMs ?? 500,
				signal: operationSignal,
			});
			const report: string[] = [];
			const cleanFiles: string[] = [];
			const findingFiles: string[] = [];
			const missing: string[] = [];
			for (const file of filesToSync) {
				const diagnostics = current.get(file);
				if (!diagnostics) {
					missing.push(file);
					continue;
				}
				const filtered = diagnostics.filter((diagnostic) =>
					severityAtLeast(diagnostic, resolveMinSeverity(config.minSeverity)),
				);
				if (filtered.length) {
					findingFiles.push(file);
					report.push(
						...filtered.map((diagnostic) =>
							formatLspDiagnostic(file, diagnostic),
						),
					);
				} else cleanFiles.push(file);
			}
			if (missing.length)
				outcomes.push(
					lspError(
						missing,
						operationSignal.aborted &&
							operationSignal.reason instanceof Error &&
							operationSignal.reason.name === "TimeoutError"
							? "LSP deadline exceeded before current versioned diagnostic publication; coverage unverified"
							: "no current versioned diagnostic publication; coverage unverified",
					),
				);
			outcomes.push({
				kind: findingFiles.length ? "findings" : "clean",
				report: report.join("\n"),
				affectedFiles: findingFiles,
				findingFiles,
				validationScope: { files: filesToSync, projectRoots: [] },
				checkedFiles: [...cleanFiles, ...findingFiles],
				cleanFiles,
				signature: JSON.stringify({ versions: [...versions], report }),
			});
		} catch (error) {
			outcomes.push(
				lspError(
					filesToSync,
					error instanceof Error ? error.message : String(error),
				),
			);
		} finally {
			if (client) {
				// A failed synchronization may already have opened earlier documents.
				// Without a complete version map, stop the client to settle them all.
				if (operationSignal.aborted || !versions) await client.stop();
				else if (versions) {
					try {
						for (const [file, version] of versions)
							await client.closeDocument(file, version);
					} catch {
						await client.stop();
					}
				}
			}
		}
	}
	return {
		...mergeValidationOutcomes({
			reportMode: "report-only",
			results: outcomes,
		}),
		checkedFiles: [
			...new Set(outcomes.flatMap((outcome) => outcome.checkedFiles ?? [])),
		].sort(),
	};
}

function lspError(files: string[], message: string): ValidationOutcome {
	return {
		kind: "tool-error",
		hasToolErrors: true,
		validationScope: { files, projectRoots: [] },
		toolErrorFiles: files,
		cleanFiles: [],
		checkedFiles: [],
		affectedFiles: [],
		report: `LSP error: ${message}`,
		signature: JSON.stringify({ files, error: message }),
	};
}

export const __test__ = {
	severityAtLeast,
	resolveMinSeverity,
	formatLspDiagnostic,
	filterLspEligibleFiles,
	groupFilesByServerAndWorkspace,
};
