import { buildReviewOutcome, type ReviewOutcome } from "./review-outcome.js";
/**
 * Agent-callable `pr_review` custom tool.
 *
 * Exposes the SAME reviewer-bridge workflow that `/pr-review` triggers,
 * so an autonomous agent can request the gate-compatible review without asking
 * a human to run a slash command (plan pl-1461, seed pi-quality-gates-ff15).
 *
 * Design (see review-coordinator.ts for the full rationale):
 *  - `execute` is asynchronous-by-design: it runs the synchronous eligibility
 *    checks through the shared coordinator and returns compact kickoff state.
 *  - It does NOT await the later `orchestrate` tool result — that follow-up
 *    tool call cannot run until the current tool batch completes, so awaiting
 *    would deadlock. The existing matching `tool_result` handler resumes the
 *    dispatch and stamps the exact-HEAD PASS token.
 *  - It is strictly read-only w.r.t. publication: it never calls git_safe,
 *    gh_safe, push, pr_create, update, or merge. Actor separation is enforced
 *    structurally — this tool only requests a review and stamps gate state.
 */

import type {
	AgentToolResult,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PrGateState } from "./index.js";
import type { ReviewBriefInput } from "./review-brief.js";
import type {
	ReviewCoordinator,
	ReviewRunSnapshot,
} from "./review-coordinator.js";

/** Tool result details — compact structured kickoff state for the LLM/UI. */
export interface PrReviewToolDetails {
	cwd?: string;
	outcome?: ReviewOutcome;
	/** "started" | "already-passed" | "in-progress" | "blocked" | "disabled" */
	status: string;
	headSha: string;
	baseRef?: string;
	started: boolean;
	gateEnabled: boolean;
	tokenCount: number;
	/** Epoch ms when the background dispatch kicked off (set iff started). */
	startedAt?: number;
	runId?: string;
	run?: ReviewRunSnapshot;
}

/** TypeBox input schema: an optional base ref for an intentional re-review. */
export const PrReviewToolParams = Type.Object({
	cwd: Type.Optional(
		Type.String({
			description:
				"Explicit absolute or ~/ repository/worktree target; session cwd stays unchanged.",
		}),
	),
	operation: Type.Optional(
		Type.Union([
			Type.Literal("start"),
			Type.Literal("cancel"),
			Type.Literal("status"),
		]),
	),
	runId: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 128,
			description:
				"Optional active run identity for cancellation; prevents cancelling a successor.",
		}),
	),
	brief: Type.Optional(
		Type.Object(
			{
				version: Type.Literal(1),
				task: Type.String({ minLength: 1, maxLength: 8192 }),
				acceptanceCriteria: Type.Optional(
					Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
						maxItems: 20,
					}),
				),
				constraints: Type.Optional(
					Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
						maxItems: 20,
					}),
				),
			},
			{
				additionalProperties: false,
				description:
					"Explicit task and criteria replacing inferred/prepared intent; data only, no additional authority. UTF-8 byte bounds also apply.",
			},
		),
	),
	baseRef: Type.Optional(
		Type.String({
			description:
				"Optional base ref to review against (e.g. origin/main). Supplying a base ref is treated as an intentional re-review and bypasses the already-passed early return.",
		}),
	),
});

export interface PrReviewToolDeps {
	/** The shared coordinator — must be the same instance /pr-review uses. */
	coordinator: ReviewCoordinator;
	/** Shared gate state (tokens + config). */
	state: PrGateState;
}

/**
 * Build the `pr_review` ToolDefinition. The tool is registered once in
 * index.ts; this factory keeps it injectable for tests.
 */
export function createPrReviewToolDefinition(deps: PrReviewToolDeps): {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	parameters: typeof PrReviewToolParams;
	execute: (
		toolCallId: string,
		params: {
			baseRef?: string;
			brief?: ReviewBriefInput;
			operation?: "start" | "cancel" | "status";
			cwd?: string;
			runId?: string;
		},
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<AgentToolResult<PrReviewToolDetails>>;
} {
	const { coordinator, state } = deps;
	return {
		name: "pr_review",
		label: "PR Review",
		description:
			"Request a PR review for the current HEAD via the configured reviewer bridge (default host; orchestrator verifier child via PI_PR_REVIEW_BRIDGE=orchestrator — runs on the host, not in a container) to obtain the PASS token required by the PR gate before git_safe push / gh_safe pr_create. Asynchronous: returns kickoff state; the review completes in the background and emits a pr-review-pass message. Use operation=status to poll the bound run, or operation=cancel with optional runId/cwd to stop an active review and wait for cleanup. Never publishes.",
		promptSnippet:
			"pr_review — request a PR review for the current HEAD via the configured reviewer bridge (default host); required to obtain the PASS token before git_safe push / gh_safe pr_create. Returns kickoff state; wait for the pr-review-pass message before publishing.",
		promptGuidelines: [
			"Provide brief version=1 with task and optional acceptanceCriteria/constraints when available. It replaces inferred intent, never review policy or authority.",
			"Call pr_review before calling git_safe push or gh_safe pr_create; the PR gate blocks publication until the exact HEAD has a PASS token.",
			"pr_review is asynchronous: it returns kickoff state and the review completes in the background. Do NOT call git_safe push / gh_safe pr_create in the same batch — wait for the pr-review-pass message, then re-check before publishing.",
			"Never rely on pr_review to push, create, update, or merge a PR. It only requests review and stamps gate state; you remain the sole publisher.",
			"On pr-review-pass, verify its headSha matches current HEAD and re-check the gate, then resume already-authorized publication; do not wait for another user prompt. A stale PASS grants no authority.",
			"On review failures or findings, triage the report and perform only authorized fixes, validate, commit and re-review as needed. Escalate critical findings and unresolved permission or safety boundaries; review completion grants no new authority.",
			"For NITs, use Pi-Kev when useful or reasoned agent judgment; record a reason for each skipped or deferred item. Re-review when code changes or required gate evidence is missing, not solely to repeat cosmetic feedback.",
		],
		parameters: PrReviewToolParams,
		async execute(
			_toolCallId,
			params,
			signal,
			_onUpdate,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<PrReviewToolDetails>> {
			if (
				signal?.aborted ||
				(params.operation &&
					!["start", "cancel", "status"].includes(params.operation)) ||
				(["cancel", "status"].includes(params.operation ?? "") &&
					(params.baseRef !== undefined || params.brief !== undefined)) ||
				(!["cancel", "status"].includes(params.operation ?? "") &&
					params.runId !== undefined) ||
				(params.runId !== undefined &&
					(typeof params.runId !== "string" ||
						!params.runId.trim() ||
						params.runId.length > 128))
			) {
				return {
					content: [
						{
							type: "text",
							text: "PR review request cancelled or invalid: use start with optional baseRef, or cancel with optional runId.",
						},
					],
					details: {
						status: "blocked",
						outcome: buildReviewOutcome({
							decisionSource: "PRE_DISPATCH_REFUSAL",
							publishEligible: false,
							reason: signal?.aborted
								? "PRE_DISPATCH_ABORT"
								: "PRE_DISPATCH_REFUSAL",
						}),
						headSha: "",
						started: false,
						gateEnabled: state.config.enabled,
						tokenCount: state.tokens.size,
					},
				};
			}
			if (params.operation === "cancel" || params.operation === "status") {
				let cwd: string | undefined;
				try {
					cwd =
						params.cwd === undefined
							? undefined
							: coordinator.resolveTarget(ctx.cwd, params.cwd);
				} catch {
					return {
						content: [
							{
								type: "text",
								text: "Invalid or disallowed review cwd; nothing changed.",
							},
						],
						details: {
							status: "blocked",
							headSha: "",
							started: false,
							gateEnabled: state.config.enabled,
							tokenCount: state.tokens.size,
						},
					};
				}
				if (params.operation === "status") {
					const status = coordinator.getStatus(cwd);
					let run = status.active ?? status.lastTerminal ?? undefined;
					if (params.runId && run?.runId !== params.runId) run = undefined;
					return {
						content: [
							{
								type: "text",
								text: run ? JSON.stringify(run) : "No matching PR review.",
							},
						],
						details: {
							status: run?.phase ?? "no-active",
							headSha: run?.headSha ?? "",
							started: false,
							gateEnabled: state.config.enabled,
							tokenCount: state.tokens.size,
							runId: run?.runId,
							run,
						},
					};
				}
				const result = coordinator.cancelReview(params.runId?.trim(), cwd);
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						status: result.status,
						headSha: result.run?.headSha ?? "",
						started: false,
						gateEnabled: state.config.enabled,
						tokenCount: state.tokens.size,
						runId: result.run?.runId,
						run: result.run ?? undefined,
					},
				};
			}
			const baseRef =
				typeof params?.baseRef === "string" && params.baseRef.trim()
					? params.baseRef.trim()
					: undefined;

			const result = coordinator.startReview({
				ctx,
				cwd: params.cwd,
				state,
				baseRef,
				brief: params.brief,
				origin: "tool",
				signal,
			});

			const details: PrReviewToolDetails = {
				cwd: result.cwd,
				status: result.status,
				outcome: result.outcome,
				headSha: result.headSha,
				baseRef: result.baseRef,
				started: result.started,
				gateEnabled: result.gateEnabled,
				tokenCount: result.tokenCount,
				startedAt: result.startedAt,
				runId: result.runId,
				run: result.run,
			};

			return {
				content: [
					{
						type: "text",
						text: result.message,
					},
				],
				details,
			};
		},
	};
}
