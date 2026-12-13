export type ValidationKind = "clean" | "findings" | "tool-error";

/** Observed execution identity; absent fields mean the layer is unknown. */
export interface ToolExecutionProvenance {
	tool: "biome" | "ruff" | "pyright-langserver" | "typescript-language-server";
	source: "override" | "project" | "shared" | "path";
	executable: string;
	wrapper?: string;
	interpreter?: string;
	nativeBinary?: string;
	version: string;
	projectRoot: string;
	configPath?: string;
	baselineVersion?: string;
	baselineDrift?: boolean;
	packageName?: string;
	packageRoot?: string;
	packageVersion?: string;
	versionEvidence?: "package-manifest";
	serverInfoVersion?: string;
}

export interface ProjectValidation {
	root: string;
	key: string;
	clean: boolean;
}

export interface ValidationScope {
	files: string[];
	projectRoots: string[];
}

export interface ValidationOutcome {
	kind: ValidationKind;
	report: string;
	affectedFiles: string[];
	signature: string;
	validationScope?: ValidationScope;
	projectValidations?: ProjectValidation[];
	/** Files the adapter actually submitted to its validation engine. */
	checkedFiles?: string[];
	/** Files with affirmative successful validation. */
	cleanFiles?: string[];
	/** Files blocked by findings, including a batch with unlocalized diagnostics. */
	findingFiles?: string[];
	/** Failed tool coverage must survive composition with findings. */
	hasToolErrors?: boolean;
	toolErrorFiles?: string[];
	toolExecutions?: ToolExecutionProvenance[];
}

export type ReportMode = "report-only" | "auto-follow-up";

export interface CombinedValidationOutcome extends ValidationOutcome {
	reportMode: ReportMode;
	/** Files routed to at least one configured validator. */
	checkedFiles: string[];
	/** Files with no configured extension validator or completed LSP check. */
	skippedFiles: string[];
}

export interface LspDiagnosticsConfig {
	enabled?: boolean;
	settleMs?: number;
	timeoutMs?: number;
	minSeverity?: "error" | "warning" | "info" | "hint";
	extensions?: string[];
	maxFilesPerWorkspace?: number;
}

export type QualityGatesRuntimeMode = "auto" | "parent" | "sub-agent";

export type ApiLinterRunner = (
	filePaths: string[],
	config?: unknown,
) => Promise<LinterResult>;

export type LintOutcomeKind = ValidationKind;

export interface LinterResult {
	kind: LintOutcomeKind;
	output: string;
	fileCount: number;
	affectedFiles: string[];
	name: string;
}

export interface CliLinterDefinition {
	type: "cli";
	command: string;
	args: string[];
	name: string;
	/**
	 * `"per-file"` (default) — runs once per batch of files, appending file paths to args.
	 * `"workspace"` — runs once per discovered project root; does not append files.
	 *   Project root is discovered by walking up from modified files looking for
	 *   `Cargo.toml`, `package.json`, `.tflint.hcl`, or `.git`.
	 * `"project-root"` — runs once per explicit `rootMarker`; does not append files.
	 */
	mode?: "per-file" | "workspace" | "project-root";
	rootMarker?: string;
}

export interface ApiLinterDefinition {
	type: "api";
	name: string;
	/**
	 * Optional runner. Markdownlint no longer uses this — its adapter owns
	 * execution and reads the resolved config from `LinterConfig.markdownlintConfig`.
	 * Kept for any other api-type linter that wants to inject a runner.
	 */
	runner?: ApiLinterRunner;
}

export type LinterDefinition = CliLinterDefinition | ApiLinterDefinition;

export interface MarkdownlintConfig {
	default?: boolean;
	[ruleName: string]: unknown;
}

export interface LinterConfig {
	linters: Record<string, LinterDefinition>;
	cooldownMs?: number;
	timeoutMs?: number;
	reportMode?: ReportMode;
	runtimeMode?: QualityGatesRuntimeMode;
	lsp?: LspDiagnosticsConfig;
	/**
	 * Resolved markdownlint config (user `.markdownlint.jsonc`/`.json` merged
	 * over `DEFAULT_MARKDOWNLINT_CONFIG`). The markdownlint adapter reads this
	 * directly instead of receiving a pre-baked runner closure.
	 */
	markdownlintConfig?: MarkdownlintConfig;
}
