import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import {
	ASSESSMENT_BYTES,
	isCapturedTerminalAssessment,
	type TerminalAssessment,
} from "./review-observations.js";

export interface ReviewerFailureOutput {
	rawOutput: string;
	stderr: string;
	exitCode: number;
	timedOut: boolean;
	usage?: string;
	command: string;
}

export class ReviewerFailureOutputError extends Error {
	constructor(readonly retainedDirectory?: string) {
		super("Reviewer failure output refused.");
		this.name = "ReviewerFailureOutputError";
	}
}

function privateFailureBase(failureDirectory?: string): string {
	const temporary = realpathSync(tmpdir());
	const base = failureDirectory ?? temporary;
	if (failureDirectory !== undefined) {
		if (
			typeof base !== "string" ||
			base.length > 4096 ||
			!isAbsolute(base) ||
			normalize(base) !== base
		) {
			throw new ReviewerFailureOutputError();
		}
		const suffix = relative(temporary, base);
		if (
			isAbsolute(suffix) ||
			suffix === ".." ||
			suffix.startsWith(`..${sep}`)
		) {
			throw new ReviewerFailureOutputError();
		}
		const stat = lstatSync(base);
		if (
			realpathSync(base) !== base ||
			!stat.isDirectory() ||
			typeof process.getuid !== "function" ||
			stat.uid !== process.getuid() ||
			(stat.mode & 0o7777) !== 0o700
		) {
			throw new ReviewerFailureOutputError();
		}
	}
	return base;
}

/** Retained diagnostics only, never report/termination acceptance evidence.
 * Explicit destinations must already be caller-owned private temp roots.
 * Metadata checks are not protection against hostile concurrent replacement. */
export async function writeReviewerFailureOutput(
	payload: ReviewerFailureOutput,
	systemPrompt: string,
	failureDirectory?: string,
): Promise<string> {
	let directory: string | undefined;
	try {
		const base = privateFailureBase(failureDirectory);
		const json = JSON.stringify(
			{ ...payload, timestamp: new Date().toISOString() },
			null,
			2,
		);
		if (
			Buffer.byteLength(json) > 1_048_576 ||
			Buffer.byteLength(systemPrompt) > 1_048_576
		)
			throw new ReviewerFailureOutputError();
		directory = await mkdtemp(join(base, "pi-reviewer-failure-"));
		for (const [name, content] of [
			["sidecar.json", json],
			["reviewer-prompt.md", systemPrompt],
		]) {
			const file = await open(
				join(directory, name),
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			try {
				await file.writeFile(content, "utf8");
			} finally {
				await file.close();
			}
		}
		return directory;
	} catch {
		throw new ReviewerFailureOutputError(directory);
	}
}

/** Assessment-only retention. The caller supplies already supervised/redacted
 * terminal bytes. No prompts, raw failure channels or transport metadata. */
export interface AssessmentSidecar {
	readonly directory: string;
	discard(): Promise<void>;
}
const partialAssessmentCleanup = new WeakMap<
	object,
	{ discard(): Promise<void> }
>();

/** Only an error minted after this writer created a private destination owns cleanup.
 * A structural error or retainedDirectory string never authorizes deletion. */
export function getPartialAssessmentCleanup(error: unknown) {
	return error !== null && typeof error === "object"
		? partialAssessmentCleanup.get(error)
		: undefined;
}

export async function writeReviewerAssessment(
	assessment: TerminalAssessment,
	failureDirectory?: string,
	deps: { openFile?: typeof open; remove?: typeof rm } = {},
): Promise<AssessmentSidecar> {
	let directory: string | undefined;
	try {
		const text = assessment.text;
		if (!text || Buffer.byteLength(text, "utf8") > ASSESSMENT_BYTES)
			throw new ReviewerFailureOutputError();
		const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
		if (
			assessment.sha256 !== sha256 ||
			!isCapturedTerminalAssessment(assessment)
		)
			throw new ReviewerFailureOutputError();
		const base = privateFailureBase(failureDirectory);
		directory = await mkdtemp(join(base, "pi-reviewer-assessment-"));
		const metadata = JSON.stringify({
			version: 1,
			kind: "terminal-assessment",
			sha256,
			utf8Bytes: Buffer.byteLength(text, "utf8"),
		});
		for (const [name, content] of [
			["assessment.md", text],
			["assessment.json", metadata],
		]) {
			const file = await (deps.openFile ?? open)(
				join(directory, name),
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			try {
				await file.writeFile(content, "utf8");
			} finally {
				await file.close();
			}
		}
		const owned = directory;
		return Object.freeze({
			directory: owned,
			discard: () =>
				(deps.remove ?? rm)(owned, { recursive: true, force: true }),
		});
	} catch {
		if (directory) {
			try {
				await (deps.remove ?? rm)(directory, { recursive: true, force: true });
				directory = undefined;
			} catch {
				/* private partial destination remains owned */
			}
		}
		const error = new ReviewerFailureOutputError(directory);
		if (directory) {
			const owned = directory;
			partialAssessmentCleanup.set(
				error,
				Object.freeze({
					discard: () =>
						(deps.remove ?? rm)(owned, { recursive: true, force: true }),
				}),
			);
		}
		throw error;
	}
}
