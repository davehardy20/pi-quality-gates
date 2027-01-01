import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createReviewDeadline,
	type ReviewDeadline,
} from "../shared/review-deadline.js";
import { parseReviewReport } from "../shared/review-report.js";
import { initialCommitReviewSha } from "../shared/review-scope.js";
import { hasCriticalSecurityFinding } from "../shared/review-severity.js";
import {
	isEligibleReviewerModel,
	type ReviewerModelPolicy,
} from "../shared/reviewer-model-policy.js";
import {
	type ConfirmedOrchestratorRegistration,
	closeOrchestratorRegistration,
	createOrchestratorValidation,
	type OrchestratorValidationAttempt,
} from "./orchestrator-validation.js";
import type { PassTokenStore } from "./pass-token-store.js";
import { getPassBlockingTestExecutionReason } from "./pr-review-dispatch.js";
import type { ValidationManifest } from "./required-validation.js";
import { type OwnerReviewBrief, renderReviewBrief } from "./review-brief.js";
import type { ReviewerExecution, ReviewerResult } from "./reviewer.js";
import {
	checkReviewerPromptBudget,
	createBoundedTextCapture,
	reviewDeadlineExceeded,
} from "./reviewer.js";
import { VALIDATION_EVIDENCE } from "./validation-runtime.js";

interface TextContentLike {
	type?: string;
	text?: string;
}

interface ToolResultEventLike {
	toolName: string;
	input?: Record<string, unknown>;
	content?: TextContentLike[];
	isError?: boolean;
}

interface PendingReview {
	resolve: (result: ReviewerResult) => void;
	timer: ReturnType<typeof setTimeout>;
	command: string;
	/** HEAD sha for correlation; dispatch alone authorizes PASS. */
	headSha: string;
	/** Whether this pending entry has already been resolved. */
	resolved: boolean;
	cleanup: () => boolean;
}

interface KnownReview {
	cwd?: string;
	validation?: ReturnType<typeof createOrchestratorValidation>;
	modelPolicy?: ReviewerModelPolicy;
	modelVerified?: boolean;
	headSha: string;
	requiredTestCommandCount?: number;
	deadline: ReviewDeadline;
	expired: boolean;
	signal?: AbortSignal;
}

export interface OrchestratorReviewerExecutionBridge {
	reviewerExecution: ReviewerExecution;
	handleToolResult(event: ToolResultEventLike): boolean;
	pendingCount(): number;
	/**
	 * Observable status for /pr-review status: pending request ids+heads and
	 * the last parse diagnostic (null when nothing observed yet).
	 */
	getStatus(): OrchestratorReviewerStatus;
	/** Cancel pending work, clear timers/correlation state, and release closures. */
	dispose(reason?: string): void;
}

export interface OrchestratorReviewerStatus {
	pending: ReadonlyArray<{ requestId: string; headSha: string }>;
	lastDiagnostic: OrchestratorReviewerDiagnostic | null;
}

export interface OrchestratorReviewerDiagnostic {
	/** Epoch ms when the diagnostic was recorded. */
	at: number;
	/** The request id this diagnostic is associated with, if known. */
	requestId: string | null;
	/** The HEAD sha this diagnostic is associated with, if known. */
	headSha: string | null;
	/** Last parse/lifecycle outcome. */
	kind:
		| "parsed-pass"
		| "parsed-nonpass"
		| "parse-failed"
		| "error"
		| "timeout"
		| "cancelled";
	/** Human-readable detail. */
	detail: string;
}

export interface OrchestratorReviewDeadlineAdapter {
	readonly protocol: "review-deadline-v1";
	readonly validationProtocol?: "required-validation-v1";
	/** Trusted runtime binds selection and every retry to the candidate policy. */
	readonly modelSelectionProtocol?: "reviewer-model-selection-v1";
	/** Trusted runtime must register request ownership before any dispatch.
	 * Every spawn/fallback/retry must call beforeAttempt and use its remaining
	 * budget and signal. Unregistered requests must refuse, never run unbounded.
	 * cancel must synchronously revoke retries and terminate the owned child;
	 * dispose releases registration only after cancellation/completion. */
	register(request: {
		requestId: string;
		headSha: string;
		cwd?: string;
		sourceCwd?: string;
		deadline: ReviewDeadline;
		signal: AbortSignal;
		modelPolicy?: ReviewerModelPolicy;
		beforeAttempt: (actualModel?: string) => number;
		requiredValidation?: ValidationManifest;
		beginValidationAttempt?: () => OrchestratorValidationAttempt;
	}): {
		cancel: () => void;
		dispose: () => void;
	} & Partial<ConfirmedOrchestratorRegistration>;
}

export interface OrchestratorReviewerExecutionOptions {
	/** Compatibility only; the bridge never stamps. Dispatch owns authorization. */
	tokens?: PassTokenStore;
	/** Owner-injected runtime capability, never repository/user JSON. Missing or
	 * incompatible support refuses before request allocation/dispatch. */
	deadlineAdapter?: OrchestratorReviewDeadlineAdapter;
	/**
	 * Resolve the HEAD sha captured when runAttempt does not receive one.
	 * This resolver is never used to stamp an uncorrelated result.
	 */
	resolveHeadSha?: (cwd?: string) => string;
}

function createRequestId(): string {
	return `pr-review-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const MAX_ORCHESTRATOR_RESULT_CHARS = 262_144;
const MAX_PARENT_TASK_CHARS = 2_000;
const MAX_PARENT_TEST_PLAN_CHARS = 4_000;
const MAX_PARENT_FILES = 32;
const MAX_PARENT_FILE_CHARS = 256;

function toolContentToText(content: TextContentLike[] | undefined): {
	text: string;
	overflowed: boolean;
} {
	const capture = createBoundedTextCapture(MAX_ORCHESTRATOR_RESULT_CHARS);
	for (const part of content ?? []) {
		if (part?.type === "text") capture.append(part.text ?? "");
	}
	return { text: capture.value().trim(), overflowed: capture.overflowed() };
}

function inputContainsRequestId(
	input: Record<string, unknown> | undefined,
	requestId: string,
): boolean {
	if (!input) return false;
	const task = input.task;
	return typeof task === "string" && task.includes(requestId);
}

/**
 * Extract a `PR_REVIEW_REQUEST_ID: <id>` token from reviewer output/content.
 * The parent instruction embeds this token so a child that echoes it back
 * can be correlated even when the orchestrate `input` does not contain it.
 */
function extractRequestIdFromText(text: string): string | null {
	const match = text.match(/PR_REVIEW_REQUEST_ID:\s*(pr-review-[^\s`]+)/);
	return match?.[1] ?? null;
}

function unavailableResult(reason: string): ReviewerResult {
	return {
		report: null,
		rawOutput: reason,
		exitCode: 1,
		timedOut: false,
		stderr: reason,
		command: "orchestrate agentType=verifier profile=pr-review",
	};
}

function truncateMetadata(value: string | undefined, maxChars: number): string {
	const text = (value ?? "").trim();
	if (!text) return "(not provided)";
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} chars]`;
}

function renderParentInstruction(input: {
	requestId: string;
	cwd?: string;
	task: string;
	reviewBrief?: OwnerReviewBrief;
	files: string[];
	diff: string | undefined;
	testPlan: string | undefined;
	baseRef: string | undefined;
	headSha: string | undefined;
	respectGitignore: boolean;
	skipFile: string | null;
}): string {
	const initialSha = initialCommitReviewSha(input.baseRef);
	const visibleFiles = input.files.slice(0, MAX_PARENT_FILES);
	const omittedFiles = Math.max(0, input.files.length - visibleFiles.length);
	const fileLines = visibleFiles.map(
		(file) => `- ${truncateMetadata(file, MAX_PARENT_FILE_CHARS)}`,
	);
	if (omittedFiles > 0)
		fileLines.push(`- … ${omittedFiles} more file(s) omitted`);
	return [
		`Run the PR review via the orchestrator verifier bridge now. Request id: ${input.requestId}.`,
		"",
		"Call the `orchestrate` tool with agentType `verifier` and profile `pr-review` and the bounded task below.",
		...(input.cwd
			? [
					`Set the orchestrate cwd argument to exactly ${JSON.stringify(input.cwd)}. This captured checkout is the review/validation target; do not substitute the parent session folder.`,
				]
			: []),
		"Do not review in the parent conversation. Do not use host mutation or publishing tools.",
		"The full diff is deliberately absent from this follow-up. The verifier child must inspect the repository directly.",
		"Return the verifier result normally so the PR gate can parse its `## Review Report` block.",
		"",
		`PR_REVIEW_REQUEST_ID: ${input.requestId}`,
		`HEAD: ${truncateMetadata(input.headSha, 80)}`,
		initialSha
			? `Review scope: full initial commit ${initialSha} (no parent commit).`
			: `Base ref: ${truncateMetadata(input.baseRef, 256)}`,
		`Changed file count: ${input.files.length}`,
		`Parent diff omitted: ${input.diff?.length ?? 0} chars`,
		"",
		"Review scope/task (bounded metadata):",
		input.reviewBrief
			? renderReviewBrief(input.reviewBrief)
			: truncateMetadata(input.task, MAX_PARENT_TASK_CHARS),
		"",
		"Changed files (bounded summary):",
		...(fileLines.length > 0 ? fileLines : ["(no changed files)"]),
		"",
		"Test execution plan (complete required instructions):",
		// runAttempt refuses plans that exceed the relay budget. Required
		// validation instructions must never be truncated like display metadata.
		input.testPlan || "(not provided)",
		"",
		"Reviewer instructions:",
		initialSha
			? `- Verify HEAD is ${initialSha}. There is no base commit; do not compare HEAD with itself. Derive initial paths with git --no-replace-objects diff-tree --root --no-commit-id -r --name-only -z ${initialSha}, then apply the same filters before reading any file content. Inspect only those filtered paths: git --literal-pathspecs --no-replace-objects diff-tree --root --no-commit-id -r -p --no-ext-diff --no-textconv ${initialSha} -- <filtered paths>. Pass paths as separate argv entries, not shell strings. Never run the content command with an empty path list.`
			: "- Inspect the current repository and compare the stated base ref with HEAD directly.",
		"- Treat the supplied changed-file list as the authoritative filtered review scope for every path shown; never inspect or report findings for excluded paths.",
		...(omittedFiles > 0
			? [
					initialSha
						? `- The parent omitted some filtered paths for bounded metadata. Derive the initial paths with git --no-replace-objects diff-tree --root --no-commit-id -r --name-only -z ${initialSha}; then apply the same filters before inspecting content.`
						: "- The parent omitted some filtered paths for bounded metadata. Derive only those remaining paths from base..HEAD, then apply the same filters before inspecting content.",
				]
			: []),
		...(input.respectGitignore
			? [
					"- Apply repository `.gitignore` rules to any changed paths derived by the verifier child before inspecting file content.",
				]
			: []),
		...(input.skipFile
			? [
					`- Read and apply \`${truncateMetadata(input.skipFile, 256)}\` using gitignore semantics to any changed paths derived by the verifier child before inspecting file content.`,
				]
			: []),
		"- git_inspect_safe is optional: use it first when available; otherwise you MUST use built-in read-only Git commands against the repository.",
		"- Use the required safe validation runners in the Test Execution Plan, including run_ruff for Python lint. When a needed runner is unavailable, do NOT run package scripts from the reviewed checkout on the host; record that validation as NOT_RUN under Test execution. Overall Test execution cannot be PASS unless every required call completed with PASS.",
		"- Read the complete changed human-authored code in filtered scope and relevant surrounding callers/consumers. Trace configuration, state, effects, errors, cancellation and lifecycle; allocate extra depth by risk.",
		"- Discover candidates then challenge trigger, reachability, impact, introduction/worsening, existing guards and counterevidence. Verify with a safe reproduction or bounded source proof. Deduplicate root causes; keep style and unrelated pre-existing issues advisory unless an explicit requirement or material worsening applies.",
		"- Severity measures impact, separate from evidence confidence. Every WARNING/CRITICAL remains blocking regardless of model verification or origin claims. Your report is an assessment; the parent alone computes native validation, scope and local token eligibility, never GitHub readiness.",
		"- Never use host mutation or publishing commands.",
		"- Fail closed if HEAD/base still cannot be verified after the Git fallback. Missing or incomplete required validation also blocks PASS.",
		"",
		"Execution Policy Trace:",
		"- For execution-policy changes, trace declaration -> compiler/normalization -> dispatch/preflight -> spawn/runtime. Verify effective runtime behavior, including every retry, fallback, and alternative representation; configuration or prompt text alone is not enforcement evidence.",
		"- Find the enforcement sink for sandbox, provider, host fallback, and validation requirements. Contradictory hard requirements must fail closed; distinguish redundant defaults from actual incompatibilities.",
		"- Require regression coverage at the enforcement sink or its closest injectable boundary, proving both rejection and legitimate execution. If the runtime boundary cannot be verified, report the limitation rather than claiming policy enforcement.",
	].join("\n");
}

export function createOrchestratorReviewerExecution(
	pi: Pick<ExtensionAPI, "sendUserMessage" | "getActiveTools">,
	options: OrchestratorReviewerExecutionOptions = {},
): OrchestratorReviewerExecutionBridge {
	const pending = new Map<string, PendingReview>();
	// Retain exact request→HEAD evidence after timeout, never late PASS authority.
	// Bound the map to avoid unbounded session growth.
	const knownRequestHeads = new Map<string, KnownReview>();
	const resolveHeadSha = options.resolveHeadSha ?? (() => "");
	let lastDiagnostic: OrchestratorReviewerDiagnostic | null = null;
	let disposed = false;

	function recordDiagnostic(
		d: Omit<OrchestratorReviewerDiagnostic, "at">,
	): void {
		lastDiagnostic = { ...d, at: Date.now() };
	}

	function refuse(
		reason: string,
		headSha = "",
		requestId: string | null = null,
	): ReviewerResult {
		recordDiagnostic({
			requestId,
			headSha: headSha || null,
			kind: "error",
			detail: reason,
		});
		return unavailableResult(reason);
	}

	return {
		pendingCount: () => pending.size,
		getStatus: () => ({
			pending: [...pending.entries()].map(([requestId, review]) => ({
				requestId,
				headSha: review.headSha,
			})),
			lastDiagnostic,
		}),
		dispose(
			reason = "PR review cancelled because the Pi session shut down.",
		): void {
			if (disposed) return;
			disposed = true;
			for (const [requestId, review] of pending) {
				clearTimeout(review.timer);
				review.cleanup();
				review.resolved = true;
				review.resolve(unavailableResult(`${reason} Request ${requestId}.`));
			}
			pending.clear();
			knownRequestHeads.clear();
			recordDiagnostic({
				requestId: null,
				headSha: null,
				kind: "cancelled",
				detail: reason,
			});
		},
		handleToolResult(event): boolean {
			if (
				event.toolName !== "orchestrate" ||
				event.input?.agentType !== "verifier" ||
				event.input?.profile !== "pr-review"
			) {
				return false;
			}
			if (disposed) return false;

			const captured = toolContentToText(event.content);
			const rawOutput = captured.overflowed
				? `[orchestrate reviewer output exceeded ${MAX_ORCHESTRATOR_RESULT_CHARS} characters; review failed closed]\n${captured.text}`
				: captured.text;
			let matchedRequestId: string | null = null;
			for (const requestId of knownRequestHeads.keys()) {
				if (inputContainsRequestId(event.input, requestId)) {
					matchedRequestId = requestId;
					break;
				}
			}
			if (!matchedRequestId) {
				const fromText = extractRequestIdFromText(rawOutput);
				if (fromText && knownRequestHeads.has(fromText)) {
					matchedRequestId = fromText;
				}
			}
			const hasExplicitCorrelation = matchedRequestId !== null;
			const report = captured.overflowed ? null : parseReviewReport(rawOutput);
			const resultReport =
				event.isError && !hasExplicitCorrelation ? null : report;
			if (
				!matchedRequestId &&
				pending.size === 1 &&
				(event.isError || captured.overflowed || report?.status !== "PASS")
			) {
				matchedRequestId = pending.keys().next().value ?? null;
			}
			const known = matchedRequestId
				? knownRequestHeads.get(matchedRequestId)
				: undefined;
			const targetMismatch = Boolean(
				known?.cwd && event.input?.cwd !== known.cwd,
			);
			const correlatedHeadSha = known?.headSha ?? "";
			const expired = Boolean(
				known &&
					(known.expired ||
						known.deadline.remainingMs() <= 0 ||
						known.signal?.aborted),
			);
			const diagnosticHeadSha = correlatedHeadSha || resolveHeadSha();
			if (captured.overflowed) {
				recordDiagnostic({
					requestId: matchedRequestId,
					headSha: diagnosticHeadSha || null,
					kind: "error",
					detail: `orchestrate pr-reviewer output exceeded ${MAX_ORCHESTRATOR_RESULT_CHARS} characters; PASS refused`,
				});
			} else if (report && (!event.isError || hasExplicitCorrelation)) {
				if (report.status === "PASS") {
					const criticalBlocker = hasCriticalSecurityFinding(report)
						? "report contains CRITICAL security finding(s)"
						: null;
					const testBlocker = getPassBlockingTestExecutionReason(
						report,
						known?.requiredTestCommandCount,
					);
					const blocker = expired
						? "review deadline expired or review was cancelled"
						: (criticalBlocker ?? testBlocker);
					const detail = blocker
						? `Parsed PASS for HEAD ${diagnosticHeadSha || "(unknown)"} but token NOT stamped: ${blocker}.`
						: !matchedRequestId
							? `Parsed PASS for HEAD ${diagnosticHeadSha || "(unknown)"} but token NOT stamped: result was not correlated to a known PR review request.`
							: `Parsed PASS for HEAD ${diagnosticHeadSha || "(unknown)"} but token NOT stamped: final authorization belongs to dispatch.`;
					recordDiagnostic({
						requestId: matchedRequestId,
						headSha: diagnosticHeadSha || null,
						kind: "parsed-pass",
						detail,
					});
				} else {
					recordDiagnostic({
						requestId: matchedRequestId,
						headSha: diagnosticHeadSha || null,
						kind: "parsed-nonpass",
						detail: `Parsed ${report.status} (${report.confidence} confidence) for HEAD ${diagnosticHeadSha || "(unknown)"}; no token stamped.`,
					});
				}
			} else if (event.isError) {
				recordDiagnostic({
					requestId: matchedRequestId,
					headSha: diagnosticHeadSha || null,
					kind: "error",
					detail:
						rawOutput || "orchestrate pr-reviewer returned an error result",
				});
			} else if (rawOutput) {
				recordDiagnostic({
					requestId: matchedRequestId,
					headSha: diagnosticHeadSha || null,
					kind: "parse-failed",
					detail:
						`Could not parse a '## Review Report' block from orchestrate pr-reviewer output for HEAD ${diagnosticHeadSha || "(unknown)"}. ` +
						`Preview: ${rawOutput.slice(0, 200)}${rawOutput.length > 200 ? "…" : ""}`,
				});
			}

			if (!matchedRequestId) return false;
			knownRequestHeads.delete(matchedRequestId);

			const review = pending.get(matchedRequestId);
			if (!review) return false;

			if (!review.resolved) {
				clearTimeout(review.timer);
				review.resolved = true;
				pending.delete(matchedRequestId);
				if (!review.cleanup()) {
					review.resolve(
						refuse(
							"Trusted deadline adapter cleanup failed; PASS refused.",
							review.headSha,
							matchedRequestId,
						),
					);
					return true;
				}
				if (known?.modelPolicy && !known.modelVerified) {
					review.resolve(
						refuse(
							"Reviewer model selection was not verified by the trusted runtime; PASS refused.",
							review.headSha,
							matchedRequestId,
						),
					);
					return true;
				}
				if (targetMismatch) {
					review.resolve(
						refuse(
							"Reviewer result cwd did not match its captured checkout; PASS refused.",
							review.headSha,
							matchedRequestId,
						),
					);
					return true;
				}
				if (expired && known) {
					review.resolve({
						...reviewDeadlineExceeded(known.deadline),
						command: review.command,
					});
					return true;
				}
				const failed = Boolean(event.isError || captured.overflowed);
				const stderr = failed
					? rawOutput || "orchestrate pr-reviewer returned an error"
					: "";
				review.resolve({
					report: resultReport,
					rawOutput,
					exitCode: failed ? 1 : 0,
					timedOut: false,
					stderr,
					command: review.command,
				});
			}
			return true;
		},
		reviewerExecution: {
			inspectRepositoryDirectly: true,
			async runAttempt(input): Promise<ReviewerResult> {
				// The external verifier has no trusted selected-config receipt port.
				// Do not silently rely on prose or discard the parent's obligations.
				if (
					input.requiredVitestCalls?.length &&
					!input.requiredValidation?.calls.length
				)
					return unavailableResult(
						"Required selected-config Vitest validation is NOT_RUN: this bridge cannot verify config capability/completion. Use the host bridge.",
					);
				const deadline =
					input.deadline ?? createReviewDeadline(input.config.timeoutMs);
				if (deadline.remainingMs() <= 0)
					return reviewDeadlineExceeded(deadline);
				if (input.signal?.aborted)
					return unavailableResult("PR review cancelled before dispatch.");
				if (disposed) {
					return unavailableResult(
						"PR review gate: reviewer bridge is disposed after session shutdown.",
					);
				}
				const activeTools =
					typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
				if (!activeTools.includes("orchestrate")) {
					return unavailableResult(
						"PR review gate: orchestrate tool is unavailable; cannot route /pr-review through the orchestrator verifier bridge.",
					);
				}

				const testPlan = (input.testPlan ?? "").trim();
				if (testPlan.length > MAX_PARENT_TEST_PLAN_CHARS) {
					const reason =
						"PR review gate: required test execution plan exceeds orchestrator " +
						`relay budget (${testPlan.length} > ${MAX_PARENT_TEST_PLAN_CHARS} characters). ` +
						"No reviewer was started. Split the PR or use a bridge that relays " +
						"the complete plan; required checks must not be dropped.";
					recordDiagnostic({
						requestId: null,
						headSha: input.headSha || null,
						kind: "error",
						detail: reason,
					});
					return { ...unavailableResult(reason), testPlanBudgetExceeded: true };
				}

				const adapter = options.deadlineAdapter;
				const manifest = input.requiredValidation;
				if (
					(input.requiredValidationRequests?.length ||
						manifest?.calls.length) &&
					(!manifest ||
						adapter?.validationProtocol !== "required-validation-v1")
				)
					return refuse(
						"Required machine-owned validation is NOT_RUN: trusted required-validation-v1 adapter unavailable. Use the host bridge.",
						input.headSha,
					);
				if (adapter?.protocol !== "review-deadline-v1") {
					return refuse(
						"PR review refused: trusted execution deadline/cancellation adapter unavailable. Use the host bridge; no orchestrator reviewer was dispatched.",
						input.headSha,
					);
				}
				if (
					input.config.reviewerModelPolicy &&
					adapter.modelSelectionProtocol !== "reviewer-model-selection-v1"
				)
					return refuse(
						"PR review refused: trusted independent model selection adapter unavailable. Use the host bridge.",
						input.headSha,
					);
				if (deadline.remainingMs() <= 0)
					return reviewDeadlineExceeded(deadline);
				const requestId = createRequestId();
				const command = `orchestrate agentType=verifier profile=pr-review requestId=${requestId}${input.cwd ? ` cwd=${JSON.stringify(input.cwd)}` : ""}`;
				const headSha = input.headSha || resolveHeadSha(input.cwd) || "";
				const instruction = renderParentInstruction({
					requestId,
					cwd: input.cwd,
					task: input.task,
					reviewBrief: input.reviewBrief,
					files: input.files,
					diff: input.diff,
					testPlan,
					baseRef: input.baseRef,
					headSha,
					respectGitignore:
						input.filterOptions?.respectGitignore ??
						input.config.respectGitignore,
					skipFile: input.config.skipFile,
				});

				const promptBudget = checkReviewerPromptBudget(
					instruction,
					input.config,
				);
				if (!promptBudget.ok)
					return {
						...unavailableResult(
							"PR review relay exceeds the complete prompt budget. Nothing started.",
						),
						promptBudgetExceeded: true,
					};

				// Preserve exact request→HEAD correlation after timeout so a late
				// result never trusts the current HEAD.
				if (knownRequestHeads.size >= 100) {
					const oldestRequestId = knownRequestHeads.keys().next().value;
					if (oldestRequestId) knownRequestHeads.delete(oldestRequestId);
				}
				if (deadline.remainingMs() <= 0)
					return reviewDeadlineExceeded(deadline);
				const known: KnownReview = {
					cwd: input.cwd,
					validation: manifest?.calls.length
						? createOrchestratorValidation(manifest)
						: undefined,
					modelPolicy: input.config.reviewerModelPolicy,
					headSha,
					requiredTestCommandCount: input.requiredTestCommandCount,
					deadline,
					expired: false,
					signal: input.signal,
				};
				const controller = new AbortController();
				let registration:
					| ReturnType<OrchestratorReviewDeadlineAdapter["register"]>
					| undefined;
				try {
					registration = adapter.register({
						requestId,
						headSha,
						cwd: input.cwd,
						sourceCwd: input.sourceCwd,
						deadline,
						signal: controller.signal,
						modelPolicy: input.config.reviewerModelPolicy,
						requiredValidation: manifest,
						beginValidationAttempt: known.validation?.beginValidationAttempt,
						beforeAttempt: (actualModel) => {
							if (known.modelPolicy) {
								if (!isEligibleReviewerModel(actualModel, known.modelPolicy)) {
									known.expired = true;
									controller.abort();
									throw new Error(
										"Independent reviewer model selection refused.",
									);
								}
								known.modelVerified = true;
							}
							const remaining = deadline.remainingMs();
							if (remaining <= 0 || controller.signal.aborted)
								throw new Error(
									"Orchestrator review deadline exhausted/cancelled.",
								);
							known.validation?.beforeAttempt();
							return remaining;
						},
					});
					if (
						typeof registration.cancel !== "function" ||
						typeof registration.dispose !== "function" ||
						(known.validation &&
							(typeof registration.forceTerminate !== "function" ||
								typeof registration.waitForTermination !== "function"))
					)
						throw new Error("Unsupported adapter.");
					if (deadline.remainingMs() <= 0 || input.signal?.aborted) {
						controller.abort();
						const cleanup = known.validation
							? await closeOrchestratorRegistration(
									registration as ConfirmedOrchestratorRegistration,
								)
							: undefined;
						if (!known.validation) {
							try {
								registration.cancel();
							} finally {
								registration.dispose();
							}
						}
						return {
							...(deadline.remainingMs() <= 0
								? reviewDeadlineExceeded(deadline)
								: unavailableResult("PR review cancelled before dispatch.")),
							...cleanup,
						};
					}
				} catch {
					controller.abort();
					const cleanup =
						known.validation && registration
							? await closeOrchestratorRegistration(
									registration as ConfirmedOrchestratorRegistration,
								)
							: undefined;
					return {
						...refuse(
							"PR review refused: invalid trusted deadline adapter; no dispatch.",
							headSha,
							requestId,
						),
						...cleanup,
					};
				}
				known.signal = controller.signal;
				knownRequestHeads.set(requestId, known);

				return new Promise<ReviewerResult>((deliver) => {
					let settling = false;
					const resolve = (result: ReviewerResult) => {
						if (settling) return;
						settling = true;
						if (!known.validation) {
							deliver(result);
							return;
						}
						void closeOrchestratorRegistration(
							registration as ConfirmedOrchestratorRegistration,
						).then((cleanup) => {
							const evidence = known.validation?.evidence();
							deliver({
								...result,
								...evidence,
								...cleanup,
								report:
									cleanup.terminationConfirmed &&
									result.exitCode === 0 &&
									!result.timedOut &&
									evidence?.[VALIDATION_EVIDENCE]?.validation.status === "PASS"
										? result.report
										: null,
								...(!evidence
									? {
											stderr:
												"Required orchestrator validation proof is missing or incomplete (NOT_RUN).",
										}
									: {}),
							});
						});
					};
					const cleanup = () => {
						controller.abort();
						let ok = true;
						try {
							if (!known.validation) registration.cancel();
						} catch {
							ok = false;
						}
						try {
							if (!known.validation) registration.dispose();
						} catch {
							ok = false;
						}
						input.signal?.removeEventListener("abort", onAbort);
						return ok;
					};
					const onAbort = () => {
						known.expired = true;
						clearTimeout(timer);
						pending.delete(requestId);
						cleanup();
						resolve(unavailableResult("PR review cancelled during dispatch."));
					};
					const timer = setTimeout(() => {
						known.expired = true;
						pending.delete(requestId);
						cleanup();
						recordDiagnostic({
							requestId,
							headSha: headSha || null,
							kind: "timeout",
							detail: `Timed out waiting for orchestrate pr-reviewer result for ${requestId} (HEAD ${headSha || "(unknown)"}).`,
						});
						resolve({ ...reviewDeadlineExceeded(deadline), command });
					}, deadline.remainingMs());

					pending.set(requestId, {
						resolve,
						timer,
						command,
						headSha,
						resolved: false,
						cleanup,
					});
					input.signal?.addEventListener("abort", onAbort, { once: true });
					if (input.signal?.aborted) onAbort();
					else {
						try {
							pi.sendUserMessage(instruction, { deliverAs: "followUp" });
						} catch {
							known.expired = true;
							clearTimeout(timer);
							pending.delete(requestId);
							cleanup();
							resolve({
								...refuse(
									"PR review dispatch failed; PASS refused.",
									headSha,
									requestId,
								),
								command,
							});
						}
					}
				});
			},
		},
	};
}
