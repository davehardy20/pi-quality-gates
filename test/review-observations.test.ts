import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ASSESSMENT_BYTES,
	type CleanTerminalFacts,
	captureTerminalAssessment,
	isCapturedTerminalAssessment,
} from "../src/pr-gate/review-observations.js";
import {
	ReviewerFailureOutputError,
	writeReviewerAssessment,
} from "../src/pr-gate/reviewer-failure-output.js";
import { redactSecrets } from "../src/shared/report-sidecar.js";

const roots: string[] = [];
const clean: CleanTerminalFacts = {
	role: "assistant",
	stopReason: "stop",
	terminalCount: 1,
	exitCode: 0,
	exitSignal: null,
	terminationConfirmed: true,
	timedOut: false,
	aborted: false,
	outputOverflowed: false,
	processError: false,
	remainingMs: 1000,
};
const text =
	"## Review Report\nSTATUS: PASS\nCONFIDENCE: HIGH\n### Findings\nNone.\n### Summary\nEvidence: https://example.test/proof\napiKey=fixture-secret-123456789";
function required<T>(value: T | undefined): T {
	if (!value) throw new Error("Missing fixture candidate");
	return value;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("supervised terminal assessment provenance and private persistence", () => {
	it.each(["digest", "oversize", "unredacted-copy"])(
		"refuses forged %s sink input without creating a private record",
		async (mode) => {
			const base = realpathSync(
				mkdtempSync(join(tmpdir(), "qg-assessment-invalid-")),
			);
			roots.push(base);
			const original = required(captureTerminalAssessment(text, clean));
			const raw = mode === "oversize" ? "x".repeat(ASSESSMENT_BYTES + 1) : text;
			const forged = {
				...original,
				text: raw,
				sha256:
					mode === "digest"
						? "0".repeat(64)
						: createHash("sha256").update(raw).digest("hex"),
			};
			expect(isCapturedTerminalAssessment(original)).toBe(true);
			expect(isCapturedTerminalAssessment(forged)).toBe(false);
			await expect(
				writeReviewerAssessment(forged, base),
			).rejects.toBeInstanceOf(ReviewerFailureOutputError);
			expect(readdirSync(base)).toEqual([]);
		},
	);
	it("refuses a nonprivate destination and leaves no partial directory", async () => {
		const base = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-assessment-nonprivate-")),
		);
		roots.push(base);
		chmodSync(base, 0o755);
		await expect(
			writeReviewerAssessment(
				required(captureTerminalAssessment(text, clean)),
				base,
			),
		).rejects.toBeInstanceOf(ReviewerFailureOutputError);
		expect(readdirSync(base)).toEqual([]);
	});
	it("signals runtime overflow when redaction expands a bounded terminal above its UTF8 cap", () => {
		const expanded = `${text}\n${"token=xxxxxxxx ".repeat(17_000)}`;
		expect(Buffer.byteLength(expanded)).toBeLessThan(ASSESSMENT_BYTES);
		expect(Buffer.byteLength(redactSecrets(expanded))).toBeGreaterThan(
			ASSESSMENT_BYTES,
		);
		const overflow = vi.fn();
		expect(
			captureTerminalAssessment(expanded, clean, overflow),
		).toBeUndefined();
		expect(overflow).toHaveBeenCalledOnce();
	});

	it("parses exactly selected once-redacted terminal bytes and preserves ordinary evidence URLs", () => {
		const observed = required(captureTerminalAssessment(text, clean));
		expect(observed.report.status).toBe("PASS");
		expect(observed.text).toContain("https://example.test/proof");
		expect(observed.text).not.toContain("fixture-secret");
		expect(observed.sha256).toBe(
			createHash("sha256").update(observed.text).digest("hex"),
		);
		expect(Object.isFrozen(observed.report)).toBe(true);
		expect(Object.isFrozen(observed.report.findings)).toBe(true);
	});
	it.each([
		{ role: "tool" },
		{ stopReason: "toolUse" },
		{ terminalCount: 2 },
		{ terminalCount: 0 },
		{ exitCode: 1 },
		{ exitSignal: "SIGTERM" },
		{ terminationConfirmed: false },
		{ timedOut: true },
		{ aborted: true },
		{ outputOverflowed: true },
		{ processError: true },
		{ remainingMs: 0 },
		{ remainingMs: Number.NaN },
	])("invalid terminal/lifecycle produces no candidate %j", (override) => {
		expect(
			captureTerminalAssessment(text, { ...clean, ...override }),
		).toBeUndefined();
	});
	it("rejects unparseable and UTF8-byte overflow even below the old character limit", () => {
		expect(
			captureTerminalAssessment("earlier tool or stderr text", clean),
		).toBeUndefined();
		const large = `${text}\n${"🚀".repeat(70_000)}`;
		expect(large.length).toBeLessThan(ASSESSMENT_BYTES);
		expect(Buffer.byteLength(large)).toBeGreaterThan(ASSESSMENT_BYTES);
		expect(captureTerminalAssessment(large, clean)).toBeUndefined();
	});
	it("writes only exact assessment and bounded digest metadata with restrictive ownership, then can discard", async () => {
		const base = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-assessment-test-")),
		);
		roots.push(base);
		const observed = required(
			captureTerminalAssessment(`${text}\n${"tail ".repeat(1500)}`, clean),
		);
		const sidecar = await writeReviewerAssessment(observed, base);
		expect(readdirSync(sidecar.directory).sort()).toEqual([
			"assessment.json",
			"assessment.md",
		]);
		expect(readFileSync(join(sidecar.directory, "assessment.md"), "utf8")).toBe(
			observed.text,
		);
		expect(
			JSON.parse(
				readFileSync(join(sidecar.directory, "assessment.json"), "utf8"),
			),
		).toEqual({
			version: 1,
			kind: "terminal-assessment",
			sha256: observed.sha256,
			utf8Bytes: Buffer.byteLength(observed.text),
		});
		expect(statSync(sidecar.directory).mode & 0o777).toBe(0o700);
		for (const name of readdirSync(sidecar.directory))
			expect(statSync(join(sidecar.directory, name)).mode & 0o777).toBe(0o600);
		await sidecar.discard();
		expect(readdirSync(base)).toEqual([]);
	});
});
