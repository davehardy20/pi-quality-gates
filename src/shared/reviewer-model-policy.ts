/** Only host/session metadata supplies authors; prose is never identity evidence. */
export interface ReviewerModelIdentity {
	provider?: unknown;
	id?: unknown;
}

export interface ReviewerModelPolicy {
	authors: readonly string[];
	authorIdentity: "known" | "unknown";
	candidates: readonly string[];
	excludedCount: number;
}

export function canonicalReviewerModel(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const model = value.trim();
	if (model.length > 256 || !/^[\w.-]+\/[\w./:+@-]+$/.test(model)) return null;
	return model.toLowerCase();
}

export function reviewerModelIdentifier(
	model: ReviewerModelIdentity | undefined,
): string | null {
	if (typeof model?.provider !== "string" || typeof model.id !== "string")
		return null;
	const value = `${model.provider.trim()}/${model.id.trim()}`;
	return canonicalReviewerModel(value) ? value : null;
}

export function selectIndependentReviewerModels(
	candidates: readonly string[],
	authors: readonly ReviewerModelIdentity[],
) {
	if (candidates.length > 32 || authors.length > 10_000)
		throw new Error("Reviewer model metadata exceeds its bounded scope.");
	for (const author of authors) {
		if (
			typeof author.provider === "string" &&
			author.provider.trim() &&
			typeof author.id === "string" &&
			author.id.trim() &&
			!reviewerModelIdentifier(author)
		)
			throw new Error(
				"CANNOT_REVIEW: trusted author model identity cannot be normalized.",
			);
	}
	const authorIds = new Set(
		authors
			.map(reviewerModelIdentifier)
			.map(canonicalReviewerModel)
			.filter((id): id is string => id !== null),
	);
	if (authorIds.size > 128)
		throw new Error("Reviewer author metadata exceeds its bounded scope.");
	const seen = new Set<string>();
	const eligible: string[] = [];
	let excludedCount = 0;
	for (const candidate of candidates) {
		const id = canonicalReviewerModel(candidate);
		if (!id || authorIds.has(id)) {
			excludedCount++;
			continue;
		}
		if (seen.has(id)) continue;
		seen.add(id);
		eligible.push(candidate.trim());
	}
	if (!eligible.length)
		throw new Error(
			"CANNOT_REVIEW: no distinct explicit reviewer model is eligible. Configure profiles.reviewer in ~/.pi/agent/model-fallbacks.json.",
		);
	const policy: ReviewerModelPolicy = {
		authors: [...authorIds],
		authorIdentity: authorIds.size ? "known" : "unknown",
		candidates: eligible,
		excludedCount,
	};
	return {
		model: eligible[0],
		fallbackModels: eligible.slice(1),
		reviewerModelPolicy: policy,
	};
}

export function isEligibleReviewerModel(
	model: unknown,
	policy: ReviewerModelPolicy,
): boolean {
	const id = canonicalReviewerModel(model);
	return (
		id !== null &&
		!policy.authors.includes(id) &&
		policy.candidates.some(
			(candidate) => canonicalReviewerModel(candidate) === id,
		)
	);
}
