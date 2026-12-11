import { createHash } from "node:crypto";
import { redactSecrets } from "../shared/report-sidecar.js";
import { parseReviewReport } from "../shared/review-report.js";
import type { ReviewReport } from "../shared/review-types.js";

/** Private producer facts, never deserialized from model/tool/sidecar JSON. */
export const TERMINAL_ASSESSMENT: unique symbol = Symbol(
	"clean-terminal-assessment",
);
export const CAPTURED_MATERIAL: unique symbol = Symbol(
	"captured-review-material",
);
export const ASSESSMENT_BYTES = 262_144;
export interface TerminalAssessment {
	readonly report: ReviewReport;
	readonly text: string;
	readonly sha256: string;
}
const capturedAssessments = new WeakSet<TerminalAssessment>();
/** Exact producer provenance; structural copies cannot establish redaction. */
export function isCapturedTerminalAssessment(
	value: TerminalAssessment,
): boolean {
	return capturedAssessments.has(value);
}

export interface CapturedMaterial {
	readonly runId: string;
	readonly headSha: string;
	readonly captureConfirmed: true;
	readonly integrityConfirmed: true;
	readonly cleanupConfirmed: true;
	readonly materialTruncated: boolean;
}
export interface ReviewObservations {
	[TERMINAL_ASSESSMENT]?: TerminalAssessment;
	[CAPTURED_MATERIAL]?: CapturedMaterial;
}
export interface CleanTerminalFacts {
	role: string;
	stopReason: string | undefined;
	terminalCount: number;
	exitCode: number | null;
	exitSignal: string | null;
	terminationConfirmed: boolean;
	timedOut: boolean;
	aborted: boolean;
	outputOverflowed: boolean;
	processError: boolean;
	remainingMs: number;
}
/** Called only at a selected terminal-assistant producer, never from rawOutput.
 * Redact and parse these same terminal bytes once, before proof-only refusal. */
export function captureTerminalAssessment(
	text: string | undefined,
	facts: CleanTerminalFacts,
	onByteOverflow?: () => void,
): TerminalAssessment | undefined {
	if (
		!text?.trim() ||
		facts.role !== "assistant" ||
		facts.stopReason !== "stop" ||
		facts.terminalCount !== 1 ||
		facts.exitCode !== 0 ||
		facts.exitSignal !== null ||
		facts.terminationConfirmed !== true ||
		facts.timedOut !== false ||
		facts.aborted !== false ||
		facts.outputOverflowed !== false ||
		facts.processError !== false ||
		!Number.isFinite(facts.remainingMs) ||
		facts.remainingMs <= 0
	)
		return undefined;
	if (Buffer.byteLength(text, "utf8") > ASSESSMENT_BYTES) {
		onByteOverflow?.();
		return undefined;
	}
	const redacted = redactSecrets(text);
	if (Buffer.byteLength(redacted, "utf8") > ASSESSMENT_BYTES) {
		onByteOverflow?.();
		return undefined;
	}
	const report = parseReviewReport(redacted);
	if (!report) return undefined;
	for (const finding of report.findings) Object.freeze(finding);
	Object.freeze(report.findings);
	Object.freeze(report.verified);
	Object.freeze(report.unverifiable);
	if (report.testExecution) Object.freeze(report.testExecution);
	Object.freeze(report);
	const candidate = Object.freeze({
		report,
		text: redacted,
		sha256: createHash("sha256").update(redacted, "utf8").digest("hex"),
	});
	capturedAssessments.add(candidate);
	return candidate;
}
