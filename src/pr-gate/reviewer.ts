import type { OwnerReviewBrief } from "./review-brief.js";
import {
  captureTerminalAssessment,
  type ReviewObservations,
  TERMINAL_ASSESSMENT,
} from "./review-observations.js";
import {
  EVALUATION_CLEANUP,
  type EvaluationObservation,
} from "./reviewer-evaluation.js";
// ── Post-Turn Reviewer — Context gathering and child Pi spawn ──
//
// This module handles the reviewer execution pipeline:
//   1. Gather context (original task, changed files, git diff)
//   2. Spawn a headless child Pi process with the reviewer system prompt
//   3. Delegate output parsing to ../shared/review-report.ts (parseReviewReport)

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReviewConfig } from "../shared/review-config.js";
import {
  createReviewDeadline,
  type ReviewDeadline,
  reviewDeadlineDiagnostic,
} from "../shared/review-deadline.js";
import { parseReviewReport } from "../shared/review-report.js";
import { type DiffFilterOptions, gatherDiff } from "../shared/review-scope.js";
import { hasFindingsAboveThreshold } from "../shared/review-severity.js";
import type { DiffCoverage, ReviewReport } from "../shared/review-types.js";
import { isEligibleReviewerModel } from "../shared/reviewer-model-policy.js";
import type { ValidationManifest } from "./required-validation.js";
import type { RequiredVitestCall } from "./reviewer-closed-session.js";
import {
  ReviewerFailureOutputError,
  writeReviewerFailureOutput,
} from "./reviewer-failure-output.js";
import {
  isRetryableProviderFailureKind,
  type RetryableProviderFailure,
} from "./reviewer-provider-failure.js";
import type { ReviewerRuntimeReceipt } from "./reviewer-runtime-receipt.js";
import {
  type OwnedReviewState,
  PENDING_REVIEW_CLEANUP,
} from "./validation-runtime.js";

// Re-export shared primitives for backwards compatibility
export type { ReviewConfig } from "../shared/review-config.js";
export {
  capDiff,
  countDiffLinesFast,
  type DiffFilterOptions,
  extractOriginalTask,
  filterGitignoredFiles,
  gatherDiff,
} from "../shared/review-scope.js";
export type {
  DiffCoverage,
  Finding,
  ReviewConfidence,
  ReviewDomain,
  ReviewReport,
  ReviewStatus,
  Severity,
} from "../shared/review-types.js";

/** Diagnostic wire identity, shared without depending on the SDK launcher. */
export interface SdkObservedStartupIdentity {
  type: "reviewer_startup_identity";
  version: 2;
  mode: "review" | "startup-only";
  evaluationDigest?: string;
  correlationId: string;
  resourcePolicy: "closed-sdk-v1";
  sdkRoot: string;
  sdkVersion: "1.3.0" | "1.7.0" | "1.9.0" | "1.9.1" | "1.10.0";
  model: { provider: string; id: string };
  hashes: Record<string, string>;
  nodeSha256: string;
  toolSource: string;
  toolSha256: string;
  guardSha256: string;
  tools: string[];
}

export interface ReviewerResult extends OwnedReviewState, ReviewObservations {
  [EVALUATION_CLEANUP]?: { discard(): Promise<void> };
  evaluationObservation?: EvaluationObservation;
  /** Accepted fixed-worker observation; never inferred from diagnostic prose. */
  retryableProviderFailure?: RetryableProviderFailure;
  /** Parent-bound diagnostic observations, never an authorization source. */
  runtimeReceipt?: ReviewerRuntimeReceipt;
  /** Internal authorization deadline, never authored by a reviewer. */
  reviewDeadline?: ReviewDeadline;
  /** Parent-computed plan size; dispatch overwrites any bridge-provided value. */
  requiredTestCommandCount?: number;
  report: ReviewReport | null;
  rawOutput: string;
  exitCode: number;
  timedOut: boolean;
  usage?: string;
  stderr: string;
  command: string;
  /** Path to a retained sidecar directory when parsing fails. */
  sidecarPath?: string;
  /** True when output capture exceeded a pre-close memory limit. */
  outputOverflowed?: boolean;
  /** True when the rendered task prompt exceeded maxReviewerPromptChars and
   * the reviewer child was never spawned (fail-closed budget guard). */
  promptBudgetExceeded?: boolean;
  /** True when the required test plan exceeded the orchestrator relay budget.
   * No reviewer was started; this is a preflight refusal, not a parse failure. */
  testPlanBudgetExceeded?: boolean;
  /** Observed file/entry identity only, never startup admission or native attestation. */
  startupIdentity?: SdkObservedStartupIdentity;
  terminationConfirmed?: boolean;
  pid?: number;
}

/** Host-only fixed entry; never sourced from tool arguments or repository data. */
export interface ReviewerProcessLaunch {
  /** Private closed-launch owner subtree, never repository/tool configuration. */
  ownedTemporaryRoot?: string;
  command: string;
  args: string[];
  environment: Record<string, string>;
  /** Closed SDK protocol: stdout-only reports and a successful terminal answer. */
  assistantOutputOnly?: boolean;
}

// ── Constants ────────────────────────────────────────────────────────────────

export interface ReviewerAttemptInput {
  /** Owner-generated coordinator identity; standalone injected callers may omit. */
  runId?: string;
  requiredValidation?: ValidationManifest;
  requiredValidationRequests?: readonly { tool: string; params: unknown }[];
  /** Original repository authority when execution uses an owned captured checkout. */
  sourceCwd?: string;
  /** Unfiltered changed-path inventory for the review range. Review filters may
   * hide paths from `files`, so admission rules that must observe every changed
   * path read this instead of the filtered list. */
  changedPaths?: readonly string[];
  task: string;
  reviewBrief?: OwnerReviewBrief;
  files: string[];
  cwd: string;
  config: ReviewConfig;
  filterOptions?: DiffFilterOptions;
  /** Optional pre-computed diff. If omitted, the execution gathers it. */
  diff?: string;
  /**
   * Diff coverage (truncation signal) for a pre-computed `diff`. When the
   * execution gathers its own diff it derives this itself. Attached to the
   * parsed report so the PR-gate verdict can emit a PARTIAL verdict on
   * truncation.
   */
  diffCoverage?: DiffCoverage;
  /** Optional test-execution plan rendered into the task template. */
  testPlan?: string;
  /** Structured parent plan size, never inferred from reviewer prose. */
  requiredTestCommandCount?: number;
  /** Trusted, structured config calls; never reconstructed from model prose. */
  requiredVitestCalls?: RequiredVitestCall[];
  /** Git base ref, or the internal :initial:<sha> scope (not a Git ref).
   * Decode initial scopes with initialCommitReviewSha before direct inspection. */
  baseRef?: string;
  signal?: AbortSignal;
  /** One monotonic deadline from dispatch entry; shared by every attempt. */
  deadline?: ReviewDeadline;
  /**
   * Optional HEAD sha for bridge correlation and diagnostic evidence.
   * Dispatch alone authorizes the exact-HEAD PASS after its final guards.
   */
  headSha?: string;
}

export interface ReviewerExecution {
  runAttempt(
    input: ReviewerAttemptInput,
    ctx?: ExtensionContext,
  ): Promise<ReviewerResult>;
  /** Skip parent-side diff materialization; inspect the supplied comparison
   * or the full pinned initial commit when baseRef is an initial scope. */
  inspectRepositoryDirectly?: boolean;
}

/** Env for the headless reviewer child. Extensions stay enabled (the child
 * needs extension-provided safe runners like run_vitest), but Compact+
 * auto-compaction is disabled: the child is a one-shot --no-session process,
 * and auto-compaction there previously crashed on stale extension contexts
 * (see ~/Desktop/handoff.md; root cause fixed in pi-compact-plus PR #30).
 * The kill switch keeps compact_plus_query_tool_output available. */
export function buildReviewerChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    ...parentEnv,
    COMPACT_PLUS_DISABLE_AUTO_COMPACTION: "true",
  } as Record<string, string>;
}

export interface ReviewerPromptBudgetResult {
  ok: boolean;
  actualChars: number;
  maxChars: number;
  message?: string;
}

/** Fail-closed prompt-budget guard: over-budget prompts must never spawn a
 * reviewer child, because auto-trimming or summarizing evidence could mint a
 * PASS on unseen diff material. Default budget 100k chars. */
export function checkReviewerPromptBudget(
  taskPrompt: string,
  config: ReviewConfig,
): ReviewerPromptBudgetResult {
  // 0 (or negative) disables the guard entirely — documented knob semantics.
  const configured = config.maxReviewerPromptChars;
  if (configured !== undefined && configured <= 0) {
    return { ok: true, actualChars: taskPrompt.length, maxChars: configured };
  }
  const maxChars = configured ?? 100_000;
  const actualChars = taskPrompt.length;
  if (actualChars <= maxChars) {
    return { ok: true, actualChars, maxChars };
  }
  return {
    ok: false,
    actualChars,
    maxChars,
    message: `Reviewer prompt exceeded safety budget (${actualChars}/${maxChars} chars).`,
  };
}

/** Inputs for {@link classifyReviewerFailure} — the parse-failed child output. */
export interface ReviewerFailureSignals {
  rawOutput: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

const STALE_CTX_PATTERN = /extension ctx is stale/i;
const COMPACT_PLUS_PATTERN = /pi-compact-plus/i;

/** Known-failure classifier for parse-failed reviewer children. Returns an
 * actionable diagnostic string, or null when the signature is unrecognized.
 * Additive only: callers still fail closed; this never changes the verdict. */
export function classifyReviewerFailure(
  output: ReviewerFailureSignals,
): string | null {
  // Match process diagnostics only (stderr). rawOutput may contain
  // model-authored text that legitimately mentions pi-compact-plus or the
  // stale-ctx message (e.g. a reviewer discussing this very code); the
  // transport-failure signature belongs to stderr, not assistant output.
  const diagnostics = output.stderr;
  if (
    COMPACT_PLUS_PATTERN.test(diagnostics) &&
    STALE_CTX_PATTERN.test(diagnostics)
  ) {
    return [
      "Known failure mode detected: the reviewer child crashed before model output because pi-compact-plus hit a stale extension context during auto-compaction in the ephemeral reviewer process.",
      "Remediation: ensure the parent session runs current pi-quality-gates (buildReviewerChildEnv sets COMPACT_PLUS_DISABLE_AUTO_COMPACTION=true for reviewer children) and pi-compact-plus ≥ the PR #30 lifecycle fix; if it persists, inspect the sidecar stderr for the lifecycle.ts onError frame.",
    ].join(" ");
  }
  return null;
}

export interface ReviewerExecutionDependencies {
  gatherDiff?: typeof gatherDiff;
  readSystemPrompt?: typeof readSystemPrompt;
  renderSystemPrompt?: typeof renderSystemPrompt;
  renderTaskTemplate?: typeof renderTaskTemplate;
  spawnReviewer?: typeof spawnReviewer;
  /** Host capability, kept separate from serializable review/task inputs. */
  bindHostSpawner?: (
    ctx: ExtensionContext,
    input: ReviewerAttemptInput,
  ) => typeof spawnReviewer;
  /** Caller-owned private temporary output root; absent uses a fresh temp root. */
  failureDirectory?: string;
  getPromptsDir: () => string;
  /** Internal monotonic fake-clock seam. */
  now?: () => number;
}

// ── Context Gathering ────────────────────────────────────────────────────────

/**
 * Read the reviewer system prompt from the prompts directory.
 */
export function readSystemPrompt(promptsDir: string): string {
  const promptPath = path.join(promptsDir, "system.md");
  try {
    return fs.readFileSync(promptPath, "utf8");
  } catch {
    throw new Error(`Reviewer: cannot read system prompt at ${promptPath}`);
  }
}

// ── C4 review toggles: optional reviewer domains (PR-Agent require_* mirrors) ──

const REVIEW_OPTIONAL_DOMAIN_TODO_SCAN = `### Optional Domain: TODO / FIXME / Placeholder Scan

- Scan changed code for leftover \`TODO\`, \`FIXME\`, \`HACK\`, \`XXX\`, or
  placeholder/stub implementations that were not resolved before the change.
- Report each as a WARNING (task-completion domain) with the marker text as
  evidence and a concrete resolution as the suggestion.`;

const REVIEW_OPTIONAL_DOMAIN_CAN_SPLIT = `### Optional Domain: Change Cohesion (Can-Be-Split)

- Assess whether the change is too large or mixes unrelated concerns to
  review (and merge) safely as one unit.
- If it does, suggest concrete split points (commit or PR boundaries). Report
  as a WARNING (quality domain) only when a split is clearly warranted;
  otherwise note the change is cohesive.`;

const REVIEW_OPTIONAL_DOMAIN_EFFORT = `### Optional Domain: Effort Estimate

- For each finding, estimate the whole minutes to address it and emit the
  estimate in the \`Effort:\` output field. Omit it or write \`N/A\` when a
  reliable estimate is not possible.`;

/**
 * Render the reviewer system prompt with the optional review-feature toggles
 * (PR-Agent `require_*` mirrors) applied. Deterministic: each toggle adds (or
 * omits) a fixed prompt section, so the prompt is reproducible per config.
 * With every toggle off (the default) the base prompt is emitted unchanged
 * aside from the empty placeholder substitutions.
 */
export function renderSystemPrompt(
  rawSystemPrompt: string,
  config: ReviewConfig,
): string {
  const opts = config.reviewOptions ?? {};
  const optionalDomains: string[] = [];
  if (opts.todoScan === true)
    optionalDomains.push(REVIEW_OPTIONAL_DOMAIN_TODO_SCAN);
  if (opts.canSplit === true)
    optionalDomains.push(REVIEW_OPTIONAL_DOMAIN_CAN_SPLIT);
  if (opts.effortEstimate === true)
    optionalDomains.push(REVIEW_OPTIONAL_DOMAIN_EFFORT);

  const effortField =
    opts.effortEstimate === true
      ? "- **Effort:** <optional estimated whole minutes to address this finding, e.g. 5; omit or write N/A when not estimable>"
      : "";

  return rawSystemPrompt
    .replace("{{REVIEW_OPTIONAL_DOMAINS}}", optionalDomains.join("\n\n"))
    .replace("{{EFFORT_FIELD}}", effortField);
}

/**
 * Render the task template with placeholders replaced.
 */
export function renderTaskTemplate(
  promptsDir: string,
  task: string,
  files: string[],
  diff: string,
  testPlan?: string,
  extraInstructions?: string,
): string {
  const templatePath = path.join(promptsDir, "task-template.md");
  let template: string;
  try {
    template = fs.readFileSync(templatePath, "utf8");
  } catch {
    throw new Error(`Reviewer: cannot read task template at ${templatePath}`);
  }

  const trimmedExtraInstructions = extraInstructions?.trim();

  const values: Record<string, string> = {
    TASK: task || "(no task description available)",
    FILES:
      files.length > 0
        ? files.map((file) => `- \`${file}\``).join("\n")
        : "(no changed files)",
    DIFF: diff || "(no diff available)",
    TEST_PLAN: testPlan ?? "(no test execution plan available)",
    EXTRA_INSTRUCTIONS: trimmedExtraInstructions
      ? `\n## Extra Instructions\n\n${trimmedExtraInstructions}\n`
      : "",
  };
  // Substitute only the original template. A callback preserves replacement
  // metacharacters and never recursively interprets inserted repository text.
  return template.replace(
    /\{\{(TASK|FILES|DIFF|TEST_PLAN|EXTRA_INSTRUCTIONS)\}\}/g,
    (_placeholder, field: string) => values[field],
  );
}

export function createReviewerExecution(
  deps: ReviewerExecutionDependencies,
): ReviewerExecution {
  return {
    async runAttempt(
      input: ReviewerAttemptInput,
      ctx?: ExtensionContext,
    ): Promise<ReviewerResult> {
      const deadline =
        input.deadline ??
        createReviewDeadline(input.config.timeoutMs, deps.now);
      const promptsDir = deps.getPromptsDir();
      const rawSystemPrompt = (deps.readSystemPrompt ?? readSystemPrompt)(
        promptsDir,
      );
      const systemPrompt = (deps.renderSystemPrompt ?? renderSystemPrompt)(
        rawSystemPrompt,
        input.config,
      );
      // Resolve the diff and its coverage signal. When a diff is supplied
      // (dispatcher path) honour its coverage too; otherwise gather the diff
      // and derive coverage here (reviewer-direct path). The coverage is
      // stamped onto the parsed report so the PR-gate verdict can tell a
      // truncated (PARTIAL) review from a fully-reviewed one.
      let diff: string;
      let coverage: DiffCoverage | undefined;
      if (input.diff !== undefined) {
        diff = input.diff;
        coverage = input.diffCoverage;
      } else {
        const gathered = await (deps.gatherDiff ?? gatherDiff)(
          input.files,
          input.cwd,
          input.config.maxDiffLines,
          // Forward PR/initial scopes; undefined only for post-turn working-tree review.
          input.baseRef,
          input.filterOptions,
          input.config.useStructuredHunks === true,
        );
        diff = gathered.text;
        coverage = {
          truncated: gathered.truncated,
          omittedLines: gathered.omittedLines,
          maxLines: input.config.maxDiffLines,
        };
      }
      const taskPrompt = (deps.renderTaskTemplate ?? renderTaskTemplate)(
        promptsDir,
        input.task,
        input.files,
        diff,
        input.testPlan,
        input.config.extraInstructions,
      );
      // Prompt-budget guard (fail-closed): an over-budget prompt must never
      // reach the child. Auto-trimming evidence could mint a PASS on unseen
      // diff material, so return a marker result for the dispatcher to turn
      // into an actionable scope-reduction message instead of spawning.
      const budget = checkReviewerPromptBudget(taskPrompt, input.config);
      if (!budget.ok) {
        return {
          report: null,
          rawOutput: `prompt-budget exceeded (${budget.actualChars}/${budget.maxChars} chars). Reduce review scope: narrow baseRef, split the PR, or exclude unrelated/generated files.`,
          exitCode: 0,
          timedOut: false,
          stderr: "",
          command: "(not spawned)",
          promptBudgetExceeded: true,
        };
      }
      if (deadline.remainingMs() <= 0) return reviewDeadlineExceeded(deadline);
      if (
        (input.requiredValidationRequests?.length &&
          !input.requiredValidation) ||
        ((input.requiredValidation?.calls.length ||
          input.requiredVitestCalls?.length) &&
          !deps.bindHostSpawner)
      ) {
        return {
          report: null,
          rawOutput: "",
          stderr:
            "Required selected-config Vitest validation needs the guarded host spawner (NOT_RUN).",
          exitCode: 1,
          timedOut: false,
          command: "(not spawned)",
        };
      }
      if (deps.bindHostSpawner && !ctx) {
        return {
          report: null,
          rawOutput: "",
          stderr: "Closed SDK reviewer requires the actual caller context.",
          exitCode: 1,
          timedOut: false,
          command: "(not spawned)",
        };
      }
      const spawn =
        ctx && deps.bindHostSpawner
          ? deps.bindHostSpawner(ctx, input)
          : (deps.spawnReviewer ?? spawnReviewer);
      // Stamp the diff-coverage signal onto the parsed report (metadata; not
      // authored by the reviewer child).
      const stampCoverage = (result: ReviewerResult): ReviewerResult =>
        result.report && coverage
          ? { ...result, report: { ...result.report, diffCoverage: coverage } }
          : result;
      const runModel = async (
        model: string | null,
      ): Promise<ReviewerResult> => {
        if (
          input.config.reviewerModelPolicy &&
          !isEligibleReviewerModel(model, input.config.reviewerModelPolicy)
        ) {
          return {
            report: null,
            rawOutput: "",
            stderr:
              "CANNOT_REVIEW: reviewer model is outside the independent candidate policy.",
            exitCode: 1,
            timedOut: false,
            command: "(not spawned)",
          };
        }
        const remaining = deadline.remainingMs();
        if (remaining <= 0) return reviewDeadlineExceeded(deadline);
        const result = await spawn(
          taskPrompt,
          systemPrompt,
          { ...input.config, model, timeoutMs: remaining },
          input.cwd,
          input.signal,
          deadline,
          undefined,
          deps.failureDirectory,
        );
        if (deadline.remainingMs() <= 0) {
          return reviewDeadlineExceeded(deadline, result);
        }
        return stampCoverage(result);
      };
      const primaryResult = await runModel(input.config.model);
      const retryable = (result: ReviewerResult) =>
        !input.signal?.aborted &&
        ((result.retryableProviderFailure?.version === 1 &&
          isRetryableProviderFailureKind(
            result.retryableProviderFailure.kind,
          ) &&
          result.report === null &&
          result.exitCode === 0 &&
          result.terminationConfirmed === true &&
          !result.outputOverflowed &&
          !result.timedOut) ||
          (!deps.bindHostSpawner && isEmptyModelFailure(result)));
      if (primaryResult.report || !retryable(primaryResult)) {
        return primaryResult;
      }
      // Retry only a supervised typed provider failure or the legacy empty
      // result. Every attempt rechecks model eligibility and shares one deadline.
      // Retain the primary diagnostic when every eligible candidate fails.
      for (const fallbackModel of input.config.fallbackModels ?? []) {
        const fallbackResult = await runModel(fallbackModel);
        if (fallbackResult.report || !retryable(fallbackResult)) {
          return fallbackResult;
        }
      }
      return primaryResult;
    },
  };
}

export function reviewDeadlineExceeded(
  deadline: ReviewDeadline,
  previous?: ReviewerResult,
): ReviewerResult {
  const diagnostic = reviewDeadlineDiagnostic(deadline);
  return {
    ...previous,
    report: null,
    rawOutput: previous?.rawOutput
      ? `${diagnostic}\n${previous.rawOutput}`
      : diagnostic,
    exitCode: 1,
    timedOut: true,
    stderr: previous?.stderr ? `${diagnostic}\n${previous.stderr}` : diagnostic,
    command: previous?.command ?? "(overall review deadline exhausted)",
  };
}

/**
 * Pi may print this no-session startup notice even when the model returns no
 * reviewer output. Treat it as transport noise, but only when every nonblank
 * line in a stream matches the known notice.
 */
function isStartupNoiseOnly(value: string): boolean {
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 0 &&
    lines.every((line) =>
      /^Configuration file not found at .+\.pi[/\\]settings\.json\. Using defaults\.$/.test(
        line,
      ),
    )
  );
}

/**
 * Detect a child result that looks like an empty-output model failure
 * (e.g. quota exhaustion or an empty model response) rather than a real
 * review failure or error. Startup-noise-only streams count as empty so the
 * fallback chain remains available when Pi's child startup emits its notice.
 */
function isEmptyModelFailure(result: ReviewerResult): boolean {
  const hasNoReviewerOutput = (value: string) =>
    value.trim() === "" || isStartupNoiseOnly(value);
  return (
    result.report === null &&
    hasNoReviewerOutput(result.rawOutput) &&
    hasNoReviewerOutput(result.stderr) &&
    result.exitCode === 0 &&
    !result.timedOut
  );
}

// ── Child Pi Spawn ───────────────────────────────────────────────────────────

/**
 * Determine the Pi invocation (handles Bun vs standalone).
 */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  return { command: "pi", args };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function formatCommandArg(arg: string): string {
  return /^[A-Za-z0-9_./:=,@+-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

export function buildSanitizedReviewerCommand(
  command: string,
  nonPromptArgs: string[],
  taskPrompt: string,
): string {
  const rendered = [command, ...nonPromptArgs].map(formatCommandArg).join(" ");
  return `${rendered} [taskPrompt omitted chars=${taskPrompt.length} sha256=${sha256Hex(taskPrompt)}]`;
}

export interface BoundedTextCapture {
  append(value: string): void;
  value(): string;
  overflowed(): boolean;
  totalChars(): number;
}

/** Retain only a bounded tail while tracking whether any content was dropped. */
export function createBoundedTextCapture(maxChars: number): BoundedTextCapture {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new Error("maxChars must be a positive safe integer");
  }
  let retained = "";
  let total = 0;
  let didOverflow = false;
  return {
    append(value): void {
      if (!value) return;
      total += value.length;
      if (value.length >= maxChars) {
        retained = value.slice(-maxChars);
        didOverflow =
          didOverflow || value.length > maxChars || total > maxChars;
        return;
      }
      const overflowBy = retained.length + value.length - maxChars;
      if (overflowBy > 0) {
        retained = retained.slice(overflowBy) + value;
        didOverflow = true;
      } else {
        retained += value;
      }
    },
    value: () => retained,
    overflowed: () => didOverflow,
    totalChars: () => total,
  };
}

export interface BoundedLineProcessor {
  append(chunk: string): void;
  flush(): void;
  overflowed(): boolean;
  bufferedChars(): number;
}

/** Parse newline-delimited output without retaining an unterminated line forever. */
export function createBoundedLineProcessor(
  maxLineChars: number,
  onLine: (line: string) => void,
): BoundedLineProcessor {
  if (!Number.isSafeInteger(maxLineChars) || maxLineChars < 1) {
    throw new Error("maxLineChars must be a positive safe integer");
  }
  let buffer = "";
  let currentLineOverflowed = false;
  let didOverflow = false;

  function finishLine(): void {
    if (!currentLineOverflowed) onLine(buffer);
    buffer = "";
    currentLineOverflowed = false;
  }

  return {
    append(chunk): void {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const end = newline === -1 ? chunk.length : newline;
        const fragment = chunk.slice(start, end);
        if (!currentLineOverflowed) {
          const remaining = maxLineChars - buffer.length;
          if (fragment.length > remaining) {
            buffer += fragment.slice(0, Math.max(0, remaining));
            currentLineOverflowed = true;
            didOverflow = true;
          } else {
            buffer += fragment;
          }
        }
        if (newline === -1) break;
        finishLine();
        start = newline + 1;
      }
    },
    flush: finishLine,
    overflowed: () => didOverflow,
    bufferedChars: () => buffer.length,
  };
}

const MAX_REVIEWER_JSON_LINE_CHARS = 1_048_576;
const MAX_REVIEWER_OUTPUT_CHARS = 262_144;
const MAX_REVIEWER_STDERR_CHARS = 65_536;

export interface ParsedReviewerStdoutLine {
  assistantText: string;
  usage?: string;
  stopReason?: string;
  assistantStarted?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatReviewerUsage(usage: Record<string, unknown>): string {
  const input = typeof usage.input === "number" ? usage.input : 0;
  const output = typeof usage.output === "number" ? usage.output : 0;
  const cost = isRecord(usage.cost) ? usage.cost.total : undefined;
  const total = typeof cost === "number" ? cost.toFixed(4) : 0;
  return `↑${input} ↓${output} $${total}`;
}

function collectAssistantText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part))
    .filter((part) => part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

export function parseReviewerStdoutLine(
  line: string,
): ParsedReviewerStdoutLine | null {
  if (!line.trim()) return null;
  try {
    const event: unknown = JSON.parse(line);
    if (!isRecord(event)) return null;
    const message = event.message;
    if (!isRecord(message) || message.role !== "assistant") return null;
    if (event.type === "message_start") {
      return { assistantText: "", assistantStarted: true };
    }
    if (event.type !== "message_end") return null;
    const parsed: ParsedReviewerStdoutLine = {
      assistantText: collectAssistantText(message.content),
      ...(typeof message.stopReason === "string"
        ? { stopReason: message.stopReason }
        : {}),
    };
    if (isRecord(message.usage)) {
      parsed.usage = formatReviewerUsage(message.usage);
    }
    return parsed;
  } catch {
    return null;
  }
}

export function buildReviewerPiArgs(
  config: ReviewConfig,
  promptFile: string,
): string[] {
  const piArgs = [
    "--mode",
    "json",
    "-p", // pipe mode (no interactive UI)
    "--no-session",
    "--tools",
    config.tools.join(","),
    "--append-system-prompt",
    promptFile,
  ];

  if (config.model) {
    piArgs.push("--model", config.model);
  }

  return piArgs;
}

/**
 * Spawn a headless child Pi process for the review.
 * Uses `--mode json --no-session` with read-only tools.
 */
export async function spawnReviewer(
  taskPrompt: string,
  systemPrompt: string,
  config: ReviewConfig,
  cwd: string,
  signal?: AbortSignal,
  deadline: ReviewDeadline = createReviewDeadline(config.timeoutMs),
  spawnProcess: typeof spawn = spawn,
  failureDirectory?: string,
  launch?: ReviewerProcessLaunch,
): Promise<ReviewerResult> {
  const preflightFailure = (): ReviewerResult | undefined => {
    if (signal?.aborted) {
      const diagnostic = "Reviewer request cancelled before process launch.";
      return {
        report: null,
        rawOutput: diagnostic,
        exitCode: 1,
        timedOut: false,
        stderr: diagnostic,
        command: "(reviewer not started)",
      };
    }
    if (deadline.remainingMs() <= 0) return reviewDeadlineExceeded(deadline);
    return undefined;
  };
  const initialFailure = preflightFailure();
  if (initialFailure) return initialFailure;
  let temporary = os.tmpdir();
  if (launch?.ownedTemporaryRoot !== undefined) {
    try {
      const owned = launch.ownedTemporaryRoot;
      const stat = await fs.promises.lstat(owned);
      if (
        !launch.assistantOutputOnly ||
        !path.isAbsolute(owned) ||
        path.normalize(owned) !== owned ||
        (await fs.promises.realpath(owned)) !== owned ||
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o7777) !== 0o700
      )
        throw new Error();
      temporary = owned;
    } catch {
      return {
        report: null,
        rawOutput: "",
        stderr: "Owned reviewer temporary root refused.",
        exitCode: 1,
        timedOut: false,
        command: "(not spawned)",
      };
    }
  }
  const tmpDir = await fs.promises.mkdtemp(
    path.join(temporary, "pi-reviewer-"),
  );
  let retainPromptRoot = false;

  try {
    // Write system prompt to temp file for --append-system-prompt
    const promptFile = path.join(tmpDir, "reviewer-prompt.md");
    await fs.promises.writeFile(promptFile, systemPrompt, {
      encoding: "utf8",
      mode: 0o600,
    });

    // Legacy callers retain their CLI entry. The closed SDK entry uses a fixed
    // invocation and sends its task/provider material only through private IPC.
    const piArgs = launch ? [] : buildReviewerPiArgs(config, promptFile);

    // NOTE: pi CLI does not support --max-tokens; maxTokens is config-only
    // and can be used by consumers for logging or provider-specific limits.

    const invocationForCommand = launch
      ? { command: launch.command, args: [...launch.args] }
      : getPiInvocation(piArgs);
    const commandStr = buildSanitizedReviewerCommand(
      invocationForCommand.command,
      invocationForCommand.args,
      taskPrompt,
    );

    // The task is passed as the final argument (positional), but is omitted from
    // ReviewerResult.command to avoid persisting task/diff text in appendEntry.
    piArgs.push(taskPrompt);

    const invocation = launch ? invocationForCommand : getPiInvocation(piArgs);

    const preparationFailure = preflightFailure();
    if (preparationFailure) return preparationFailure;
    return await new Promise<ReviewerResult>((resolve) => {
      const output = createBoundedTextCapture(MAX_REVIEWER_OUTPUT_CHARS);
      const stderr = createBoundedTextCapture(MAX_REVIEWER_STDERR_CHARS);
      const overflowSources = new Set<string>();
      let usage = "";
      let terminalAnswer: string | undefined;
      let terminalCount = 0;
      let assistantInProgress = false;
      let assistantFailed = false;
      let timedOut = false;
      let exited = false;
      let terminationRequested = false;
      let settled = false;
      let processError = false;
      let actualClose!: () => void;
      const eventualClose = new Promise<void>((done) => {
        actualClose = done;
      });
      let timeoutId: ReturnType<typeof setTimeout>;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let exitWaitTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const proc = spawnProcess(invocation.command, invocation.args, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        // Kill switch for Compact+ auto-compaction in the ephemeral reviewer
        // child; extensions (safe runners) stay enabled. See buildReviewerChildEnv.
        env: launch ? { ...launch.environment } : buildReviewerChildEnv(),
      });

      const cleanupControlState = () => {
        clearTimeout(timeoutId);
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        if (exitWaitTimer) {
          clearTimeout(exitWaitTimer);
          exitWaitTimer = undefined;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };

      const requestTermination = (
        source: "timeout" | "abort" | "process" | "overflow",
      ) => {
        if (source === "timeout") timedOut = true;
        if (source === "process") processError = true;
        clearTimeout(timeoutId);
        if (terminationRequested || exited || settled) return;
        terminationRequested = true;
        try {
          proc.kill("SIGTERM");
        } catch {
          // A failed signal is not termination evidence.
        }
        if (exited || settled) return;
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (exited || settled) return;
          try {
            proc.kill("SIGKILL");
          } catch {
            // Retain the owned root until closure can be confirmed.
          }
          if (exited || settled) return;
          exitWaitTimer = setTimeout(() => {
            if (exited || settled) return;
            settled = true;
            retainPromptRoot = true;
            cleanupControlState();
            resolve({
              report: null,
              rawOutput: output.value(),
              stderr:
                "Reviewer termination unconfirmed; owned prompt root retained.",
              exitCode: 1,
              timedOut,
              command: commandStr,
              sidecarPath: tmpDir,
              terminationConfirmed: false,
              [PENDING_REVIEW_CLEANUP]: eventualClose.then(async () => {
                await fs.promises.rm(tmpDir, { recursive: true, force: true });
              }),
              ...(proc.pid ? { pid: proc.pid } : {}),
            });
          }, 5000);
        }, 5000);
      };
      proc.on("error", () => requestTermination("process"));

      timeoutId = setTimeout(
        () => requestTermination("timeout"),
        deadline.remainingMs(),
      );

      const stdoutLines = createBoundedLineProcessor(
        MAX_REVIEWER_JSON_LINE_CHARS,
        (line) => {
          const parsed = parseReviewerStdoutLine(line);
          if (!parsed) return;
          if (parsed.assistantStarted) {
            assistantInProgress = true;
            terminalAnswer = undefined;
            return;
          }
          assistantInProgress = false;
          const reason = parsed.stopReason;
          if (reason && reason !== "stop" && reason !== "toolUse") {
            assistantFailed = true;
          }
          if (launch?.assistantOutputOnly) {
            if (reason === "stop") terminalCount++;
            if (reason !== "stop" && reason !== "toolUse")
              assistantFailed = true;
            terminalAnswer =
              reason === "stop" ? parsed.assistantText : undefined;
          }
          output.append(parsed.assistantText);
          if (output.overflowed()) overflowSources.add("assistant output");
          if (parsed.usage) usage = parsed.usage;
        },
      );

      proc.stdout.on("data", (data: Buffer) => {
        stdoutLines.append(data.toString());
        if (stdoutLines.overflowed()) overflowSources.add("stdout JSON line");
        if (overflowSources.size) requestTermination("overflow");
      });

      proc.stderr.on("data", (data: Buffer) => {
        stderr.append(data.toString());
        if (stderr.overflowed()) {
          overflowSources.add("stderr");
          requestTermination("overflow");
        }
      });

      proc.on("close", async (code, closedSignal) => {
        exited = true;
        actualClose();
        cleanupControlState();
        if (settled) return;
        settled = true;
        stdoutLines.flush();

        const outputValue = output.value();
        const incompleteAssistant =
          assistantFailed ||
          assistantInProgress ||
          (launch?.assistantOutputOnly && !terminalAnswer?.trim());
        const stderrValue = stderr.value();
        let outputOverflowed = overflowSources.size > 0;

        // Preserve legacy diagnostics, but never treat SDK stderr as a report.
        const capturedOutput =
          launch?.assistantOutputOnly && !incompleteAssistant
            ? (terminalAnswer ?? "")
            : outputValue || (launch?.assistantOutputOnly ? "" : stderrValue);
        const terminalAssessment = launch?.assistantOutputOnly
          ? captureTerminalAssessment(
              terminalAnswer,
              {
                role: "assistant",
                stopReason: incompleteAssistant ? undefined : "stop",
                terminalCount,
                exitCode: code,
                exitSignal: closedSignal ?? null,
                terminationConfirmed: true,
                timedOut: timedOut || deadline.remainingMs() <= 0,
                aborted: Boolean(signal?.aborted),
                outputOverflowed,
                processError,
                remainingMs: deadline.remainingMs(),
              },
              () => {
                outputOverflowed = true;
                overflowSources.add("terminal UTF-8 bytes");
              },
            )
          : undefined;
        const overflowNote = outputOverflowed
          ? `[reviewer output exceeded memory limits: ${[...overflowSources].join(", ")}].`
          : "";
        const rawOutput = [
          overflowNote,
          incompleteAssistant
            ? "Reviewer assistant did not complete successfully."
            : "",
          terminalAssessment?.text ?? capturedOutput,
        ]
          .filter(Boolean)
          .join("\n");
        // Any overflow fails closed: a partial report cannot stamp a PASS token.
        if (deadline.remainingMs() <= 0) timedOut = true;
        const report =
          outputOverflowed ||
          incompleteAssistant ||
          timedOut ||
          signal?.aborted ||
          processError ||
          code !== 0 ||
          closedSignal
            ? null
            : launch?.assistantOutputOnly
              ? (terminalAssessment?.report ?? null)
              : parseReviewReport(rawOutput);
        let sidecarPath: string | undefined;
        if (!report) {
          try {
            sidecarPath = await writeReviewerFailureOutput(
              {
                rawOutput,
                stderr: stderrValue,
                exitCode: code ?? 1,
                timedOut,
                usage: usage || undefined,
                command: commandStr,
              },
              systemPrompt,
              failureDirectory,
            );
          } catch (error) {
            // Preserve a partial owned directory for recovery, never PASS.
            if (error instanceof ReviewerFailureOutputError) {
              sidecarPath = error.retainedDirectory;
            }
          }
        }

        resolve({
          report,
          [TERMINAL_ASSESSMENT]: terminalAssessment,
          rawOutput,
          exitCode: code ?? 1,
          timedOut,
          terminationConfirmed: true,
          ...(proc.pid ? { pid: proc.pid } : {}),
          usage: usage || undefined,
          stderr: stderrValue,
          command: commandStr,
          sidecarPath,
          outputOverflowed,
        });
      });

      // Handle abort signal
      if (signal) {
        onAbort = () => requestTermination("abort");
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    // Clean up temp dir
    try {
      if (!retainPromptRoot) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Check whether the report contains findings at or above the threshold.
 * @deprecated Re-exported from ../shared/review-severity.js for backwards
 * compatibility. New callers should import from there directly.
 */
export { hasFindingsAboveThreshold };
