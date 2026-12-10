import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import {
	checkReviewerPromptBudget,
	createReviewerExecution,
	renderTaskTemplate,
} from "../src/pr-gate/reviewer.js";

const promptsDir = fileURLToPath(
	new URL("../src/pr-gate/prompts", import.meta.url),
);
const literals = [
	"$&",
	"$'",
	"$`",
	"$$",
	"{{TASK}}",
	"{{FILES}}",
	"{{DIFF}}",
	"{{TEST_PLAN}}",
	"{{EXTRA_INSTRUCTIONS}}",
	"π\nmultiline text",
];

describe("literal review prompt substitution", () => {
	for (const field of ["task", "file", "diff", "plan", "extra"] as const) {
		it.each(literals)(`preserves ${field} literal %s`, (literal) => {
			const value = `begin-${field}:${literal}:end-${field}`;
			const result = renderTaskTemplate(
				promptsDir,
				field === "task" ? value : "task",
				[field === "file" ? value : "file"],
				field === "diff" ? value : "diff",
				field === "plan" ? value : "plan",
				field === "extra" ? value : "extra",
			);
			expect(result).toContain(value);
		});
	}
	it("preserves documented defaults for empty optional fields", () => {
		const result = renderTaskTemplate(promptsDir, "", [], "", undefined, "  ");
		expect(result).toContain("(no task description available)");
		expect(result).toContain("(no changed files)");
		expect(result).toContain("(no diff available)");
		expect(result).toContain("(no test execution plan available)");
		expect(result).not.toContain("## Extra Instructions");
	});
	it("budgets the exact rendered string sent to the bound host spawner", async () => {
		const text = literals.join("\n");
		const expected = renderTaskTemplate(
			promptsDir,
			text,
			["file.ts"],
			text,
			text,
			text,
		);
		let received: string | undefined;
		const execution = createReviewerExecution({
			getPromptsDir: () => promptsDir,
			bindHostSpawner: () => async (task) => {
				received = task;
				return {
					report: null,
					rawOutput: "",
					stderr: "inert fixture",
					exitCode: 1,
					timedOut: false,
					command: "no process",
				};
			},
		});
		const config = {
			...PR_REVIEW_CONFIG,
			extraInstructions: text,
			maxReviewerPromptChars: expected.length,
		};
		await execution.runAttempt(
			{
				task: text,
				files: ["file.ts"],
				diff: text,
				testPlan: text,
				cwd: "/fixture",
				config,
			},
			{ cwd: "/fixture" } as never,
		);
		expect(received).toBe(expected);
		expect(checkReviewerPromptBudget(received ?? "", config).actualChars).toBe(
			expected.length,
		);
		received = undefined;
		const result = await execution.runAttempt(
			{
				task: text,
				files: ["file.ts"],
				diff: text,
				testPlan: text,
				cwd: "/fixture",
				config: { ...config, maxReviewerPromptChars: expected.length - 1 },
			},
			{ cwd: "/fixture" } as never,
		);
		expect(result.promptBudgetExceeded).toBe(true);
		expect(received).toBeUndefined();
	});
});
