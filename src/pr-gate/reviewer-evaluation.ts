import { createHash } from "node:crypto";

/** Owner-only evaluation policy. Never loaded from repository/model/tool input. */
export const EVALUATION_LIMITS = Object.freeze({
	requests: 20,
	requestBytes: 131_072,
	completionTokens: 4_096,
});
/** Exact launcher-owned root cleanup; never serialized or supplied by a model. */
export const EVALUATION_CLEANUP: unique symbol = Symbol(
	"evaluation-owned-cleanup",
);
export const EVALUATION_TRANSPORT_SCOPE =
	"GLOBAL_FETCH_ONLY_UNINSTRUMENTED_TRANSPORT_COMPLETENESS_UNKNOWN";
const refusals = [
	"OUTSIDE_PROMPT",
	"REQUEST_COUNT",
	"REQUEST_BYTES",
	"REQUEST_SHAPE",
	"COMPLETION_CEILING",
	"UNKNOWN_PATH",
	"REDIRECT_OR_RECIPIENT",
	"FOREIGN_FETCH",
	"FETCH_OWNERSHIP_CHANGED",
] as const;
export type EvaluationRefusal = (typeof refusals)[number];
export interface EvaluationConfiguration {
	version: 1;
	origin: string;
	path: string;
	provider: string;
	id: string;
	preloadSha256: string;
	correlationId: string;
	limits: typeof EVALUATION_LIMITS;
}
export interface EvaluationObservation {
	version: 1;
	configurationDigest: string;
	requestCount: number;
	sentRequests: number;
	requestBytes: number;
	foreignCount: number;
	refusal: EvaluationRefusal | null;
	restored: boolean;
	networkContained: false;
	transportCompleteness: typeof EVALUATION_TRANSPORT_SCOPE;
}
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: Record<string, unknown>, names: string[]) =>
	Object.keys(value).sort().join(",") === names.sort().join(",");
function refused(): never {
	throw new Error("Evaluation transport policy refused.");
}
function identifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= 128 &&
		value.length > 0 &&
		!Array.from(value).some(
			(char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127,
		)
	);
}
export function createEvaluationConfiguration(
	model: Record<string, unknown>,
	preloadSha256: string,
	correlationId: string,
): EvaluationConfiguration {
	// Initially admit only the API proven by all three installed-SDK contracts.
	if (
		model.api !== "openai-completions" ||
		!identifier(model.provider) ||
		!identifier(model.id) ||
		typeof model.baseUrl !== "string" ||
		Buffer.byteLength(model.baseUrl, "utf8") > 2048 ||
		!Number.isSafeInteger(model.maxTokens) ||
		Number(model.maxTokens) < 1 ||
		!/^[a-f0-9]{64}$/.test(preloadSha256) ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
			correlationId,
		)
	)
		refused();
	let url: URL;
	try {
		url = new URL(model.baseUrl);
	} catch {
		return refused();
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		refused();
	return Object.freeze({
		version: 1,
		origin: url.origin,
		path: `${url.pathname.replace(/\/$/, "")}/chat/completions`,
		provider: model.provider,
		id: model.id,
		preloadSha256,
		correlationId,
		limits: EVALUATION_LIMITS,
	});
}
export function validateEvaluationConfiguration(
	value: unknown,
	model: Record<string, unknown>,
	preloadSha256: string,
	correlationId: string,
): EvaluationConfiguration {
	const expected = createEvaluationConfiguration(
		model,
		preloadSha256,
		correlationId,
	);
	if (
		!record(value) ||
		!keys(value, Object.keys(expected)) ||
		!record(value.limits)
	)
		refused();
	const limits = value.limits;
	if (
		!keys(limits, Object.keys(EVALUATION_LIMITS)) ||
		Object.entries(EVALUATION_LIMITS).some(([key, n]) => limits[key] !== n) ||
		Object.entries(expected).some(
			([key, v]) => key !== "limits" && value[key] !== v,
		)
	)
		refused();
	return expected;
}
export function evaluationConfigurationDigest(
	value: EvaluationConfiguration,
): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function sameFetchDescriptor(
	a: PropertyDescriptor | undefined,
	b: PropertyDescriptor | undefined,
) {
	return Boolean(
		a &&
			b &&
			a.value === b.value &&
			a.get === b.get &&
			a.set === b.set &&
			a.writable === b.writable &&
			a.enumerable === b.enumerable &&
			a.configurable === b.configurable,
	);
}

/** Fetch observation is not network containment. No body/header/URL text survives a call.
 * The wrapper never reads or replaces a response body; ordinary Response/Error identity
 * is preserved. Selected requests intentionally get redirect:error on a shallow init copy. */
export function installEvaluationBudget(
	configuration: EvaluationConfiguration,
) {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
	if (
		!descriptor ||
		typeof descriptor.value !== "function" ||
		!descriptor.configurable
	)
		refused();
	const original: typeof fetch = descriptor.value;
	const configurationDigest = evaluationConfigurationDigest(configuration);
	let active = false,
		disposed = false,
		restored = false;
	let requestCount = 0,
		sentRequests = 0,
		requestBytes = 0,
		foreignCount = 0;
	let refusal: EvaluationRefusal | null = null;
	const fault = (kind: EvaluationRefusal): never => {
		refusal ??= kind;
		return refused();
	};
	const markOwnershipChanged = () => {
		refusal ??= "FETCH_OWNERSHIP_CHANGED";
	};
	const wrapper: typeof fetch = async function (this: unknown, input, init) {
		let url: URL;
		try {
			if (typeof input === "string" || input instanceof URL)
				url = new URL(input);
			else if (input instanceof Request) url = new URL(input.url);
			else return fault("REQUEST_SHAPE");
		} catch {
			return fault("REQUEST_SHAPE");
		}
		if (url.origin !== configuration.origin) {
			foreignCount = Math.min(EVALUATION_LIMITS.requests + 1, foreignCount + 1);
			refusal ??= "FOREIGN_FETCH";
			return Reflect.apply(original, this, [input, init]);
		}
		requestCount = Math.min(EVALUATION_LIMITS.requests + 1, requestCount + 1);
		if (refusal) return refused();
		if (!active || disposed) return fault("OUTSIDE_PROMPT");
		if (requestCount > EVALUATION_LIMITS.requests)
			return fault("REQUEST_COUNT");
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname !== configuration.path
		)
			return fault("UNKNOWN_PATH");
		if (
			input instanceof Request ||
			!init ||
			init.method !== "POST" ||
			typeof init.body !== "string"
		)
			return fault("REQUEST_SHAPE");
		const bytes = Buffer.byteLength(init.body, "utf8");
		if (bytes > EVALUATION_LIMITS.requestBytes) return fault("REQUEST_BYTES");
		let body: unknown;
		try {
			body = JSON.parse(init.body);
		} catch {
			return fault("REQUEST_SHAPE");
		}
		if (
			!record(body) ||
			body.model !== configuration.id ||
			body.stream !== true ||
			!Array.isArray(body.messages) ||
			!body.messages.length
		)
			return fault("REQUEST_SHAPE");
		const ceilings = ["max_tokens", "max_completion_tokens"].filter((key) =>
			Object.hasOwn(body, key),
		);
		if (
			ceilings.length !== 1 ||
			Object.keys(body).some(
				(key) =>
					/token|completion|output/i.test(key) && !ceilings.includes(key),
			)
		)
			return fault("COMPLETION_CEILING");
		const ceiling = body[ceilings[0]];
		if (
			!Number.isSafeInteger(ceiling) ||
			Number(ceiling) < 1 ||
			Number(ceiling) > EVALUATION_LIMITS.completionTokens
		)
			return fault("COMPLETION_CEILING");
		sentRequests++;
		requestBytes += bytes;
		const response = await Reflect.apply(original, this, [
			input,
			{ ...init, redirect: "error" },
		]);
		if (!(response instanceof Response) || response.redirected)
			return fault("REDIRECT_OR_RECIPIENT");
		let final: URL;
		try {
			final = new URL(response.url);
		} catch {
			return fault("REDIRECT_OR_RECIPIENT");
		}
		if (
			final.origin !== configuration.origin ||
			final.pathname !== configuration.path ||
			final.username ||
			final.password ||
			final.search ||
			final.hash
		)
			return fault("REDIRECT_OR_RECIPIENT");
		return response;
	};
	Object.defineProperty(globalThis, "fetch", { ...descriptor, value: wrapper });
	const installed = Object.getOwnPropertyDescriptor(globalThis, "fetch");
	return {
		setPromptActive(value: boolean) {
			active = value && !disposed;
		},
		markOwnershipChanged,
		dispose() {
			if (disposed) return;
			disposed = true;
			active = false;
			if (
				!sameFetchDescriptor(
					Object.getOwnPropertyDescriptor(globalThis, "fetch"),
					installed,
				)
			) {
				markOwnershipChanged();
				return;
			}
			try {
				Object.defineProperty(globalThis, "fetch", descriptor);
				restored = true;
			} catch {
				markOwnershipChanged();
			}
		},
		observation(): EvaluationObservation {
			return Object.freeze({
				version: 1,
				configurationDigest,
				requestCount,
				sentRequests,
				requestBytes,
				foreignCount,
				refusal,
				restored,
				networkContained: false,
				transportCompleteness: EVALUATION_TRANSPORT_SCOPE,
			});
		},
	};
}
export function parseEvaluationObservation(
	value: unknown,
	digest: string,
): EvaluationObservation | undefined {
	if (
		!record(value) ||
		!keys(value, [
			"version",
			"configurationDigest",
			"requestCount",
			"sentRequests",
			"requestBytes",
			"foreignCount",
			"refusal",
			"restored",
			"networkContained",
			"transportCompleteness",
		]) ||
		value.version !== 1 ||
		!/^[a-f0-9]{64}$/.test(digest) ||
		value.configurationDigest !== digest ||
		value.networkContained !== false ||
		value.transportCompleteness !== EVALUATION_TRANSPORT_SCOPE ||
		typeof value.restored !== "boolean" ||
		!(
			value.refusal === null ||
			refusals.includes(value.refusal as EvaluationRefusal)
		)
	)
		return;
	for (const [key, max] of [
		["requestCount", 21],
		["sentRequests", 20],
		["requestBytes", 20 * 131_072],
		["foreignCount", 21],
	] as const) {
		if (
			!Number.isSafeInteger(value[key]) ||
			Number(value[key]) < 0 ||
			Number(value[key]) > max
		)
			return;
	}
	if (Number(value.sentRequests) > Number(value.requestCount)) return;
	return Object.freeze({
		version: 1,
		configurationDigest: digest,
		requestCount: Number(value.requestCount),
		sentRequests: Number(value.sentRequests),
		requestBytes: Number(value.requestBytes),
		foreignCount: Number(value.foreignCount),
		refusal: value.refusal as EvaluationRefusal | null,
		restored: value.restored,
		networkContained: false,
		transportCompleteness: EVALUATION_TRANSPORT_SCOPE,
	});
}
export function evaluationObservationValid(
	value: EvaluationObservation | undefined,
): boolean {
	return Boolean(
		value?.restored &&
			value.refusal === null &&
			value.foreignCount === 0 &&
			value.requestCount > 0 &&
			value.sentRequests === value.requestCount &&
			value.requestBytes > 0,
	);
}
