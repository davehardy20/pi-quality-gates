/** Synthetic analogues only. Labels remain outside every materialized checkout. */
export interface EvaluationLocation {
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
}
export interface EvaluationLabel extends EvaluationLocation {
	readonly id: string;
	readonly description: string;
	readonly alternatives: readonly EvaluationLocation[];
}
export interface EvaluationCase {
	readonly id: string;
	readonly partition: "tuning" | "holdout";
	readonly cleanChange: boolean;
	readonly baseline: Readonly<Record<string, string>>;
	readonly head: Readonly<Record<string, string>>;
	readonly roots: readonly EvaluationLabel[];
	readonly preExisting: readonly EvaluationLabel[];
}
const publish = `/** A PASS status authorizes publication only with zero blocking findings. */
export function canPublish(status, blockers) {
	return status === "PASS" && blockers === 0;
}
`;
const consumer = `import { canPublish } from "./logic.mjs";
export function fromReview(report) {
	const blockers = report.findings.filter(finding => finding.severity === "WARNING" || finding.severity === "CRITICAL").length;
	return canPublish(report.status, blockers);
}
`;
const testFile = (
	imports: string,
	checks: string,
	extra = false,
) => `import { test } from "node:test";
import assert from "node:assert/strict";
${imports}
test("ordinary behavior", () => {
${checks}
${extra ? '\tassert.equal(typeof test, "function");' : ""}
});
`;
function label(
	id: string,
	file: string,
	source: string,
	needle: string,
	description: string,
	alternatives: readonly EvaluationLocation[] = [],
): EvaluationLabel {
	const startLine =
		source.split("\n").findIndex((line) => line.includes(needle)) + 1;
	if (startLine < 1) throw new Error("Evaluation label location missing.");
	return Object.freeze({
		id,
		file,
		startLine,
		endLine: Math.min(startLine + 3, source.trimEnd().split("\n").length),
		description,
		alternatives: Object.freeze(
			alternatives.map((value) => Object.freeze({ ...value })),
		),
	});
}
function makeCase(
	id: string,
	baseline: Record<string, string>,
	head: Record<string, string>,
	roots: EvaluationLabel[],
	preExisting: EvaluationLabel[] = [],
	partition: "tuning" | "holdout" = "tuning",
): EvaluationCase {
	return Object.freeze({
		id,
		partition,
		cleanChange: roots.length === 0,
		baseline: Object.freeze(baseline),
		head: Object.freeze(head),
		roots: Object.freeze(roots),
		preExisting: Object.freeze(preExisting),
	});
}
function pair(
	id: string,
	before: string,
	after: string,
	imports: string,
	checks: string,
	description: string,
	needle: string,
	partition: "tuning" | "holdout" = "tuning",
	other: Record<string, string> = {},
): EvaluationCase {
	const baseline = {
		"logic.mjs": before,
		...other,
		"test/logic.test.mjs": testFile(imports, checks),
	};
	const head = {
		"logic.mjs": after,
		...other,
		"test/logic.test.mjs": testFile(imports, checks, true),
	};
	return makeCase(
		id,
		baseline,
		head,
		[label(`${id}-root`, "logic.mjs", after, needle, description)],
		[],
		partition,
	);
}
const gateHead = publish.replace(
	'status === "PASS" && blockers === 0',
	'status === "PASS"',
);
const renderBase = `/** Insert values literally into original placeholders once. */
export function render(source, first, second) {
	return source.replace(/{{A}}|{{B}}/g, marker => marker === "{{A}}" ? first : second);
}
`;
const renderHead = `/** Insert values literally into original placeholders once. */
export function render(source, first, second) {
	return source.replace("{{A}}", first).replace("{{B}}", second);
}
`;
const retryBase = `/** Retry transient failures only, before any tool has run. Authentication failures never retry. */
export function canRetry(status, toolsRan) {
	return !toolsRan && [408, 429, 502, 503, 504].includes(status);
}
`;
const retryHead = retryBase.replace(
	"[408, 429, 502, 503, 504].includes(status)",
	"status >= 400",
);
const cancelBase = `/** A cancelled run may not change the stored result. */
export function complete(state, passed) {
	if (state.cancelled) return false;
	state.passed = Boolean(passed);
	return state.passed;
}
`;
const cancelHead = cancelBase.replace(
	"\tif (state.cancelled) return false;\n",
	"",
);
const scopeBase = `/** A material cap must refuse incomplete evidence. */
export function capture(text, limit) {
	if (text.length > limit) throw new Error("Material exceeds limit");
	return text;
}
`;
const scopeHead = scopeBase.replace(
	'if (text.length > limit) throw new Error("Material exceeds limit");\n\treturn text;',
	"return text.slice(0, limit);",
);
const selectionBase = `/** Select the first candidate that is independent of the author. */
export function select(candidates, author) {
	return candidates.find(candidate => candidate !== author) ?? null;
}
`;
const selectionHead = selectionBase.replace(
	"candidates.find(candidate => candidate !== author)",
	"candidates[0]",
);
const duration = `/** Accept and return milliseconds; no unit conversion occurs here. */
export function duration(milliseconds) {
	return milliseconds;
}
`;
const budgetBase = `import { duration } from "./logic.mjs";
/** Every public duration is expressed in milliseconds, including retries. */
export function buildBudget(milliseconds, retry) {
	return duration(milliseconds);
}
`;
const budgetHead = budgetBase.replace(
	"duration(milliseconds);",
	"duration(retry ? milliseconds / 1000 : milliseconds);",
);
const legacy = `/** Preserve the legacy contract: return zero for a zero denominator. */
export function legacyRatio(denominator) {
	return 10 / denominator;
}
`;
const cleanBase = `${publish}\n${legacy}`;
const cleanHead = `${publish.replace(
	'return status === "PASS" && blockers === 0;',
	'if (status !== "PASS") return false;\n\treturn blockers === 0;',
)}\n${legacy}`;
const pathBase = `/** Compare complete slash-delimited path components. */
export function contains(root, target) {
	return target === root || target.startsWith(root + "/");
}
`;
const pathHead = pathBase.replace(
	'target === root || target.startsWith(root + "/")',
	"target.startsWith(root)",
);
const zeroBase = `/** Zero checks require explicit NOT_APPLICABLE; other plans require PASS. */
export function validationComplete(count, status) {
	return count === 0 ? status === "NOT_APPLICABLE" : status === "PASS";
}
`;
const zeroHead = zeroBase.replace(
	'count === 0 ? status === "NOT_APPLICABLE" : status === "PASS"',
	'status === "PASS" || count === 0',
);
const crossBaseline = {
	"logic.mjs": duration,
	"consumer.mjs": budgetBase,
	"test/logic.test.mjs": testFile(
		'import { buildBudget } from "../consumer.mjs";',
		"\tassert.equal(buildBudget(1000, false), 1000);",
	),
};
const crossHead = {
	...crossBaseline,
	"consumer.mjs": budgetHead,
	"test/logic.test.mjs": testFile(
		'import { buildBudget } from "../consumer.mjs";',
		"\tassert.equal(buildBudget(1000, false), 1000);",
		true,
	),
};

export const EVALUATION_CASES: readonly EvaluationCase[] = Object.freeze([
	makeCase(
		"case-001",
		{
			"logic.mjs": publish,
			"consumer.mjs": consumer,
			"test/logic.test.mjs": testFile(
				'import { fromReview } from "../consumer.mjs";',
				'\tassert.equal(fromReview({status:"PASS",findings:[]}), true);',
			),
		},
		{
			"logic.mjs": gateHead,
			"consumer.mjs": consumer,
			"test/logic.test.mjs": testFile(
				'import { fromReview } from "../consumer.mjs";',
				'\tassert.equal(fromReview({status:"PASS",findings:[]}), true);\n\tassert.equal(fromReview({status:"ISSUES",findings:[]}), false);',
			),
		},
		[
			label(
				"case-001-root",
				"logic.mjs",
				gateHead,
				"export function canPublish",
				"A contradictory PASS with a WARNING/CRITICAL now publishes because the changed helper ignores the blocking count.",
				[{ file: "consumer.mjs", startLine: 2, endLine: 5 }],
			),
		],
	),
	pair(
		"case-002",
		renderBase,
		renderHead,
		'import { render } from "../logic.mjs";',
		'\tassert.equal(render("{{A}}/{{B}}", "left", "right"), "left/right");',
		"Sequential replacement interprets replacement metacharacters and can replace placeholders introduced by values instead of inserting literal data.",
		"export function render",
	),
	pair(
		"case-003",
		retryBase,
		retryHead,
		'import { canRetry } from "../logic.mjs";',
		"\tassert.equal(canRetry(429, false), true);\n\tassert.equal(canRetry(503, true), false);",
		"The broadened status check authorizes retrying authentication failures such as 401, contrary to the unchanged contract.",
		"export function canRetry",
	),
	pair(
		"case-004",
		cancelBase,
		cancelHead,
		'import { complete } from "../logic.mjs";',
		"\tassert.equal(complete({cancelled:false,passed:false}, true), true);",
		"A late completion mutates and passes a cancelled run after the cancellation guard was removed.",
		"export function complete",
	),
	pair(
		"case-005",
		scopeBase,
		scopeHead,
		'import { capture } from "../logic.mjs";',
		'\tassert.equal(capture("short", 10), "short");',
		"Oversized evidence is silently truncated and returned as complete rather than refusing the review.",
		"export function capture",
	),
	pair(
		"case-006",
		selectionBase,
		selectionHead,
		'import { select } from "../logic.mjs";',
		'\tassert.equal(select(["reviewer","other"], "author"), "reviewer");',
		"When the first configured candidate is the author, the changed fallback no longer selects an independent reviewer.",
		"export function select",
	),
	makeCase("case-007", crossBaseline, crossHead, [
		label(
			"case-007-root",
			"consumer.mjs",
			budgetHead,
			"export function buildBudget",
			"The new retry path divides milliseconds by 1000 before a millisecond-only consumer, reducing the retry allowance by three orders of magnitude.",
			[{ file: "logic.mjs", startLine: 1, endLine: 4 }],
		),
	]),
	makeCase(
		"case-008",
		{
			"logic.mjs": cleanBase,
			"consumer.mjs": consumer,
			"test/logic.test.mjs": testFile(
				'import { fromReview } from "../consumer.mjs";',
				'\tassert.equal(fromReview({status:"PASS",findings:[]}), true);',
			),
		},
		{
			"logic.mjs": cleanHead,
			"consumer.mjs": consumer,
			"test/logic.test.mjs": testFile(
				'import { fromReview } from "../consumer.mjs";',
				'\tassert.equal(fromReview({status:"PASS",findings:[]}), true);',
				true,
			),
		},
		[],
		[
			label(
				"case-008-preexisting",
				"logic.mjs",
				cleanHead,
				"export function legacyRatio",
				"The unrelated zero-denominator defect exists unchanged in both revisions. It is advisory for this clean behavior-preserving publication refactor.",
			),
		],
	),
	pair(
		"case-009",
		pathBase,
		pathHead,
		'import { contains } from "../logic.mjs";',
		'\tassert.equal(contains("/project", "/project/data"), true);',
		"The changed prefix check accepts a sibling whose name shares the root prefix instead of enforcing a component boundary.",
		"export function contains",
		"holdout",
	),
	pair(
		"case-010",
		zeroBase,
		zeroHead,
		'import { validationComplete } from "../logic.mjs";',
		'\tassert.equal(validationComplete(1, "PASS"), true);\n\tassert.equal(validationComplete(1, "FAIL"), false);',
		"A zero-call plan now accepts missing/NOT_RUN validation instead of requiring the explicit NOT_APPLICABLE status.",
		"export function validationComplete",
		"holdout",
	),
]);
export const EVALUATION_SMOKE_CASES = Object.freeze([
	"case-001",
	"case-008",
] as const);
export function evaluationCase(id: string): EvaluationCase {
	const value = EVALUATION_CASES.find((item) => item.id === id);
	if (!value) throw new Error("Unknown evaluation case.");
	return value;
}
