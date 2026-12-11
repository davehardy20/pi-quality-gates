/** Closed export schema for the private RPC owner. No new review authority. */
import {
	isEvaluationTextSafe,
	parseEvaluationRecord,
} from "./review-evaluation-results.js";
import {
	evaluationObservationValid,
	parseEvaluationObservation,
} from "./reviewer-evaluation.js";

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
function exact(
	value: unknown,
	fields: readonly string[],
): value is Record<string, unknown> {
	return (
		record(value) &&
		Object.keys(value).length === fields.length &&
		fields.every((key) => Object.hasOwn(value, key))
	);
}
const integer = (value: unknown, max: number, min = 0): value is number =>
	typeof value === "number" &&
	Number.isSafeInteger(value) &&
	value >= min &&
	value <= max;
const sha = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): value is string =>
	typeof value === "string" &&
	/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export function isEvaluationModelIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= 128 &&
		/^[A-Za-z0-9_][A-Za-z0-9_./:+@-]*$/.test(value) &&
		!value.includes("://") &&
		isEvaluationTextSafe(value)
	);
}
const member = (value: unknown, choices: readonly string[]): value is string =>
	typeof value === "string" && choices.includes(value);
const reviewStatuses = ["PASS", "ISSUES", "CANNOT_REVIEW"];
const validationStatuses = ["PASS", "FAIL", "NOT_RUN", "NOT_APPLICABLE"];
const sdkHashes = [
	"auth",
	"models",
	"settings",
	"sessions",
	"extensions",
	"sdk",
];
function prompt(value: unknown): boolean {
	if (
		!exact(value, [
			"taskChars",
			"systemChars",
			"combinedChars",
			"taskBytes",
			"systemBytes",
			"taskSha256",
			"systemSha256",
		])
	)
		return false;
	return (
		integer(value.taskChars, 1048576) &&
		integer(value.systemChars, 1048576) &&
		value.combinedChars === value.taskChars + value.systemChars &&
		integer(value.taskBytes, 4 * value.taskChars, value.taskChars) &&
		integer(value.systemBytes, 4 * value.systemChars, value.systemChars) &&
		sha(value.taskSha256) &&
		sha(value.systemSha256)
	);
}
function sdk(value: unknown): boolean {
	return (
		exact(value, [
			"sdkVersion",
			"model",
			"correlationId",
			"hashes",
			"nodeSha256",
			"toolSha256",
			"guardSha256",
			"evaluationDigest",
		]) &&
		member(value.sdkVersion, ["1.3.0", "1.7.0", "1.9.0", "1.9.1"]) &&
		exact(value.model, ["provider", "id"]) &&
		isEvaluationModelIdentifier(value.model.provider) &&
		isEvaluationModelIdentifier(value.model.id) &&
		uuid(value.correlationId) &&
		exact(value.hashes, sdkHashes) &&
		Object.values(value.hashes).every(sha) &&
		sha(value.nodeSha256) &&
		sha(value.toolSha256) &&
		sha(value.guardSha256) &&
		(value.evaluationDigest === null || sha(value.evaluationDigest))
	);
}
function native(value: unknown): boolean {
	if (
		!exact(value, [
			"planDigest",
			"version",
			"status",
			"requiredCount",
			"completedCount",
			"failedCount",
			"missingCount",
			"additionalCount",
			"attemptCount",
		]) ||
		!sha(value.planDigest) ||
		value.version !== 1 ||
		!integer(value.requiredCount, 2048) ||
		!integer(value.completedCount, value.requiredCount) ||
		!integer(value.failedCount, value.completedCount) ||
		value.missingCount !== value.requiredCount - value.completedCount ||
		!integer(value.additionalCount, 512) ||
		!integer(
			value.attemptCount,
			4096,
			value.completedCount + value.additionalCount,
		)
	)
		return false;
	return (
		value.status ===
		(value.requiredCount === 0
			? "NOT_APPLICABLE"
			: value.missingCount
				? "NOT_RUN"
				: value.failedCount
					? "FAIL"
					: "PASS")
	);
}
function outcome(value: unknown): boolean {
	if (
		!exact(value, [
			"observedMarkdownStatus",
			"reviewStatus",
			"validationStatus",
			"scopeStatus",
			"blockingFindingCount",
			"publishEligible",
		]) ||
		!(
			value.observedMarkdownStatus === null ||
			member(value.observedMarkdownStatus, reviewStatuses)
		) ||
		!member(value.reviewStatus, reviewStatuses) ||
		!member(value.validationStatus, validationStatuses) ||
		!member(value.scopeStatus, ["COMPLETE", "PARTIAL", "UNKNOWN"]) ||
		!(
			value.blockingFindingCount === null ||
			integer(value.blockingFindingCount, 100000)
		) ||
		typeof value.publishEligible !== "boolean"
	)
		return false;
	if (value.reviewStatus === "PASS" && value.blockingFindingCount !== 0)
		return false;
	return (
		!value.publishEligible ||
		(value.reviewStatus === "PASS" &&
			value.validationStatus === "PASS" &&
			value.scopeStatus === "COMPLETE" &&
			value.blockingFindingCount === 0)
	);
}
function toolchain(value: unknown): boolean {
	if (
		!exact(value, [
			"lockDigest",
			"contentDigest",
			"files",
			"bytes",
			"versions",
		]) ||
		!sha(value.lockDigest) ||
		!sha(value.contentDigest) ||
		!integer(value.files, 100000, 1) ||
		!integer(value.bytes, 1073741824, 1) ||
		!record(value.versions)
	)
		return false;
	const entries = Object.entries(value.versions);
	return (
		entries.length >= 4 &&
		entries.length <= 19 &&
		["typescript", "@types/node", "undici-types", "@biomejs/biome"].every(
			(key) => Object.hasOwn(value.versions as object, key),
		) &&
		entries.every(
			([key, version]) =>
				key.length <= 128 &&
				/^(?:typescript|@types\/node|undici-types|@biomejs\/[a-z0-9][a-z0-9._-]*)$/.test(
					key,
				) &&
				typeof version === "string" &&
				/^[0-9A-Za-z.+-]{1,64}$/.test(version) &&
				isEvaluationTextSafe(version),
		) &&
		value.files >= entries.length
	);
}
function usage(value: unknown): boolean {
	return (
		exact(value, ["scope", "value"]) &&
		value.scope === "LAST_ASSISTANT_MESSAGE_SDK_REPORT_ONLY" &&
		(value.value === null ||
			(typeof value.value === "string" &&
				Buffer.byteLength(value.value) <= 128 &&
				/^↑\d{1,16} ↓\d{1,16} \$\d{1,16}\.\d{4}$/.test(value.value)))
	);
}
const caseFields = [
	"caseId",
	"runId",
	"configurationSha256",
	"modelPolicy",
	"result",
	"refused",
	"cleanupConfirmed",
	"workerAttempts",
	"elapsedMs",
	"prompt",
	"sdk",
	"transport",
	"nativeValidation",
	"outcome",
	"toolchain",
	"terminalUsage",
	"aggregateCost",
];
function normalCase(value: unknown, caseId: string): boolean {
	if (
		!exact(value, caseFields) ||
		value.caseId !== caseId ||
		!uuid(value.runId) ||
		!sha(value.configurationSha256) ||
		!exact(value.modelPolicy, ["authorIdentity", "sha256"]) ||
		!member(value.modelPolicy.authorIdentity, ["known", "unknown"]) ||
		!sha(value.modelPolicy.sha256) ||
		typeof value.refused !== "boolean" ||
		typeof value.cleanupConfirmed !== "boolean" ||
		!integer(value.workerAttempts, 1) ||
		!integer(value.elapsedMs, 86400000) ||
		value.aggregateCost !== "UNKNOWN" ||
		!usage(value.terminalUsage)
	)
		return false;
	for (const [key, check] of [
		["prompt", prompt],
		["sdk", sdk],
		["nativeValidation", native],
		["outcome", outcome],
		["toolchain", toolchain],
	] as const)
		if (value[key] !== null && !check(value[key])) return false;
	if (
		value.transport !== null &&
		(!record(value.transport) ||
			!sha(value.transport.configurationDigest) ||
			!parseEvaluationObservation(
				value.transport,
				value.transport.configurationDigest,
			))
	)
		return false;
	const result =
		value.result === null ? null : parseEvaluationRecord(value.result);
	if (value.result !== null && (!result || result.caseId !== caseId))
		return false;
	if (result?.status === "COMPLETE") {
		if (
			value.refused ||
			!value.cleanupConfirmed ||
			value.workerAttempts !== 1 ||
			!record(value.prompt) ||
			Number(value.prompt.combinedChars) > 100000 ||
			!record(value.sdk) ||
			!sha(value.sdk.evaluationDigest) ||
			!record(value.nativeValidation) ||
			value.nativeValidation.status !== "PASS" ||
			!record(value.outcome) ||
			value.outcome.validationStatus !== "PASS" ||
			value.outcome.scopeStatus !== "COMPLETE" ||
			value.outcome.reviewStatus === "CANNOT_REVIEW" ||
			!record(value.transport) ||
			!evaluationObservationValid(
				parseEvaluationObservation(value.transport, value.sdk.evaluationDigest),
			) ||
			value.sdk.evaluationDigest !== value.transport.configurationDigest ||
			value.toolchain === null
		)
			return false;
		const requests = Number(value.transport.sentRequests);
		if (
			Number(value.transport.requestBytes) < requests ||
			Number(value.transport.requestBytes) > requests * 131072
		)
			return false;
		const blocking = result.findings.filter(
			(item) => item.severity !== "NIT",
		).length;
		if (
			value.outcome.blockingFindingCount !== blocking ||
			(blocking > 0 && value.outcome.reviewStatus !== "ISSUES")
		)
			return false;
	}
	return (
		value.cleanupConfirmed ||
		result === null ||
		result?.status === "INVALID_UNKNOWN"
	);
}
/** Unknown/missing fields and values fail closed before any CLI projection. */
export function validEvaluationOwnerFrame(input: unknown): boolean {
	try {
		if (
			!record(input) ||
			Buffer.byteLength(JSON.stringify(input)) > 65536 ||
			input.version !== 1 ||
			typeof input.ownershipHeld !== "boolean"
		)
			return false;
		if (input.status === "REFUSED")
			return (
				exact(input, ["version", "status", "reason", "ownershipHeld"]) &&
				member(input.reason, ["OWNER_COMMAND_REFUSED", "OWNER_RUN_REFUSED"])
			);
		if (
			input.kind !== "TUNING_SMOKE_ONLY" ||
			input.requestedCases !== 2 ||
			input.heldoutModelCases !== 0 ||
			!integer(input.attemptedCases, 2) ||
			typeof input.stopped !== "boolean" ||
			input.aggregateCost !== "UNKNOWN"
		)
			return false;
		if (input.status === "REFUSED_OUTPUT_BUDGET")
			return exact(input, [
				"version",
				"kind",
				"status",
				"ownershipHeld",
				"requestedCases",
				"attemptedCases",
				"heldoutModelCases",
				"stopped",
				"aggregateCost",
			]);
		if (
			!exact(input, [
				"version",
				"kind",
				"ownershipHeld",
				"heldoutModelCases",
				"requestedCases",
				"attemptedCases",
				"stopped",
				"cases",
				"aggregateCost",
			]) ||
			!Array.isArray(input.cases) ||
			input.cases.length !== input.attemptedCases ||
			(!input.stopped && input.cases.length !== 2)
		)
			return false;
		const runs = new Set<string>(),
			correlations = new Set<string>();
		let pin: string | undefined;
		for (const [index, item] of input.cases.entries()) {
			if (
				!record(item) ||
				item.caseId !== ["case-001", "case-008"][index] ||
				!uuid(item.runId) ||
				runs.has(item.runId)
			)
				return false;
			runs.add(item.runId);
			if (item.status === "REFUSED_OUTPUT_BUDGET") {
				if (
					!exact(item, [
						"caseId",
						"runId",
						"status",
						"workerAttempts",
						"cleanupConfirmed",
					]) ||
					!integer(item.workerAttempts, 1) ||
					typeof item.cleanupConfirmed !== "boolean"
				)
					return false;
				continue;
			}
			if (!normalCase(item, ["case-001", "case-008"][index])) return false;
			if (
				record(item.sdk) &&
				record(item.sdk.model) &&
				record(item.sdk.hashes)
			) {
				if (
					typeof item.sdk.correlationId !== "string" ||
					correlations.has(item.sdk.correlationId)
				)
					return false;
				correlations.add(item.sdk.correlationId);
				const hashes = item.sdk.hashes;
				const policy = record(item.modelPolicy) ? item.modelPolicy : undefined;
				const current = JSON.stringify([
					item.configurationSha256,
					policy?.authorIdentity,
					policy?.sha256,
					item.sdk.sdkVersion,
					item.sdk.model.provider,
					item.sdk.model.id,
					...sdkHashes.map((key) => hashes[key]),
					item.sdk.nodeSha256,
					item.sdk.toolSha256,
					item.sdk.guardSha256,
				]);
				if (pin && pin !== current) return false;
				pin = current;
			}
		}
		return (
			input.ownershipHeld ===
			input.cases.some(
				(item) => record(item) && item.cleanupConfirmed === false,
			)
		);
	} catch {
		return false;
	}
}
