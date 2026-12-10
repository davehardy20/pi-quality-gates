/** Machine-observed provider failures, never inferred from model/report prose. */
export type RetryableProviderFailureKind =
	| "provider_rate_limited"
	| "provider_transient"
	| "empty_terminal";

export interface RetryableProviderFailure {
	version: 1;
	kind: RetryableProviderFailureKind;
}

export function isRetryableProviderFailureKind(
	value: unknown,
): value is RetryableProviderFailureKind {
	return (
		value === "provider_rate_limited" ||
		value === "provider_transient" ||
		value === "empty_terminal"
	);
}

function statusKind(status: unknown): RetryableProviderFailureKind | undefined {
	if (status === 429) return "provider_rate_limited";
	if ([408, 502, 503, 504].includes(status as number))
		return "provider_transient";
	return undefined;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** These structured diagnostic shapes exist in all admitted SDK versions. */
export function classifyProviderDiagnostics(
	value: unknown,
): RetryableProviderFailureKind | undefined {
	if (!Array.isArray(value) || value.length > 32) return undefined;
	let candidate: RetryableProviderFailureKind | undefined;
	for (const item of value) {
		const diagnostic = object(item);
		const details = object(diagnostic?.details);
		if (diagnostic?.type === "pi_messages_response_failure") {
			candidate =
				details?.version === 1 ? statusKind(details.status) : undefined;
			continue;
		}
		const error = object(diagnostic?.error);
		if (diagnostic?.type === "provider_transport_failure") {
			candidate =
				details?.eventsEmitted === false &&
				details.phase === "before_message_stream_start" &&
				["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(error?.code as string)
					? "provider_transient"
					: undefined;
		}
	}
	return candidate;
}

/** Observe only a selected provider's final HTTP status. Delegation preserves
 * original arguments/receiver/response/error; no headers or body are inspected.
 * Unknown transports and ambiguous responses provide no retry authority. */
export function observeProviderHttpFailures(
	base: URL,
	isActive: () => boolean,
) {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
	const original = globalThis.fetch;
	let sequence = 0;
	let epoch = 0;
	let candidate: RetryableProviderFailureKind | undefined;
	let responseObserved = false;
	let installed = false;
	let disposed = false;
	const basePath = base.pathname.replace(/\/+$/, "") || "/";
	const active = () => {
		try {
			return !disposed && isActive();
		} catch {
			return false;
		}
	};
	function matches(value: unknown): boolean {
		try {
			if (typeof value !== "string") return false;
			const url = new URL(value);
			return (
				url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash &&
				url.origin === base.origin &&
				(basePath === "/" ||
					url.pathname === basePath ||
					url.pathname.startsWith(`${basePath}/`))
			);
		} catch {
			return false;
		}
	}
	const reset = () => {
		epoch++;
		candidate = undefined;
		responseObserved = false;
	};
	const wrapped: typeof fetch = function (this: unknown, ...args) {
		const requestEpoch = epoch;
		let matching = false;
		try {
			const input = args[0];
			matching =
				active() &&
				matches(
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url,
				);
		} catch {
			/* Observation cannot prevent the original request. */
		}
		const current = matching ? ++sequence : undefined;
		if (current !== undefined) {
			candidate = undefined;
			responseObserved = false;
		}
		const clear = () => {
			if (
				current !== undefined &&
				current === sequence &&
				requestEpoch === epoch
			)
				candidate = undefined;
		};
		let pending: ReturnType<typeof fetch>;
		try {
			pending = Reflect.apply(original, this, args);
		} catch (error) {
			clear();
			throw error;
		}
		return pending.then(
			(response) => {
				if (
					current !== undefined &&
					current === sequence &&
					requestEpoch === epoch
				) {
					candidate = undefined;
					responseObserved = true;
					try {
						if (
							matching &&
							active() &&
							response.redirected === false &&
							matches(response.url)
						)
							candidate = statusKind(response.status);
					} catch {
						/* Keep the actual response, without retry authority. */
					}
				}
				return response;
			},
			(error) => {
				clear();
				throw error;
			},
		);
	};
	if (
		typeof original === "function" &&
		descriptor &&
		base.protocol === "https:" &&
		!base.username &&
		!base.password &&
		!base.search &&
		!base.hash
	) {
		try {
			Object.defineProperty(globalThis, "fetch", {
				...descriptor,
				value: wrapped,
			});
			installed = true;
		} catch {
			/* No observer is preferable to changing provider behavior. */
		}
	}
	return {
		reset,
		kind: () => (installed && active() ? candidate : undefined),
		hasResponse: () => installed && active() && responseObserved,
		dispose() {
			if (disposed) return;
			disposed = true;
			reset();
			if (installed && descriptor)
				Object.defineProperty(globalThis, "fetch", descriptor);
		},
	};
}
