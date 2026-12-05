import { describe, expect, it } from "vitest";
import { resolveReviewerModelConfig } from "../src/pr-gate/pr-review-config.js";
import {
	canonicalReviewerModel,
	isEligibleReviewerModel,
	selectIndependentReviewerModels,
} from "../src/shared/reviewer-model-policy.js";

describe("independent reviewer selection", () => {
	it("prefers ordered reviewer candidates and excludes every trusted author canonically", () => {
		const config = resolveReviewerModelConfig({
			readFile: () =>
				JSON.stringify({
					profiles: {
						worker: { primary: "worker/default" },
						reviewer: {
							primary: " Provider/Author ",
							fallbacks: [
								"other/author",
								"Review/First",
								"review/first",
								"Review/Second",
							],
						},
					},
				}),
			sessionModel: { provider: "provider", id: "author" },
			authorModels: [{ provider: "OTHER", id: "AUTHOR" }],
		});
		expect(config.model).toBe("Review/First");
		expect(config.fallbackModels).toEqual(["Review/Second"]);
		expect(config.reviewerModelPolicy?.authors).toEqual([
			"provider/author",
			"other/author",
		]);
		expect(config.reviewerModelPolicy?.excludedCount).toBe(2);
	});

	it("requires explicit models with an honest unknown-author policy", () => {
		const config = selectIndependentReviewerModels(["provider/reviewer"], []);
		expect(config.reviewerModelPolicy.authorIdentity).toBe("unknown");
		expect(() => selectIndependentReviewerModels([], [])).toThrow(
			/CANNOT_REVIEW/,
		);
	});

	it("fails closed when every candidate authored code", () => {
		expect(() =>
			selectIndependentReviewerModels(
				["provider/model", "PROVIDER/MODEL"],
				[{ provider: "provider", id: "model" }],
			),
		).toThrow(/no distinct/);
	});

	it("refuses defaults, malformed identities, and author aliases at the enforcement boundary", () => {
		const { reviewerModelPolicy: policy } = selectIndependentReviewerModels(
			["provider/reviewer"],
			[{ provider: "provider", id: "author" }],
		);
		for (const model of [
			null,
			"provider/author",
			"PROVIDER/AUTHOR",
			"different/unconfigured",
			"https://user:secret@host/model",
			"provider/model\nsecret",
		])
			expect(isEligibleReviewerModel(model, policy)).toBe(false);
		expect(isEligibleReviewerModel("PROVIDER/REVIEWER", policy)).toBe(true);
		expect(canonicalReviewerModel(" provider/model ")).toBe("provider/model");
	});
});
