import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEvaluationConfiguration,
	evaluationConfigurationDigest,
	evaluationObservationValid,
	installEvaluationBudget,
	parseEvaluationObservation,
	validateEvaluationConfiguration,
} from "../src/pr-gate/reviewer-evaluation.js";
import { observeProviderHttpFailures } from "../src/pr-gate/reviewer-provider-failure.js";

const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
if (!original) throw new Error("Fixture requires fetch");
afterEach(() => {
	Object.defineProperty(globalThis, "fetch", original);
});
const model = {
	provider: "openrouter",
	id: "fixture",
	api: "openai-completions",
	baseUrl: "https://evaluation.invalid/v1",
	maxTokens: 8192,
};
const sha = "a".repeat(64),
	correlation = "11111111-1111-4111-8111-111111111111";
const configuration = () =>
	createEvaluationConfiguration(model, sha, correlation);
const target = "https://evaluation.invalid/v1/chat/completions";
const body = (ceiling: unknown = 1024) =>
	JSON.stringify({
		model: "fixture",
		messages: [{ role: "user", content: "probe" }],
		stream: true,
		max_tokens: ceiling,
	});
const request = (value = body()): RequestInit => ({
	method: "POST",
	body: value,
});
function response(url = target, redirected = false) {
	const value = new Response("opaque response");
	Object.defineProperties(value, {
		url: { value: url },
		redirected: { value: redirected },
	});
	return value;
}
function setup(transport: typeof fetch = async () => response()) {
	Object.defineProperty(globalThis, "fetch", { ...original, value: transport });
	const config = configuration();
	const budget = installEvaluationBudget(config);
	budget.setPromptActive(true);
	return { config, budget };
}
describe("private evaluation request policy", () => {
	it("binds exact owner configuration and refuses unknown APIs, fields and limits", () => {
		const config = configuration();
		expect(
			validateEvaluationConfiguration(config, model, sha, correlation),
		).toEqual(config);
		for (const value of [
			{ ...config, extra: true },
			{ ...config, limits: { ...config.limits, requests: 21 } },
			{ ...config, correlationId: "other" },
		])
			expect(() =>
				validateEvaluationConfiguration(value, model, sha, correlation),
			).toThrow("refused");
		for (const changed of [
			{ ...model, api: "unknown" },
			{ ...model, maxTokens: 0 },
			{ ...model, maxTokens: 1.5 },
			{ ...model, baseUrl: "http://evaluation.invalid" },
			{ ...model, baseUrl: "DO_NOT_RETAIN_INVALID_URL" },
			{ ...model, baseUrl: `https://evaluation.invalid/${"a".repeat(2048)}` },
		])
			expect(() =>
				createEvaluationConfiguration(changed, sha, correlation),
			).toThrow("refused");
	});
	it("preserves response, receiver, body/header references and errors without consuming the response", async () => {
		const received = response();
		Object.defineProperty(received, "headers", {
			get: () => {
				throw Error("Do not inspect response headers");
			},
		});
		const headers = { authorization: "SECRET_SENTINEL" };
		const init = { ...request(), headers };
		const receiver = { marker: true };
		const transport = vi.fn(function (
			this: unknown,
			input: Parameters<typeof fetch>[0],
			options?: RequestInit,
		) {
			expect(this).toBe(receiver);
			expect(input).toBe(target);
			expect(options).not.toBe(init);
			expect(options?.body).toBe(init.body);
			expect(options?.headers).toBe(headers);
			expect(options?.redirect).toBe("error");
			return Promise.resolve(received);
		});
		const { budget, config } = setup(transport);
		expect(await Reflect.apply(fetch, receiver, [target, init])).toBe(received);
		expect(received.bodyUsed).toBe(false);
		budget.dispose();
		expect(globalThis.fetch).toBe(transport);
		const observed = budget.observation();
		expect(evaluationObservationValid(observed)).toBe(true);
		expect(
			parseEvaluationObservation(
				observed,
				evaluationConfigurationDigest(config),
			),
		).toEqual(observed);
		expect(JSON.stringify(observed)).not.toMatch(
			/SECRET_SENTINEL|https:|authorization|messages|opaque/,
		);
		const failure = new Error("opaque transport error");
		const failing = setup(async () => {
			throw failure;
		});
		await expect(fetch(target, request())).rejects.toBe(failure);
		failing.budget.dispose();
		expect(failing.budget.observation().refusal).toBeNull();
	});
	it("enforces one lifetime counter across prompt toggles and tool turns", async () => {
		const transport = vi.fn(async () => response());
		const { budget } = setup(transport);
		for (let n = 0; n < 20; n++) {
			budget.setPromptActive(false);
			budget.setPromptActive(true);
			await fetch(target, request());
		}
		await expect(fetch(target, request())).rejects.toThrow("refused");
		expect(transport).toHaveBeenCalledTimes(20);
		budget.dispose();
		expect(budget.observation()).toMatchObject({
			requestCount: 21,
			sentRequests: 20,
			refusal: "REQUEST_COUNT",
		});
	});
	it.each([
		["missing ceiling", body().replace(',"max_tokens":1024', "")],
		["nonnumeric ceiling", body("4096")],
		["fractional ceiling", body(1.5)],
		["zero ceiling", body(0)],
		["large ceiling", body(4097)],
		[
			"competing ceilings",
			body().replace(
				'"max_tokens":1024',
				'"max_tokens":1024,"max_completion_tokens":1024',
			),
		],
		[
			"unknown completion field",
			body().replace(
				'"max_tokens":1024',
				'"max_tokens":1024,"max_new_tokens":20000',
			),
		],
		["foreign model", body().replace('"fixture"', '"other"')],
		["invalid JSON", "not JSON"],
		["oversize UTF8", body().replace("probe", "🙂".repeat(40000))],
	])("refuses %s before transport", async (_name, payload) => {
		const transport = vi.fn(async () => response());
		const { budget } = setup(transport);
		await expect(fetch(target, request(payload))).rejects.toThrow("refused");
		expect(transport).not.toHaveBeenCalled();
		budget.dispose();
		expect(evaluationObservationValid(budget.observation())).toBe(false);
	});
	it("checks UTF8 byte boundaries while preserving semantically equivalent JSON formatting", async () => {
		const exact = body().replace(
			"probe",
			"a".repeat(131072 - Buffer.byteLength(body()) + 5),
		);
		expect(Buffer.byteLength(exact)).toBe(131072);
		const transport = vi.fn(async () => response());
		const { budget } = setup(transport);
		await fetch(target, request(exact));
		budget.dispose();
		expect(transport).toHaveBeenCalledOnce();
		const denied = vi.fn(async () => response());
		const next = setup(denied);
		await expect(
			fetch(target, request(exact.replace("aaaa", "aaaaa"))),
		).rejects.toThrow("refused");
		expect(denied).not.toHaveBeenCalled();
		next.budget.dispose();
		const formatted = setup();
		await fetch(target, request(`  ${body()}\n`));
		formatted.budget.dispose();
		expect(evaluationObservationValid(formatted.budget.observation())).toBe(
			true,
		);
	});
	it("does not read unknown Request/stream body shapes or route unknown selected paths", async () => {
		for (const kind of ["request", "stream", "path", "outside"]) {
			const transport = vi.fn(async () => response());
			const { budget } = setup(transport);
			if (kind === "outside") budget.setPromptActive(false);
			const stream = new ReadableStream<Uint8Array>();
			const input =
				kind === "request"
					? new Request(target, request())
					: kind === "path"
						? `${target}/unknown`
						: target;
			const init =
				kind === "stream" ? { method: "POST", body: stream } : request();
			await expect(fetch(input, init)).rejects.toThrow("refused");
			expect(transport).not.toHaveBeenCalled();
			if (input instanceof Request) expect(input.bodyUsed).toBe(false);
			expect(stream.locked).toBe(false);
			budget.dispose();
		}
	});
	it.each([
		[target, true],
		["https://other.invalid/v1/chat/completions", false],
	])("refuses redirect/foreign final recipient", async (url, redirected) => {
		const { budget } = setup(async () =>
			response(String(url), Boolean(redirected)),
		);
		await expect(fetch(target, request())).rejects.toThrow("refused");
		budget.dispose();
		expect(budget.observation().refusal).toBe("REDIRECT_OR_RECIPIENT");
	});
	it("delegates foreign traffic unchanged during startup/disposal and marks it invalid", async () => {
		const result = response();
		const init = request();
		const receiver = { foreign: true };
		const transport = vi.fn(function (
			this: unknown,
			input: Parameters<typeof fetch>[0],
			options?: RequestInit,
		) {
			expect(this).toBe(receiver);
			expect(input).toBe("https://other.invalid/foreign");
			expect(options).toBe(init);
			return Promise.resolve(result);
		});
		const { budget } = setup(transport);
		budget.setPromptActive(false);
		expect(
			await Reflect.apply(fetch, receiver, [
				"https://other.invalid/foreign",
				init,
			]),
		).toBe(result);
		budget.setPromptActive(true);
		await expect(fetch(target, request())).rejects.toThrow("refused");
		budget.dispose();
		expect(transport).toHaveBeenCalledOnce();
		expect(budget.observation()).toMatchObject({
			foreignCount: 1,
			refusal: "FOREIGN_FETCH",
			networkContained: false,
		});
	});
	it("restores in LIFO order with the production provider observer", async () => {
		const transport = vi.fn(async () => response());
		const { budget } = setup(transport);
		const provider = observeProviderHttpFailures(
			new URL("https://evaluation.invalid/v1"),
			() => true,
		);
		const value = await fetch(target, request());
		expect(value.bodyUsed).toBe(false);
		provider.dispose();
		budget.dispose();
		expect(fetch).toBe(transport);
		expect(evaluationObservationValid(budget.observation())).toBe(true);
	});
	it("never clobbers a later fetch owner or a changed descriptor", () => {
		const { budget } = setup();
		const later = async () => response();
		Object.defineProperty(globalThis, "fetch", { ...original, value: later });
		budget.dispose();
		expect(fetch).toBe(later);
		expect(budget.observation()).toMatchObject({
			restored: false,
			refusal: "FETCH_OWNERSHIP_CHANGED",
		});
		const next = setup();
		const installed = Object.getOwnPropertyDescriptor(globalThis, "fetch");
		Object.defineProperty(globalThis, "fetch", {
			...installed,
			enumerable: !installed?.enumerable,
		});
		next.budget.dispose();
		expect(
			Object.getOwnPropertyDescriptor(globalThis, "fetch")?.enumerable,
		).toBe(!installed?.enumerable);
	});
	it("refuses forged/mismatched/unbounded observation summaries", async () => {
		const { budget, config } = setup();
		await fetch(target, request());
		budget.dispose();
		const value = budget.observation();
		const digest = evaluationConfigurationDigest(config);
		for (const changed of [
			{ ...value, extra: true },
			{ ...value, requestCount: 22 },
			{ ...value, requestBytes: Infinity },
			{ ...value, networkContained: true },
			{ ...value, configurationDigest: sha },
		])
			expect(parseEvaluationObservation(changed, digest)).toBeUndefined();
	});
});
