import {
	buildReviewOutcome,
	cachedReviewOutcome,
	type ReviewOutcome,
} from "./review-outcome.js";
import { ReviewTargetError, resolveReviewTarget } from "./review-target.js";
/**
 * Shared PR-review coordinator — the single seam used by BOTH the human
 * `/pr-review` command and the agent-callable `pr_review` custom tool.
 *
 * Why a shared coordinator exists (plan pl-1461, seed ff15 / child 6d6f):
 *  - `/pr-review` and `pr_review` MUST share one dispatch instance, one
 *    in-progress guard, one exact-HEAD token store, and one set of
 *    eligibility checks. Duplicating them would create a second review path
 *    that drifts and re-opens pi-quality-gates-3225.
 *  - The custom tool is asynchronous by design: its `execute` runs the
 *    synchronous eligibility checks and kicks off the background dispatch,
 *    then returns compact structured kickoff state. It must NOT await the
 *    later `orchestrate` tool result — that follow-up tool call cannot run
 *    until the current tool batch completes, so awaiting would deadlock.
 *
 * Actor separation (firm):
 *  - This coordinator NEVER calls git_safe / gh_safe push / pr_create / merge.
 *  - It only requests a review and stamps gate state. The main agent remains
 *    the sole publisher through gated safe tools.
 */

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PrGateState } from "./index.js";
import {
	isLinterClean,
	type PrReviewDispatchInput,
	type PrReviewDispatchResult,
} from "./pr-review-dispatch.js";
import { buildReviewBrief, ReviewBriefError } from "./review-brief.js";
import {
	PENDING_REVIEW_CLEANUP,
	RETAINED_ASSESSMENT,
} from "./validation-runtime.js";

/**
 * Compact kickoff state returned synchronously by the coordinator. This is
 * the contract the `pr_review` tool returns to the LLM and the shape the
 * `/pr-review` command message is built from.
 *
 * NOTE: This deliberately carries NO review report content — only status,
 * reason, and identifying state. Bulky reviewer output stays behind the
 * dispatch result + sidecar/report hygiene.
 */
export interface ReviewKickoffResult {
	cwd?: string;
	outcome?: ReviewOutcome;
	/** "started" | "already-passed" | "in-progress" | "blocked" | "disabled" */
	status: ReviewKickoffStatus;
	/** HEAD sha the kickoff concerns (best-effort; "" if unknown). */
	headSha: string;
	/** Optional base ref explicitly requested (re-review signal). */
	baseRef?: string;
	/** Human/agent-readable explanation (single concise line or short block). */
	message: string;
	/** True iff a background dispatch was actually started this call. */
	started: boolean;
	/** Whether the gate is currently enabled. */
	gateEnabled: boolean;
	/** Current PASS token count (debug only; tokens are sha-scoped). */
	tokenCount: number;
	/** Epoch ms when the background dispatch kicked off (set iff started). */
	startedAt?: number;
	runId?: string;
	run?: ReviewRunSnapshot;
}

export type ReviewKickoffStatus =
	"started" | "already-passed" | "in-progress" | "blocked" | "disabled";

export interface ReviewCoordinatorDeps {
	/** The Pi API, used to emit status/completion messages from the background path. */
	pi: ExtensionAPI;
	/** Resolve the current HEAD sha for a cwd. */
	resolveHeadSha: (cwd: string) => string;
	resolveTarget?: (sessionCwd: string, requested?: string) => string;
	getTargetState?: (state: PrGateState, cwd: string) => PrGateState;
	/** The single shared dispatch instance (command + tool parity). */
	dispatch: {
		dispatch: (input: PrReviewDispatchInput) => Promise<PrReviewDispatchResult>;
	};
}

export interface StartReviewInput {
	/** Optional strict task data; validated before any repository/auth work. */
	brief?: unknown;
	ctx: ExtensionContext;
	cwd?: string;
	state: PrGateState;
	/** Explicit base ref — when set, always treated as an intentional re-review. */
	baseRef?: string;
	/**
	 * Where the kickoff originated. Used only for status message wording; it
	 * does not change gate or stamping behavior, preserving command/tool parity.
	 */
	origin: "command" | "tool";
	/** Admission cancellation only; later tool completion does not cancel background work. */
	signal?: AbortSignal;
}

export interface ReviewCoordinator {
	/**
	 * Synchronous eligibility + kickoff. Returns compact kickoff state and
	 * starts the background dispatch (if eligible). Never throws — failures
	 * surface as `{ status: "blocked", message }`.
	 */
	startReview(input: StartReviewInput): ReviewKickoffResult;
	/** Whether a background review is currently running. */
	isInProgress(): boolean;
	getStatus(cwd?: string): ReviewCoordinatorStatus;
	cancelReview(runId?: string, cwd?: string): ReviewCancelResult;
	resolveTarget(sessionCwd: string, requested?: string): string;
	/** Revoke authority/delivery synchronously; await actual owned cleanup on shutdown. */
	dispose(): Promise<void>;
}

export interface ReviewRunSnapshot {
	version: 1;
	runId: string;
	cwd?: string;
	headSha: string;
	/** Explicit/captured effective base, unknown until dispatch resolves it. */
	baseRef: string | null;
	startedAt: number;
	elapsedMs: number;
	phase:
		| "preparing"
		| "reviewing"
		| "validating"
		| "cancelling"
		| "cleanup-pending"
		| "completed"
		| "cancelled"
		| "failed";
	lastActivity: string;
	completedAt?: number;
	outcome?:
		| "PASS"
		| "ISSUES"
		| "BLOCKED"
		| "ESCALATION"
		| "CANCELLED"
		| "FAILED"
		| "COMPLETED";
}
export interface ReviewCoordinatorStatus {
	version: 1;
	active: ReviewRunSnapshot | null;
	lastTerminal: ReviewRunSnapshot | null;
}
export interface ReviewCancelResult {
	status: "cancelling" | "cancelled" | "no-active" | "mismatched-run";
	message: string;
	run: ReviewRunSnapshot | null;
}

/** One lifetime/authority slot for both bridges, retained until dispatch cleanup. */
export function createReviewCoordinator(
	deps: ReviewCoordinatorDeps,
): ReviewCoordinator {
	let disposed = false;
	type Run = {
		snapshot: ReviewRunSnapshot;
		controller: AbortController;
		state: PrGateState;
		ctx: ExtensionContext;
		monotonicStart: number;
		completion: Promise<void>;
		retainedAssessment?: { discard(): Promise<void> };
	};
	let active: Run | undefined;
	let shutdownCompletion: Promise<void> | undefined;
	let lastTerminal: ReviewRunSnapshot | null = null;
	const snapshot = (run: Run): ReviewRunSnapshot => ({
		...run.snapshot,
		elapsedMs: Math.max(0, Math.floor(performance.now() - run.monotonicStart)),
	});
	const getStatus = (cwd?: string): ReviewCoordinatorStatus => ({
		version: 1,
		active:
			active && (!cwd || active.snapshot.cwd === cwd) ? snapshot(active) : null,
		lastTerminal:
			lastTerminal && (!cwd || lastTerminal.cwd === cwd)
				? { ...lastTerminal }
				: null,
	});
	function setStatus(run: Run, text: string): void {
		if (disposed || active !== run) return;
		try {
			if (run.ctx.hasUI) run.ctx.ui.setStatus("pr-review", text);
		} catch {
			/* UI delivery is not lifecycle authority. */
		}
	}
	/** Local 24h start timestamp, e.g. "16:37", for kickoff messages. */
	function formatStartTime(at: number): string {
		const when = new Date(at);
		const h = `${when.getHours()}`.padStart(2, "0");
		const m = `${when.getMinutes()}`.padStart(2, "0");
		return `${h}:${m}`;
	}
	function send(
		message: Parameters<ExtensionAPI["sendMessage"]>[0],
		triggerTurn: boolean,
	): void {
		try {
			deps.pi.sendMessage(
				message,
				triggerTurn
					? { triggerTurn: true, deliverAs: "followUp" }
					: { triggerTurn: false },
			);
		} catch {
			/* State survives terminal-delivery failure; no duplicate completion. */
		}
	}
	async function finish(
		run: Run,
		result?: PrReviewDispatchResult,
		failed = false,
		cleanupSettled = false,
	): Promise<void> {
		const retained = result?.[RETAINED_ASSESSMENT] ?? run.retainedAssessment;
		if (disposed || active !== run) {
			run.retainedAssessment = retained;
			try {
				await retained?.discard();
			} catch {
				run.snapshot.phase = "cleanup-pending";
				run.snapshot.lastActivity =
					"assessment cleanup failed; owned resources retained";
				// Shutdown suppresses delivery, not ownership. Keep the private capability
				// and completion pending exactly as for failed cancellation cleanup.
				await new Promise<void>(() => {});
			}
			run.retainedAssessment = undefined;
			if (active === run) active = undefined;
			return;
		}
		const cancelled = run.controller.signal.aborted;
		const outcome = cancelled
			? buildReviewOutcome({
					runId: run.snapshot.runId,
					headSha: run.snapshot.headSha,
					expectedCount:
						result?.outcome?.validationStatus === "NOT_APPLICABLE"
							? 0
							: undefined,
					cancelled: true,
					publishEligible: false,
				})
			: (result?.outcome ??
				buildReviewOutcome({
					runId: run.snapshot.runId,
					headSha: run.snapshot.headSha,
					publishEligible: Boolean(result?.stamped && !result.blocked),
					reason: "REVIEW_REFUSED",
				}));
		run.state.lastReviewOutcome = outcome;
		if (cancelled) {
			run.state.tokens.invalidate(run.snapshot.headSha);
			if (retained) {
				run.retainedAssessment = retained;
				try {
					await retained.discard();
				} catch {
					run.snapshot.phase = "cleanup-pending";
					run.snapshot.lastActivity =
						"assessment cleanup failed; owned resources retained";
					setStatus(
						run,
						"PR review: assessment cleanup failed; resources retained",
					);
					await new Promise<void>(() => {});
				}
				run.retainedAssessment = undefined;
				if (disposed || active !== run) {
					if (active === run) active = undefined;
					return;
				}
			}
		}
		const phase = cancelled ? "cancelled" : failed ? "failed" : "completed";
		run.snapshot = {
			...snapshot(run),
			phase,
			completedAt: Date.now(),
			lastActivity: phase,
			outcome: cancelled
				? "CANCELLED"
				: failed
					? "FAILED"
					: result?.escalated
						? "ESCALATION"
						: result?.stamped
							? "PASS"
							: result?.blocked
								? "BLOCKED"
								: result?.report?.status === "ISSUES"
									? "ISSUES"
									: "COMPLETED",
		};
		setStatus(
			run,
			`PR review: ${cancelled ? "cancelled" : failed ? "failed" : result?.stamped ? "PASS" : result?.escalated ? "escalation" : result?.blocked ? "blocked" : "complete"} ${run.snapshot.headSha.slice(0, 8)}`,
		);
		if (!cancelled) run.state.lastRuntimeReceipt = result?.runtimeReceipt;
		lastTerminal = { ...run.snapshot };
		active = undefined; // Cleanup settled; a completion listener may now start a successor.
		send(
			{
				customType: cancelled
					? "pr-review-cancelled"
					: result?.escalated
						? "pr-review-escalation"
						: result?.stamped
							? "pr-review-pass"
							: "pr-review-status",
				content: cancelled
					? "PR review cancelled after cleanup. No PASS retained for this run."
					: failed
						? "PR review gate: review failed; inspect review status and retry."
						: cleanupSettled
							? "PR review cleanup completed. This run remains blocked; retry review. No PASS."
							: (result?.message ?? "PR review completed."),
				display: true,
				details: {
					headSha: run.snapshot.headSha,
					baseRef: run.snapshot.baseRef,
					runId: run.snapshot.runId,
					run: { ...run.snapshot },
					stamped: !cancelled && Boolean(result?.stamped),
					escalated: !cancelled && Boolean(result?.escalated),
					blocked: cancelled || failed || Boolean(result?.blocked),
					verdict: cancelled ? null : (result?.report?.status ?? null),
					confidence: cancelled ? null : (result?.report?.confidence ?? null),
					enabled: run.state.config.enabled,
					tokenCount: run.state.tokens.size,
					runtimeReceipt: cancelled ? null : (result?.runtimeReceipt ?? null),
					outcome,
					...(failed ? { error: "Review dispatch failed." } : {}),
				},
			},
			!cancelled,
		);
	}
	return {
		isInProgress: () => Boolean(active),
		resolveTarget: deps.resolveTarget ?? resolveReviewTarget,
		getStatus,
		cancelReview(runId, cwd) {
			if (!active) {
				const previous =
					lastTerminal?.phase === "cancelled" &&
					(!runId || runId === lastTerminal.runId) &&
					(!cwd || cwd === lastTerminal.cwd);
				return {
					status: previous ? "cancelled" : "no-active",
					message: previous
						? "PR review already cancelled."
						: "No PR review is active.",
					run: previous && lastTerminal ? { ...lastTerminal } : null,
				};
			}
			if (
				(runId && runId !== active.snapshot.runId) ||
				(cwd && cwd !== active.snapshot.cwd)
			)
				return {
					status: "mismatched-run",
					message:
						"The requested run is not the active PR review; nothing cancelled.",
					run: snapshot(active),
				};
			const run = active;
			if (run.snapshot.phase !== "cleanup-pending")
				run.snapshot.phase = "cancelling";
			run.snapshot.lastActivity = "cancellation requested; awaiting cleanup";
			run.state.tokens.invalidate(run.snapshot.headSha);
			run.controller.abort(); // Synchronously revoke authority before returning.
			setStatus(
				run,
				`PR review: cancelling ${run.snapshot.headSha.slice(0, 8)}`,
			);
			return {
				status: "cancelling",
				message:
					"PR review cancellation requested; waiting for cleanup before another review can start.",
				run: snapshot(run),
			};
		},
		dispose() {
			if (shutdownCompletion) return shutdownCompletion;
			disposed = true;
			shutdownCompletion = active?.completion ?? Promise.resolve();
			if (active) {
				if (active.snapshot.phase !== "cleanup-pending") {
					active.snapshot.phase = "cancelling";
					active.snapshot.lastActivity =
						"session shutdown requested; awaiting cleanup";
				}
				active.state.tokens.invalidate(active.snapshot.headSha);
				active.controller.abort();
			}
			lastTerminal = null;
			return shutdownCompletion;
		},
		startReview(input) {
			let { ctx, state } = input;
			const { baseRef, origin } = input;
			let base = {
				cwd: undefined as string | undefined,
				headSha: "",
				baseRef,
				gateEnabled: state.config.enabled,
				tokenCount: state.tokens.size,
			};
			const noDispatchOutcome = () =>
				buildReviewOutcome({
					headSha: base.headSha,
					decisionSource: "PRE_DISPATCH_REFUSAL",
					publishEligible: false,
					reason: input.signal?.aborted
						? "PRE_DISPATCH_ABORT"
						: "PRE_DISPATCH_REFUSAL",
				});
			const blocked = (message: string): ReviewKickoffResult => {
				const outcome = noDispatchOutcome();
				state.lastReviewOutcome = outcome;
				return { ...base, status: "blocked", message, started: false, outcome };
			};
			// Check before HEAD/admission/checkout/auth; background lifetime is explicit.
			if (input.signal?.aborted)
				return blocked(
					"PR review request was already cancelled; nothing started.",
				);
			if (disposed)
				return blocked(
					"PR review gate: session is shutting down; review unavailable.",
				);
			try {
				const reviewBrief = buildReviewBrief(
					ctx.sessionManager?.getBranch() ?? [],
					input.brief,
				);
				const sessionCwd = resolveReviewTarget(ctx.cwd);
				const cwd = (deps.resolveTarget ?? resolveReviewTarget)(
					ctx.cwd,
					input.cwd,
				);
				ctx = { ...ctx, cwd };
				state = deps.getTargetState?.(state, cwd) ?? state;
				const headSha = deps.resolveHeadSha(cwd);
				base = { ...base, cwd, headSha, tokenCount: state.tokens.size };
				// Explicit re-review revokes the requested HEAD even when another run owns the slot.
				if (baseRef && headSha) state.tokens.invalidate(headSha);
				if (active)
					return {
						...base,
						cwd: active.snapshot.cwd,
						tokenCount: active.state.tokens.size,
						headSha: active.snapshot.headSha,
						baseRef: active.snapshot.baseRef ?? undefined,
						status: "in-progress",
						outcome: noDispatchOutcome(),
						message:
							"PR review is already running or cancelling. Wait for cleanup before starting another.",
						started: false,
						runId: active.snapshot.runId,
						run: snapshot(active),
					};
				if (!state.config.enabled)
					return {
						...base,
						status: "disabled",
						outcome: noDispatchOutcome(),
						message:
							"PR gate is disabled. Reviews are not required; publication is not gated.",
						started: false,
					};
				if (!isLinterClean(ctx, sessionCwd))
					return blocked(
						"PR review gate: post-turn linter is not clean. Run /post-turn-linter-run and wait for a clean status before requesting a review.",
					);
				if (!headSha)
					return blocked(
						"PR review gate: could not resolve HEAD sha. Resolve HEAD (commit something) before requesting a review.",
					);
				if (state.tokens.hasPass(headSha) && !baseRef)
					return {
						...base,
						status: "already-passed",
						outcome: cachedReviewOutcome(state, headSha),
						message: `HEAD ${headSha} already has a PASS token. Push/pr_create will be allowed.`,
						started: false,
					};
				let settleRun = () => {};
				const completion = new Promise<void>((resolve) => {
					settleRun = resolve;
				});
				const run: Run = {
					completion,
					controller: new AbortController(),
					state,
					ctx,
					monotonicStart: performance.now(),
					snapshot: {
						version: 1,
						runId: randomUUID(),
						cwd,
						headSha,
						baseRef: baseRef?.slice(0, 256) ?? null,
						startedAt: Date.now(),
						elapsedMs: 0,
						phase: "preparing",
						lastActivity: "preparing review",
					},
				};
				active = run;
				lastTerminal = null;
				state.lastRuntimeReceipt = undefined;
				state.lastReviewOutcome = undefined;
				setStatus(run, `PR review: running ${headSha.slice(0, 8)}`);
				send(
					{
						customType: "pr-review-status",
						content: `PR review started for HEAD ${headSha}${baseRef ? ` against ${baseRef}` : ""}. This runs in the background and may take several minutes. Start time: ${formatStartTime(run.snapshot.startedAt)}.`,
						details: {
							headSha,
							baseRef: baseRef ?? null,
							enabled: state.config.enabled,
							tokenCount: state.tokens.size,
							status: "running",
							startedAt: run.snapshot.startedAt,
							runId: run.snapshot.runId,
							run: snapshot(run),
						},
						display: true,
					},
					false,
				);
				void (async () => {
					try {
						const result = await deps.dispatch.dispatch({
							sessionCwd,
							ctx,
							state,
							pi: deps.pi,
							baseRef,
							isReReview: Boolean(baseRef),
							capturedHeadSha: headSha,
							reviewBrief,
							runId: run.snapshot.runId,
							signal: run.controller.signal,
							onProgress: (progress) => {
								if (disposed || active !== run || run.controller.signal.aborted)
									return;
								run.snapshot.phase = progress.phase;
								run.snapshot.lastActivity =
									progress.phase === "preparing"
										? "preparing review"
										: "review and validation running";
								if (progress.baseRef)
									run.snapshot.baseRef = progress.baseRef.slice(0, 256);
							},
						});
						if (result[PENDING_REVIEW_CLEANUP]) {
							run.state.tokens.invalidate(run.snapshot.headSha);
							run.snapshot.phase = "cleanup-pending";
							run.snapshot.lastActivity = "owned cleanup pending";
							setStatus(run, "PR review: owned cleanup pending");
							await result[PENDING_REVIEW_CLEANUP]?.catch(() => {
								if (!disposed && active === run) {
									run.snapshot.lastActivity =
										"cleanup failed; owned resources retained";
									setStatus(
										run,
										"PR review: cleanup failed; resources retained",
									);
								}
								// A failed cleanup cannot release ownership. Never expose
								// arbitrary adapter/filesystem error text in session status.
								return new Promise<void>(() => {});
							});
						}
						await finish(
							run,
							result,
							false,
							Boolean(result[PENDING_REVIEW_CLEANUP]),
						);
					} catch {
						await finish(run, undefined, true);
					} finally {
						if (active !== run) settleRun();
					}
				})();
				return {
					...base,
					status: "started",
					message: `PR review started for HEAD ${headSha} via ${origin === "tool" ? "pr_review" : "/pr-review"}. It runs in the background through the configured reviewer bridge. Do NOT publish yet — wait for pr-review-pass and verify its HEAD. Start time: ${formatStartTime(run.snapshot.startedAt)}.`,
					started: true,
					startedAt: run.snapshot.startedAt,
					runId: run.snapshot.runId,
					run: snapshot(run),
				};
			} catch (error) {
				return blocked(
					error instanceof ReviewBriefError ||
						error instanceof ReviewTargetError
						? error.message
						: "PR review gate: could not prepare the review; nothing started.",
				);
			}
		},
	};
}
