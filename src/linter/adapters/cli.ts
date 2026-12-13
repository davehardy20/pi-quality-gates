import { existsSync, promises as fs } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  isWithinDirectory,
  normalizeAndSortPaths,
} from "../../shared/path-utils.js";
import { runOwnedCommand } from "../owned-command.js";
import type { CliLinterDefinition, ValidationOutcome } from "../types.js";
import { biomeEnvironment, resolveBiomeExecution } from "./biome-command.js";
import { resolveRuffExecution } from "./ruff-command.js";
import type { LinterAdapter } from "./types.js";

export const BATCH_SIZE = 50;

/** Default root markers used when discovering project roots for workspace-mode linters. */
const WORKSPACE_ROOT_MARKERS = [
  "Cargo.toml",
  "package.json",
  ".tflint.hcl",
  ".tflint.hcl.json",
  ".git",
];

const BIOME_ROOT_MARKERS = [
  "biome.json",
  "biome.jsonc",
  "package.json",
  ".git",
];

export interface CliAdapterOptions {
  linter: CliLinterDefinition;
  timeoutMs?: number;
  /** Internal loader-origin route, never a project JSON option. */
  ownerRuff?: boolean;
}

export function createCliAdapter(options: CliAdapterOptions): LinterAdapter {
  const { linter, timeoutMs = 60_000, ownerRuff = false } = options;
  return {
    name: linter.name,
    key: cliAdapterKey(linter, ownerRuff),
    run: async (
      filePaths: string[],
      cwd: string,
      signal?: AbortSignal,
      onCleanupUnconfirmed?: import("../owned-command.js").CleanupNotice,
    ): Promise<ValidationOutcome> => {
      const result = await runCliLinter(
        filePaths,
        linter,
        timeoutMs,
        cwd,
        signal,
        onCleanupUnconfirmed,
        ownerRuff,
      );
      return {
        kind: result.kind,
        report: `--- ${result.name} (${result.fileCount} file${result.fileCount === 1 ? "" : "s"}) ---\n${result.output}${result.toolExecutions?.length ? `\nTool execution provenance: ${JSON.stringify(result.toolExecutions)}` : ""}`,
        affectedFiles: result.kind === "findings" ? result.affectedFiles : [],
        signature: result.output,
        validationScope: result.validationScope,
        projectValidations: result.projectValidations,
        toolExecutions: result.toolExecutions,
        checkedFiles: result.checkedFiles ?? [],
        cleanFiles: result.cleanFiles ?? [],
        findingFiles: result.findingFiles ?? [],
        ...(result.hasToolErrors
          ? { hasToolErrors: true, toolErrorFiles: result.toolErrorFiles ?? [] }
          : {}),
      };
    },
  };
}

export function cliAdapterKey(
  linter: CliLinterDefinition,
  ownerRuff = false,
): string {
  const route = ownerRuff && linter.command === "ruff" ? ":owner-ruff" : "";
  if (linter.mode === "project-root" || linter.mode === "workspace") {
    return `cli:${linter.command}:${linter.args.join(" ")}:mode=${linter.mode ?? "per-file"}:root=${linter.rootMarker ?? ""}${route}`;
  }
  return `cli:${linter.command}:${linter.args.join(" ")}${route}`;
}

interface CliRunResult {
  kind: import("../types.js").ValidationKind;
  name: string;
  output: string;
  fileCount: number;
  affectedFiles: string[];
  checkedFiles?: string[];
  cleanFiles?: string[];
  findingFiles?: string[];
  toolErrorFiles?: string[];
  hasToolErrors?: boolean;
  validationScope?: import("../types.js").ValidationScope;
  projectValidations?: import("../types.js").ProjectValidation[];
  toolExecutions?: import("../types.js").ToolExecutionProvenance[];
}

async function runCliLinter(
  filePaths: string[],
  linter: CliLinterDefinition,
  timeoutMs: number,
  defaultCwd: string,
  signal?: AbortSignal,
  onCleanupUnconfirmed?: import("../owned-command.js").CleanupNotice,
  ownerRuff = false,
): Promise<CliRunResult> {
  const existingFiles = await filterExistingFiles(filePaths);
  if (existingFiles.length === 0) {
    return {
      kind: "clean",
      name: linter.name,
      output: "",
      fileCount: 0,
      affectedFiles: [],
    };
  }

  const isWorkspace = linter.mode === "workspace";
  const isProjectRoot = linter.mode === "project-root";

  if (isWorkspace || isProjectRoot) {
    const marker = isWorkspace
      ? linter.rootMarker || WORKSPACE_ROOT_MARKERS
      : linter.rootMarker || ".git";
    const rootGroups = groupFilesByRoot(existingFiles, marker);
    const results = await Promise.all(
      Array.from(rootGroups.entries()).map(([root, files]) =>
        runCliCommand(
          files,
          linter,
          timeoutMs,
          root,
          true,
          signal,
          onCleanupUnconfirmed,
          ownerRuff,
        ),
      ),
    );
    return mergeCliRunResults(results);
  }

  const cwdGroups = groupFilesByExecutionCwd(existingFiles, defaultCwd, linter);
  const results: CliRunResult[] = [];

  for (const [executionCwd, files] of cwdGroups.entries()) {
    const batches = Array.from(
      { length: Math.ceil(files.length / BATCH_SIZE) },
      (_, i) => files.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
    );

    for (const batch of batches) {
      const result = await runCliCommand(
        batch,
        linter,
        timeoutMs,
        executionCwd,
        false,
        signal,
        onCleanupUnconfirmed,
        ownerRuff,
      );
      results.push(result);
    }
  }

  return mergeCliRunResults(results);
}

function groupFilesByExecutionCwd(
  filePaths: string[],
  defaultCwd: string,
  linter: CliLinterDefinition,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const executionCwd = resolvePerFileExecutionCwd(
      filePath,
      defaultCwd,
      linter,
    );
    const group = groups.get(executionCwd) ?? [];
    group.push(filePath);
    groups.set(executionCwd, group);
  }
  return groups;
}

function resolvePerFileExecutionCwd(
  filePath: string,
  defaultCwd: string,
  linter: CliLinterDefinition,
  findMarkerRoot: MarkerRootLookup = findNearestProjectRoot,
): string {
  if (linter.command !== "biome") return defaultCwd;
  const markerRoot = findMarkerRoot(dirname(filePath), BIOME_ROOT_MARKERS);
  if (markerRoot) return markerRoot;
  // Biome aborts with "path is expected to be under the root" when an argument
  // lies outside its working directory, so a fallback cwd must still contain
  // the file: the caller cwd when the file lives under it, otherwise the
  // file's own directory.
  return isWithinDirectory(filePath, defaultCwd)
    ? defaultCwd
    : dirname(filePath);
}

/**
 * Marker-root lookup seam. Production uses findNearestProjectRoot; tests can
 * inject a lookup that reports no marker so the fallback paths stay reachable
 * regardless of whether the host temp directory sits inside a checkout.
 */
type MarkerRootLookup = (
  startDir: string,
  marker?: string | string[],
) => string | null;

function groupFilesByRoot(
  filePaths: string[],
  marker: string | string[],
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const root = findProjectRoot(resolve(filePath, ".."), marker);
    const group = groups.get(root) ?? [];
    group.push(filePath);
    groups.set(root, group);
  }
  return groups;
}

async function runCliCommand(
  filePaths: string[],
  linter: CliLinterDefinition,
  timeoutMs: number,
  cwd: string,
  noFileArgs: boolean,
  signal?: AbortSignal,
  onCleanupUnconfirmed?: import("../owned-command.js").CleanupNotice,
  ownerRuff = false,
): Promise<CliRunResult> {
  const root = noFileArgs ? await fs.realpath(cwd).catch(() => null) : null;
  const result = await executeCliCommand(
    filePaths,
    linter,
    timeoutMs,
    cwd,
    noFileArgs,
    signal,
    onCleanupUnconfirmed,
    undefined,
    ownerRuff,
  );
  return {
    ...result,
    checkedFiles: filePaths,
    cleanFiles:
      result.kind === "clean"
        ? filePaths
        : result.kind === "findings" &&
            result.affectedFiles.length &&
            result.affectedFiles.every(
              (file) =>
                filePaths.includes(file) ||
                (root && isWithinDirectory(file, root)),
            )
          ? filePaths.filter((file) => !result.affectedFiles.includes(file))
          : [],
    findingFiles:
      result.kind === "findings"
        ? result.affectedFiles.length &&
          result.affectedFiles.every(
            (file) =>
              filePaths.includes(file) ||
              (root && isWithinDirectory(file, root)),
          )
          ? result.affectedFiles
          : filePaths
        : [],
    hasToolErrors: result.kind === "tool-error",
    toolErrorFiles: result.kind === "tool-error" ? filePaths : [],
    validationScope: { files: filePaths, projectRoots: root ? [root] : [] },
    projectValidations: root
      ? [
          {
            root,
            key: cliAdapterKey(linter, ownerRuff),
            clean: result.kind === "clean",
          },
        ]
      : [],
  };
}

async function executeCliCommand(
  filePaths: string[],
  linter: CliLinterDefinition,
  timeoutMs: number,
  cwd: string,
  noFileArgs: boolean,
  signal?: AbortSignal,
  onCleanupUnconfirmed?: import("../owned-command.js").CleanupNotice,
  /** Private test seam; public tools cannot supply an owner config path. */
  configPath?: string,
  ownerRuff = false,
  hostRegistryPath?: string,
): Promise<CliRunResult> {
  if (filePaths.length === 0) {
    return {
      kind: "clean",
      name: linter.name,
      output: "",
      fileCount: 0,
      affectedFiles: [],
    };
  }

  const cmdParts = noFileArgs
    ? [...linter.args]
    : [...linter.args, ...filePaths];
  const ruff =
    ownerRuff && linter.command === "ruff"
      ? await resolveRuffExecution(cmdParts, cwd, {
          configPath: hostRegistryPath,
          timeoutMs,
          signal,
          onCleanupUnconfirmed,
        })
      : undefined;
  const execution =
    ruff ??
    (await resolveBiomeExecution(linter.command, cmdParts, cwd, {
      configPath,
      signal,
      timeoutMs,
      onCleanupUnconfirmed,
    }));
  if ("error" in execution) {
    return {
      kind: "tool-error",
      name: linter.name,
      output: `Error running ${linter.command}: ${execution.error}`,
      fileCount: filePaths.length,
      affectedFiles: [],
    };
  }
  const result = await spawnCommand(
    execution.command,
    execution.args,
    "timeoutMs" in execution ? execution.timeoutMs : timeoutMs,
    cwd,
    "env" in execution
      ? execution.env
      : execution.provenance
        ? biomeEnvironment(execution.biomeBinary, execution.trustedPath)
        : undefined,
    signal,
    onCleanupUnconfirmed,
  );

  if (
    result.exitCode === null ||
    result.output.startsWith(`Error running ${linter.command}`)
  ) {
    return {
      kind: "tool-error",
      name: linter.name,
      toolExecutions: execution.provenance ? [execution.provenance] : undefined,
      output: result.output,
      fileCount: filePaths.length,
      affectedFiles: [],
    };
  }

  if (result.exitCode !== 0 && !result.output.trim()) {
    return {
      kind: "tool-error",
      name: linter.name,
      toolExecutions: execution.provenance ? [execution.provenance] : undefined,
      output: `Error running ${linter.command}: exit ${result.exitCode} without diagnostics`,
      fileCount: filePaths.length,
      affectedFiles: [],
    };
  }

  if (isRuffCommand(linter.command) && result.exitCode > 1) {
    return {
      kind: "tool-error",
      name: linter.name,
      toolExecutions: execution.provenance ? [execution.provenance] : undefined,
      output: result.output,
      fileCount: filePaths.length,
      affectedFiles: [],
    };
  }

  const output = normalizeCliOutput(
    linter.command,
    result.output,
    result.exitCode,
  );
  return {
    kind: output ? "findings" : "clean",
    name: linter.name,
    toolExecutions: execution.provenance ? [execution.provenance] : undefined,
    output,
    fileCount: filePaths.length,
    affectedFiles: output ? extractAffectedFiles(output, cwd) : [],
  };
}

function mergeCliRunResults(results: CliRunResult[]): CliRunResult {
  if (results.length === 0) {
    return {
      kind: "clean",
      name: "",
      output: "",
      fileCount: 0,
      affectedFiles: [],
    };
  }

  const metadata = {
    toolExecutions: Array.from(
      new Map(
        results
          .flatMap((r) => r.toolExecutions ?? [])
          .map((tool) => [JSON.stringify(tool), tool]),
      ).values(),
    ),
    checkedFiles: normalizeAndSortPaths(
      results.flatMap((r) => r.checkedFiles ?? []),
    ),
    cleanFiles: normalizeAndSortPaths(
      results.flatMap((r) => r.cleanFiles ?? []),
    ),
    findingFiles: normalizeAndSortPaths(
      results.flatMap((r) => r.findingFiles ?? []),
    ),
    hasToolErrors: results.some(
      (r) => r.kind === "tool-error" || r.hasToolErrors,
    ),
    toolErrorFiles: normalizeAndSortPaths(
      results.flatMap((r) => r.toolErrorFiles ?? []),
    ),
    validationScope: {
      files: normalizeAndSortPaths(
        results.flatMap((r) => r.validationScope?.files ?? []),
      ),
      projectRoots: normalizeAndSortPaths(
        results.flatMap((r) => r.validationScope?.projectRoots ?? []),
      ),
    },
    projectValidations: results.flatMap((r) => r.projectValidations ?? []),
  };
  const name = results[0].name;

  const output = results
    .map((r) => r.output)
    .filter(Boolean)
    .join("\n\n")
    .trim();
  return {
    kind: results.some((r) => r.kind === "findings")
      ? "findings"
      : metadata.hasToolErrors
        ? "tool-error"
        : "clean",
    ...metadata,
    name,
    output,
    fileCount: results.reduce((sum, r) => sum + r.fileCount, 0),
    affectedFiles: normalizeAndSortPaths(
      results.flatMap((r) => r.affectedFiles),
    ),
  };
}

function extractAffectedFiles(output: string, directory: string): string[] {
  const locations = extractIssueLocations(output, directory);
  return normalizeAndSortPaths(locations.map((loc) => loc.filePath));
}

function extractIssueLocations(
  report: string,
  directory: string,
): Array<{ filePath: string; lineNumber: number }> {
  const locations = new Map<string, Set<number>>();
  const linePattern = /^(.+?):(\d+)(?::\d+)?\b/;

  for (const line of report.split(/\r?\n/)) {
    const match = line.match(linePattern);
    if (!match) continue;

    const rawPath = match[1]?.trim();
    const lineNumber = Number.parseInt(match[2] ?? "", 10);
    if (!rawPath || !Number.isFinite(lineNumber) || lineNumber < 1) continue;
    if (isBiomeDiffHunkLine(rawPath)) continue;
    if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
      continue;
    }

    const filePath = normalizeAndSortPaths([
      isAbsolute(rawPath) ? rawPath : resolve(directory, rawPath),
    ])[0];
    const existing = locations.get(filePath) ?? new Set<number>();
    existing.add(lineNumber);
    locations.set(filePath, existing);
  }

  return Array.from(locations.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([filePath, lineNumbers]) =>
      Array.from(lineNumbers)
        .sort((a, b) => a - b)
        .map((lineNumber) => ({ filePath, lineNumber })),
    );
}

function isBiomeDiffHunkLine(rawPath: string): boolean {
  return rawPath.includes("│");
}

function isRuffCommand(command: string): boolean {
  return /(?:^|[/\\])ruff(?:\.exe)?$/i.test(command);
}

function normalizeCliOutput(
  command: string,
  output: string,
  exitCode: number | null,
): string {
  const trimmed = output.trim();
  if (!trimmed) return "";

  if (
    isRuffCommand(command) &&
    exitCode === 0 &&
    trimmed === "All checks passed!"
  )
    return "";

  if (command === "gofmt" && exitCode === 0) {
    return trimmed
      .split(/\r?\n/)
      .map(
        (filePath) =>
          `${filePath}:1:1 [warning] GOFMT file is not gofmt-formatted`,
      )
      .join("\n");
  }

  if (command === "go") {
    return trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/^vet:\s+(?=.+:\d+(?::\d+)?:)/, ""))
      .join("\n");
  }

  if (command === "biome") {
    if (
      exitCode === 0 &&
      trimmed.startsWith("Checked ") &&
      trimmed.includes("No fixes applied.") &&
      !trimmed.includes("Found ")
    ) {
      return "";
    }
    return normalizeBiomeDiagnostics(trimmed);
  }

  return trimmed;
}

function normalizeBiomeDiagnostics(output: string): string {
  const normalizedOutput = normalizeBiomeDiagnosticHeaders(output);
  const diagnostics = extractBiomeFormatterDiagnostics(normalizedOutput);
  if (diagnostics.length === 0) return normalizedOutput;
  return `${diagnostics.join("\n")}\n${normalizedOutput}`;
}

function normalizeBiomeDiagnosticHeaders(output: string): string {
  const lines = output.split(/\r?\n/);
  return lines
    .map((line, index) => normalizeBiomeDiagnosticHeader(line, lines, index))
    .join("\n");
}

function normalizeBiomeDiagnosticHeader(
  line: string,
  lines: string[],
  index: number,
): string {
  const headerMatch = line.match(/^(.+?):(\d+):(\d+)\s+(\S+).*━+\s*$/);
  if (!headerMatch) return line;

  const [, rawPath, lineNumber, column, category] = headerMatch;
  if (!rawPath || !lineNumber || !column || !category) return line;

  const message = findBiomeDiagnosticMessage(lines, index + 1);
  return `${rawPath}:${lineNumber}:${column} ${category} ${message}`;
}

function findBiomeDiagnosticMessage(
  lines: string[],
  startIndex: number,
): string {
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^.+?\s+\S+.*━+\s*$/.test(line)) break;
    const messageMatch = line.match(/^\s*[×!i]\s+(.+)$/);
    const message = messageMatch?.[1]?.trim();
    if (message) return normalizeBiomeFormatterText(message);
  }
  return "Diagnostic reported by Biome";
}

function extractBiomeFormatterDiagnostics(output: string): string[] {
  const lines = output.split(/\r?\n/);
  const diagnostics: string[] = [];
  const formatterHeaderPattern = /^(.+?)\s+format\s+━+\s*$/;

  for (let i = 0; i < lines.length; i++) {
    const headerMatch = lines[i]?.match(formatterHeaderPattern);
    const rawPath = headerMatch?.[1]?.trim();
    if (!rawPath) continue;

    const diagnostic = buildBiomeFormatterDiagnostic(rawPath, lines, i + 1);
    if (diagnostic) diagnostics.push(diagnostic);
  }

  return diagnostics;
}

function buildBiomeFormatterDiagnostic(
  rawPath: string,
  lines: string[],
  startIndex: number,
): string | null {
  const message = findBiomeDiagnosticMessage(lines, startIndex);
  if (/formatting aborted due to parsing errors/i.test(message)) return null;

  const lineNumber = findBiomeFormatterLine(lines, startIndex);
  const fix = findBiomeFormatterFix(lines, startIndex);
  const fixSuffix = fix ? ` — fix: ${fix}` : "";
  return `${rawPath}:${lineNumber}:1 format Formatter would have printed different content${fixSuffix}`;
}

function findBiomeFormatterLine(lines: string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^.+?\s+\w+\s+━+\s*$/.test(line)) break;
    const changedLineMatch = line.match(/^\s*(\d+)(?:\s+\d+)?\s+│\s*[+-]/);
    const lineNumber = Number.parseInt(changedLineMatch?.[1] ?? "", 10);
    if (Number.isFinite(lineNumber) && lineNumber > 0) return lineNumber;
  }
  return 1;
}

function findBiomeFormatterFix(
  lines: string[],
  startIndex: number,
): string | null {
  const addedLines: string[] = [];

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^.+?\s+\w+\s+━+\s*$/.test(line)) break;
    const addedLineMatch = line.match(/^\s*(?:\d+\s+)?\d+\s+│\s+\+\s?(.*)$/);
    if (!addedLineMatch) continue;
    const normalized = normalizeBiomeFormatterText(addedLineMatch[1] ?? "");
    if (normalized) addedLines.push(normalized);
  }

  if (addedLines.length !== 1) return "run biome format";
  return `replace with: ${addedLines[0]}`;
}

function normalizeBiomeFormatterText(text: string): string {
  return text.replaceAll("·", " ").replace(/\s+/g, " ").trim();
}

export function findProjectRoot(
  startDir: string,
  marker?: string | string[],
): string {
  return findNearestProjectRoot(startDir, marker) ?? resolve(startDir);
}

function findNearestProjectRoot(
  startDir: string,
  marker?: string | string[],
): string | null {
  let dir = resolve(startDir);
  const markers = Array.isArray(marker) ? marker : marker ? [marker] : [".git"];
  let prevDir = "";
  while (dir !== prevDir) {
    for (const m of markers) {
      if (existsSync(join(dir, m))) {
        return dir;
      }
    }
    prevDir = dir;
    dir = resolve(dir, "..");
  }
  return null;
}

async function filterExistingFiles(filePaths: string[]): Promise<string[]> {
  const existingFiles: string[] = [];
  for (const filePath of filePaths) {
    try {
      await fs.access(filePath);
      existingFiles.push(filePath);
    } catch {
      // ignore missing files
    }
  }
  return existingFiles;
}

async function spawnCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onCleanupUnconfirmed?: import("../owned-command.js").CleanupNotice,
): Promise<{ output: string; exitCode: number | null }> {
  return runOwnedCommand({
    command,
    args,
    timeoutMs,
    cwd,
    env,
    signal,
    onCleanupUnconfirmed,
  });
}

export const __test__ = {
  executeCliCommand,
  extractIssueLocations,
  extractAffectedFiles,
  normalizeCliOutput,
  findProjectRoot,
  groupFilesByExecutionCwd,
  groupFilesByRoot,
  mergeCliRunResults,
  resolvePerFileExecutionCwd,
};
