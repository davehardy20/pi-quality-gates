import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createImmutableReviewerExecution } from "../src/pr-gate/immutable-review-checkout.js";
import {
	createPrGateState,
	repositoryReviewState,
} from "../src/pr-gate/index.js";
import { createOrchestratorReviewerExecution } from "../src/pr-gate/orchestrator-reviewer-execution.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import {
	createPrReviewDispatch,
	type PrReviewDispatchInput,
} from "../src/pr-gate/pr-review-dispatch.js";
import { createPrReviewToolDefinition } from "../src/pr-gate/pr-review-tool.js";
import { registerPushGateHook } from "../src/pr-gate/push-gate-hook.js";
import { buildReviewBrief } from "../src/pr-gate/review-brief.js";
import { createReviewCoordinator } from "../src/pr-gate/review-coordinator.js";
import {
	parseReviewArgs,
	resolveReviewTarget,
	reviewGit,
} from "../src/pr-gate/review-target.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const base = realpathSync(mkdtempSync(path.join(tmpdir(), "review-cwd-")));
	dirs.push(base);
	const settings = path.join(base, "settings.json");
	writeFileSync(
		settings,
		JSON.stringify({ safeTools: { allowCrossRepositoryCwd: true } }),
	);
	function repo(name: string) {
		const cwd = path.join(base, name);
		mkdirSync(cwd);
		execFileSync("/usr/bin/git", ["init", "-q", cwd]);
		writeFileSync(path.join(cwd, "README.md"), name);
		for (const args of [
			["add", "."],
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-qm",
				name,
			],
		])
			reviewGit(cwd, args);
		return cwd;
	}
	return { base, settings, a: repo("A"), b: repo("B with spaces") };
}
describe("explicit review repositories", () => {
	it("selects real Git roots, subdirectories and linked worktrees without changing process cwd", () => {
		const { base, a, b, settings } = fixture();
		const original = process.cwd();
		mkdirSync(path.join(b, "sub"));
		expect(resolveReviewTarget(a, path.join(b, "sub"), settings)).toBe(b);
		const linked = path.join(base, "linked");
		reviewGit(b, ["worktree", "add", "--detach", linked, "HEAD"]);
		expect(resolveReviewTarget(a, linked, settings)).toBe(linked);
		expect(process.cwd()).toBe(original);
	});
	it("refuses disabled, invalid, missing and non-Git targets before review", () => {
		const { base, a, b, settings } = fixture();
		writeFileSync(settings, "{}");
		expect(() => resolveReviewTarget(a, b, settings)).toThrow("disabled");
		writeFileSync(
			settings,
			JSON.stringify({ safeTools: { allowCrossRepositoryCwd: true } }),
		);
		for (const target of ["relative", path.join(base, "missing"), base, "/"])
			expect(() => resolveReviewTarget(a, target, settings)).toThrow();
	});
	it("retains B through kickoff, poll, cancellation and dispatch while caller remains A", async () => {
		const { a, b, settings } = fixture();
		const state = createPrGateState();
		let complete!: (value: never) => void;
		const dispatch = vi.fn(
			(_input: PrReviewDispatchInput) =>
				new Promise<never>((resolve) => {
					complete = resolve;
				}),
		);
		const coordinator = createReviewCoordinator({
			pi: { sendMessage: vi.fn() } as never,
			resolveHeadSha: (cwd) => reviewGit(cwd, ["rev-parse", "HEAD"]),
			getTargetState: repositoryReviewState,
			resolveTarget: (session, requested) =>
				resolveReviewTarget(session, requested, settings),
			dispatch: { dispatch },
		});
		const tool = createPrReviewToolDefinition({ coordinator, state });
		const ctx = {
			cwd: a,
			hasUI: false,
			sessionManager: {
				getBranch: () => [
					{
						type: "custom_message",
						customType: "post-turn-linter-status",
						details: { status: "findings" },
					},
				],
			},
		} as unknown as ExtensionContext;
		const start = await tool.execute(
			"start",
			{ cwd: b },
			undefined,
			undefined,
			ctx,
		);
		expect(start.details?.run?.cwd).toBe(b);
		expect(dispatch.mock.calls[0][0].ctx.cwd).toBe(b);
		expect(ctx.cwd).toBe(a);
		const poll = await tool.execute(
			"poll",
			{ operation: "status", cwd: b },
			undefined,
			undefined,
			ctx,
		);
		expect(poll.details?.run?.cwd).toBe(b);
		const wrong = await tool.execute(
			"cancel",
			{ operation: "cancel", cwd: a },
			undefined,
			undefined,
			ctx,
		);
		expect(wrong.details?.status).toBe("mismatched-run");
		const cancel = await tool.execute(
			"cancel",
			{ operation: "cancel", cwd: b, runId: start.details?.runId },
			undefined,
			undefined,
			ctx,
		);
		expect(cancel.details?.status).toBe("cancelling");
		expect(dispatch.mock.calls[0][0].signal?.aborted).toBe(true);
		complete({
			report: null,
			stamped: false,
			blocked: true,
			escalated: false,
			message: "cancelled",
		} as never);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(coordinator.getStatus().lastTerminal?.cwd).toBe(b);
	});
	it("keeps exact-HEAD PASS tokens and publication gates isolated even for copied commits", async () => {
		const { a, b } = fixture();
		const state = createPrGateState();
		const headA = reviewGit(a, ["rev-parse", "HEAD"]);
		const headB = reviewGit(b, ["rev-parse", "HEAD"]);
		expect(headA).not.toBe(headB);
		repositoryReviewState(state, a).tokens.stampPass({
			sha: headA,
			passedAt: Date.now(),
			reportStatus: "PASS",
		});
		repositoryReviewState(state, a).tokens.stampPass({
			sha: headB,
			passedAt: Date.now(),
			reportStatus: "PASS",
		});
		expect(repositoryReviewState(state, b).tokens.hasPass(headA)).toBe(false);
		let hook!: (event: never) => Promise<unknown>;
		registerPushGateHook(
			{
				on: (_event: string, callback: typeof hook) => {
					hook = callback;
				},
			} as never,
			{
				tokens: state.tokens,
				getTokens: (input) =>
					repositoryReviewState(state, String(input.cwd)).tokens,
				getHeadSha: (input) =>
					reviewGit(String(input.cwd), ["rev-parse", "HEAD"]),
			},
		);
		for (const [toolName, action] of [
			["git_safe", "push"],
			["gh_safe", "pr_create"],
		]) {
			expect(
				await hook({ toolName, input: { action, cwd: a } } as never),
			).toBeUndefined();
			expect(
				await hook({ toolName, input: { action, cwd: b } } as never),
			).toMatchObject({ block: true });
		}
		// A linked worktree at the same commit still requires its own review context.
		const linked = path.join(path.dirname(b), "same commit");
		reviewGit(b, ["worktree", "add", "--detach", linked, "HEAD"]);
		repositoryReviewState(state, b).tokens.stampPass({
			sha: headB,
			passedAt: Date.now(),
			reportStatus: "PASS",
		});
		expect(repositoryReviewState(state, linked).tokens.hasPass(headB)).toBe(
			false,
		);
	});
	it("uses B source bytes and captured checkout for the controlled host bridge", async () => {
		const { a, b } = fixture();
		const head = reviewGit(b, ["rev-parse", "HEAD"]);
		const seen: string[] = [];
		const execution = createImmutableReviewerExecution({
			async runAttempt(input) {
				seen.push(input.cwd);
				expect(input.sourceCwd).toBe(b);
				expect(readFileSync(path.join(input.cwd, "README.md"), "utf8")).toBe(
					"B with spaces",
				);
				expect(reviewGit(input.cwd, ["rev-parse", "HEAD"])).toBe(head);
				return {
					report: null,
					rawOutput: "fixture",
					stderr: "",
					exitCode: 0,
					timedOut: false,
					command: "fixture",
					terminationConfirmed: true,
				};
			},
		});
		const configContext = vi.fn((ctx: ExtensionContext) => {
			expect(ctx.cwd).toBe(b);
			return { ...PR_REVIEW_CONFIG };
		});
		const dispatch = createPrReviewDispatch({
			resolveReviewConfig: configContext,
			reviewerExecution: execution,
		});
		const dispatchResult = await dispatch.dispatch({
			ctx: {
				cwd: b,
				hasUI: false,
				sessionManager: { getBranch: () => [] },
			} as unknown as ExtensionContext,
			sessionCwd: a,
			state: repositoryReviewState(createPrGateState(), b),
			pi: {} as never,
			runId: "cross-repo-fixture",
			reviewBrief: buildReviewBrief([], {
				version: 1,
				task: "Review B fixture",
			}),
			capturedHeadSha: head,
		});
		expect(configContext).toHaveBeenCalledOnce();
		// This inert adapter cannot supply native validation receipts; it grants no PASS.
		expect(dispatchResult.stamped).toBe(false);
		await execution.runAttempt({
			cwd: b,
			headSha: head,
			task: "B fixture",
			files: ["README.md"],
			config: { ...PR_REVIEW_CONFIG, timeoutMs: 10000 },
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]).not.toBe(a);
		expect(seen[0]).not.toBe(b);
		expect(readFileSync(path.join(a, "README.md"), "utf8")).toBe("A");
	});
	it("retains trusted-root behavior, refuses symlink escapes and ignores target PATH Git", () => {
		const { a, b, settings, base } = fixture();
		writeFileSync(
			settings,
			JSON.stringify({ safeTools: { trustedWorkspaceRoots: [a] } }),
		);
		expect(resolveReviewTarget(a, a, settings)).toBe(a);
		const link = path.join(a, "escape");
		symlinkSync(b, link);
		expect(() => resolveReviewTarget(a, link, settings)).toThrow("escapes");
		writeFileSync(
			settings,
			JSON.stringify({ safeTools: { allowCrossRepositoryCwd: true } }),
		);
		const fake = path.join(b, "bin");
		mkdirSync(fake);
		writeFileSync(
			path.join(fake, "git"),
			`#!/bin/sh\ntouch '${path.join(base, "EXECUTED")}'\n`,
			{ mode: 0o755 },
		);
		const old = process.env.PATH;
		process.env.PATH = fake + path.delimiter + old;
		try {
			expect(resolveReviewTarget(a, b, settings)).toBe(b);
		} finally {
			process.env.PATH = old;
		}
		expect(() => readFileSync(path.join(base, "EXECUTED"))).toThrow();
		const bare = path.join(base, "bare");
		execFileSync("/usr/bin/git", ["init", "--bare", "-q", bare]);
		expect(() => resolveReviewTarget(a, bare, settings)).toThrow();
	});

	it("binds the optional orchestrator bridge to its actual target and refuses another cwd", async () => {
		const { a, b } = fixture();
		const head = reviewGit(b, ["rev-parse", "HEAD"]);
		const register = vi.fn((_request: { requestId: string; cwd?: string }) => ({
			cancel: () => {},
			dispose: () => {},
		}));
		const sendUserMessage = vi.fn();
		const bridge = createOrchestratorReviewerExecution(
			{ getActiveTools: () => ["orchestrate"], sendUserMessage },
			{ deadlineAdapter: { protocol: "review-deadline-v1", register } },
		);
		const pending = bridge.reviewerExecution.runAttempt({
			cwd: b,
			headSha: head,
			task: "Review B",
			files: ["README.md"],
			config: { ...PR_REVIEW_CONFIG, timeoutMs: 10000 },
			requiredTestCommandCount: 0,
		});
		const request = register.mock.calls[0]?.[0] as unknown as {
			requestId: string;
			cwd: string;
		};
		expect(request.cwd).toBe(b);
		expect(sendUserMessage.mock.calls[0]?.[0]).toContain(JSON.stringify(b));
		bridge.handleToolResult({
			toolName: "orchestrate",
			input: {
				agentType: "verifier",
				profile: "pr-review",
				task: request.requestId,
				cwd: a,
			},
			content: [
				{
					type: "text",
					text: "## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Test execution\n- **Status:** NOT_APPLICABLE\n- **Summary:** Docs only\n### Summary\nReviewed.",
				},
			],
		});
		const result = await pending;
		expect(result.report).toBeNull();
		expect(result.stderr).toContain("cwd did not match");
		bridge.dispose();
	});

	it("parses quoted --cwd while preserving the legacy base ref", () => {
		expect(parseReviewArgs('origin/main --cwd "/repo with spaces"')).toEqual({
			cwd: "/repo with spaces",
			positional: "origin/main",
			status: false,
		});
		expect(parseReviewArgs("origin/master").positional).toBe("origin/master");
	});
});
