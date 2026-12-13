import { extname } from "node:path";
import {
	isWithinDirectory,
	normalizeAndSortPaths,
} from "../shared/path-utils.js";
import { cliAdapterKey, createCliAdapter } from "./adapters/cli.js";
import { createGoAdapter } from "./adapters/go.js";
import { createLspAdapter } from "./adapters/lsp.js";
import { createMarkdownlintAdapter } from "./adapters/markdownlint.js";
import type { LinterAdapter } from "./adapters/types.js";
import {
	DEFAULT_CONFIG,
	getLinterForFile,
	loadLinterConfig,
} from "./config-loader.js";
import { isDefaultRuffRoute } from "./config-origin.js";
import { DEFAULT_MARKDOWNLINT_CONFIG } from "./markdownlint.js";
import { mergeValidationOutcomes } from "./outcome-merger.js";
import { buildCodeExcerptSection } from "./report-builder.js";
import {
	buildSummaryFirstLintMessage,
	deriveSessionId,
	type LinterReportSidecarWriteResult,
	writeLinterReportSidecar,
} from "./report-hygiene.js";
import type {
	CliLinterDefinition,
	CombinedValidationOutcome,
	LinterConfig,
	LinterDefinition,
	LspDiagnosticsConfig,
	ValidationOutcome,
} from "./types.js";

export type { LinterAdapter } from "./adapters/types.js";

export interface LinterPipeline {
	runChecks(
		filePaths: string[],
		signal?: AbortSignal,
		onCleanupUnconfirmed?: import("./owned-command.js").CleanupNotice,
	): Promise<CombinedValidationOutcome>;
	summarize(
		outcome: CombinedValidationOutcome,
		reportId: number,
	): ReturnType<typeof buildSummaryFirstLintMessage>;
	persist(report: string): Promise<LinterReportSidecarWriteResult>;
}

export interface LinterPipelineOptions {
	cwd: string;
	loadConfig?: (directory: string) => Promise<LinterConfig> | LinterConfig;
	config?: LinterConfig;
	lspConfig?: LspDiagnosticsConfig;
	lspContext?: import("../shared/lsp-service.js").LspServiceContext;
}

export interface TestLinterPipelineOptions {
	cwd: string;
	adapters: LinterAdapter[];
	loadConfig?: () => Promise<LinterConfig> | LinterConfig;
}

export function createLinterPipeline(
	options: LinterPipelineOptions | TestLinterPipelineOptions,
): LinterPipeline {
	const isTestMode = "adapters" in options;
	const cwd = options.cwd;

	async function loadConfig(): Promise<LinterConfig> {
		if (isTestMode) {
			return (await options.loadConfig?.()) ?? { ...DEFAULT_CONFIG };
		}
		if ("config" in options && options.config) {
			return options.config;
		}
		const loader = options.loadConfig ?? loadLinterConfig;
		return loader(cwd);
	}

	function getAdapters(config: LinterConfig): LinterAdapter[] {
		if (isTestMode) {
			return options.adapters;
		}
		return buildAdaptersFromConfig(
			config,
			options.lspConfig,
			options.lspContext,
		);
	}

	async function runChecks(
		filePaths: string[],
		signal?: AbortSignal,
		onCleanupUnconfirmed?: import("./owned-command.js").CleanupNotice,
	): Promise<CombinedValidationOutcome> {
		signal?.throwIfAborted();
		const config = await loadConfig();
		signal?.throwIfAborted();
		const adapters = getAdapters(config);
		const filteredFiles = normalizeAndSortPaths(
			filePaths.filter((filePath) => !isBuiltInIgnoredAgentArtifact(filePath)),
		);

		const lspAdapter = adapters.find((a) => a.key === "lsp");
		const extensionAdapters = adapters.filter((a) => a.key !== "lsp");

		const groups = groupFilesByAdapter(
			filteredFiles,
			extensionAdapters,
			config,
		);

		const blockedFiles = new Set<string>();
		function annotate(
			outcome: ValidationOutcome,
			paths: string[],
		): ValidationOutcome {
			const scope = outcome.validationScope ?? {
				files: paths,
				projectRoots: [],
			};
			const allowed = (file: string) =>
				scope.files.includes(file) ||
				scope.projectRoots.some((root) => isWithinDirectory(file, root));
			const related = outcome.affectedFiles.filter(allowed);
			const unknown = outcome.affectedFiles.some((file) => !allowed(file));
			const implicated = new Set(related);
			const findingScope = outcome.findingFiles?.length
				? outcome.findingFiles
				: null;
			const errors = outcome.toolErrorFiles?.length
				? outcome.toolErrorFiles
				: outcome.kind === "tool-error" || outcome.hasToolErrors
					? paths
					: [];
			for (const file of errors) blockedFiles.add(file);
			if (outcome.kind === "findings") {
				for (const file of findingScope ??
					(implicated.size && !unknown ? implicated : paths))
					blockedFiles.add(file);
			}
			const errorSet = new Set(errors);
			const cleanFiles =
				(outcome.kind === "tool-error" && !outcome.toolErrorFiles?.length) ||
				(outcome.kind === "findings" &&
					(!implicated.size || unknown) &&
					!findingScope)
					? []
					: (outcome.cleanFiles ?? paths).filter(
							(file) =>
								paths.includes(file) &&
								!implicated.has(file) &&
								!findingScope?.includes(file) &&
								!errorSet.has(file),
						);
			return {
				...outcome,
				checkedFiles: outcome.checkedFiles ?? paths,
				affectedFiles: related,
				validationScope: scope,
				cleanFiles,
				toolErrorFiles: errors,
			};
		}
		const results: ValidationOutcome[] = [];
		for (const [adapter, paths] of groups) {
			signal?.throwIfAborted();
			results.push(
				annotate(
					await adapter.run(paths, cwd, signal, onCleanupUnconfirmed),
					paths,
				),
			);
		}

		let lspCheckedFiles: string[] = [];
		if (lspAdapter) {
			const lspResult = await lspAdapter.run(
				filteredFiles,
				cwd,
				signal,
				onCleanupUnconfirmed,
			);
			lspCheckedFiles = lspResult.checkedFiles ?? [];
			// A failed startup can have no checked files; its attempted coverage
			// must still prevent another validator from overriding the failure.
			const scope =
				lspResult.kind === "tool-error" || lspResult.hasToolErrors
					? normalizeAndSortPaths([
							...lspCheckedFiles,
							...(lspResult.toolErrorFiles ?? filteredFiles),
						])
					: lspCheckedFiles;
			results.push(
				annotate(
					{
						...lspResult,
						validationScope: lspResult.validationScope ?? {
							files: filteredFiles,
							projectRoots: [],
						},
					},
					scope,
				),
			);
		}

		const merged = mergeValidationOutcomes({
			reportMode: config.reportMode ?? "auto-follow-up",
			results,
		});
		const checkedFiles = normalizeAndSortPaths([
			...results.flatMap((result) => result.checkedFiles ?? []),
		]);
		const checkedSet = new Set(checkedFiles);
		const skippedFiles = normalizeAndSortPaths(
			filteredFiles.filter((filePath) => !checkedSet.has(filePath)),
		);
		// Every validator covering a file must succeed. A clean LSP result
		// cannot override CLI findings or missing-tool coverage on that file.
		const cleanFiles = normalizeAndSortPaths(
			results.flatMap((result) => result.cleanFiles ?? []),
		).filter((file) => !blockedFiles.has(file));

		const outcome = { ...merged, checkedFiles, skippedFiles, cleanFiles };

		if (outcome.kind !== "findings") {
			return outcome;
		}

		const excerpts = await buildCodeExcerptSection(
			outcome.report,
			cwd,
			outcome.validationScope,
		);
		return {
			...outcome,
			report: excerpts ? `${outcome.report}\n\n${excerpts}` : outcome.report,
		};
	}

	function summarize(
		outcome: CombinedValidationOutcome,
		reportId: number,
	): ReturnType<typeof buildSummaryFirstLintMessage> {
		return buildSummaryFirstLintMessage({
			toolExecutions: outcome.toolExecutions,
			report: outcome.report,
			filesChecked: outcome.checkedFiles,
			skippedFiles: outcome.skippedFiles,
			affectedFiles: outcome.affectedFiles,
			cwd,
			reportId,
			sidecar: null,
		});
	}

	async function persist(
		report: string,
	): Promise<LinterReportSidecarWriteResult> {
		return writeLinterReportSidecar({
			report,
			sessionId: deriveSessionId({
				sessionManager: { getSessionFile: () => null },
			}),
		});
	}

	return {
		runChecks,
		summarize,
		persist,
	};
}

function groupFilesByAdapter(
	filePaths: string[],
	adapters: LinterAdapter[],
	config: LinterConfig,
): Map<LinterAdapter, string[]> {
	const groups = new Map<LinterAdapter, string[]>();

	for (const filePath of filePaths) {
		const adapter = adapters.find((a) => adapterHandles(a, filePath, config));
		if (!adapter) continue;
		const group = groups.get(adapter) ?? [];
		group.push(filePath);
		groups.set(adapter, group);
	}

	return groups;
}

function adapterHandles(
	adapter: LinterAdapter,
	filePath: string,
	config: LinterConfig,
): boolean {
	const linter = getLinterForFile(filePath, config);
	if (!linter) return false;
	return (
		adapter.key ===
		definitionKey(
			linter,
			isDefaultRuffRoute(config, extname(filePath).toLowerCase()),
		)
	);
}

function definitionKey(linter: LinterDefinition, ownerRuff = false): string {
	if (linter.type === "api") return `api:${linter.name}`;
	const cli = linter as CliLinterDefinition;
	return cliAdapterKey(cli, ownerRuff);
}

function buildAdaptersFromConfig(
	config: LinterConfig,
	lspConfig?: LspDiagnosticsConfig,
	lspContext?: import("../shared/lsp-service.js").LspServiceContext,
): LinterAdapter[] {
	const seen = new Set<string>();
	const adapters: LinterAdapter[] = [];

	for (const [extension, linter] of Object.entries(config.linters)) {
		const ownerRuff = isDefaultRuffRoute(config, extension);
		const key = definitionKey(linter, ownerRuff);
		if (seen.has(key)) continue;
		seen.add(key);

		if (linter.type === "api" && linter.name === "markdownlint") {
			adapters.push(
				createMarkdownlintAdapter({
					config: config.markdownlintConfig ?? DEFAULT_MARKDOWNLINT_CONFIG,
				}),
			);
		} else if (linter.type === "api" && linter.name === "go") {
			adapters.push(createGoAdapter({ timeoutMs: config.timeoutMs }));
		} else if (linter.type === "cli") {
			adapters.push(
				createCliAdapter({
					linter,
					timeoutMs: config.timeoutMs,
					ownerRuff,
				}),
			);
		}
	}

	if (lspConfig?.enabled && lspContext) {
		adapters.push(createLspAdapter({ config: lspConfig, ctx: lspContext }));
	}

	return adapters;
}

export function isBuiltInIgnoredAgentArtifact(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	return (
		/(?:^|\/)agent\/plans\/[^/]+\.md$/i.test(normalized) ||
		/(?:^|\/)agent\/plans\/archive\/[^/]+\.md$/i.test(normalized)
	);
}

export const __test__ = {
	buildAdaptersFromConfig,
	groupFilesByAdapter,
	definitionKey,
	isBuiltInIgnoredAgentArtifact,
};
