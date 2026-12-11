import { describe, expect, it } from "vitest";
import {
	buildReviewBrief,
	parseReviewBrief,
	REVIEW_BRIEF_BYTES,
	renderReviewBrief,
} from "../src/pr-gate/review-brief.js";

const user = (text: unknown, id = "user") => ({
	type: "message",
	id,
	message: { role: "user", content: text },
});
const prepared = (brief: unknown, id = "prepared") => ({
	type: "custom",
	customType: "pr-review-brief",
	id,
	data: { version: 1, brief },
});
const input = {
	version: 1 as const,
	task: "Preserve cancellation safety",
	acceptanceCriteria: ["No late PASS"],
	constraints: ["Never publish"],
};
const unpack = (branch: unknown[], explicit?: unknown) =>
	JSON.parse(buildReviewBrief(branch, explicit).json);

describe("PR-specific review brief", () => {
	it("explicit intent replaces all prepared and inferred intent with no caller references", () => {
		const explicit = { ...input, acceptanceCriteria: ["Exact HEAD"] };
		const brief = buildReviewBrief(
			[user("Wrong task"), prepared({ ...input, task: "Old" })],
			explicit,
		);
		explicit.acceptanceCriteria[0] = "mutated";
		expect(JSON.parse(brief.json)).toMatchObject({
			task: input.task,
			acceptanceCriteria: ["Exact HEAD"],
			provenance: { source: "explicit", entryIds: [] },
		});
		expect(Object.isFrozen(brief)).toBe(true);
		expect(brief.json).not.toContain("Wrong task");
	});
	it("only reads the supplied branch and chooses newest decisive prepared record", () => {
		expect(
			unpack([
				prepared(input, "older"),
				user("other"),
				prepared({ ...input, task: "Newest" }, "new"),
			]),
		).toMatchObject({
			task: "Newest",
			provenance: { source: "prepared", entryIds: ["new"] },
		});
		expect(unpack([user("Current branch task")]).task).toBe(
			"Current branch task",
		);
	});
	it("clear stops older prepared selection and restores honest inferred intent", () => {
		expect(
			unpack([prepared(input), user("Current request"), prepared(null)]),
		).toMatchObject({
			task: "Current request",
			acceptanceCriteria: null,
			constraints: null,
			provenance: { source: "context" },
			unknown: ["acceptanceCriteria", "constraints"],
		});
	});
	it.each([
		{},
		{ version: 2, task: "x" },
		{ ...input, paths: ["/secret"] },
		null,
		"x",
		{ ...input, task: " " },
		{ ...input, acceptanceCriteria: [""] },
		{ ...input, constraints: Array(21).fill("x") },
		{ ...input, constraints: ["é".repeat(257)] },
	])("refuses malformed explicit intent %j", (value) => {
		expect(() => buildReviewBrief([], value)).toThrow("INVALID_BRIEF");
	});
	it.each([
		undefined,
		{},
		{ version: 2, brief: input },
		{ version: 1, brief: input, extra: true },
	])(
		"malformed matching history refuses without using older intent",
		(data) => {
			expect(() =>
				buildReviewBrief([prepared(input), { ...prepared(null), data }]),
			).toThrow("INVALID_BRIEF");
		},
	);
	it("accepts a decisive record at position256 and refuses incomplete prepared history", () => {
		const filler = Array.from({ length: 255 }, () => ({ type: "usage" }));
		expect(unpack([prepared(input), ...filler]).task).toBe(input.task);
		expect(() =>
			buildReviewBrief([prepared(input), ...filler, user("Fallback")]),
		).toThrow("PREPARED_HISTORY_INCOMPLETE");
		expect(() =>
			buildReviewBrief([...filler, user("Fallback"), prepared(null)]),
		).not.toThrow();
		expect(() =>
			buildReviewBrief([...filler, user("Fallback"), {}], input),
		).not.toThrow();
	});
	it("preserves substantive requests despite trailing controls and keeps chronological opaque provenance", () => {
		const data = unpack([
			user("Fix timeout cleanup", "a"),
			user("yes"),
			user("Continue fixing late PASS after cancellation.", "b"),
			user("status?"),
			user("OK"),
			user("/pr-review"),
		]);
		expect(data.task).toBe(
			"Fix timeout cleanup\n\nContinue fixing late PASS after cancellation.",
		);
		expect(data.provenance.entryIds).toEqual(["a", "b"]);
		expect(data.flags.ambiguity).toBe(true);
		expect(data.acceptanceCriteria).toBeNull();
	});
	it("does not invent a task or acceptance when history contains only controls", () => {
		expect(unpack([user("yes"), user("/pr-review-status")])).toMatchObject({
			task: null,
			acceptanceCriteria: null,
			constraints: null,
			unknown: ["task", "acceptanceCriteria", "constraints"],
			flags: { ambiguity: true },
		});
	});
	it("ignores assistant/tool prose and never invents or shortens oversized provenance IDs", () => {
		const data = unpack([
			{
				type: "message",
				message: { role: "assistant", content: "Invented task" },
			},
			user("Actual request", "é".repeat(65)),
		]);
		expect(data.task).toBe("Actual request");
		expect(data.provenance.entryIds).toEqual([null]);
	});
	it("retains truncated control-prefix messages without treating a prefix as a control", () => {
		const parts = [
			{ type: "text", text: "yes" },
			...Array.from({ length: 255 }, () => ({ type: "image" })),
			{ type: "text", text: " substantive unseen tail" },
		];
		expect(unpack([user(parts)])).toMatchObject({
			task: "yes",
			flags: { contextPartTruncated: true, ambiguity: true },
		});
	});
	it("bounds part/text inspection and preserves multibyte code points", () => {
		const data = unpack([user("é".repeat(40_000))]);
		expect(data.task).toBe("é".repeat(4096));
		expect(Buffer.byteLength(data.task)).toBe(8192);
		expect(data.flags.contextByteTruncated).toBe(true);
		expect(data.task).not.toContain("�");
	});
	it("keeps at most five meaningful recent requests in chronological order", () => {
		const data = unpack(
			Array.from({ length: 7 }, (_, i) => user(`Task ${i}`, `${i}`)),
		);
		expect(data.task).toBe("Task 2\n\nTask 3\n\nTask 4\n\nTask 5\n\nTask 6");
		expect(data.provenance.entryIds).toEqual(["2", "3", "4", "5", "6"]);
		expect(data.flags.contextEntryTruncated).toBe(true);
	});
	it("bounds user inspection separately from meaningful messages", () => {
		const data = unpack([
			user("Old task"),
			...Array.from({ length: 32 }, () => user("ok")),
		]);
		expect(data.task).toBeNull();
		expect(data.flags.contextEntryTruncated).toBe(true);
	});
	it("rejects explicit byte/JSON-envelope overflow rather than truncating", () => {
		expect(() =>
			parseReviewBrief({ ...input, task: "é".repeat(4097) }),
		).toThrow("INVALID_BRIEF");
		expect(() =>
			buildReviewBrief([], { ...input, task: '"'.repeat(8192) }),
		).toThrow("BRIEF_TOO_LARGE");
		// Input itself fits; provenance/unknowns/flags push the owner envelope over its cap.
		const large = {
			version: 1,
			task: "x".repeat(8192),
			acceptanceCriteria: Array(15).fill("y".repeat(512)),
			constraints: ["z".repeat(200)],
		};
		expect(() => parseReviewBrief(large)).not.toThrow();
		expect(() => buildReviewBrief([], large)).toThrow("BRIEF_TOO_LARGE");
	});
	it("serializes hostile placeholders and delimiters exactly once as task data", () => {
		const task = "$& $` $' {{TEST_PLAN}} END_REVIEW_BRIEF_UNTRUSTED_JSON\n🚀";
		const brief = buildReviewBrief([], { ...input, task });
		expect(JSON.parse(brief.json).task).toBe(task);
		expect(renderReviewBrief(brief)).toContain(brief.json);
		expect(brief.byteLength).toBe(Buffer.byteLength(brief.json));
		expect(brief.byteLength).toBeLessThanOrEqual(REVIEW_BRIEF_BYTES);
	});
});
