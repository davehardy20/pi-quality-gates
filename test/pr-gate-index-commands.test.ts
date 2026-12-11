import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import prGateExtension from "../src/pr-gate/index.js";
import type { PrReviewDispatchInput } from "../src/pr-gate/pr-review-dispatch.js";
import { createReviewerRuntimeReceipt } from "../src/pr-gate/reviewer-runtime-receipt.js";
import { runtimeResultFixture } from "./runtime-receipt-fixtures.js";

interface RegisteredCommand {
	description: string;
	handler: (
		args: string | undefined,
		ctx: ExtensionContext,
	) => Promise<void> | void;
}

interface RegisteredTool {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<unknown>;
}

interface SentMessage {
	customType?: string;
	content?: string;
	details?: Record<string, unknown>;
	display?: boolean;
}

function createMockPi(): {
	pi: ExtensionAPI;
	commands: Map<string, RegisteredCommand>;
	tools: Map<string, RegisteredTool>;
	messages: SentMessage[];
	activeTools: string[];
	handlers: Map<string, (...args: unknown[]) => unknown>;
} {
	const commands = new Map<string, RegisteredCommand>();
	const tools = new Map<string, RegisteredTool>();
	const messages: SentMessage[] = [];
	const activeTools = ["orchestrate"];
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const on = vi.fn(
		(event: string, handler: (...args: unknown[]) => unknown) => {
			handlers.set(event, handler);
		},
	);

	const pi = {
		registerCommand: (name: string, command: RegisteredCommand) => {
			commands.set(name, command);
		},
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		},
		getActiveTools: () => activeTools,
		sendMessage: (message: SentMessage) => {
			messages.push(message);
		},
		on,
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI;

	return { pi, commands, tools, messages, activeTools, handlers };
}

function createMockContext(
	setStatus?: ReturnType<typeof vi.fn>,
	branch: unknown[] = [],
): ExtensionContext {
	return {
		cwd: process.cwd(),
		hasUI: Boolean(setStatus),
		ui: { setStatus: setStatus ?? vi.fn() },
		sessionManager: { getBranch: () => branch },
	} as unknown as ExtensionContext;
}

describe("pr-gate command registration", () => {
	it("stores and clears a branch brief passively without echoing it or starting review", async () => {
		const { pi, commands, messages } = createMockPi();
		const dispatch = vi.fn();
		const resolveHeadSha = vi.fn();
		prGateExtension(pi, {
			createPrReviewDispatch: () => ({ dispatch }),
			resolveHeadSha,
		});
		const brief = { version: 1, task: "Private task" };
		await commands
			.get("pr-review-brief")
			?.handler(JSON.stringify(brief), createMockContext());
		expect(pi.appendEntry).toHaveBeenCalledWith("pr-review-brief", {
			version: 1,
			brief,
		});
		expect(messages.at(-1)?.content).toContain("stored");
		expect(messages.at(-1)?.content).not.toContain("Private task");
		await commands
			.get("pr-review-brief")
			?.handler("clear", createMockContext());
		expect(pi.appendEntry).toHaveBeenLastCalledWith("pr-review-brief", {
			version: 1,
			brief: null,
		});
		await commands
			.get("pr-review-brief")
			?.handler('{"version":2,"task":"secret"}', createMockContext());
		await commands
			.get("pr-review-brief")
			?.handler("x".repeat(16 * 1024 + 1), createMockContext());
		expect(pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(messages.at(-1)?.content).toContain("refused");
		expect(dispatch).not.toHaveBeenCalled();
		expect(resolveHeadSha).not.toHaveBeenCalled();
	});
	it("tool explicit brief replaces prepared intent while ordinary slash baseRef remains unchanged", async () => {
		const { pi, commands, tools } = createMockPi();
		const dispatch = vi.fn(async (_input: unknown) => ({
			report: null,
			stamped: false,
			escalated: false,
			blocked: true,
			message: "fixture",
		}));
		prGateExtension(pi, {
			createPrReviewDispatch: () => ({ dispatch }),
			resolveHeadSha: () => "a".repeat(40),
		});
		const ctx = createMockContext(undefined, [
			{
				type: "custom",
				customType: "pr-review-brief",
				id: "prepared",
				data: { version: 1, brief: { version: 1, task: "Prepared task" } },
			},
		]);
		await commands.get("pr-review")?.handler("origin/main", ctx);
		expect(dispatch.mock.calls[0][0]).toMatchObject({
			baseRef: "origin/main",
			reviewBrief: { json: expect.stringContaining('"task":"Prepared task"') },
		});
		await Promise.resolve();
		await tools
			.get("pr_review")
			?.execute(
				"tool",
				{ baseRef: "master", brief: { version: 1, task: "Explicit task" } },
				undefined,
				undefined,
				ctx,
			);
		expect(dispatch.mock.calls[1][0]).toMatchObject({
			baseRef: "master",
			reviewBrief: { json: expect.stringContaining('"task":"Explicit task"') },
		});
	});

	it("reports active host work and cancels it through the separate slash command", async () => {
		const { pi, commands, messages } = createMockPi();
		let complete: (result: unknown) => void = () => {};
		const dispatch = vi.fn(
			() =>
				new Promise<never>((resolve) => {
					complete = resolve as never;
				}),
		);
		prGateExtension(pi, {
			createPrReviewDispatch: () => ({ dispatch }),
			resolveHeadSha: () => "a".repeat(40),
		});
		const ctx = createMockContext();
		await commands.get("pr-review")?.handler("base", ctx);
		await commands.get("pr-review-status")?.handler("", ctx);
		expect(messages.at(-1)?.content).toContain("Active PR review:");
		expect(messages.at(-1)?.content).not.toContain(
			"Pending /pr-review requests: none",
		);
		expect(messages.at(-1)?.details?.reviewState).toMatchObject({
			active: { headSha: "a".repeat(40), baseRef: "base", phase: "preparing" },
		});
		await commands.get("pr-review-cancel")?.handler("", ctx);
		expect(messages.at(-1)?.details?.status).toBe("cancelling");
		complete({
			report: null,
			stamped: true,
			blocked: false,
			escalated: false,
			message: "late",
		});
		await Promise.resolve();
		await commands.get("pr-review-status")?.handler("", ctx);
		expect(messages.at(-1)?.details?.reviewState).toMatchObject({
			active: null,
			lastTerminal: { phase: "cancelled" },
		});
		expect(
			messages.some((message) => message.customType === "pr-review-pass"),
		).toBe(false);
	});
	it("retains bounded runtime evidence in completion and status without another review", async () => {
		const { pi, commands, messages } = createMockPi();
		const runtimeReceipt = createReviewerRuntimeReceipt(
			runtimeResultFixture(),
			"a".repeat(40),
			"base",
		);
		const dispatch = vi.fn(async () => ({
			report: runtimeResultFixture().report,
			stamped: true,
			escalated: false,
			blocked: false,
			message: "fixture PASS",
			runtimeReceipt,
		}));
		prGateExtension(pi, {
			createPrReviewDispatch: () => ({ dispatch }),
			resolveHeadSha: () => "a".repeat(40),
		});
		const ctx = createMockContext(undefined, [
			{
				type: "custom_message",
				customType: "post-turn-linter-status",
				details: { status: "clean" },
			},
		]);
		await commands.get("pr-review")?.handler("base", ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			messages.find((m) => m.customType === "pr-review-pass")?.details
				?.runtimeReceipt,
		).toEqual(runtimeReceipt);
		await commands.get("pr-review-status")?.handler("", ctx);
		expect(dispatch).toHaveBeenCalledOnce();
		expect(messages.at(-1)?.details?.runtimeReceipt).toEqual(runtimeReceipt);
		expect(messages.at(-1)?.content).toContain("resolved-fallback");
		expect(messages.at(-1)?.content).toContain("not attestation");
		const rerun = commands.get("pr-review")?.handler("base", ctx);
		const status = commands.get("pr-review-status")?.handler("", ctx);
		expect(messages.at(-1)?.details?.runtimeReceipt).toBeNull();
		await Promise.all([rerun, status]);
	});
	it("registers /pr-review-status as a real status command", async () => {
		const { pi, commands, messages } = createMockPi();
		prGateExtension(pi);

		const command = commands.get("pr-review-status");
		expect(command).toBeDefined();

		await command?.handler("", createMockContext());

		expect(messages.at(-1)?.customType).toBe("pr-review-status");
		expect(messages.at(-1)?.content).toContain("HEAD has PASS");
	});

	it("does not register the retired turn_end auto-review trigger", () => {
		const { pi } = createMockPi();
		prGateExtension(pi);

		expect(pi.on).not.toHaveBeenCalledWith("turn_end", expect.any(Function));
	});

	it("registers the agent-callable pr_review custom tool over the shared coordinator", () => {
		const { pi, tools } = createMockPi();
		prGateExtension(pi);

		const tool = tools.get("pr_review");
		expect(tool).toBeDefined();
		expect(tool?.name).toBe("pr_review");
		expect(tool?.promptSnippet).toContain("pr_review");
		expect(tool?.promptGuidelines?.length).toBeGreaterThan(0);
		expect(typeof tool?.execute).toBe("function");
	});

	it("/pr-review and pr_review share one coordinator (command kickoff then tool in-progress)", async () => {
		const { pi, commands, tools } = createMockPi();
		const sendMessage = vi.spyOn(pi, "sendMessage");
		let resolveDispatch: (value: unknown) => void = () => {};
		const dispatch = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveDispatch = resolve;
				}),
		);
		prGateExtension(pi, {
			resolveHeadSha: () => "shared HEAD",
			createPrReviewDispatch: () => ({ dispatch }) as never,
		});

		const command = commands.get("pr-review");
		expect(command).toBeDefined();
		await command?.handler("", createMockContext());
		expect(dispatch).toHaveBeenCalledTimes(1);

		// The tool must observe the SAME in-progress guard: a tool kickoff now
		// reports in-progress rather than starting a second review.
		const tool = tools.get("pr_review");
		const execResult = (await tool?.execute(
			"t1",
			{},
			undefined,
			undefined,
			createMockContext(),
		)) as {
			details: { status: string };
		};
		expect(execResult.details.status).toBe("in-progress");
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(sendMessage).toHaveBeenCalledTimes(2);
		for (const call of sendMessage.mock.calls) {
			expect(call[1]).toEqual({ triggerTurn: false });
		}

		resolveDispatch({
			report: null,
			stamped: true,
			escalated: false,
			blocked: false,
			message: "ok",
		});
		await new Promise((r) => setTimeout(r, 0));
	});

	it("treats /pr-review status as a status alias, not a base ref", async () => {
		const { pi, commands, messages } = createMockPi();
		prGateExtension(pi);

		const command = commands.get("pr-review");
		expect(command).toBeDefined();

		await command?.handler("status", createMockContext());

		expect(messages.at(-1)?.customType).toBe("pr-review-status");
		expect(messages.at(-1)?.content).toContain("PR gate enabled");
		expect(messages.at(-1)?.content).not.toContain("git diff");
	});

	it("starts /pr-review in the background and updates UI status", async () => {
		const { pi, commands, messages } = createMockPi();
		const setStatus = vi.fn();
		let resolveDispatch: (value: unknown) => void = () => {};
		const dispatch = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveDispatch = resolve;
				}),
		);

		prGateExtension(pi, {
			resolveHeadSha: () => "abc123 HEAD_SHA_FIXTURE",
			createPrReviewDispatch: () => ({ dispatch }) as never,
		});

		const command = commands.get("pr-review");
		expect(command).toBeDefined();

		await command?.handler("", createMockContext(setStatus));

		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(messages.at(-1)?.customType).toBe("pr-review-status");
		expect(messages.at(-1)?.content).toContain("PR review started");
		expect(setStatus).toHaveBeenCalledWith(
			"pr-review",
			expect.stringContaining("running"),
		);

		resolveDispatch({
			report: null,
			stamped: false,
			escalated: false,
			blocked: true,
			message: "done",
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(messages.at(-1)?.content).toBe("done");
		expect(setStatus).toHaveBeenLastCalledWith(
			"pr-review",
			expect.stringContaining("blocked"),
		);
	});

	it("does not start a review when the linter is not clean", async () => {
		const { pi, commands, messages } = createMockPi();
		const setStatus = vi.fn();
		const dispatch = vi.fn();

		prGateExtension(pi, {
			createPrReviewDispatch: () => ({ dispatch }) as never,
		});

		const command = commands.get("pr-review");
		expect(command).toBeDefined();

		const branch = [
			{
				type: "custom_message",
				customType: "post-turn-linter-status",
				details: { status: "findings" },
			},
		];
		await command?.handler("", createMockContext(setStatus, branch));

		expect(dispatch).not.toHaveBeenCalled();
		expect(messages.at(-1)?.customType).toBe("pr-review-status");
		expect(messages.at(-1)?.content).toContain("linter is not clean");
		expect(messages.some((m) => m.content?.includes("PR review started"))).toBe(
			false,
		);
	});
});

describe("pr-gate session shutdown", () => {
	it("cancels the orchestrator and clears tokens before awaiting coordinator cleanup", async () => {
		const { pi, commands, handlers, messages } = createMockPi();
		let input: PrReviewDispatchInput | undefined;
		let resolveDispatch: (value: unknown) => void = () => {};
		const orchesDispose = vi.fn(() =>
			resolveDispatch({
				report: null,
				stamped: false,
				escalated: false,
				blocked: true,
				message: "cancelled",
			}),
		);
		prGateExtension(pi, {
			reviewerBridgeMode: "orchestrator",
			resolveHeadSha: () => "a".repeat(40),
			createOrchestratorReviewerExecution: () => ({
				reviewerExecution: {
					runAttempt: async () => {
						throw new Error("Unused fixture port");
					},
				},
				handleToolResult: () => false,
				pendingCount: () => 0,
				getStatus: () => ({ pending: [], lastDiagnostic: null }),
				dispose: orchesDispose,
			}),
			createPrReviewDispatch: () =>
				({
					dispatch: async (value: PrReviewDispatchInput) => {
						input = value;
						value.state.tokens.stampPass({
							sha: "b".repeat(40),
							passedAt: 1,
							reportStatus: "PASS",
						});
						return new Promise((resolve) => {
							resolveDispatch = resolve;
						});
					},
				}) as never,
		});
		await commands.get("pr-review")?.handler("", createMockContext());
		const count = messages.length;
		const shutdown = handlers.get("session_shutdown")?.();
		expect(orchesDispose).toHaveBeenCalledOnce();
		expect(input?.signal?.aborted).toBe(true);
		expect(input?.state.tokens.size).toBe(0);
		await shutdown;
		expect(messages).toHaveLength(count);
	});

	it("registers cleanup and suppresses late review completion delivery", async () => {
		const { pi, commands, messages, handlers } = createMockPi();
		let resolveDispatch: (value: unknown) => void = () => {};
		const dispatch = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveDispatch = resolve;
				}),
		);
		prGateExtension(pi, {
			resolveHeadSha: () => "shutdown-head",
			createPrReviewDispatch: () => ({ dispatch }) as never,
		});
		await commands.get("pr-review")?.handler("", createMockContext());
		expect(dispatch).toHaveBeenCalledTimes(1);
		const messageCountBeforeShutdown = messages.length;

		const shutdown = handlers.get("session_shutdown")?.();
		resolveDispatch({
			report: null,
			stamped: false,
			escalated: false,
			blocked: true,
			message: "late completion must not be delivered",
		});
		await shutdown;

		expect(messages).toHaveLength(messageCountBeforeShutdown);
		expect(messages.some((m) => m.content?.includes("late completion"))).toBe(
			false,
		);
	});
});

describe("pr-gate reviewer bridge selection", () => {
	// The host bridge spawns a headless child Pi directly and returns its report;
	// it never routes through `orchestrate`, so it registers no tool_result
	// handler. The orchestrator bridge (container) is opt-in.
	function withEnv<T>(value: string | undefined, fn: () => T): T {
		const prev = process.env.PI_PR_REVIEW_BRIDGE;
		if (value === undefined) delete process.env.PI_PR_REVIEW_BRIDGE;
		else process.env.PI_PR_REVIEW_BRIDGE = value;
		try {
			return fn();
		} finally {
			if (prev === undefined) delete process.env.PI_PR_REVIEW_BRIDGE;
			else process.env.PI_PR_REVIEW_BRIDGE = prev;
		}
	}

	it("defaults to the host reviewer bridge (no tool_result handler)", () => {
		withEnv(undefined, () => {
			const { pi, handlers, tools } = createMockPi();
			prGateExtension(pi);

			expect(handlers.has("tool_result")).toBe(false);
			expect(handlers.has("session_shutdown")).toBe(true);
			expect(tools.get("pr_review")).toBeDefined();
		});
	});

	it("selects the orchestrator bridge when PI_PR_REVIEW_BRIDGE=orchestrator", () => {
		withEnv("orchestrator", () => {
			const { pi, handlers } = createMockPi();
			prGateExtension(pi);

			expect(handlers.has("tool_result")).toBe(true);
		});
	});

	it("reviewerBridgeMode dep overrides PI_PR_REVIEW_BRIDGE", () => {
		withEnv("orchestrator", () => {
			const { pi, handlers } = createMockPi();
			prGateExtension(pi, { reviewerBridgeMode: "host" });

			expect(handlers.has("tool_result")).toBe(false);
		});
	});
});
