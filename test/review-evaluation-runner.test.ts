import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { registerEvaluationOwner } from "../src/pr-gate/review-evaluation-owner.js";
import {
	createEvaluationSmokeRunner,
	type EvaluationOwnership,
	evaluationOwnershipHeld,
	evaluationPromptMetrics,
	settleEvaluationOwnership,
} from "../src/pr-gate/review-evaluation-runner.js";

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}
describe("private evaluator ownership", () => {
	it("waits actual close and every specific capability before fixture release, exactly once", async () => {
		const events: string[] = [];
		const closed = deferred();
		const cap = (name: string) => ({
			discard: async () => {
				events.push(name);
			},
		});
		const owner: EvaluationOwnership = {
			pending: [closed.promise, closed.promise],
			sdk: cap("sdk"),
			assessment: cap("assessment"),
			capture: cap("capture"),
			verifyFixture: async () => {
				events.push("verify-fixture");
			},
			diagnostics: cap("diagnostics"),
			fixture: cap("fixture"),
		};
		const pending = settleEvaluationOwnership(owner);
		expect(settleEvaluationOwnership(owner)).toBe(pending);
		await Promise.resolve();
		expect(events).toEqual([]);
		closed.resolve();
		await pending;
		expect(events).toEqual([
			"sdk",
			"assessment",
			"capture",
			"verify-fixture",
			"diagnostics",
			"fixture",
		]);
		await settleEvaluationOwnership(owner);
		expect(events).toHaveLength(6);
	});
	it("reports exact prompt UTF8 metrics and digests without retaining text", () => {
		const metrics = evaluationPromptMetrics("é".repeat(50000), "system");
		expect(metrics).toMatchObject({
			taskChars: 50000,
			taskBytes: 100000,
			systemChars: 6,
			combinedChars: 50006,
		});
		expect(metrics.taskSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(JSON.stringify(metrics)).not.toContain("é");
	});
	it("refuses absent model policy before any SDK/auth/fixture work and cannot repeat a batch", async () => {
		const run = createEvaluationSmokeRunner("unused", {} as ExtensionAPI, {
			resolveConfig: () => {
				throw new Error("No eligible reviewer");
			},
		});
		await expect(run({} as ExtensionContext)).rejects.toThrow(
			"No eligible reviewer",
		);
		await expect(run({} as ExtensionContext)).rejects.toThrow(
			"owner unavailable",
		);
	});
	it("registers only private commands, starts in background and cancels before shutdown settles", async () => {
		const commands = new Map<
			string,
			{ handler(args: string, ctx: ExtensionContext): Promise<void> }
		>();
		let shutdown!: () => Promise<void>;
		let signal!: AbortSignal;
		const finished = deferred();
		const results: unknown[] = [];
		const pi = {
			registerCommand: (
				name: string,
				command: {
					handler(args: string, ctx: ExtensionContext): Promise<void>;
				},
			) => commands.set(name, command),
			on: (_event: string, callback: () => Promise<void>) => {
				shutdown = callback;
			},
			sendMessage: (message: { details: unknown }) => {
				results.push(message.details);
			},
		} as unknown as ExtensionAPI;
		const port = registerEvaluationOwner(
			pi,
			"unused",
			() => async (_ctx, received) => {
				signal = received as AbortSignal;
				await finished.promise;
				return {
					version: 1,
					kind: "TUNING_SMOKE_ONLY",
					requestedCases: 2,
					attemptedCases: 0,
					heldoutModelCases: 0,
					ownershipHeld: false,
					stopped: true,
					cases: [],
					aggregateCost: "UNKNOWN",
				};
			},
		);
		expect([...commands.keys()]).toEqual([
			"__qg-evaluation-start",
			"__qg-evaluation-cancel",
		]);
		await commands
			.get("__qg-evaluation-start")
			?.handler("", {} as ExtensionContext);
		expect(results).toEqual([]);
		let duplicateFinished = false;
		const duplicate = commands
			.get("__qg-evaluation-start")
			?.handler("", {} as ExtensionContext)
			.then(() => {
				duplicateFinished = true;
			});
		await Promise.resolve();
		expect(duplicateFinished).toBe(false);
		expect(results).toEqual([]);
		let settled = false;
		const pending = shutdown().then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(signal.aborted).toBe(true);
		expect(settled).toBe(false);
		finished.resolve();
		await pending;
		await port.completion();
		await duplicate;
		expect(results).toHaveLength(2);
		await commands
			.get("__qg-evaluation-start")
			?.handler("", {} as ExtensionContext);
		expect(results).toHaveLength(3);
	});
	it("holds all later assets on SDK or retained-assessment rejection without leaking errors", async () => {
		for (const failed of ["sdk", "assessment"]) {
			const events: string[] = [];
			const cap = (name: string) => ({
				discard: async () => {
					events.push(name);
					if (name === failed)
						throw new Error("private path and sensitive failure");
				},
			});
			const owner: EvaluationOwnership = {
				pending: [],
				sdk: cap("sdk"),
				assessment: cap("assessment"),
				capture: cap("capture"),
				diagnostics: cap("diagnostics"),
				fixture: cap("fixture"),
			};
			const pending = settleEvaluationOwnership(owner);
			await expect(pending).rejects.toThrow(
				"Evaluation cleanup unconfirmed; ownership held.",
			);
			expect(evaluationOwnershipHeld()).toBe(true);
			expect(settleEvaluationOwnership(owner)).toBe(pending);
			expect(events).toEqual(
				failed === "sdk" ? ["sdk"] : ["sdk", "assessment"],
			);
		}
	});
});
