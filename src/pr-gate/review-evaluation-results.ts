import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { redactSecrets } from "../shared/report-sidecar.js";
import type {
	Finding,
	ReviewDomain,
	ReviewReport,
	Severity,
} from "../shared/review-types.js";
import {
	type EvaluationCase,
	evaluationCase,
} from "./review-evaluation-corpus.js";
import {
	type EvaluationFixture,
	evaluationManifestDigest,
} from "./review-evaluation-fixture.js";

const MAX_BYTES = 65536;
const MAX_FINDINGS = 32;
const DETAILS = [
	"trigger",
	"executionPath",
	"impact",
	"introduction",
	"counterevidence",
	"verification",
	"evidenceConfidence",
	"rootCause",
	"evidence",
	"suggestion",
] as const;
const DOMAINS: readonly ReviewDomain[] = [
	"task-completion",
	"correctness",
	"error-handling",
	"security",
	"quality",
	"testing",
	"documentation",
];
export interface EvaluationFinding {
	readonly severity: Severity;
	readonly domain: ReviewDomain;
	readonly file: string | null;
	readonly line: number | null;
	readonly title: string;
	readonly issue: string;
	readonly details: Readonly<Partial<Record<(typeof DETAILS)[number], string>>>;
	readonly needsAdjudication: boolean;
}
export interface EvaluationRecord {
	readonly version: 1;
	readonly caseId: string;
	readonly manifestDigest: string;
	readonly fixtureBase: string;
	readonly fixtureHead: string;
	readonly status:
		| "COMPLETE"
		| "INCOMPLETE"
		| "INVALID_UNKNOWN"
		| "REFUSED_OUTPUT_BUDGET";
	readonly findings: readonly EvaluationFinding[];
}
const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const sha = (value: unknown) =>
	typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, allowed: readonly string[]) {
	return Object.keys(value).every((key) => allowed.includes(key));
}
function safeText(text: string): boolean {
	return (
		!Array.from(text).some((char) => {
			const code = char.charCodeAt(0);
			return (code < 32 && code !== 9 && code !== 10) || code === 127;
		}) &&
		!/[a-z][a-z0-9+.-]*:\/\/|www\.|\b[A-Za-z0-9.-]+\.[A-Za-z]{2,}\/|(?:^|[^\p{L}\p{N}])(?:\/|~\/|\\\\|[A-Za-z]:[\\/])/iu.test(
			text,
		) &&
		!/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/.test(
			text,
		) &&
		redactSecrets(text) === text
	);
}

export { safeText as isEvaluationTextSafe };

function bounded(value: unknown, max: number): value is string {
	return typeof value === "string" && Buffer.byteLength(value) <= max;
}
function relativeFile(
	file: string,
	value: EvaluationCase,
	ownedPrefixes: readonly string[],
): string | null {
	let candidate = file;
	if (isAbsolute(candidate)) {
		const prefix = [...ownedPrefixes]
			.sort((a, b) => b.length - a.length)
			.find((root) => {
				const rel = relative(root, candidate);
				return !!rel && !isAbsolute(rel) && !rel.startsWith("..");
			});
		if (!prefix) return null;
		candidate = relative(prefix, candidate).split("\\").join("/");
	}
	return Object.hasOwn(value.head, candidate) && bounded(candidate, 240)
		? candidate
		: null;
}
function projectFinding(
	finding: Finding,
	value: EvaluationCase,
	prefixes: readonly string[],
): EvaluationFinding {
	if (
		!["CRITICAL", "WARNING", "NIT"].includes(finding.severity) ||
		!DOMAINS.includes(finding.domain)
	)
		throw new Error("REFUSED_OUTPUT_BUDGET");
	let pending = false;
	const text = (input: unknown, max: number) => {
		if (!bounded(input, max)) throw new Error("REFUSED_OUTPUT_BUDGET");
		if (
			!safeText(input) ||
			prefixes.some((prefix) => prefix.length > 0 && input.includes(prefix))
		) {
			pending = true;
			return "[REDACTED_UNSAFE_TEXT]";
		}
		return input;
	};
	const title = text(finding.title, 256);
	const issue = text(finding.issue, 1024);
	const details: Partial<Record<(typeof DETAILS)[number], string>> = {};
	for (const key of DETAILS)
		if (finding[key] !== undefined) details[key] = text(finding[key], 512);
	const file =
		typeof finding.file === "string"
			? relativeFile(finding.file, value, prefixes)
			: null;
	const line =
		Number.isSafeInteger(finding.line) &&
		(finding.line ?? 0) > 0 &&
		file &&
		(finding.line ?? 0) <= value.head[file].trimEnd().split("\n").length
			? (finding.line as number)
			: null;
	return Object.freeze({
		severity: finding.severity,
		domain: finding.domain,
		file,
		line,
		title,
		issue,
		details: Object.freeze(details),
		needsAdjudication: pending || file === null || line === null,
	});
}
/** Observational projection only. The private owner must establish COMPLETE
 * from the actual dispatcher/native/capture/lifecycle/budget facts first. */
export function projectEvaluationRecord(
	value: EvaluationCase,
	fixture: EvaluationFixture,
	report: ReviewReport | null,
	completion: "COMPLETE" | "INCOMPLETE" | "INVALID_UNKNOWN",
	ownedPrefixes: readonly string[] = [],
): EvaluationRecord {
	if (
		fixture.caseId !== value.id ||
		fixture.manifestDigest !== evaluationManifestDigest(value) ||
		!sha(fixture.base) ||
		!sha(fixture.head)
	)
		throw new Error("Invalid evaluation identity.");
	const base = {
		version: 1 as const,
		caseId: value.id,
		manifestDigest: fixture.manifestDigest,
		fixtureBase: fixture.base,
		fixtureHead: fixture.head,
	};
	const empty = (status: EvaluationRecord["status"]) =>
		Object.freeze({ ...base, status, findings: Object.freeze([]) });
	if (completion !== "COMPLETE" || !report || report.status === "CANNOT_REVIEW")
		return empty(completion === "INVALID_UNKNOWN" ? completion : "INCOMPLETE");
	try {
		if (report.findings.length > MAX_FINDINGS)
			return empty("REFUSED_OUTPUT_BUDGET");
		const output = Object.freeze({
			...base,
			status: "COMPLETE" as const,
			findings: Object.freeze(
				report.findings.map((finding) =>
					projectFinding(finding, value, ownedPrefixes),
				),
			),
		});
		return byteSize(output) > MAX_BYTES
			? empty("REFUSED_OUTPUT_BUDGET")
			: output;
	} catch {
		return empty("REFUSED_OUTPUT_BUDGET");
	}
}
/** Strict round-trip schema; unsafe strings/unknown keys cannot enter scoring. */
export function parseEvaluationRecord(
	input: unknown,
): EvaluationRecord | undefined {
	try {
		if (
			!record(input) ||
			!keys(input, [
				"version",
				"caseId",
				"manifestDigest",
				"fixtureBase",
				"fixtureHead",
				"status",
				"findings",
			]) ||
			input.version !== 1 ||
			typeof input.caseId !== "string" ||
			!sha(input.fixtureBase) ||
			!sha(input.fixtureHead) ||
			![
				"COMPLETE",
				"INCOMPLETE",
				"INVALID_UNKNOWN",
				"REFUSED_OUTPUT_BUDGET",
			].includes(typeof input.status === "string" ? input.status : "") ||
			!Array.isArray(input.findings) ||
			input.findings.length > MAX_FINDINGS ||
			byteSize(input) > MAX_BYTES
		)
			return undefined;
		const value = evaluationCase(input.caseId);
		if (
			input.manifestDigest !== evaluationManifestDigest(value) ||
			(input.status !== "COMPLETE" && input.findings.length !== 0)
		)
			return undefined;
		const findings: EvaluationFinding[] = [];
		for (const item of input.findings) {
			if (
				!record(item) ||
				!keys(item, [
					"severity",
					"domain",
					"file",
					"line",
					"title",
					"issue",
					"details",
					"needsAdjudication",
				]) ||
				!["CRITICAL", "WARNING", "NIT"].includes(
					typeof item.severity === "string" ? item.severity : "",
				) ||
				!DOMAINS.includes(item.domain as ReviewDomain) ||
				typeof item.needsAdjudication !== "boolean" ||
				!bounded(item.title, 256) ||
				!safeText(item.title) ||
				!bounded(item.issue, 1024) ||
				!safeText(item.issue) ||
				!record(item.details) ||
				!keys(item.details, DETAILS)
			)
				return undefined;
			if (
				item.file !== null &&
				(typeof item.file !== "string" ||
					relativeFile(item.file, value, []) !== item.file)
			)
				return undefined;
			if (
				item.line !== null &&
				(!Number.isSafeInteger(item.line) ||
					Number(item.line) <= 0 ||
					item.file === null ||
					Number(item.line) >
						value.head[String(item.file)].trimEnd().split("\n").length)
			)
				return undefined;
			if ((item.file === null || item.line === null) && !item.needsAdjudication)
				return undefined;
			const details: Partial<Record<(typeof DETAILS)[number], string>> = {};
			for (const key of DETAILS) {
				const text = item.details[key];
				if (text === undefined) continue;
				if (!bounded(text, 512) || !safeText(text)) return undefined;
				details[key as (typeof DETAILS)[number]] = text;
			}
			findings.push(
				Object.freeze({
					severity: item.severity as Severity,
					domain: item.domain as ReviewDomain,
					file: item.file as string | null,
					line: item.line as number | null,
					title: item.title,
					issue: item.issue,
					details: Object.freeze(details),
					needsAdjudication: item.needsAdjudication,
				}),
			);
		}
		return Object.freeze({
			version: 1,
			caseId: value.id,
			manifestDigest: input.manifestDigest as string,
			fixtureBase: input.fixtureBase as string,
			fixtureHead: input.fixtureHead as string,
			status: input.status as EvaluationRecord["status"],
			findings: Object.freeze(findings),
		});
	} catch {
		return undefined;
	}
}
export function evaluationResultDigest(value: EvaluationRecord): string {
	const parsed = parseEvaluationRecord(value);
	if (!parsed) throw new Error("Invalid evaluation result.");
	return hash(parsed);
}
export interface EvaluationAdjudication {
	readonly caseId: string;
	readonly manifestDigest: string;
	readonly resultDigest: string;
	/** Independent semantic review, never inferred from file/range overlap. */
	readonly reviewer: string;
	readonly decisions: readonly {
		readonly finding: number;
		readonly classification:
			| "ROOT_CAUSE"
			| "PRE_EXISTING"
			| "FALSE_POSITIVE"
			| "ADVISORY"
			| "PENDING";
		readonly rootId?: string;
		readonly rationale: string;
	}[];
}
/** Location matches propose candidates only; no scoring authority. */
export function proposeEvaluationMatches(
	result: EvaluationRecord,
): readonly (readonly string[])[] {
	const parsed = parseEvaluationRecord(result);
	if (!parsed) throw new Error("Invalid evaluation result.");
	const value = evaluationCase(parsed.caseId);
	return parsed.findings.map((finding) =>
		[...value.roots, ...value.preExisting]
			.filter((label) =>
				[label, ...label.alternatives].some(
					(location) =>
						location.file === finding.file &&
						finding.line !== null &&
						finding.line >= location.startLine &&
						finding.line <= location.endLine,
				),
			)
			.map((label) => label.id),
	);
}
function validateEvaluationBatch(
	records: unknown,
	adjudications: unknown,
): void {
	if (!Array.isArray(records) || !Array.isArray(adjudications))
		throw new Error("Invalid evaluation batch.");
	if (records.length > 10 || adjudications.length > 10)
		throw new Error("Evaluation batch exceeds its bound.");
	for (const item of adjudications)
		if (
			!record(item) ||
			!bounded(item.caseId, 64) ||
			!Array.isArray(item.decisions)
		)
			throw new Error("Invalid evaluation adjudication.");
}
export function scoreEvaluation(
	records: readonly EvaluationRecord[],
	adjudications: readonly EvaluationAdjudication[],
) {
	validateEvaluationBatch(records, adjudications);
	let completed = 0,
		excluded = 0,
		pending = 0,
		trueRoots = 0,
		missedRoots = 0,
		falsePositives = 0,
		preExistingBlocking = 0,
		duplicates = 0,
		advisory = 0;
	const seen = new Set<string>();
	for (const input of records) {
		const result = parseEvaluationRecord(input);
		if (!result || seen.has(result.caseId))
			throw new Error("Invalid or duplicate evaluation result.");
		seen.add(result.caseId);
		if (result.status !== "COMPLETE") {
			excluded++;
			continue;
		}
		const value = evaluationCase(result.caseId);
		const matches = adjudications.filter(
			(item) => item.caseId === result.caseId,
		);
		const adjudication = matches[0];
		if (!adjudication) {
			pending++;
			continue;
		}
		if (
			matches.length !== 1 ||
			!record(adjudication) ||
			!keys(adjudication as unknown as Record<string, unknown>, [
				"caseId",
				"manifestDigest",
				"resultDigest",
				"reviewer",
				"decisions",
			]) ||
			adjudication.manifestDigest !== result.manifestDigest ||
			adjudication.resultDigest !== evaluationResultDigest(result) ||
			!bounded(adjudication.reviewer, 128) ||
			!adjudication.reviewer.trim() ||
			!safeText(adjudication.reviewer) ||
			adjudication.decisions.length !== result.findings.length
		)
			throw new Error("Invalid evaluation adjudication.");
		const mapped = new Set<number>();
		let unresolved = false;
		for (const decision of adjudication.decisions) {
			if (
				!record(decision) ||
				!keys(decision as unknown as Record<string, unknown>, [
					"finding",
					"classification",
					"rootId",
					"rationale",
				]) ||
				!Number.isSafeInteger(decision.finding) ||
				decision.finding < 0 ||
				decision.finding >= result.findings.length ||
				mapped.has(decision.finding) ||
				!bounded(decision.rationale, 1024) ||
				!decision.rationale.trim() ||
				!safeText(decision.rationale) ||
				![
					"ROOT_CAUSE",
					"PRE_EXISTING",
					"FALSE_POSITIVE",
					"ADVISORY",
					"PENDING",
				].includes(decision.classification)
			)
				throw new Error("Invalid evaluation adjudication.");
			if (
				decision.classification === "ADVISORY" &&
				result.findings[decision.finding].severity !== "NIT"
			)
				throw new Error("Blocking findings cannot be advisory.");
			if (
				!["ROOT_CAUSE", "PRE_EXISTING"].includes(decision.classification) &&
				decision.rootId !== undefined
			)
				throw new Error("Unexpected adjudicated root.");
			mapped.add(decision.finding);
			if (
				decision.classification === "ROOT_CAUSE" &&
				!value.roots.some((root) => root.id === decision.rootId)
			)
				throw new Error("Invalid adjudicated root.");
			if (
				decision.classification === "PRE_EXISTING" &&
				!value.preExisting.some((root) => root.id === decision.rootId)
			)
				throw new Error("Invalid adjudicated pre-existing root.");
			if (decision.classification === "PENDING") unresolved = true;
		}
		if (unresolved) {
			pending++;
			continue;
		}
		completed++;
		const roots = new Set<string>();
		for (const decision of adjudication.decisions) {
			const finding = result.findings[decision.finding];
			const blocking =
				finding.severity === "WARNING" || finding.severity === "CRITICAL";
			if (!blocking || decision.classification === "ADVISORY") {
				advisory++;
				continue;
			}
			if (decision.classification === "ROOT_CAUSE") {
				const rootId = decision.rootId as string;
				if (roots.has(rootId)) duplicates++;
				else roots.add(rootId);
			} else if (decision.classification === "PRE_EXISTING")
				preExistingBlocking++;
			else falsePositives++;
		}
		trueRoots += roots.size;
		missedRoots += value.roots.length - roots.size;
	}
	if (
		new Set(adjudications.map((item) => item.caseId)).size !==
			adjudications.length ||
		adjudications.some((item) => !seen.has(item.caseId))
	)
		throw new Error("Orphan or duplicate evaluation adjudication.");
	const precisionDenominator = trueRoots + falsePositives;
	const recallDenominator = trueRoots + missedRoots;
	const introducedDenominator = precisionDenominator + preExistingBlocking;
	return Object.freeze({
		completedAdjudicatedCases: completed,
		excludedIncompleteCases: excluded,
		pendingCases: pending,
		trueRoots,
		missedRoots,
		falsePositives,
		preExistingBlocking,
		duplicates,
		advisory,
		precision: precisionDenominator ? trueRoots / precisionDenominator : null,
		introducedDefectPrecision: introducedDenominator
			? trueRoots / introducedDenominator
			: null,
		recall: recallDenominator ? trueRoots / recallDenominator : null,
	});
}
