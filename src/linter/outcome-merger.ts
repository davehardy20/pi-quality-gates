import { normalizeAndSortPaths } from "../shared/path-utils.js";
import type {
	CombinedValidationOutcome,
	ReportMode,
	ValidationOutcome,
} from "./types.js";

export function buildCombinedSignature(results: ValidationOutcome[]): string {
	return JSON.stringify(
		results
			.map((result) => ({
				kind: result.kind,
				signature: result.signature,
			}))
			.sort((a, b) => {
				if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
				return a.signature.localeCompare(b.signature);
			}),
	);
}

export function mergeValidationOutcomes(args: {
	reportMode: ReportMode;
	results: ValidationOutcome[];
}): CombinedValidationOutcome {
	const findings = args.results.filter((result) => result.kind === "findings");
	const toolErrors = args.results.filter(
		(result) => result.kind === "tool-error",
	);
	const cleanResults = args.results.filter((result) => result.kind === "clean");
	const signature = buildCombinedSignature(args.results);
	const errorMetadata =
		toolErrors.length > 0 || args.results.some((result) => result.hasToolErrors)
			? {
					hasToolErrors: true,
					toolErrorFiles: normalizeAndSortPaths(
						args.results.flatMap((result) => result.toolErrorFiles ?? []),
					),
				}
			: {};

	const scopeMetadata = {
		toolExecutions: Array.from(
			new Map(
				args.results
					.flatMap((result) => result.toolExecutions ?? [])
					.map((tool) => [JSON.stringify(tool), tool]),
			).values(),
		),
		findingFiles: normalizeAndSortPaths(
			args.results.flatMap((r) => r.findingFiles ?? []),
		),
		...(args.results.every((r) => r.cleanFiles !== undefined)
			? {
					cleanFiles: normalizeAndSortPaths(
						args.results.flatMap((r) => r.cleanFiles ?? []),
					),
				}
			: {}),
		validationScope: {
			files: normalizeAndSortPaths(
				args.results.flatMap((r) => r.validationScope?.files ?? []),
			),
			projectRoots: normalizeAndSortPaths(
				args.results.flatMap((r) => r.validationScope?.projectRoots ?? []),
			),
		},
		projectValidations: args.results.flatMap((r) => r.projectValidations ?? []),
	};

	if (findings.length > 0) {
		return {
			...errorMetadata,
			...scopeMetadata,
			kind: "findings",
			report: [...findings, ...toolErrors]
				.map(
					(result) =>
						result.report ||
						`Validator returned ${result.kind} without diagnostics.`,
				)
				.join("\n\n"),
			affectedFiles: normalizeAndSortPaths(
				findings.flatMap((result) => result.affectedFiles),
			),
			reportMode: args.reportMode,
			signature,
			checkedFiles: [],
			skippedFiles: [],
		};
	}

	if (toolErrors.length > 0) {
		return {
			...errorMetadata,
			...scopeMetadata,
			kind: "tool-error",
			report: toolErrors
				.map(
					(result) =>
						result.report ||
						`Validator returned ${result.kind} without diagnostics.`,
				)
				.join("\n\n"),
			affectedFiles: [],
			reportMode: args.reportMode,
			signature,
			checkedFiles: [],
			skippedFiles: [],
		};
	}

	if (cleanResults.length > 0 || args.results.length === 0) {
		return {
			kind: "clean",
			...scopeMetadata,
			report: "",
			affectedFiles: [],
			reportMode: args.reportMode,
			signature,
			checkedFiles: [],
			skippedFiles: [],
		};
	}

	return {
		kind: "clean",
		report: "",
		affectedFiles: [],
		reportMode: args.reportMode,
		signature,
		checkedFiles: [],
		skippedFiles: [],
	};
}

export const __test__ = {
	buildCombinedSignature,
	mergeValidationOutcomes,
};
