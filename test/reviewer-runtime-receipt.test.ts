import { describe, expect, it } from "vitest";
import { createReviewerRuntimeReceipt } from "../src/pr-gate/reviewer-runtime-receipt.js";
import { runtimeResultFixture } from "./runtime-receipt-fixtures.js";

describe("diagnostic runtime receipt", () => {
	it("projects observed fallback identity and close evidence without private fields", () => {
		const result = runtimeResultFixture();
		Object.assign(result.startupIdentity, {
			auth: "private fixture credential",
		});
		Object.assign(result.startupIdentity.model, {
			headers: { authorization: "private fixture credential" },
		});
		result.startupIdentity.hashes.secret = "private fixture credential";
		const receipt = createReviewerRuntimeReceipt(
			result,
			"a".repeat(40),
			"actual-base",
		);
		expect(receipt?.startup.model).toEqual({
			provider: "fixture",
			id: "resolved-fallback",
		});
		expect(receipt?.headSha).toBe("a".repeat(40));
		expect(receipt?.baseRef).toBe("actual-base");
		expect(receipt?.lifecycle).toEqual({
			exitCode: 0,
			timedOut: false,
			terminationConfirmed: true,
			reportReceived: true,
		});
		expect(JSON.stringify(receipt)).not.toContain("private fixture");
	});
	it("projects observed Pi 1.10 identity without admitting private fields", () => {
		const result = runtimeResultFixture();
		result.startupIdentity.sdkVersion = "1.10.0";
		Object.assign(result.startupIdentity, {
			auth: "private fixture credential",
		});
		const receipt = createReviewerRuntimeReceipt(result, "head", "base");
		expect(receipt?.startup.sdkVersion).toBe("1.10.0");
		expect(Object.keys(receipt?.startup ?? {}).sort()).toEqual(
			Object.keys(runtimeResultFixture().startupIdentity).sort(),
		);
		expect(JSON.stringify(receipt)).not.toContain("private fixture");
	});
	it("does not infer startup from configuration or reviewer prose", () => {
		const { startupIdentity: _omitted, ...result } = runtimeResultFixture();
		expect(
			createReviewerRuntimeReceipt(result, "head", "base"),
		).toBeUndefined();
	});
	it("retains unknown/failed termination without turning it into successful completion", () => {
		const result = runtimeResultFixture();
		delete result.terminationConfirmed;
		result.report = null;
		result.exitCode = 1;
		result.timedOut = true;
		expect(
			createReviewerRuntimeReceipt(result, "head", "base")?.lifecycle,
		).toEqual({
			exitCode: 1,
			timedOut: true,
			terminationConfirmed: null,
			reportReceived: false,
		});
	});
	it("omits oversized observations without mutating the review result", () => {
		const result = runtimeResultFixture();
		result.startupIdentity.sdkRoot = "x".repeat(20_000);
		expect(
			createReviewerRuntimeReceipt(result, "head", "base"),
		).toBeUndefined();
		expect(result.report?.status).toBe("PASS");
	});
});
