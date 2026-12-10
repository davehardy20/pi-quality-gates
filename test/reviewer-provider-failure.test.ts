import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyProviderDiagnostics,
	observeProviderHttpFailures,
} from "../src/pr-gate/reviewer-provider-failure.js";

const endpoint = "https://provider.invalid/v1/chat/completions";
function response(status: number, url = endpoint, redirected = false) {
	const value = new Response("unchanged body", { status });
	Object.defineProperties(value, {
		url: { value: url },
		redirected: { value: redirected },
	});
	return value;
}
afterEach(() => vi.unstubAllGlobals());

describe("selected provider HTTP failure observations", () => {
	it.each([408, 429, 502, 503, 504])(
		"observes only allowlisted HTTP %i",
		async (status) => {
			const actual = response(status);
			const fetch = vi.fn(async () => actual);
			vi.stubGlobal("fetch", fetch);
			const observer = observeProviderHttpFailures(
				new URL("https://provider.invalid/v1"),
				() => true,
			);
			try {
				const init = { headers: { authorization: "Bearer fabricated-secret" } };
				expect(await globalThis.fetch(endpoint, init)).toBe(actual);
				expect(fetch).toHaveBeenCalledWith(endpoint, init);
				expect(observer.kind()).toBe(
					status === 429 ? "provider_rate_limited" : "provider_transient",
				);
				expect(JSON.stringify(observer)).not.toContain("fabricated-secret");
			} finally {
				observer.dispose();
			}
			expect(globalThis.fetch).toBe(fetch);
		},
	);
	it.each([200, 400, 401, 403, 404, 500])(
		"clears a previous transient on HTTP %i",
		async (status) => {
			vi.stubGlobal(
				"fetch",
				vi
					.fn()
					.mockResolvedValueOnce(response(503))
					.mockResolvedValueOnce(response(status)),
			);
			const observer = observeProviderHttpFailures(
				new URL("https://provider.invalid/v1"),
				() => true,
			);
			try {
				await fetch(endpoint);
				expect(observer.kind()).toBe("provider_transient");
				await fetch(endpoint);
				expect(observer.kind()).toBeUndefined();
			} finally {
				observer.dispose();
			}
		},
	);
	it.each([
		[endpoint, endpoint, true],
		[endpoint, "https://other.invalid/v1/error", false],
		[endpoint, "https://provider.invalid/v10/error", false],
		[endpoint, "", false],
		["https://provider.invalid/v10/error", endpoint, false],
		[`${endpoint}?query=1`, endpoint, false],
		[endpoint, `${endpoint}#fragment`, false],
		[endpoint, "http://provider.invalid/v1/error", false],
	])(
		"denies mismatched or redirected request/response %s %s %s",
		async (requestUrl, finalUrl, redirected) => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					response(429, finalUrl as string, redirected as boolean),
				),
			);
			const observer = observeProviderHttpFailures(
				new URL("https://provider.invalid/v1"),
				() => true,
			);
			try {
				await fetch(requestUrl as string);
				expect(observer.kind()).toBeUndefined();
			} finally {
				observer.dispose();
			}
		},
	);
	it("ignores imports, tools, cancellation and responses after the prompt epoch", async () => {
		let active = false;
		let finish: (value: Response) => void = () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Promise<Response>((resolve) => {
						finish = resolve;
					}),
			),
		);
		const observer = observeProviderHttpFailures(
			new URL("https://provider.invalid/v1"),
			() => active,
		);
		try {
			let pending = fetch(endpoint);
			active = true;
			finish(response(429));
			await pending;
			expect(observer.kind()).toBeUndefined();
			pending = fetch(endpoint);
			active = false;
			finish(response(429));
			await pending;
			expect(observer.kind()).toBeUndefined();
			active = true;
			pending = fetch(endpoint);
			observer.reset();
			finish(response(429));
			await pending;
			expect(observer.kind()).toBeUndefined();
		} finally {
			observer.dispose();
		}
	});
	it("unrelated fetches neither erase selected-provider status nor suppress diagnostics", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => response(url === endpoint ? 429 : 200, url)),
		);
		const observer = observeProviderHttpFailures(
			new URL("https://provider.invalid/v1"),
			() => true,
		);
		try {
			await fetch("https://unrelated.invalid/status");
			expect(observer.hasResponse()).toBe(false);
			await fetch(endpoint);
			await fetch("https://unrelated.invalid/status");
			expect(observer.kind()).toBe("provider_rate_limited");
		} finally {
			observer.dispose();
		}
	});
	it("an older delayed failure cannot overwrite a newer success", async () => {
		const finish: Array<(value: Response) => void> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () => new Promise<Response>((resolve) => finish.push(resolve)),
			),
		);
		const observer = observeProviderHttpFailures(
			new URL("https://provider.invalid/v1"),
			() => true,
		);
		try {
			const first = fetch(endpoint);
			const second = fetch(endpoint);
			finish[1](response(200));
			await second;
			finish[0](response(503));
			await first;
			expect(observer.kind()).toBeUndefined();
		} finally {
			observer.dispose();
		}
	});
	it("a rejected fetch clears status and preserves its original error", async () => {
		const error = new Error("opaque fixture failure");
		const original = vi
			.fn()
			.mockResolvedValueOnce(response(429))
			.mockRejectedValueOnce(error);
		vi.stubGlobal("fetch", original);
		const observer = observeProviderHttpFailures(
			new URL("https://provider.invalid/v1"),
			() => true,
		);
		try {
			await fetch(endpoint);
			await expect(fetch(endpoint)).rejects.toBe(error);
			expect(observer.kind()).toBeUndefined();
		} finally {
			observer.dispose();
		}
		expect(globalThis.fetch).toBe(original);
	});
});

describe("SDK structured failure diagnostics", () => {
	it.each([401, 403, 200, 500, "429"])(
		"a final provider status %s overrides an earlier rate-limit",
		(status) => {
			expect(
				classifyProviderDiagnostics(
					[429, status].map((status) => ({
						type: "pi_messages_response_failure",
						details: { version: 1, status },
					})),
				),
			).toBeUndefined();
		},
	);
	it("allows versioned transient responses but never error-message prose", () => {
		expect(
			classifyProviderDiagnostics([
				{
					type: "pi_messages_response_failure",
					details: { version: 1, status: 429 },
				},
			]),
		).toBe("provider_rate_limited");
		expect(
			classifyProviderDiagnostics([
				{
					type: "pi_messages_response_failure",
					details: { version: 1, status: 401 },
				},
			]),
		).toBeUndefined();
		expect(
			classifyProviderDiagnostics([
				{
					type: "provider_transport_failure",
					details: {
						eventsEmitted: false,
						phase: "before_message_stream_start",
					},
					error: { code: "ECONNRESET" },
				},
			]),
		).toBe("provider_transient");
		expect(
			classifyProviderDiagnostics([
				{ errorMessage: "429 quota 503 unavailable" },
			]),
		).toBeUndefined();
	});
});
