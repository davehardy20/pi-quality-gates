import { randomUUID } from "node:crypto";
import {
	createValidationCollector,
	createValidationManifest,
	createValidationReceiptObserver,
	type ValidationManifest,
	type ValidationProcessClose,
} from "./required-validation.js";
import {
	CLOSED_REVIEWER_SAFE_TOOLS,
	collectedRequiredFile,
	createValidationRootGuard,
} from "./reviewer-closed-session.js";
import {
	isRetryableProviderFailureKind,
	type RetryableProviderFailureKind,
} from "./reviewer-provider-failure.js";
import {
	type OwnedReviewState,
	PENDING_REVIEW_CLEANUP,
	validationEvidence,
} from "./validation-runtime.js";

interface Tool {
	name: string;
	execute: (...args: never[]) => unknown;
	readonly [key: string]: unknown;
}
export type OrchestratorValidationCompletion = {
	startupIdentityConfirmed: boolean;
	lifecycle: ValidationProcessClose;
} & (
	| { kind: "report"; terminalAnswerObserved: boolean }
	| {
			kind: "provider-retry";
			retryKind: RetryableProviderFailureKind;
			assistantStarted: boolean;
			toolExecutionObserved: boolean;
	  }
);
export interface OrchestratorValidationAttempt {
	correlationId: string;
	wrapTools<T extends Readonly<Tool>>(tools: readonly T[]): readonly T[];
	complete(completion: OrchestratorValidationCompletion): void;
}
const refused = (): never => {
	throw new Error("Trusted orchestrator validation refused (NOT_RUN).");
};
/** Owner callbacks only. These observations are not SDK stdout attestation. */
export function createOrchestratorValidation(input: ValidationManifest) {
	const manifest = createValidationManifest(
		input,
		input.calls.map((call) => call.request),
	);
	if (JSON.stringify(input) !== JSON.stringify(manifest)) return refused();
	let epoch = 0,
		begun = false,
		wrapped = false,
		anyTool = false,
		retryAllowed = false,
		completed = false,
		fault = false;
	let evidence: OwnedReviewState | undefined;
	return {
		beforeAttempt() {
			if (fault || (epoch && (!retryAllowed || anyTool))) {
				fault = true;
				return refused();
			}
			epoch++;
			begun = false;
			wrapped = false;
			retryAllowed = false;
			completed = false;
			evidence = undefined;
		},
		beginValidationAttempt(): OrchestratorValidationAttempt {
			if (fault || !epoch || begun) {
				fault = true;
				return refused();
			}
			begun = true;
			const ownEpoch = epoch,
				correlationId = randomUUID();
			const collector = createValidationCollector(manifest, correlationId, {
				verifySelectedVitest: (call, result) => {
					if (call.request.tool !== "run_vitest" || !call.request.params.config)
						return false;
					return collectedRequiredFile(
						(result as { details?: { vitestCollection?: unknown } })?.details
							?.vitestCollection,
						{
							...call.request.params,
							config: call.request.params.config,
							root: call.request.params.cwd,
							identity: call.request.params.paths[0],
						},
					);
				},
			});
			const observer = createValidationReceiptObserver(manifest, correlationId);
			return {
				correlationId,
				wrapTools<T extends Readonly<Tool>>(tools: readonly T[]): readonly T[] {
					if (ownEpoch !== epoch) return refused();
					const names = [
						"read",
						"grep",
						"find",
						"ls",
						...CLOSED_REVIEWER_SAFE_TOOLS,
					].sort();
					if (
						fault ||
						wrapped ||
						completed ||
						JSON.stringify(tools.map((t) => t.name).sort()) !==
							JSON.stringify(names)
					) {
						fault = true;
						return refused();
					}
					wrapped = true;
					return createValidationRootGuard(
						collector.wrap(tools),
						manifest.checkoutRoot,
					).map(
						(tool) =>
							({
								...tool,
								async execute(...args: never[]) {
									if (ownEpoch !== epoch || fault || completed)
										return refused();
									anyTool = true;
									return Reflect.apply(tool.execute, tool, args);
								},
							}) as T,
					);
				},
				complete(completion) {
					if (ownEpoch !== epoch) return;
					if (fault || completed || !wrapped) {
						fault = true;
						return;
					}
					completed = true;
					try {
						if (completion.kind === "provider-retry") {
							if (
								anyTool ||
								!completion.assistantStarted ||
								completion.toolExecutionObserved !== false ||
								!isRetryableProviderFailureKind(completion.retryKind)
							)
								return refused();
							observer.observe(
								{ type: "reviewer_retryable_failure" },
								completion.startupIdentityConfirmed,
							);
						} else if (
							completion.kind === "report" &&
							completion.terminalAnswerObserved === true
						) {
							observer.observe(
								collector.finish(),
								completion.startupIdentityConfirmed,
							);
							observer.observe(
								{ type: "message_end", message: { role: "assistant" } },
								completion.startupIdentityConfirmed,
							);
						} else return refused();
						observer.close();
						const result = observer.finish(completion.lifecycle);
						retryAllowed = result.retry;
						if (result.validation)
							evidence = validationEvidence(manifest, result.validation);
					} catch {
						fault = true;
					}
				},
			};
		},
		evidence(): OwnedReviewState | undefined {
			return !fault && completed ? evidence : undefined;
		},
	};
}

export interface ConfirmedOrchestratorRegistration {
	cancel(): void | Promise<void>;
	forceTerminate(): void | Promise<void>;
	/** Actual eventual close/disposal notifier; independent of review abort. */
	waitForTermination(): Promise<void>;
	dispose(): void | Promise<void>;
}
/** Bounded teardown, followed by a private eventual-cleanup lifetime if held.
 * A rejected notifier never proves termination and cannot release ownership. */
export async function closeOrchestratorRegistration(
	registration: ConfirmedOrchestratorRegistration,
): Promise<OwnedReviewState & { terminationConfirmed: boolean }> {
	const never = () => new Promise<void>(() => {});
	let closed: Promise<void>;
	try {
		closed = Promise.resolve(registration.waitForTermination()).catch(never);
	} catch {
		closed = never();
	}
	const disposed = closed.then(() => registration.dispose());
	// Attach a rejection handler immediately; failed disposal retains the slot.
	const cleanup = disposed.catch(never);
	const invoke = (operation: () => void | Promise<void>) => {
		try {
			void Promise.resolve(operation()).catch(() => {});
		} catch {
			/* signal is not closure */
		}
	};
	const wait = async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				cleanup.then(() => true),
				new Promise<false>((done) => {
					timer = setTimeout(() => done(false), 5000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
	invoke(() => registration.cancel());
	if (await wait()) return { terminationConfirmed: true };
	invoke(() => registration.forceTerminate());
	if (await wait()) return { terminationConfirmed: true };
	return { terminationConfirmed: false, [PENDING_REVIEW_CLEANUP]: cleanup };
}
