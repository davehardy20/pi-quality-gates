import {
	createValidationCollector,
	createValidationManifest,
	reconcileValidationReceipt,
} from "../src/pr-gate/required-validation.js";
import type { ReviewerResult } from "../src/pr-gate/reviewer.js";
import {
	type OwnedReviewState,
	validationEvidence,
} from "../src/pr-gate/validation-runtime.js";
/** Fabricated completion for DATA-ONLY fixtures. Never a real bridge or model. */
export async function withFixtureValidationEvidence(
	input: {
		runId?: string;
		headSha?: string;
		cwd: string;
		requiredValidationRequests?: readonly { tool: string; params: unknown }[];
	},
	result: ReviewerResult,
): Promise<ReviewerResult & OwnedReviewState> {
	if (!input.requiredValidationRequests?.length) return result;
	const manifest = createValidationManifest(
		{
			runId: input.runId ?? "",
			headSha: input.headSha ?? "",
			checkoutRoot: input.cwd,
		},
		input.requiredValidationRequests,
	);
	const collector = createValidationCollector(manifest, input.runId ?? "");
	const tools = collector.wrap(
		[...new Set(manifest.calls.map((call) => call.request.tool))].map(
			(name) => ({
				name,
				async execute(_id: unknown, params: unknown) {
					const p = params as { cwd: string; timeoutMs: number };
					return {
						details: {
							toolName: name,
							cwd: p.cwd,
							success: true,
							exitCode: 0,
							timedOut: false,
							aborted: false,
							spawnError: false,
							validation: { passed: true },
							requestedTimeoutMs: p.timeoutMs,
							effectiveTimeoutMs: p.timeoutMs,
							elapsedMs: 1,
						},
					};
				},
			}),
		),
	);
	for (const call of manifest.calls)
		await tools
			.find((tool) => tool.name === call.request.tool)
			?.execute("fixture", call.request.params);
	return {
		...result,
		terminationConfirmed: true,
		...validationEvidence(
			manifest,
			reconcileValidationReceipt(
				collector.finish(),
				manifest,
				input.runId ?? "",
			),
		),
	};
}
