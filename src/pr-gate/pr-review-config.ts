import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ReviewConfig } from "../shared/review-config.js";
import {
	type ReviewerModelIdentity,
	reviewerModelIdentifier,
	selectIndependentReviewerModels,
} from "../shared/reviewer-model-policy.js";
import { CLOSED_REVIEWER_TOOLS } from "./reviewer-closed-session.js";

export type { ReviewerModelIdentity } from "../shared/reviewer-model-policy.js";

/**
 * PR reviewer configuration.
 *
 * Shared PR review limits and legacy tool policy. The reviewer model is
 * selected from the ordered reviewer profile at review time, excluding
 * trusted session authors before any attempt or fallback.
 */
const MODEL_FALLBACKS_PATH = join(
	homedir(),
	".pi",
	"agent",
	"model-fallbacks.json",
);

export interface ResolveReviewerModelConfigOptions {
	configPath?: string;
	readFile?: (path: string) => string;
	/** Active parent-session model, used when the fallback config is unavailable. */
	sessionModel?: ReviewerModelIdentity;
	/** Session-scoped retry candidates, in preference order. */
	sessionFallbackModels?: readonly ReviewerModelIdentity[];
	/** Trusted assistant-message identities from this session branch. */
	authorModels?: readonly ReviewerModelIdentity[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function normalizedModel(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return value.trim() || null;
}

/** Prefer profiles.reviewer; retain worker-profile compatibility. Unknown
 * authors require explicit candidates and are recorded as unknown, never as
 * proven independent. Missing configuration can use distinct scoped models. */
export function resolveReviewerModelConfig(
	options: ResolveReviewerModelConfigOptions = {},
): Pick<ReviewConfig, "model" | "fallbackModels" | "reviewerModelPolicy"> {
	const readFile =
		options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
	let profile: Record<string, unknown> | undefined;
	try {
		const parsed: unknown = JSON.parse(
			readFile(options.configPath ?? MODEL_FALLBACKS_PATH),
		);
		if (isRecord(parsed) && isRecord(parsed.profiles)) {
			const candidate = parsed.profiles.reviewer ?? parsed.profiles.worker;
			if (isRecord(candidate)) profile = candidate;
		}
	} catch {
		/* Missing/malformed owner configuration uses scoped candidates. */
	}
	const primary = normalizedModel(profile?.primary);
	const configured = primary
		? [
				primary,
				...(Array.isArray(profile?.fallbacks)
					? profile.fallbacks
							.map(normalizedModel)
							.filter((value): value is string => value !== null)
					: []),
			]
		: [];
	const candidates = configured.length
		? configured
		: [options.sessionModel, ...(options.sessionFallbackModels ?? [])]
				.map(reviewerModelIdentifier)
				.filter((value): value is string => value !== null);
	return selectIndependentReviewerModels(candidates, [
		options.sessionModel ?? {},
		...(options.authorModels ?? []),
	]);
}

/**
 * PR reviewer configuration.
 *
 * The default `/pr-review` extension path spawns a read-only host child Pi
 * (`src/pr-gate/reviewer.ts`); the orchestrator verifier bridge
 * (`verifier`/`pr-review` via orchestrate, host-side) is opt-in via
 * PI_PR_REVIEW_BRIDGE=orchestrator. Model values are populated by
 * `resolvePrReviewConfig()` at review time.
 */
export const PR_REVIEW_CONFIG: ReviewConfig = {
	// When model-fallbacks.json is unavailable, resolvePrReviewConfig() uses the
	// distinct scoped retry candidates rather than stale source literals.
	model: null,
	fallbackModels: [],
	minChangedLines: 0,
	enabled: true,
	maxReReviewPasses: 1,
	autoFixThreshold: "warning",
	maxTokens: 8192,
	timeoutMs: 45 * 60_000,
	tools: [...CLOSED_REVIEWER_TOOLS],
	allowedBashPatterns: [],
	respectGitignore: true,
	skipFile: ".pi/reviewer.skip",
	allowTestDiscovery: true,
	testDiscoveryCommands: {
		python: ["pytest --collect-only -q"],
		rust: ["cargo test --no-run"],
		go: ["go test -list ."],
		typescript: ["npx vitest run --reporter=dot"],
		javascript: ["npx vitest run --reporter=dot"],
	},
	maxDiffLines: 4000,
	maxChangedLines: 5000,
	/**
	 * Fail-closed reviewer prompt budget in characters. When the rendered
	 * task prompt exceeds this, the reviewer child is never spawned; the
	 * dispatch surfaces an actionable scope-reduction message instead.
	 * Never auto-trim evidence — a PASS must be based on the full diff.
	 * 0 disables the guard (not recommended).
	 */
	maxReviewerPromptChars: 100_000,
	reviewDelayMs: 0,
	// C2 structured diff hunks — ON by default. Adopts the PR-Agent
	// labelled-hunk (__new hunk__ / __old hunk__) diff format so the reviewer
	// can unambiguously separate added vs removed lines.
	useStructuredHunks: true,
	// C5 incremental review — ON by default. Scopes each review to
	// lastPassSha..HEAD (PR-Agent incremental review) instead of the full
	// base..HEAD range, so commits already covered by a prior PASS are not
	// re-reviewed.
	incrementalReview: true,
	// C4 review option toggles. `canSplit` flags changes that are too large
	// or mixed in concern and suggests split points (PR-Agent
	// require_can_be_split_review). Effort estimate / TODO scan stay off.
	reviewOptions: {
		canSplit: true,
	},
};

/** Resolve the default reviewer config immediately before a review starts. */
export function resolvePrReviewConfig(
	options: ResolveReviewerModelConfigOptions = {},
): ReviewConfig {
	return { ...PR_REVIEW_CONFIG, ...resolveReviewerModelConfig(options) };
}

/**
 * Allowed tool names for the PR reviewer. Useful for tests and policy checks.
 */
export const PR_REVIEWER_TOOLS = new Set(PR_REVIEW_CONFIG.tools);

/**
 * Tools that are explicitly forbidden to the PR reviewer child.
 */
export const PR_REVIEWER_FORBIDDEN_TOOLS = new Set([
	"write",
	"edit",
	"hashline_edit",
	"bash",
	// Host-only reviewer (PR #46): the container bridge is revoked; fail closed
	// on accidental re-grant via assertPrReviewerToolPolicy().
	"container_safe",
	"ast_grep_replace",
	"lsp_rename",
	"git_safe",
	"gh_safe",
	"mulch_record",
	"mulch_sync",
	"mulch_learn",
	"seeds_create",
	"seeds_update",
	"seeds_close",
	"seeds_relation",
	"seeds_doctor",
	"seeds_project",
	"seeds_plan_submit",
	"seeds_plan_review",
	"seeds_plan_outcome",
]);

/**
 * Verify that the PR reviewer config does not grant any forbidden tool.
 * Throws if a forbidden tool is present.
 */
export function assertPrReviewerToolPolicy(): void {
	for (const tool of PR_REVIEW_CONFIG.tools) {
		if (PR_REVIEWER_FORBIDDEN_TOOLS.has(tool)) {
			throw new Error(
				`PR reviewer policy violation: forbidden tool "${tool}" in PR_REVIEW_CONFIG.tools`,
			);
		}
	}
}
