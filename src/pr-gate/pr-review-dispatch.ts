import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ReviewConfig } from "../shared/review-config.js";
import {
	createReviewDeadline,
	type ReviewDeadline,
	reviewDeadlineDiagnostic,
} from "../shared/review-deadline.js";
import { formatReportForDisplay } from "../shared/review-report.js";
import {
	applyDiffFilters,
	countDiffLinesFast,
	type DiffCapResult,
	type DiffFilterOptions,
	extractOriginalTask,
	gatherDiff,
	initialCommitReviewSha,
	listChangedFilesSinceBase,
	resolveInitialCommitReviewBase,
} from "../shared/review-scope.js";
import { hasCriticalSecurityFinding } from "../shared/review-severity.js";
import type { ReviewReport } from "../shared/review-types.js";
import { diffCoveragePercent } from "../shared/review-types.js";
import {
	loadReviewValidationPolicy,
	reviewerTimeoutForPlan,
} from "../shared/review-validation-policy.js";
import { decidePushGate } from "./gate-decision.js";
import type { PassTokenStore } from "./pass-token-store.js";
import {
	PR_REVIEW_CONFIG,
	type ReviewerModelIdentity,
	resolvePrReviewConfig,
} from "./pr-review-config.js";
import { type OwnerReviewBrief, renderReviewBrief } from "./review-brief.js";
import { TERMINAL_ASSESSMENT } from "./review-observations.js";
import {
	buildReviewOutcome,
	cachedReviewOutcome,
	OUTCOMES_BY_TOKEN,
	type OutcomeFacts,
	type OutcomeRegistry,
	type ReviewOutcome,
} from "./review-outcome.js";
import {
	classifyReviewerFailure,
	type ReviewerExecution,
	type ReviewerResult,
	reviewDeadlineExceeded,
} from "./reviewer.js";
import {
	type AssessmentSidecar,
	getPartialAssessmentCleanup,
	writeReviewerAssessment,
} from "./reviewer-failure-output.js";
import {
	createReviewerRuntimeReceipt,
	type ReviewerRuntimeReceipt,
} from "./reviewer-runtime-receipt.js";
import {
	DEFAULT_EXTRA_INSTRUCTIONS_PATH,
	loadExtraInstructions,
	loadSkipFilter,
	type SkipFilter,
} from "./reviewer-skip.js";
import {
	formatTestExecutionPlan,
	recommendTestCommands,
} from "./test-execution.js";
import { planValidationRequests } from "./validation-plan.js";
import {
	matchesRequiredValidationProof,
	type OwnedReviewState,
	PENDING_REVIEW_CLEANUP,
	RETAINED_ASSESSMENT,
} from "./validation-runtime.js";

/**
 * Resolve per-repo extra instructions for the host reviewer bridge, applying
 * two safety guards:
 *
 * 1. Host-bridge guard: extra instructions are rendered only by the host
 *    bridge (`renderTaskTemplate`). The orchestrator
 *    (`inspectRepositoryDirectly`) bridge renders its own instruction and
 *    cannot forward them, so they are skipped there with a one-time note.
 * 2. Self-injection guard: if the ROOT `.pi/review-instructions.md` is itself
 *    in the PR's UNFILTERED changed-files set (matched case-insensitively, so
 *    a case-variant file can't bypass it on a case-insensitive host FS), the
 *    instructions are NOT loaded — a PR must not inject instructions into its
 *    own review. Only the root path matches: nested package files (e.g.
 *    `packages/widget/.pi/review-instructions.md`) are distinct and never
 *    loaded here, so they must not suppress the trusted root config.
 *    Inspecting the unfiltered set closes a bypass where a PR also edits
 *    `.pi/reviewer.skip` to hide the file from the filtered list. They take
 *    effect from the next review after the file merges to the protected base.
 * 3. Symlink-target guard: a pre-existing symlink at the instructions path can
 *    resolve to a tracked file the PR edits. Since loadExtraInstructions
 *    follows symlinks, the resolved (realpath) instructions file is compared
 *    against the resolved changed files and refused on collision — otherwise
 *    the PR could author the very content injected into its own review.
 *
 * `log` and `state` are injected so diagnostics are testable and the one-time
 * orchestrator note is resettable per dispatch instance (instead of a
 * module-level flag shared across every dispatch in the process).
 *
 * Returns the trimmed instructions, or `undefined` when absent or guarded.
 */
function resolveExtraInstructions(
	cwd: string,
	unfilteredChangedFiles: string[],
	inspectRepositoryDirectly: boolean | undefined,
	log: (msg: string) => void,
	state: { orchestratorSkipLogged: boolean },
): string | undefined {
	if (inspectRepositoryDirectly) {
		const present = loadExtraInstructions(cwd, undefined, { log });
		if (present && !state.orchestratorSkipLogged) {
			state.orchestratorSkipLogged = true;
			log(
				"[pr-review-dispatch] .pi/review-instructions.md is host-bridge-only; ignored by the orchestrator (inspectRepositoryDirectly) reviewer bridge.",
			);
		}
		return undefined;
	}
	// Case-insensitive: on the default macOS host bridge the filesystem is
	// case-insensitive, so a case-variant file (e.g. `.pi/Review-Instructions.md`)
	// is read by the lowercase default path and would bypass an exact match.
	if (
		unfilteredChangedFiles.some(
			(f) => f.toLowerCase() === DEFAULT_EXTRA_INSTRUCTIONS_PATH.toLowerCase(),
		)
	) {
		log(
			"[pr-review-dispatch] .pi/review-instructions.md is in this PR's changed files; refusing to load it to prevent self-injection into the review.",
		);
		return undefined;
	}
	// Symlink-target guard: a pre-existing symlink at the instructions path can
	// resolve to a tracked file the PR edits. loadExtraInstructions follows the
	// symlink, so compare the resolved (realpath) instructions file against the
	// resolved changed files and refuse on collision. realpath also collapses
	// multi-hop symlink chains, so an indirect chain to a changed file is
	// blocked too. Closes a bypass where the PR edits the symlink TARGET (not
	// the literal instructions path).
	const instructionsReal = realpathOrUndefined(
		path.join(cwd, DEFAULT_EXTRA_INSTRUCTIONS_PATH),
	);
	if (instructionsReal) {
		for (const file of unfilteredChangedFiles) {
			if (realpathOrUndefined(path.join(cwd, file)) === instructionsReal) {
				log(
					"[pr-review-dispatch] .pi/review-instructions.md resolves (via symlink) to a file in this PR's changed set; refusing to load it to prevent self-injection into the review.",
				);
				return undefined;
			}
		}
	}
	return loadExtraInstructions(cwd, undefined, { log });
}

/** Resolve a real (symlink-followed) absolute path, or `undefined` if it can't. */
function realpathOrUndefined(filePath: string): string | undefined {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return undefined;
	}
}

export interface PrReviewDispatchDeps {
	/** Explicit inert/standalone owner mode; production coordinator always supplies runId. */
	standaloneMode?: boolean;
	/** Private assessment-only persistence seam; never an authorization input. */
	writeAssessment?: typeof writeReviewerAssessment;
	getHeadSha: (cwd: string) => string;
	/**
	 * Whether the worktree has no uncommitted tracked changes vs HEAD. The host
	 * reviewer validates the live checkout, so a dirty worktree would be
	 * validated while a clean committed HEAD is stamped — block before review.
	 */
	isWorktreeClean: (cwd: string) => boolean;
	getBaseRef: (cwd: string) => string;
	resolveInitialCommitBase?: typeof resolveInitialCommitReviewBase;
	listChangedFiles: (cwd: string, baseRef: string) => Promise<string[]>;
	applyDiffFilters: (
		files: string[],
		cwd: string,
		filterOptions?: DiffFilterOptions,
	) => Promise<string[]>;
	countDiffLines: (
		files: string[],
		cwd: string,
		baseRef?: string,
	) => Promise<number>;
	gatherDiff: (
		files: string[],
		cwd: string,
		maxLines: number,
		baseRef?: string,
		filterOptions?: DiffFilterOptions,
		structured?: boolean,
	) => Promise<DiffCapResult>;
	extractTask: (
		entries: Array<{
			type: string;
			message?: {
				role?: string;
				content?: string | Array<{ type?: string; text?: string }>;
			};
		}>,
	) => string;
	/**
	 * Optional logger for diagnostic notes (e.g. the self-injection refusal
	 * and the host-bridge-only orchestrator skip note). Defaults to
	 * `console.error`.
	 */
	log?: (msg: string) => void;
	/**
	 * Review config overrides (limits, filters, and review-quality toggles
	 * such as `useStructuredHunks` / `incrementalReview`). When absent, model
	 * configuration is resolved from ~/.pi/agent/model-fallbacks.json per review.
	 */
	reviewConfig?: ReviewConfig;
	/** Explicit full-config override, resolved eagerly for compatibility. */
	resolveReviewConfig?: (ctx: ExtensionContext) => ReviewConfig;
	/** Model-only resolver; scope/limits still come from the review config. */
	resolveReviewModels?: (
		ctx: ExtensionContext,
	) => Pick<ReviewConfig, "model" | "fallbackModels" | "reviewerModelPolicy">;
	loadReviewValidationPolicy?: typeof loadReviewValidationPolicy;
	/** Internal monotonic fake-clock seam. */
	now?: () => number;
	/**
	 * Git ref verifier used by incremental review to confirm the last-PASS
	 * sha still resolves before scoping to it. Defaults to `git rev-parse
	 * --verify`.
	 */
	verifyRef?: (cwd: string, ref: string) => boolean;
	/**
	 * Ancestry verifier used by incremental review to confirm the last-PASS
	 * sha is an ancestor of HEAD before scoping to it. Defaults to
	 * `git merge-base --is-ancestor`.
	 */
	verifyAncestry?: (
		cwd: string,
		ancestor: string,
		descendant: string,
	) => boolean;
	reviewerExecution: ReviewerExecution;
}

interface DispatchOutcomeFacts extends OutcomeFacts {
	deadline?: ReviewDeadline;
	assessmentSidecar?: AssessmentSidecar;
	assessmentCleanup?: Promise<void>;
}

export interface PrReviewDispatchInput {
	/** Canonical originating workspace; its unscoped linter status cannot describe another repository. */
	sessionCwd?: string;
	reviewBrief?: OwnerReviewBrief;
	runId?: string;
	ctx: ExtensionContext;
	state: OutcomeRegistry & {
		tokens: PassTokenStore;
		config: {
			enabled: boolean;
			/** Opt-in C6 below-threshold auto-PASS (mirrors PrGateConfig). */
			autoPassOnNitOnly?: boolean;
		};
	};
	/** Retained for caller compatibility; the coordinator owns message delivery. */
	pi: ExtensionAPI;
	baseRef?: string;
	isReReview?: boolean;
	/** Coordinator capture prevents admission/dispatch HEAD drift. */
	capturedHeadSha?: string;
	onProgress?: (progress: {
		phase: "preparing" | "reviewing";
		baseRef?: string;
	}) => void;
	/**
	 * Abort signal owned by the coordinator. When aborted (e.g. session
	 * shutdown) the in-flight host child is killed and the result is never
	 * stamped, even if a report slipped through before the process exited.
	 */
	signal?: AbortSignal;
}

export interface PrReviewDispatchResult extends OwnedReviewState {
	/** Parent observability, never token authority. Optional for injected legacy fixtures. */
	outcome?: ReviewOutcome;
	/** Bounded host observations; never consulted by PASS authorization. */
	runtimeReceipt?: ReviewerRuntimeReceipt;
	report: ReviewReport | null;
	stamped: boolean;
	escalated: boolean;
	blocked: boolean;
	message: string;
}

export function isLinterClean(
	ctx: ExtensionContext,
	sessionCwd?: string,
): boolean {
	if (sessionCwd !== undefined && sessionCwd !== ctx.cwd) return true;
	const branch = ctx.sessionManager?.getBranch() ?? [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as {
			type?: string;
			customType?: string;
			details?: { status?: string };
		};
		if (entry.type !== "custom_message") continue;
		if (entry.customType !== "post-turn-linter-status") continue;
		return entry.details?.status === "clean";
	}
	// No linter status entry means the linter has not run (and therefore has
	// not reported findings). Treat this as clean so /pr-review can proceed
	// when no in-session files needed linting.
	return true;
}

function missingReviewerExecution(): ReviewerExecution {
	return {
		async runAttempt(): Promise<ReviewerResult> {
			const message =
				"PR review gate: no reviewer execution bridge was configured; expected orchestrator verifier bridge routing.";
			return {
				report: null,
				rawOutput: message,
				exitCode: 1,
				timedOut: false,
				stderr: message,
				command: "orchestrate agentType=verifier profile=pr-review",
			};
		},
	};
}

async function defaultListChangedFiles(
	cwd: string,
	baseRef: string,
): Promise<string[]> {
	return listChangedFilesSinceBase(cwd, baseRef);
}

function truncateReviewDiagnostic(
	value: string | undefined,
	maxChars = 1200,
): string {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return "(empty)";
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, maxChars)}… [truncated ${trimmed.length - maxChars} chars]`;
}

function formatUnparseableReviewerOutput(result: ReviewerResult): string {
	const lines = [
		"Reviewer diagnostics:",
		`- exitCode: ${result.exitCode}`,
		`- timedOut: ${result.timedOut}`,
	];
	if (result.usage) lines.push(`- usage: ${result.usage}`);
	lines.push(`- command: ${result.command}`);
	if (result.stderr.trim()) {
		lines.push("", "stderr preview:", truncateReviewDiagnostic(result.stderr));
	}
	if (result.rawOutput.trim() && result.rawOutput !== result.stderr) {
		lines.push(
			"",
			"raw output preview:",
			truncateReviewDiagnostic(result.rawOutput),
		);
	}
	return lines.join("\n");
}

export function getPassBlockingTestExecutionReason(
	report: ReviewReport,
	requiredTestCommandCount?: number,
): string | null {
	if (report.status !== "PASS") return null;
	if (!report.testExecution) {
		return "reviewer omitted the required ### Test execution section";
	}
	// Only the parent's exact zero-call plan permits NOT_APPLICABLE. Missing
	// metadata, unavailable runners and incomplete/failed checks stay blocked.
	if (
		report.testExecution.status === "NOT_APPLICABLE" &&
		requiredTestCommandCount === 0
	)
		return null;
	if (report.testExecution.status !== "PASS") {
		return `test execution status is ${report.testExecution.status}`;
	}
	return null;
}

type GitRefVerifier = (cwd: string, ref: string) => boolean;

function verifyGitRef(cwd: string, ref: string): boolean {
	try {
		execFileSync("/usr/bin/git", ["rev-parse", "--verify", ref], {
			cwd,
			stdio: ["ignore", "ignore", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

type GitAncestryVerifier = (
	cwd: string,
	ancestor: string,
	descendant: string,
) => boolean;

function verifyGitAncestry(
	cwd: string,
	ancestor: string,
	descendant: string,
): boolean {
	try {
		execFileSync(
			"/usr/bin/git",
			["merge-base", "--is-ancestor", ancestor, descendant],
			{
				cwd,
				stdio: ["ignore", "ignore", "ignore"],
			},
		);
		return true;
	} catch {
		return false;
	}
}

export interface IncrementalBaseRefInput {
	/** Explicit base ref from the `/pr-review [baseRef]` argument, if any. */
	explicitBaseRef?: string;
	/** The base ref used whenever incremental review does not apply. */
	defaultBaseRef: string;
	/** HEAD sha under review. */
	headSha: string;
	/** PASS token store holding the last-PASS sha. */
	tokens: PassTokenStore;
	/** Review config carrying the `incrementalReview` toggle. */
	config: ReviewConfig;
	/** Repo cwd used to verify the last-PASS sha still resolves. */
	cwd: string;
	/** Git ref verifier (injectable for tests). */
	verifyRef: GitRefVerifier;
	/**
	 * Ancestry verifier confirming the last-PASS sha is an ancestor of HEAD
	 * before scoping to it (guards against a divergent or pre-rebase sha).
	 * Defaults to `git merge-base --is-ancestor`.
	 */
	isAncestor?: GitAncestryVerifier;
	/** Diagnostic logger for fallback notes. */
	log: (msg: string) => void;
}

/**
 * Resolve the effective base ref for a PR review, applying C5 incremental
 * review (PR-Agent style): when enabled and no explicit base ref was given,
 * scope the review to the changes since the most recent PASS token
 * (`lastPassSha..HEAD`) — commits at or before that sha were already covered
 * by the review that stamped the PASS.
 *
 * Fail-safe fallbacks to `defaultBaseRef` (full-range review) when:
 *  - the toggle is off, or an explicit base ref was provided (an explicit
 *    base ref is an intentional full/custom-scope re-review);
 *  - no PASS token has been stamped yet (first review);
 *  - the last-PASS sha IS the current HEAD (the range would be empty);
 *  - the last-PASS sha no longer resolves (e.g. history rewrite) — a stale
 *    sha must never produce an empty or misleading diff;
 *  - the last-PASS sha is not an ancestor of HEAD (divergent branch or a
 *    pre-rebase sha) — a non-ancestor must never narrow the review scope.
 */
export function resolveIncrementalBaseRef(
	input: IncrementalBaseRefInput,
): string {
	const {
		explicitBaseRef,
		defaultBaseRef,
		headSha,
		tokens,
		config,
		cwd,
		verifyRef,
		isAncestor = verifyGitAncestry,
		log,
	} = input;
	if (config.incrementalReview !== true) return defaultBaseRef;
	if (explicitBaseRef) return defaultBaseRef;
	const lastPass = tokens.lastPassSha();
	if (!lastPass || lastPass === headSha) return defaultBaseRef;
	if (!verifyRef(cwd, lastPass)) {
		log(
			`[pr-review-dispatch] incremental review: last PASS sha ${lastPass} no longer resolves in this repo; falling back to full-range base ${defaultBaseRef}.`,
		);
		return defaultBaseRef;
	}
	if (!isAncestor(cwd, lastPass, headSha)) {
		log(
			`[pr-review-dispatch] incremental review: last PASS sha ${lastPass} is not an ancestor of HEAD ${headSha} (divergent history or rebase); falling back to full-range base ${defaultBaseRef}.`,
		);
		return defaultBaseRef;
	}
	log(
		`[pr-review-dispatch] incremental review: scoping review to changes since last PASS (${lastPass}..HEAD).`,
	);
	return lastPass;
}

export function resolveDefaultBaseRef(
	cwd: string,
	verifyRef: GitRefVerifier = verifyGitRef,
): string {
	const candidates = ["origin/master", "origin/main", "master", "main"];
	for (const ref of candidates) {
		if (verifyRef(cwd, ref)) return ref;
	}
	return "HEAD~1";
}
/**
 * Default worktree-clean check: `git status --porcelain` is empty only when the
 * working tree matches HEAD with no staged, unstaged, OR untracked changes.
 * Blocking on any non-empty output prevents an untracked file (e.g. a generated
 * module) from letting the host reviewer PASS+stamp a HEAD whose exact content
 * was never validated. If `git status` itself fails (e.g. a corrupt
 * status.showUntrackedFiles config while HEAD still resolves), this fails
 * CLOSED (returns false) so an unprovable worktree blocks the review.
 *
 * Accepted residuals (trusted single-session host reviewer; immutable-checkout
 * fix tracked in Seeds pi-quality-gates-52c9):
 *  - a tracked edit introduced AND reverted while the child runs (bookend
 *    sampling cannot see it);
 *  - IGNORED files (`--porcelain` omits them; `--ignored` can't be used since
 *    node_modules etc. are always ignored) — an ignored generated source that
 *    satisfies a tracked import could let a stale/ignored file influence
 *    validation. The immutable-checkout removes all live-worktree influence.
 */
export function defaultIsWorktreeClean(cwd: string): boolean {
	try {
		const out = execFileSync("/usr/bin/git", ["status", "--porcelain"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out.trim().length === 0;
	} catch {
		return false;
	}
}

type ScopedModelsContext = ExtensionContext & { scopedModels?: unknown };

/**
 * Return the active session's retry candidates. Older Pi SDKs do not declare
 * `scopedModels`, so inspect it structurally for compatibility.
 */
function resolveSessionFallbackModels(
	ctx: ExtensionContext,
): ReviewerModelIdentity[] {
	const scopedModels = (ctx as ScopedModelsContext).scopedModels;
	if (!Array.isArray(scopedModels)) return [];
	return scopedModels.flatMap((candidate) => {
		if (typeof candidate !== "object" || candidate === null) return [];
		const model = (candidate as { model?: unknown }).model;
		return typeof model === "object" && model !== null
			? [model as ReviewerModelIdentity]
			: [];
	});
}

/** Resolve the reviewer config from the active extension session. */
export function resolveRuntimeReviewConfig(
	ctx: ExtensionContext,
	resolveConfig = resolvePrReviewConfig,
): ReviewConfig {
	return resolveConfig({
		sessionModel: ctx.model,
		sessionFallbackModels: resolveSessionFallbackModels(ctx),
		authorModels: (ctx.sessionManager?.getBranch?.() ?? []).flatMap((entry) => {
			if (entry.type !== "message" || entry.message.role !== "assistant")
				return [];
			return [{ provider: entry.message.provider, id: entry.message.model }];
		}),
	});
}

export function createPrReviewDispatch(
	partialDeps: Partial<PrReviewDispatchDeps> = {},
): {
	dispatch(input: PrReviewDispatchInput): Promise<PrReviewDispatchResult>;
} {
	const deps: PrReviewDispatchDeps = {
		getHeadSha: (cwd: string) => {
			try {
				return execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], {
					cwd,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
			} catch {
				return "";
			}
		},
		getBaseRef: resolveDefaultBaseRef,
		isWorktreeClean: defaultIsWorktreeClean,
		listChangedFiles: defaultListChangedFiles,
		applyDiffFilters,
		countDiffLines: countDiffLinesFast,
		gatherDiff,
		extractTask: extractOriginalTask,
		log: console.error,
		verifyRef: verifyGitRef,
		reviewerExecution: missingReviewerExecution(),
		...partialDeps,
	};

	// Per-dispatch logger and once-flag: each dispatch instance logs the
	// orchestrator skip note at most once, independent of other instances
	// (resettable per dispatch instead of shared across the whole module).
	const log = deps.log ?? console.error;
	const extraInstructionsState = { orchestratorSkipLogged: false };

	async function loadSkipFilterForConfig(
		cwd: string,
		config: ReviewConfig,
	): Promise<SkipFilter | null> {
		if (!config.skipFile) return null;
		return loadSkipFilter(cwd, config.skipFile);
	}

	async function runPrReview(
		input: PrReviewDispatchInput,
		reviewedHeadSha: string,
		facts: DispatchOutcomeFacts,
	): Promise<ReviewerResult> {
		const now = deps.now ?? (() => performance.now());
		const startedAt = now();
		const { ctx, baseRef: explicitBaseRef } = input;
		const cwd = ctx.cwd;
		const config =
			deps.reviewConfig ?? deps.resolveReviewConfig?.(ctx) ?? PR_REVIEW_CONFIG;

		// C5 incremental review: with no explicit base ref, an enabled
		// `incrementalReview` toggle scopes the review to lastPassSha..HEAD.
		// Falls back to the default full-range base ref when no usable
		// last-PASS sha exists (see resolveIncrementalBaseRef).
		const selectedBaseRef = resolveIncrementalBaseRef({
			explicitBaseRef,
			defaultBaseRef: explicitBaseRef ?? deps.getBaseRef(cwd),
			headSha: reviewedHeadSha,
			tokens: input.state.tokens,
			config,
			cwd,
			verifyRef: deps.verifyRef ?? verifyGitRef,
			isAncestor: deps.verifyAncestry ?? verifyGitAncestry,
			log,
		});
		// Explicit comparisons keep their original meaning, including empty
		// ranges. Only automatic selection may review an entire initial commit.
		if (explicitBaseRef && initialCommitReviewSha(explicitBaseRef))
			throw new Error("An explicit base must be a Git commit reference.");
		const baseRef = explicitBaseRef
			? selectedBaseRef
			: await (deps.resolveInitialCommitBase ?? resolveInitialCommitReviewBase)(
					cwd,
					selectedBaseRef,
					reviewedHeadSha,
				);
		input.onProgress?.({ phase: "preparing", baseRef });

		const unfilteredChangedFiles = await deps.listChangedFiles(cwd, baseRef);
		if (unfilteredChangedFiles.length === 0) {
			throw new Error(
				`No files changed between ${baseRef} and HEAD. Nothing to review.`,
			);
		}

		const skipFilter = await loadSkipFilterForConfig(cwd, config);
		const filterOptions: DiffFilterOptions = {
			respectGitignore: config.respectGitignore,
			skipFilter,
		};
		const changedFiles = await deps.applyDiffFilters(
			unfilteredChangedFiles,
			cwd,
			filterOptions,
		);
		if (changedFiles.length === 0) {
			throw new Error(
				`All files changed between ${baseRef} and HEAD are excluded by review filters. Nothing to review.`,
			);
		}

		const diffLines = await deps.countDiffLines(changedFiles, cwd, baseRef);
		if (diffLines > config.maxChangedLines) {
			throw new Error(
				`Diff too large: ${diffLines} changed lines exceed the PR review limit (${config.maxChangedLines}).`,
			);
		}

		// Reject unusable scope before touching trusted global configuration.
		const policy = (
			deps.loadReviewValidationPolicy ?? loadReviewValidationPolicy
		)(undefined, undefined, cwd);
		const plan = recommendTestCommands(
			changedFiles,
			cwd,
			policy,
			unfilteredChangedFiles,
		);
		const blockedCall = plan.runnerCommands.find((call) => call.blockedReason);
		const planningBlocker = plan.blockedReason ?? blockedCall?.blockedReason;
		if (planningBlocker) throw new Error(planningBlocker);
		facts.expectedCount = plan.runnerCommands.length;
		facts.legacyZeroPlan = Boolean(
			deps.reviewerExecution.inspectRepositoryDirectly &&
				plan.runnerCommands.length === 0,
		);
		const runId = input.runId ?? (deps.standaloneMode ? randomUUID() : "");
		facts.runId = runId;
		if (!runId)
			throw new Error("PR review requires the coordinator run identity.");
		const requiredValidationRequests = planValidationRequests(
			plan.runnerCommands,
			cwd,
			policy.defaultTimeoutMs,
		);
		const requiredVitestCalls = plan.runnerCommands.flatMap((call) =>
			call.tool === "run_vitest" && call.config
				? [
						{
							cwd: call.cwd ?? cwd,
							config: call.config,
							paths: call.args,
							timeoutMs: call.timeoutMs ?? policy.defaultTimeoutMs,
						},
					]
				: [],
		);
		const timeoutMs = reviewerTimeoutForPlan(
			plan.runnerCommands,
			policy,
			config.timeoutMs,
		);
		const deadline = createReviewDeadline(timeoutMs, now, startedAt);
		facts.deadline = deadline;
		if (deadline.remainingMs() <= 0) return reviewDeadlineExceeded(deadline);

		const gathered = deps.reviewerExecution.inspectRepositoryDirectly
			? undefined
			: await deps.gatherDiff(
					changedFiles,
					cwd,
					config.maxDiffLines,
					baseRef,
					filterOptions,
					config.useStructuredHunks === true,
				);
		const diff = gathered?.text;
		// Coverage signal for the dispatcher path; the reviewer-direct path
		// (inspectRepositoryDirectly) derives its own inside runAttempt.
		const diffCoverage = gathered
			? {
					truncated: gathered.truncated,
					omittedLines: gathered.omittedLines,
					maxLines: config.maxDiffLines,
				}
			: undefined;

		const task = input.reviewBrief
			? renderReviewBrief(input.reviewBrief)
			: deps.standaloneMode
				? truncateReviewDiagnostic(
						deps.extractTask(ctx.sessionManager?.getBranch() ?? []) ||
							"Review the current HEAD diff before push.",
						8_000,
					)
				: (() => {
						throw new Error("PR review requires the coordinator task brief.");
					})();

		const testPlan = formatTestExecutionPlan(plan);

		const currentHeadSha = deps.getHeadSha(cwd);
		if (currentHeadSha !== reviewedHeadSha) {
			throw new Error(
				`HEAD changed while preparing PR review (${reviewedHeadSha} → ${currentHeadSha || "unknown"}). Re-run /pr-review.`,
			);
		}

		const extraInstructions = resolveExtraInstructions(
			cwd,
			unfilteredChangedFiles,
			deps.reviewerExecution.inspectRepositoryDirectly,
			log,
			extraInstructionsState,
		);
		const { model, fallbackModels, reviewerModelPolicy } =
			deps.reviewConfig || deps.resolveReviewConfig
				? config
				: (deps.resolveReviewModels ?? resolveRuntimeReviewConfig)(ctx);
		const reviewConfig: ReviewConfig = {
			...config,
			model,
			fallbackModels,
			reviewerModelPolicy,
			timeoutMs,
			...(extraInstructions ? { extraInstructions } : {}),
		};
		if (reviewerModelPolicy)
			log(
				`Reviewer selection: ${model}; author identity ${reviewerModelPolicy.authorIdentity}; ${reviewerModelPolicy.authors.length} author model(s), ${reviewerModelPolicy.excludedCount} candidate(s) excluded.`,
			);
		if (deadline.remainingMs() <= 0) return reviewDeadlineExceeded(deadline);

		input.onProgress?.({ phase: "reviewing", baseRef });
		const result = await deps.reviewerExecution.runAttempt(
			{
				task,
				reviewBrief: input.reviewBrief,
				runId,
				requiredValidationRequests,
				files: changedFiles,
				changedPaths: unfilteredChangedFiles,
				cwd,
				config: reviewConfig,
				filterOptions,
				diff,
				diffCoverage,
				baseRef,
				testPlan,
				requiredTestCommandCount: plan.runnerCommands.length,
				requiredVitestCalls,
				headSha: reviewedHeadSha,
				signal: input.signal,
				deadline,
			},
			ctx,
		);
		facts.result = result;
		facts.timedOut = result.timedOut || deadline.remainingMs() <= 0;
		// A bridge must not turn a late/timeout report into PASS evidence.
		if (deadline.remainingMs() <= 0)
			return reviewDeadlineExceeded(deadline, result);
		const requiredProofAccepted = matchesRequiredValidationProof(result, {
			runId,
			headSha: reviewedHeadSha,
			requiredCount: plan.runnerCommands.length,
		});
		const observed = result[TERMINAL_ASSESSMENT];
		facts.assessment =
			observed?.report ??
			(requiredProofAccepted ? (result.report ?? undefined) : undefined);
		if (
			!requiredProofAccepted &&
			observed &&
			!facts.timedOut &&
			!input.signal?.aborted
		) {
			try {
				facts.assessmentSidecar = await (
					deps.writeAssessment ?? writeReviewerAssessment
				)(observed);
				result.sidecarPath = facts.assessmentSidecar.directory;
				facts.sidecarDigest = observed.sha256;
			} catch (error) {
				const cleanup = getPartialAssessmentCleanup(error);
				if (cleanup) {
					facts.assessmentCleanup = Promise.resolve()
						.then(() => cleanup.discard())
						.catch(() => {
							// Preserve the producer's private owned-resource error internally.
							throw error;
						});
					void facts.assessmentCleanup.catch(() => {});
				}
				/* Ordinary persistence refusal never promotes or erases assessment. */
			}
		}
		return {
			...result,
			...(!requiredProofAccepted
				? {
						stderr:
							result.stderr ||
							"Required machine-owned validation proof is missing or incomplete (NOT_RUN).",
					}
				: {}),
			report: result.timedOut || !requiredProofAccepted ? null : result.report,
			runtimeReceipt: createReviewerRuntimeReceipt(
				result,
				reviewedHeadSha,
				baseRef,
			),
			requiredTestCommandCount: plan.runnerCommands.length,
			reviewDeadline: deadline,
		};
	}

	async function dispatch(
		input: PrReviewDispatchInput,
	): Promise<PrReviewDispatchResult> {
		const facts: DispatchOutcomeFacts = {
			runId: input.runId,
			publishEligible: false,
		};
		let result: PrReviewDispatchResult;
		try {
			result = await executeDispatch(input, facts);
		} catch {
			result = {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: "PR review gate: review failed before completion.",
			};
		}
		if (result.outcome?.decisionSource === "CACHED_EXACT_HEAD_TOKEN")
			return result;
		facts.cancelled = Boolean(input.signal?.aborted);
		// The existing stamp sink already checked its authorization deadline.
		// A later clock tick must not contradict that decision in observations/cache.
		const lateDeadlineExpiry =
			!result.stamped &&
			Boolean(facts.deadline && facts.deadline.remainingMs() <= 0);
		facts.timedOut ||= lateDeadlineExpiry;
		// Final observation can discover expiry after a retention message was built.
		// Replace that message before discarding the sidecar it would advertise.
		if (lateDeadlineExpiry && facts.deadline) {
			result = {
				...result,
				report: null,
				blocked: true,
				message: reviewDeadlineDiagnostic(facts.deadline),
			};
		}
		if ((facts.cancelled || facts.timedOut) && facts.assessmentSidecar) {
			try {
				await facts.assessmentSidecar.discard();
			} catch {
				const pending = Promise.reject<void>(
					new Error("Assessment cleanup failed."),
				);
				void pending.catch(() => {}); // Ownership passes to the coordinator below.
				result = {
					...result,
					report: null,
					stamped: false,
					blocked: true,
					message:
						"Assessment cleanup failed; owned resources and review slot retained. No PASS.",
					[PENDING_REVIEW_CLEANUP]: pending,
				};
			}
			facts.sidecarDigest = undefined;
		}
		if (facts.assessmentCleanup) {
			result = {
				...result,
				report: null,
				stamped: false,
				blocked: true,
				message:
					"Assessment persistence cleanup pending; owned resources and review slot retained. No PASS.",
				[PENDING_REVIEW_CLEANUP]: facts.assessmentCleanup,
			};
		}
		facts.publishEligible = result.stamped && !result.blocked;
		const outcome = buildReviewOutcome(facts);
		// Bind only AFTER the existing gate sink stamped this exact token object.
		if (
			result.stamped &&
			!result.blocked &&
			!facts.cancelled &&
			!facts.timedOut &&
			facts.headSha
		) {
			const token = input.state.tokens.get(facts.headSha);
			if (token?.sha === facts.headSha)
				input.state[OUTCOMES_BY_TOKEN]?.set(token, outcome);
		}
		return {
			...result,
			outcome,
			...(facts.assessmentSidecar
				? { [RETAINED_ASSESSMENT]: facts.assessmentSidecar }
				: {}),
		};
	}

	async function executeDispatch(
		input: PrReviewDispatchInput,
		facts: DispatchOutcomeFacts,
	): Promise<PrReviewDispatchResult> {
		const { ctx, state } = input;

		const headSha = deps.getHeadSha(ctx.cwd);
		facts.headSha = input.capturedHeadSha ?? headSha;
		if (
			!headSha ||
			(input.capturedHeadSha && input.capturedHeadSha !== headSha)
		) {
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message:
					"PR review gate: could not resolve HEAD sha. Resolve HEAD and retry /pr-review.",
			};
		}

		if (state.tokens.hasPass(headSha) && !input.isReReview) {
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: false,
				message: `HEAD ${headSha} already has a PASS token. Push will be allowed.`,
				outcome: cachedReviewOutcome(state, headSha),
			};
		}

		// An intentional re-review supersedes every earlier decision for this HEAD.
		if (input.isReReview) state.tokens.invalidate(headSha);
		if (input.signal?.aborted)
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: "PR review was cancelled before preparation.",
			};

		if (!isLinterClean(ctx, input.sessionCwd)) {
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message:
					"PR review gate: post-turn linter is not clean. Fix linter findings and wait for a clean lint status before running /pr-review.",
			};
		}

		// Stamp integrity: the host reviewer validates the live checkout, so a
		// dirty worktree would be validated while a clean committed HEAD is
		// stamped. Require a clean worktree before running the review.
		if (!deps.isWorktreeClean(ctx.cwd)) {
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message:
					"PR review gate: worktree has uncommitted changes. The host reviewer validates the live checkout, so commit or stash before requesting a review.",
			};
		}

		try {
			const childOutput = await runPrReview(input, headSha, facts);
			if (childOutput[PENDING_REVIEW_CLEANUP])
				return {
					[PENDING_REVIEW_CLEANUP]: childOutput[PENDING_REVIEW_CLEANUP],
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message:
						"Reviewer cleanup pending: termination is unconfirmed; checkout and review slot retained. No PASS.",
				};
			const currentHeadSha = deps.getHeadSha(ctx.cwd);
			if (currentHeadSha !== headSha) {
				return {
					report: childOutput.report,
					stamped: false,
					escalated: false,
					blocked: true,
					message: `PR review gate: HEAD changed during review (${headSha} → ${currentHeadSha || "unknown"}). The result was not applied; re-run /pr-review for the current HEAD.`,
				};
			}
			// Abort fail-closed: if the coordinator aborted (session shutdown)
			// before we stamped, never apply the result even if a report slipped
			// through as the child was being killed.
			if (input.signal?.aborted) {
				return {
					report: childOutput.report,
					stamped: false,
					escalated: false,
					blocked: true,
					message: `PR review gate: review was aborted (session shutdown) before stamping HEAD ${headSha}. Not stamped; re-run /pr-review.`,
				};
			}
			// Re-verify worktree cleanliness: edits made while the async review ran
			// would mean the validated content no longer matches the stamped HEAD.
			if (!deps.isWorktreeClean(ctx.cwd)) {
				return {
					report: childOutput.report,
					stamped: false,
					escalated: false,
					blocked: true,
					message: `PR review gate: worktree changed during review of HEAD ${headSha}. The result was not applied; re-run /pr-review with a clean worktree.`,
				};
			}
			const deadlineBlocker = (): PrReviewDispatchResult | null => {
				const deadline = childOutput.reviewDeadline;
				if (deadline && deadline.remainingMs() > 0) return null;
				facts.timedOut = Boolean(deadline);
				return {
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message: deadline
						? reviewDeadlineDiagnostic(deadline)
						: "PR review has no trusted authorization deadline; PASS refused.",
				};
			};
			// Final Git checks can consume the last remaining time.
			if (childOutput.report) {
				const expired = deadlineBlocker();
				if (expired) return expired;
			}
			// A preflight refusal is not child output and cannot establish a PASS,
			// even if an execution adapter supplies a contradictory report.
			if (childOutput.testPlanBudgetExceeded) {
				return {
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message: [
						`\`/pr-review\` could not start because the required test execution plan exceeded the orchestrator relay budget (HEAD ${headSha}).`,
						childOutput.rawOutput,
						"No reviewer was started. Required checks must not be truncated or skipped.",
						"Split the PR into complete reviewable slices, or explicitly configure a bridge that can relay the complete plan. Re-run /pr-review for the exact HEAD before pushing.",
					].join("\n\n"),
				};
			}
			const report = childOutput.report;

			if (!report && facts.assessment && !facts.timedOut) {
				return {
					report: null,
					stamped: false,
					escalated: hasCriticalSecurityFinding(facts.assessment),
					blocked: true,
					message: [
						"PR review assessment is parseable, but required native validation did not authorize PASS. No PASS token was stamped.",
						truncateReviewDiagnostic(
							formatReportForDisplay(facts.assessment),
							4_000,
						),
						...(facts.sidecarDigest
							? [
									"The full supervised assessment was retained privately; see the bounded outcome digest.",
								]
							: []),
					].join("\n\n"),
				};
			}

			if (!report && childOutput.timedOut) {
				return {
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message: [
						`PR review timed out for HEAD ${headSha}; required validation remains incomplete. No PASS was stamped.`,
						formatUnparseableReviewerOutput(childOutput),
						...(childOutput.sidecarPath
							? [`Sidecar: ${childOutput.sidecarPath}`]
							: []),
					].join("\n\n"),
				};
			}

			if (!report) {
				// Fail-closed prompt-budget guard: the reviewer was never spawned
				// because the rendered prompt exceeded maxReviewerPromptChars. Never
				// trim evidence to fit — reduce scope and re-run instead.
				if (childOutput.promptBudgetExceeded) {
					return {
						report: null,
						stamped: false,
						escalated: false,
						blocked: true,
						message: [
							`\`/pr-review\` could not run because the reviewer prompt exceeded the safety budget (prompt-budget guard, HEAD ${headSha}).`,
							childOutput.rawOutput,
							"Reduce review scope before re-running /pr-review:",
							"1. Inspect changed files and split unrelated/generated/noisy changes into a separate PR.",
							"2. For incremental re-review, pass a narrower explicit base ref when appropriate.",
							"3. Remove or shrink large generated docs/fixtures where safe.",
							"4. Re-run local validation for the reduced scope, then re-run /pr-review.",
							"Do not push or create a PR until /pr-review passes for the exact HEAD.",
							"Budget knob: config maxReviewerPromptChars (default 100000). Do not raise it to bypass this guard; reduce scope instead.",
						].join("\n\n"),
					};
				}
				const sidecarHint = childOutput.sidecarPath
					? `Reviewer output preserved at: ${childOutput.sidecarPath}`
					: "Reviewer output was not preserved (sidecar unavailable).";
				return {
					report: null,
					stamped: false,
					escalated: false,
					blocked: true,
					message: [
						"PR review gate: could not parse review report from child output.",
						...(() => {
							const knownFailure = classifyReviewerFailure(childOutput);
							return knownFailure
								? [`**Known failure mode detected.** ${knownFailure}`]
								: [];
						})(),
						sidecarHint,
						formatUnparseableReviewerOutput(childOutput),
						"Re-run /pr-review after investigating the reviewer output.",
					].join("\n\n"),
				};
			}

			if (hasCriticalSecurityFinding(report)) {
				return {
					report,
					stamped: false,
					escalated: true,
					blocked: true,
					message: `⚠️ **CRITICAL security finding(s)** in review for HEAD ${headSha}. Human acknowledgement required before push.\n\n${formatReportForDisplay(report)}`,
				};
			}

			const testExecutionBlocker = getPassBlockingTestExecutionReason(
				report,
				childOutput.requiredTestCommandCount,
			);
			if (testExecutionBlocker) {
				return {
					report: { ...report, status: "CANNOT_REVIEW" },
					stamped: false,
					escalated: false,
					blocked: true,
					message: `❓ **PR review could not complete** for HEAD ${headSha}: ${testExecutionBlocker}. Re-run /pr-review after the reviewer reports completed host-checkout safe-runner validation.\n\n${formatReportForDisplay(report)}`,
				};
			}

			if (report.status === "PASS") {
				if (report.diffCoverage?.truncated) {
					return {
						report,
						stamped: false,
						escalated: false,
						blocked: true,
						message: `🟡 **PR review PARTIAL** for HEAD ${headSha}: the diff was truncated (${report.diffCoverage.omittedLines} lines omitted, ${diffCoveragePercent(report.diffCoverage)}% reviewed, cap ${report.diffCoverage.maxLines}). A full PASS requires the complete diff; push is blocked.\n\n${formatReportForDisplay(report)}`,
					};
				}
				const expired = deadlineBlocker();
				if (expired) return expired;
				const decision = decidePushGate({
					action: "push",
					headSha,
					baseSha: input.baseRef ?? "unknown",
					tokens: state.tokens,
					reviewReport: report,
				});
				if (decision.verdict !== "allow") {
					return {
						report: { ...report, status: "CANNOT_REVIEW" },
						stamped: false,
						escalated: decision.verdict === "escalate",
						blocked: true,
						message: `PR review result refused for HEAD ${headSha}: ${decision.reason ?? "The gate did not authorise publication."}\n\n${formatReportForDisplay(report)}`,
					};
				}
				return {
					report,
					stamped: decision.verdict === "allow",
					runtimeReceipt: childOutput.runtimeReceipt,
					escalated: false,
					blocked: false,
					message: `✅ **PR review PASS** for HEAD ${headSha} (${report.confidence} confidence). Push is now allowed.\n\n${formatReportForDisplay(report)}`,
				};
			}

			if (report.status === "CANNOT_REVIEW") {
				return {
					report,
					stamped: false,
					escalated: false,
					blocked: true,
					message: `❓ **PR review could not complete** for HEAD ${headSha}.\n\n${formatReportForDisplay(report)}\n\nInvestigate the reviewer output and re-run /pr-review.`,
				};
			}

			// ISSUES
			// C6: opt-in below-threshold auto-PASS. CRITICAL security already
			// escalated above. Explicit test-execution PASS is still required; only
			// a NIT-only ISSUES report can qualify. Let the pure gate core decide
			// (and stamp) so there is one source of truth for auto-PASS.
			if (state.config.autoPassOnNitOnly === true) {
				const expired = deadlineBlocker();
				if (expired) return expired;
				const autoDecision = decidePushGate({
					action: "push",
					headSha,
					baseSha: input.baseRef ?? "unknown",
					tokens: state.tokens,
					reviewReport: report,
					autoPassOnNitOnly: true,
				});
				if (autoDecision.verdict === "allow") {
					return {
						report,
						stamped: true,
						runtimeReceipt: childOutput.runtimeReceipt,
						escalated: false,
						blocked: false,
						message: `✅ **PR review auto-PASS** for HEAD ${headSha}: only NIT-level findings (autoPassOnNitOnly enabled). Push is now allowed.\n\n${formatReportForDisplay(report)}`,
					};
				}
			}

			const fixInstruction = buildFixInstruction(report);

			const truncationNote = report.diffCoverage?.truncated
				? `\n\n⚠️ **Partial coverage:** the diff was truncated (${report.diffCoverage.omittedLines} lines omitted, ${diffCoveragePercent(report.diffCoverage)}% reviewed). This is a PARTIAL review.`
				: "";

			return {
				report,
				stamped: false,
				escalated: false,
				blocked: true,
				message: `🚨 **PR review found issues** for HEAD ${headSha}.\n\n${formatReportForDisplay(report)}\n\n${fixInstruction}${truncationNote}`,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: `PR review gate: review failed — ${message}`,
			};
		}
	}

	function buildFixInstruction(report: ReviewReport): string {
		const criticalFiles = [
			...new Set(
				report.findings
					.filter((f) => f.severity === "CRITICAL" || f.severity === "WARNING")
					.map((f) => (f.file ? f.file.split(":")[0] : "")),
			),
		].filter(Boolean);

		return [
			"Fix the PR review findings before pushing.",
			`Affected files: ${criticalFiles.join(", ") || "(see report)"}`,
			"",
			"Use the PR review findings already in session context as the source of truth.",
			"Address each CRITICAL finding. Focus on the specific files and lines cited.",
			"After fixing, wait for lint-clean, then re-run /pr-review.",
		].join("\n");
	}

	return { dispatch };
}
