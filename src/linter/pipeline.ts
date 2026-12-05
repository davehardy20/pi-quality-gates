import { normalizeAndSortPaths } from "../shared/path-utils.js";
import { createCliAdapter } from "./adapters/cli.js";
import { createGoAdapter } from "./adapters/go.js";
import { createLspAdapter } from "./adapters/lsp.js";
import { createMarkdownlintAdapter } from "./adapters/markdownlint.js";
import type { LinterAdapter } from "./adapters/types.js";
import {
	DEFAULT_CONFIG,
	getLinterForFile,
	loadLinterConfig,
} from "./config-loader.js";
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
} from "./types.js";

export type { LinterAdapter } from "./adapters/types.js";

export interface LinterPipeline {
	runChecks(filePaths: string[]): Promise<CombinedValidationOutcome>;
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
	): Promise<CombinedValidationOutcome> {
		const config = await loadConfig();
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

		const results = await Promise.all(
			Array.from(groups.entries()).map(async ([adapter, paths]) => {
				const outcome = await adapter.run(paths, cwd);
				return {
					...outcome,
					cleanFiles: outcome.kind === "clean" ? paths : [],
				};
			}),
		);

		let lspCheckedFiles: string[] = [];
		let lspFailed = false;
		if (lspAdapter) {
			const lspResult = await lspAdapter.run(filteredFiles, cwd);
			lspCheckedFiles = lspResult.checkedFiles ?? [];
			lspFailed = lspResult.kind !== "clean";
			lspResult.cleanFiles = lspResult.kind === "clean" ? lspCheckedFiles : [];
			results.push({ ...lspResult, cleanFiles: lspResult.cleanFiles ?? [] });
		}

		const merged = mergeValidationOutcomes({
			reportMode: config.reportMode ?? "auto-follow-up",
			results,
		});
		const checkedFiles = normalizeAndSortPaths([
			...Array.from(groups.values()).flat(),
			...lspCheckedFiles,
		]);
		const checkedSet = new Set(checkedFiles);
		const skippedFiles = normalizeAndSortPaths(
			filteredFiles.filter((filePath) => !checkedSet.has(filePath)),
		);
		// A failed validator must never contribute cacheable clean files. When
		// LSP fails, conservatively recheck the whole batch next time.
		const cleanFiles = lspFailed
			? []
			: normalizeAndSortPaths(
					results.flatMap((result) => result.cleanFiles ?? []),
				);
		const outcome = { ...merged, checkedFiles, skippedFiles, cleanFiles };

		if (outcome.kind !== "findings") {
			return outcome;
		}

		const excerpts = await buildCodeExcerptSection(outcome.report, cwd);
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
	return adapter.key === definitionKey(linter);
}

function definitionKey(linter: LinterDefinition): string {
	if (linter.type === "api") return `api:${linter.name}`;
	const cli = linter as CliLinterDefinition;
	if (cli.mode === "project-root" || cli.mode === "workspace") {
		return `cli:${cli.command}:${cli.args.join(" ")}:mode=${cli.mode ?? "per-file"}:root=${cli.rootMarker ?? ""}`;
	}
	return `cli:${cli.command}:${cli.args.join(" ")}`;
}

function buildAdaptersFromConfig(
	config: LinterConfig,
	lspConfig?: LspDiagnosticsConfig,
	lspContext?: import("../shared/lsp-service.js").LspServiceContext,
): LinterAdapter[] {
	const seen = new Set<string>();
	const adapters: LinterAdapter[] = [];

	for (const linter of Object.values(config.linters)) {
		const key = definitionKey(linter);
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
				}),
			);
		}
	}

	if (lspConfig?.enabled && lspContext) {
		adapters.push(createLspAdapter({ config: lspConfig, ctx: lspContext }));
	}

	return adapters;
}

function isBuiltInIgnoredAgentArtifact(filePath: string): boolean {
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
