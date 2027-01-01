import {
	parseReviewBrief,
	REVIEW_BRIEF_BYTES,
	REVIEW_BRIEF_ENTRY,
} from "./review-brief.js";
import {
	OUTCOMES_BY_TOKEN,
	type OutcomeRegistry,
	type ReviewOutcome,
} from "./review-outcome.js";
import {
	parseReviewArgs,
	resolveReviewTarget,
	reviewGit,
	reviewGitRoot,
} from "./review-target.js";
/**
 * pr-gate extension entry — wires the push gate hook and /pr-review command
 * into a Pi extension.
 *
 * ACTOR SEPARATION (firm):
 *  - This module ONLY registers the veto hook + the /pr-review command.
 *  - It NEVER calls gh_safe / git_safe push/pr_create itself.
 *  - The main agent remains the sole publisher; this gate only vetoes.
 *
 * Loop (driven by the main agent, not by this extension):
 *   agent calls gh_safe pr_create/push
 *     -> tool_call hook vetoes (no PASS token) with a steer
 *     -> agent runs /pr-review
 *     -> review dispatch runs the configured PR reviewer
 *     -> on PASS, token stamped; agent retries the push; hook allows
 *     -> on ISSUES, agent fixes -> lint-clean -> re-review
 *     -> on CRITICAL security, escalate for human ack
 */

import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { decidePushGate } from "./gate-decision.js";
import { createImmutableReviewerExecution } from "./immutable-review-checkout.js";
import {
	createOrchestratorReviewerExecution,
	type OrchestratorReviewDeadlineAdapter,
	type OrchestratorReviewerExecutionBridge,
} from "./orchestrator-reviewer-execution.js";
import {
	createPassTokenStore,
	type PassTokenStore,
} from "./pass-token-store.js";
import { assertPrReviewerToolPolicy } from "./pr-review-config.js";
import { createPrReviewDispatch } from "./pr-review-dispatch.js";
import { createPrReviewToolDefinition } from "./pr-review-tool.js";
import {
	DEFAULT_GATED_ACTIONS,
	registerPushGateHook,
} from "./push-gate-hook.js";
import {
	createReviewCoordinator,
	type ReviewCoordinator,
	type ReviewKickoffResult,
} from "./review-coordinator.js";
import { createReviewerExecution, type ReviewerExecution } from "./reviewer.js";
import type { ReviewerRuntimeReceipt } from "./reviewer-runtime-receipt.js";
import { createSdkReviewerLauncher } from "./reviewer-sdk-spawn.js";

export interface PrGateConfig {
	/** Whether the push gate is active. Default: true. */
	enabled: boolean;
	/** Mutating actions to gate. Default: push + pr_create. */
	gatedActions: ReadonlySet<string>;
	/**
	 * Opt-in below-threshold auto-PASS (C6). When true, a review that returns
	 * only NIT-level findings (no CRITICAL/WARNING) and an explicit test-execution PASS
	 * auto-stamps a PASS token instead of blocking. Default OFF — the gate
	 * fails closed on ISSUES. See `decidePushGate` / `autoPassOnNitOnly`.
	 */
	autoPassOnNitOnly?: boolean;
}

export const DEFAULT_PR_GATE_CONFIG: PrGateConfig = {
	enabled: true,
	gatedActions: DEFAULT_GATED_ACTIONS,
	autoPassOnNitOnly: false,
};

/**
 * Resolve the current HEAD sha. Returns "" if unknown (the hook fails closed
 * on empty). Kept here so tests can inject a fake without spawning git.
 */
export function resolveHeadSha(cwd: string): string {
	try {
		const sha = reviewGit(cwd, ["rev-parse", "HEAD"]);
		return sha || "";
	} catch {
		return "";
	}
}

export interface PrGateState extends OutcomeRegistry {
	/** Latest bounded local decision observations; never an authority source. */
	lastReviewOutcome?: ReviewOutcome;
	/** Latest completed SDK PASS observation; cleared on review start/reload. */
	lastRuntimeReceipt?: ReviewerRuntimeReceipt;
	tokens: PassTokenStore;
	config: PrGateConfig;
}

export function createPrGateState(
	config: Partial<PrGateConfig> = {},
): PrGateState {
	return {
		tokens: createPassTokenStore(),
		[OUTCOMES_BY_TOKEN]: new WeakMap(),
		config: { ...DEFAULT_PR_GATE_CONFIG, ...config },
	};
}

const targetStates = new WeakMap<PrGateState, Map<string, PrGateState>>();
/** Each worktree owns independent tokens, incremental baseline and outcome cache. */
export function repositoryReviewState(
	state: PrGateState,
	cwd: string,
): PrGateState {
	let root: string;
	try {
		root = reviewGitRoot(cwd);
	} catch {
		return state;
	}
	let states = targetStates.get(state);
	if (!states) {
		states = new Map();
		targetStates.set(state, states);
	}
	let target = states.get(root);
	if (!target) {
		target = createPrGateState();
		target.config = state.config;
		states.set(root, target);
	}
	return target;
}
function clearRepositoryStates(state: PrGateState): void {
	for (const target of targetStates.get(state)?.values() ?? [])
		target.tokens.clear();
	targetStates.delete(state);
}

interface ReviewerBridgeStatus {
	pending: ReadonlyArray<{ requestId: string; headSha: string }>;
	lastDiagnostic: {
		at: number;
		requestId: string | null;
		headSha: string | null;
		kind: string;
		detail: string;
	} | null;
}

function sendPrReviewStatus(
	pi: ExtensionAPI,
	state: PrGateState,
	ctx: ExtensionContext,
	reviewerBridge?: { getStatus: () => ReviewerBridgeStatus },
	coordinator?: ReviewCoordinator,
): void {
	ctx = { ...ctx, cwd: resolveReviewTarget(ctx.cwd) };
	state = repositoryReviewState(state, ctx.cwd);
	const headSha = resolveHeadSha(ctx.cwd);
	const hasPass = headSha ? state.tokens.hasPass(headSha) : false;
	const status = reviewerBridge?.getStatus();
	const reviewState = coordinator?.getStatus(ctx.cwd);
	const pendingLines: string[] = [];
	if (reviewState?.active) {
		const run = reviewState.active;
		pendingLines.push(
			`Active PR review: ${run.runId} (HEAD ${run.headSha}, phase ${run.phase}, elapsed ${run.elapsedMs} ms)`,
		);
	}
	if (status && status.pending.length > 0) {
		pendingLines.push(
			"Pending /pr-review requests:",
			...status.pending.map(
				(p) =>
					`- ${p.requestId} (HEAD ${p.headSha.slice(0, 12) || "(unknown)"})`,
			),
		);
	} else if (!reviewState?.active) {
		pendingLines.push("Pending /pr-review requests: none");
	}
	const diagnosticLines: string[] = [];
	if (status?.lastDiagnostic) {
		const d = status.lastDiagnostic;
		diagnosticLines.push(
			"Last reviewer observation:",
			`- kind: ${d.kind}`,
			`- HEAD: ${d.headSha?.slice(0, 12) || "(unknown)"}`,
			`- request: ${d.requestId ?? "(none)"}`,
			`- detail: ${d.detail}`,
		);
	}
	pi.sendMessage({
		customType: "pr-review-status",
		content: [
			`PR gate enabled: ${state.config.enabled}`,
			`Repository: ${ctx.cwd}`,
			`HEAD sha: ${headSha || "(unknown)"}`,
			`HEAD has PASS: ${hasPass}`,
			`Total PASS tokens: ${state.tokens.size}`,
			...pendingLines,
			...diagnosticLines,
			...(reviewState?.lastTerminal
				? [
						`Last PR review: ${reviewState.lastTerminal.runId} ${reviewState.lastTerminal.phase} (${reviewState.lastTerminal.elapsedMs} ms)`,
					]
				: []),
			...(state.lastRuntimeReceipt
				? [
						"Last SDK runtime receipt (diagnostic only; not attestation):",
						JSON.stringify(state.lastRuntimeReceipt),
					]
				: []),
			state.config.enabled
				? "Run /pr-review to request a PASS token for the current HEAD."
				: "Reviews are not required while the gate is disabled.",
		].join("\n"),
		display: true,
		details: {
			cwd: ctx.cwd,
			headSha,
			hasPass,
			enabled: state.config.enabled,
			tokenCount: state.tokens.size,
			pendingRequests: status?.pending ?? [],
			reviewState: reviewState ?? null,
			lastDiagnostic: status?.lastDiagnostic ?? null,
			runtimeReceipt: state.lastRuntimeReceipt ?? null,
			outcome: state.lastReviewOutcome ?? null,
		},
	});
}

/**
 * PR reviewer execution bridge. The review is read-only, so the default `host`
 * bridge starts a fixed SDK worker that runs validation (e.g. run_typecheck)
 * against the repository checkout, where dependencies already live. The
 * Apple container sandbox is reserved for mutating workers; PI_PR_REVIEW_BRIDGE=orchestrator
 * opts into a host-side orchestrator verifier child instead (see mx-87a9dd,
 * .pi-6068 — container reviewer remains out of scope until sandboxed
 * review execution is real).
 */
export type PrReviewerBridgeMode = "host" | "orchestrator";

/** Resolve the shipped reviewer prompts directory (src/pr-gate/prompts). */
function getPromptsDir(): string {
	return fileURLToPath(new URL("./prompts", import.meta.url));
}

function resolveReviewerBridgeMode(
	override?: PrReviewerBridgeMode,
): PrReviewerBridgeMode {
	if (override === "host" || override === "orchestrator") return override;
	const fromEnv = (process.env.PI_PR_REVIEW_BRIDGE ?? "").trim().toLowerCase();
	return fromEnv === "orchestrator" ? "orchestrator" : "host";
}

export interface PrGateExtensionDeps {
	createPrReviewDispatch?: typeof createPrReviewDispatch;
	/** Inert test seams; never resolved from repository settings. */
	createReviewerExecution?: typeof createReviewerExecution;
	createOrchestratorReviewerExecution?: typeof createOrchestratorReviewerExecution;
	createSdkReviewerLauncher?: typeof createSdkReviewerLauncher;
	/** Override HEAD sha resolution (tests inject a fake without spawning git). */
	resolveHeadSha?: (cwd: string) => string;
	/**
	 * Force the reviewer bridge (tests). Defaults to PI_PR_REVIEW_BRIDGE or
	 * "host" (read-only review runs on the host; the container sandbox is for
	 * mutating workers).
	 */
	reviewerBridgeMode?: PrReviewerBridgeMode;
	/** Trusted owner-only execution capability; never loaded from repo settings. */
	orchestratorDeadlineAdapter?: OrchestratorReviewDeadlineAdapter;
}

export default function prGateExtension(
	pi: ExtensionAPI,
	deps: PrGateExtensionDeps = {},
): void {
	assertPrReviewerToolPolicy();
	const state = createPrGateState();
	const resolveHead = deps.resolveHeadSha ?? resolveHeadSha;

	registerPushGateHook(pi, {
		tokens: state.tokens,
		getTokens: (input) =>
			repositoryReviewState(
				state,
				typeof input.cwd === "string" ? input.cwd : process.cwd(),
			).tokens,
		getHeadSha: (input) => {
			// Best-effort; the hook fails closed on empty/throw. Prefer the
			// mutating tool call cwd so cross-repo pushes are reviewed/gated
			// against the repo being published, not Pi's process cwd.
			try {
				const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
				return resolveHead(cwd);
			} catch {
				return "";
			}
		},
		enabled: () => state.config.enabled,
		gatedActions: () => state.config.gatedActions,
	});

	const bridgeMode = resolveReviewerBridgeMode(deps.reviewerBridgeMode);
	let orchestratorReviewer: OrchestratorReviewerExecutionBridge | undefined;
	if (bridgeMode === "orchestrator") {
		orchestratorReviewer = (
			deps.createOrchestratorReviewerExecution ??
			createOrchestratorReviewerExecution
		)(pi, {
			deadlineAdapter: deps.orchestratorDeadlineAdapter,
			resolveHeadSha: (cwd) => resolveHead(cwd ?? process.cwd()),
		});
	}
	const reviewerExecution: ReviewerExecution = orchestratorReviewer
		? createImmutableReviewerExecution(orchestratorReviewer.reviewerExecution, {
				requiredOnly: true,
			})
		: createImmutableReviewerExecution(
				(deps.createReviewerExecution ?? createReviewerExecution)({
					getPromptsDir,
					bindHostSpawner: (
						deps.createSdkReviewerLauncher ?? createSdkReviewerLauncher
					)(() => pi.getAllTools()),
				}),
			);

	// The orchestrator bridge is async: it routes review through a follow-up
	// `orchestrate` call and resolves a correlated tool_result. Dispatch alone
	// authorizes PASS after final checkout and deadline guards. The host
	// bridge starts the fixed SDK worker without a Pi CLI/global extension
	// startup and returns its report, so it needs no tool_result listener.
	if (orchestratorReviewer) {
		pi.on("tool_result", (event) => {
			orchestratorReviewer.handleToolResult(event);
		});
	}

	const createDispatch = deps.createPrReviewDispatch ?? createPrReviewDispatch;
	const dispatch = createDispatch({
		getHeadSha: resolveHead,
		...(deps.createPrReviewDispatch ? {} : { reviewerExecution }),
	});

	// Shared review coordinator — the single seam used by BOTH the human
	// `/pr-review` command and the agent-callable `pr_review` custom tool.
	// One dispatch instance, one in-progress guard, one token store, one set
	// of eligibility checks. See src/pr-gate/review-coordinator.ts.
	const coordinator = createReviewCoordinator({
		pi,
		resolveHeadSha: resolveHead,
		resolveTarget: resolveReviewTarget,
		getTargetState: repositoryReviewState,
		dispatch,
	});

	pi.on("session_shutdown", async () => {
		const cleanup = coordinator.dispose();
		orchestratorReviewer?.dispose();
		state.tokens.clear();
		clearRepositoryStates(state);
		await cleanup;
	});

	// Agent-callable custom tool over the SAME coordinator/state. Registered
	// once so the LLM can request the gate-compatible review autonomously.
	pi.registerTool(
		createPrReviewToolDefinition({
			coordinator,
			state,
		}),
	);

	function sendKickoffMessage(result: ReviewKickoffResult): void {
		pi.sendMessage(
			{
				customType: "pr-review-status",
				content: result.message,
				display: true,
				details: {
					headSha: result.headSha,
					baseRef: result.baseRef ?? null,
					status: result.status,
					started: result.started,
					enabled: result.gateEnabled,
					tokenCount: result.tokenCount,
					startedAt: result.startedAt ?? null,
					runId: result.runId ?? null,
					run: result.run ?? null,
					outcome: result.outcome ?? null,
				},
			},
			{ triggerTurn: false },
		);
	}

	pi.registerCommand("pr-review", {
		description:
			"Run a PR review for the current HEAD, then stamp a PASS token if clean. Required before gh_safe push / pr_create when the gate is enabled.",
		handler: async (args, ctx: ExtensionContext) => {
			let parsed: ReturnType<typeof parseReviewArgs>;
			try {
				parsed = parseReviewArgs(args ?? "");
			} catch {
				pi.sendMessage({
					customType: "pr-review-status",
					content:
						"Use /pr-review [baseRef] [--cwd <absolute repository>] [--status].",
					display: true,
				});
				return;
			}
			if (parsed.status) {
				try {
					const cwd =
						parsed.cwd === undefined
							? (coordinator.getStatus().active?.cwd ?? ctx.cwd)
							: coordinator.resolveTarget(ctx.cwd, parsed.cwd);
					sendPrReviewStatus(
						pi,
						state,
						{ ...ctx, cwd },
						orchestratorReviewer,
						coordinator,
					);
				} catch {
					pi.sendMessage({
						customType: "pr-review-status",
						content: "Invalid or disallowed review cwd.",
						display: true,
					});
				}
				return;
			}
			const result = coordinator.startReview({
				ctx,
				state,
				cwd: parsed.cwd,
				baseRef: parsed.positional,
				origin: "command",
			});
			sendKickoffMessage(result);
		},
	});

	pi.registerCommand("pr-review-brief", {
		description:
			"Prepare task context with a strict version=1 JSON brief, or clear it; never starts review or publishes.",
		handler: async (args) => {
			let content: string;
			try {
				const raw = (args ?? "").trim();
				if (Buffer.byteLength(raw, "utf8") > REVIEW_BRIEF_BYTES)
					throw new Error("oversized");
				const brief =
					raw === "clear" ? null : parseReviewBrief(JSON.parse(raw));
				pi.appendEntry(REVIEW_BRIEF_ENTRY, { version: 1, brief });
				content = brief
					? "PR review brief stored for the current branch. Nothing started."
					: "Prepared PR review brief cleared for the current branch. Nothing started.";
			} catch {
				content =
					"PR review brief refused. Use /pr-review-brief with valid bounded version=1 JSON, or clear. Nothing stored or started.";
			}
			pi.sendMessage(
				{ customType: "pr-review-status", content, display: true },
				{ triggerTurn: false },
			);
		},
	});

	pi.registerCommand("pr-review-cancel", {
		description:
			"Cancel this session's active PR review; optional runId protects a successor run.",
		handler: async (args, ctx: ExtensionContext) => {
			let runId: string | undefined;
			let cwd: string | undefined;
			try {
				const parsed = parseReviewArgs(args ?? "");
				runId = parsed.positional;
				if (
					parsed.status ||
					(runId && (runId.length > 128 || /\s/.test(runId)))
				)
					throw new Error("arguments");
				cwd =
					parsed.cwd === undefined
						? undefined
						: coordinator.resolveTarget(ctx.cwd, parsed.cwd);
			} catch {
				pi.sendMessage({
					customType: "pr-review-status",
					content:
						"Use /pr-review-cancel [runId] [--cwd <absolute repository>].",
					display: true,
				});
				return;
			}
			const result = coordinator.cancelReview(runId, cwd);
			pi.sendMessage(
				{
					customType: "pr-review-status",
					content: result.message,
					details: result,
					display: true,
				},
				{ triggerTurn: false },
			);
		},
	});

	pi.registerCommand("pr-review-status", {
		description:
			"Show PR review gate status without running a review or treating status as a base ref.",
		handler: async (args, ctx: ExtensionContext) => {
			try {
				const parsed = parseReviewArgs(args ?? "");
				if (parsed.positional) throw new Error("arguments");
				const cwd =
					parsed.cwd === undefined
						? (coordinator.getStatus().active?.cwd ??
							coordinator.getStatus().lastTerminal?.cwd ??
							ctx.cwd)
						: coordinator.resolveTarget(ctx.cwd, parsed.cwd);
				sendPrReviewStatus(
					pi,
					state,
					{ ...ctx, cwd },
					orchestratorReviewer,
					coordinator,
				);
			} catch {
				pi.sendMessage({
					customType: "pr-review-status",
					content: "Use /pr-review-status [--cwd <absolute repository>].",
					display: true,
				});
			}
		},
	});

	pi.registerCommand("pr-gate-status", {
		description: "Show PR review gate state: enabled, HEAD sha, PASS tokens.",
		handler: async (_args, ctx: ExtensionContext) => {
			const targetState = repositoryReviewState(state, ctx.cwd);
			const headSha = resolveHead(ctx.cwd);
			pi.sendMessage({
				customType: "pr-gate-status",
				content: [
					`PR gate enabled: ${state.config.enabled}`,
					`Gated actions: ${[...state.config.gatedActions].join(", ")}`,
					`HEAD sha: ${headSha || "(unknown)"}`,
					`HEAD has PASS: ${headSha ? targetState.tokens.hasPass(headSha) : false}`,
					`Total PASS tokens: ${targetState.tokens.size}`,
				].join("\n"),
				display: true,
			});
		},
	});

	pi.registerCommand("pr-gate-test-block", {
		description:
			"Simulate a git_safe push tool_call to verify the gate blocks without a PASS token.",
		handler: async (_args, ctx: ExtensionContext) => {
			const targetState = repositoryReviewState(state, ctx.cwd);
			const headSha = resolveHead(ctx.cwd);

			if (!state.config.enabled) {
				pi.sendMessage({
					customType: "pr-gate-test-block",
					content:
						"PR gate test: tool_call would NOT be blocked (gate is disabled).",
					display: true,
					details: {
						headSha,
						enabled: false,
					},
				});
				return;
			}

			const decision = decidePushGate({
				action: "push",
				headSha,
				baseSha: "unknown",
				tokens: targetState.tokens,
			});

			if (decision.verdict === "allow") {
				pi.sendMessage({
					customType: "pr-gate-test-block",
					content:
						"PR gate test: tool_call would NOT be blocked (PASS token present).",
					display: true,
					details: {
						headSha,
						verdict: decision.verdict,
						hasPass: targetState.tokens.hasPass(headSha),
					},
				});
				return;
			}

			pi.sendMessage({
				customType: "pr-gate-test-block",
				content: `PR gate test: tool_call would be BLOCKED.\n${decision.steer ?? decision.reason ?? "PASS required before push."}`,
				display: true,
				details: {
					headSha,
					verdict: decision.verdict,
					hasPass: targetState.tokens.hasPass(headSha),
				},
			});
		},
	});

	pi.registerCommand("pr-gate-toggle", {
		description: "Enable or disable the PR review gate (on|off).",
		handler: async (args, ctx: ExtensionContext) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "on" || arg === "enable") {
				state.config.enabled = true;
			} else if (arg === "off" || arg === "disable") {
				state.config.enabled = false;
			} else {
				state.config.enabled = !state.config.enabled;
			}
			pi.sendMessage({
				customType: "pr-gate-toggle",
				content: `PR gate ${state.config.enabled ? "enabled" : "disabled"}.`,
				display: true,
			});
			void ctx;
		},
	});
}
