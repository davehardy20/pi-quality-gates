/**
 * Shared review scoping primitives: diff gathering, file filtering, and task
 * intent extraction.
 *
 * Used by both the post-turn reviewer (working-tree vs HEAD) and the PR
 * pre-push review gate (HEAD vs a base ref). Keeping these in one place means
 * both reviewers apply the same gitignore/skip-filter rules, diff capping,
 * and intent-extraction heuristics.
 */

import { spawn } from "node:child_process";
import {
	REVIEW_GIT_EXECUTABLE,
	reviewGitArguments,
	reviewGitEnvironment,
} from "./review-git.js";

// ---------------------------------------------------------------------------
// Filter types
// ---------------------------------------------------------------------------

/**
 * Options for filtering files before gathering diffs.
 *
 * Two filtering layers are supported:
 *  1. `.gitignore` filtering via `git check-ignore` (accurate, respects nested files)
 *  2. `.pi/reviewer.skip` filtering via the `ignore` package (gitignore-format patterns)
 */
export interface DiffFilterOptions {
	/** Whether to exclude git-ignored files. Defaults to `false`. */
	respectGitignore?: boolean;
	/**
	 * A pre-loaded skip filter (from `loadSkipFilter`).
	 * Files matching these patterns are excluded regardless of gitignore.
	 */
	skipFilter?: {
		loaded: boolean;
		patternCount: number;
		ig: {
			ignores: (path: string) => boolean;
			filter: (paths: string[]) => string[];
		};
	} | null;
}

// ---------------------------------------------------------------------------
// Intent extraction
// ---------------------------------------------------------------------------

/**
 * Extract the most recent user task from session entries.
 * Scans entries in reverse, skipping extension-generated messages,
 * and returns the last meaningful user prompt.
 */
export function extractOriginalTask(
	entries: Array<{
		type: string;
		message?: {
			role?: string;
			content?: string | Array<{ type?: string; text?: string }>;
		};
	}>,
): string {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg?.role !== "user") continue;

		const content = msg.content;
		if (!content) continue;

		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter((p) => p.type === "text" && typeof p.text === "string")
							.map((p) => p.text)
							.join("\n")
					: "";

		if (text.trim().length > 0) {
			return text.trim();
		}
	}
	return "";
}

// ---------------------------------------------------------------------------
// File filtering
// ---------------------------------------------------------------------------

/**
 * Filter a list of file paths by removing those that match .gitignore rules.
 *
 * Uses `git check-ignore` which correctly handles nested `.gitignore` files,
 * `.git/info/exclude`, and other gitignore resolution rules.
 *
 * @param files  File paths relative to `cwd`.
 * @param cwd    The git working tree root.
 * @returns      A new array with gitignored files removed.
 */
export async function filterGitignoredFiles(
	files: string[],
	cwd: string,
): Promise<string[]> {
	if (files.length === 0) return [];

	// Use `git check-ignore --stdin -z` for NUL-separated I/O.
	// With -z, stdin expects NUL-separated paths and output is NUL-separated too.
	const filesInput = files.join("\0");
	const result = await runGit(
		["check-ignore", "--stdin", "-z"],
		cwd,
		[0, 1],
		filesInput,
	);

	// git check-ignore exits 0 if paths match, 1 if none match,
	// and outputs each ignored path separated by NUL bytes.
	if (result.exitCode === 1 || !result.stdout) {
		// No files are ignored — return all
		return [...files];
	}

	// Parse NUL-separated ignored paths
	const ignoredSet = new Set(
		result.stdout.split("\0").filter((p) => p.length > 0),
	);

	// Keep files that are NOT ignored
	return files.filter((f) => !ignoredSet.has(f));
}

/**
 * Apply all configured filters to a file list.
 *
 * Filtering order:
 *  1. `.gitignore` (if `respectGitignore` is true) — via `git check-ignore`
 *  2. `.pi/reviewer.skip` (if `skipFilter` is loaded) — via `ignore` package
 *
 * @param files   File paths relative to `cwd`.
 * @param cwd     The working directory.
 * @param options Filter options.
 * @returns       A new array with filtered files removed.
 */
export async function applyDiffFilters(
	files: string[],
	cwd: string,
	options?: DiffFilterOptions,
): Promise<string[]> {
	if (!options || files.length === 0) return [...files];

	let filtered = [...files];

	// Layer 1: .gitignore filtering via git check-ignore
	if (options.respectGitignore) {
		filtered = await filterGitignoredFiles(filtered, cwd);
	}

	// Layer 2: reviewer.skip filtering via ignore package
	if (options.skipFilter?.loaded && options.skipFilter.patternCount > 0) {
		const normalized = filtered.map((p) =>
			p.replace(/\\/g, "/").replace(/^\.\//, ""),
		);
		filtered = options.skipFilter.ig.filter(normalized);
	}

	return filtered;
}

// ---------------------------------------------------------------------------
// Diff gathering
// ---------------------------------------------------------------------------

/**
 * Generate a git diff for the given files.
 *
 * By default compares the working tree against `HEAD` (post-turn reviewer
 * use case). Pass `baseRef` to compare `baseRef..HEAD` instead (PR gate use
 * case). If a file has no HEAD (new file), falls back to
 * `git diff --no-index /dev/null`.
 *
 * When `filterOptions` are provided, files matching .gitignore or reviewer.skip
 * patterns are excluded from the diff before it is generated.
 *
 * When `structured` is true, the raw unified diff is rewritten into
 * deterministic `__new hunk__` / `__old hunk__` blocks via
 * {@link toStructuredHunks} (mirrors PR-Agent's labelled-hunk format) so the
 * reviewer can unambiguously tell added lines from removed ones. Defaults to
 * `false` to preserve the raw-diff behaviour existing callers rely on.
 */
export async function gatherDiff(
	files: string[],
	cwd: string,
	maxLines: number,
	baseRef?: string,
	filterOptions?: DiffFilterOptions,
	structured?: boolean,
): Promise<DiffCapResult> {
	// Apply filters first
	const filteredFiles = await applyDiffFilters(files, cwd, filterOptions);

	if (filteredFiles.length === 0) {
		return { text: "", truncated: false, omittedLines: 0 };
	}

	// Initial reviews use the pinned root commit, never a fabricated parent.
	const headResult = await runGit(
		[...(await reviewDiffArguments(cwd, baseRef, "patch")), ...filteredFiles],
		cwd,
	);

	// Also check for untracked files (new files not yet committed)
	const untracked: string[] = [];
	for (const file of initialCommitReviewSha(baseRef) ? [] : filteredFiles) {
		// Check if the file is tracked by git
		const tracked = await runGit(
			["ls-files", "--error-unmatch", "--", file],
			cwd,
			[0, 1],
		);
		if (tracked.exitCode !== 0) {
			untracked.push(file);
		}
	}

	let diff = headResult.stdout;

	// Add full content for untracked files
	for (const file of untracked) {
		const content = await runGit(
			[
				"diff",
				"--no-index",
				"--no-ext-diff",
				"--no-textconv",
				"--",
				"/dev/null",
				file,
			],
			cwd,
			[0, 1],
		);
		if (content.exitCode === 0 || content.exitCode === 1) {
			diff += `\n${content.stdout}`;
		}
	}

	// Cap the RAW diff BEFORE the structured-hunk transform. Running
	// toStructuredHunks first expands the diff (it duplicates context into
	// __new hunk__ / __old hunk__ blocks), which would push effective coverage
	// below the raw cap and let capDiff slice a hunk block in half. Capping the
	// raw diff keeps the cap meaningful in raw-line terms and guarantees every
	// emitted block is complete.
	const capped = capDiff(diff, maxLines);
	let text = structured ? toStructuredHunks(capped.text) : capped.text;
	// Append the truncation notice AFTER the (optional) structured-hunk
	// transform so it stays clean footer text rather than being rewritten as
	// hunk content (its leading `---` would otherwise be misclassified as a
	// removed line by toStructuredHunks).
	if (capped.truncated) {
		text += `\n\n--- DIFF TRUNCATED: ${capped.omittedLines} lines omitted (cap: ${maxLines}) ---`;
	}
	return {
		text,
		truncated: capped.truncated,
		omittedLines: capped.omittedLines,
	};
}

/**
 * Resolve the merge base between two refs. Returns the empty string if git
 * cannot resolve a common ancestor.
 */
export async function resolveMergeBase(
	cwd: string,
	head: string,
	base: string,
): Promise<string> {
	const result = await runGit(
		[
			"merge-base",
			await resolveCommit(cwd, head),
			await resolveCommit(cwd, base),
		],
		cwd,
		[0, 1],
	);
	return result.exitCode === 0 ? result.stdout.trim() : "";
}

/**
 * Count changed lines (+/-) in a diff using `git diff --stat`.
 *
 * This is much cheaper than fetching the full diff text just to count lines.
 * Uses `--numstat` which outputs `added\tdeleted\tfilename` per file.
 * Returns total added + deleted lines.
 *
 * @param files  File paths relative to `cwd`.
 * @param cwd    The working directory.
 * @param baseRef Optional base ref; defaults to HEAD (working-tree diff).
 * @returns      Total number of added + deleted lines, or -1 on error.
 */
function countNumstatLine(line: string): number {
	const [addedText, deletedText] = line.split("\t");
	const added = Number.parseInt(addedText ?? "", 10);
	const deleted = Number.parseInt(deletedText ?? "", 10);
	return (
		(Number.isNaN(added) ? 0 : added) + (Number.isNaN(deleted) ? 0 : deleted)
	);
}

function countNumstatLines(stdout: string): number {
	return stdout
		.trim()
		.split("\n")
		.reduce((total, line) => total + countNumstatLine(line), 0);
}

async function isTrackedFile(file: string, cwd: string): Promise<boolean> {
	const result = await runGit(
		["ls-files", "--error-unmatch", "--", file],
		cwd,
		[0, 1],
	);
	return result.exitCode === 0;
}

async function countFileLines(file: string, cwd: string): Promise<number> {
	const result = await runGit(
		[
			"diff",
			"--no-index",
			"--numstat",
			"--no-ext-diff",
			"--no-textconv",
			"--",
			"/dev/null",
			file,
		],
		cwd,
		[0, 1],
	);
	return countNumstatLines(result.stdout);
}

async function countUntrackedFileLines(
	files: string[],
	cwd: string,
): Promise<number> {
	let total = 0;
	for (const file of files) {
		if (!(await isTrackedFile(file, cwd))) {
			total += await countFileLines(file, cwd);
		}
	}
	return total;
}

export async function countDiffLinesFast(
	files: string[],
	cwd: string,
	baseRef?: string,
): Promise<number> {
	if (files.length === 0) return 0;

	const result = await runGit(
		[...(await reviewDiffArguments(cwd, baseRef, "numstat")), ...files],
		cwd,
	);

	return (
		countNumstatLines(result.stdout) +
		(initialCommitReviewSha(baseRef)
			? 0
			: await countUntrackedFileLines(files, cwd))
	);
}

/**
 * Outcome of capping a diff at a line limit.
 *
 * `capDiff` and `gatherDiff` both return this shape so callers can tell —
 * without parsing the diff text — whether the diff fed to the reviewer was
 * truncated. The PR-gate verdict uses `truncated` to emit a PARTIAL verdict: a
 * diff reviewed only up to the cap must never be indistinguishable from a
 * fully-reviewed PASS.
 */
export interface DiffCapResult {
	/** Diff text to feed to the reviewer (raw, or structured-hunk form). */
	text: string;
	/** `true` when the RAW diff exceeded `maxLines` and lines were dropped. */
	truncated: boolean;
	/** Number of RAW lines dropped to meet `maxLines` (0 when not truncated). */
	omittedLines: number;
}

/**
 * Cap a diff string at maxLines, keeping the most recent changes.
 *
 * Returns a structured result so callers know whether (and how much) was
 * dropped: the cap signal must reach the PR-gate verdict (a truncated diff
 * yields a PARTIAL verdict, not a full PASS). The cap is always applied to the
 * RAW diff — `gatherDiff` caps before the structured-hunk transform, never
 * after.
 */
export function capDiff(diff: string, maxLines: number): DiffCapResult {
	const lines = diff.split("\n");
	if (lines.length <= maxLines) {
		return { text: diff, truncated: false, omittedLines: 0 };
	}

	const kept = lines.slice(0, maxLines);
	const dropped = lines.length - maxLines;
	return { text: kept.join("\n"), truncated: true, omittedLines: dropped };
}

// ---------------------------------------------------------------------------
// Structured hunks (PR-Agent labelled-hunk transform)
// ---------------------------------------------------------------------------

/**
 * Tokens delimiting the deterministic labelled-hunk format emitted by
 * {@link toStructuredHunks}. Mirrors the format PR-Agent uses to give the
 * reviewer two clean, separately labelled views of every hunk.
 */
export const STRUCTURED_HUNK_NEW = "__new hunk__";
export const STRUCTURED_HUNK_OLD = "__old hunk__";

/**
 * Rewrite a unified git diff into deterministic `__new hunk__` /
 * `__old hunk__` blocks.
 *
 * For each hunk we emit two labelled sections under the file header:
 *
 * ```text
 * __new hunk__
 * <added lines and unchanged context, leading sign dropped>
 * __old hunk__
 * <removed lines and unchanged context, leading sign dropped>
 * ```
 *
 * Rationale (PR-Agent review-quality): feeding the model a raw unified diff
 * forces it to mentally separate `+`/`-` lines. Labelling the two sides
 * deterministically removes that ambiguity, improves line-number grounding,
 * and reduces hallucinated or mis-attributed findings.
 *
 * Parsing rules (deterministic — no LLM in the loop):
 *  - Lines beginning `diff --git`, `index `, `---`, `+++`, `new file mode`,
 *    `deleted file mode`, `old mode`, `new mode`, `similarity index`,
 *    `rename from`, `rename to`, `copy from`, `copy to`, and `Binary files`
 *    are treated as file headers/metadata and copied verbatim.
 *  - Lines beginning `@@ ... @@` start a new hunk.
 *  - Body lines whose first char is `+` (and is not part of `+++`) belong to
 *    the **new** side; `-` (and not `---`) belong to the **old** side; a leading
 *    space (context) belongs to both; anything else (e.g. `\ No newline at
 *    end of file`) is attached to whichever side(s) are currently open.
 *
 * The transform is pure and total: empty/`undefined`/malformed input yields an
 * empty string, and unknown line shapes are passed through to the open
 * section(s) rather than dropped.
 *
 * @param diff Raw unified diff text (output of `git diff`).
 * @returns    Deterministically labelled hunk text, or `""` for empty input.
 */
export function toStructuredHunks(diff: string): string {
	if (!diff) return "";

	const lines = diff.split("\n");
	const out: string[] = [];

	// The line currently being built for each side. `null` means "no hunk open
	// yet", so we don't emit leading `__new hunk__` blocks for file metadata.
	let newLines: string[] | null = null;
	let oldLines: string[] | null = null;

	const flush = (): void => {
		if (newLines !== null) {
			out.push(STRUCTURED_HUNK_NEW, ...newLines);
			newLines = null;
		}
		if (oldLines !== null) {
			out.push(STRUCTURED_HUNK_OLD, ...oldLines);
			oldLines = null;
		}
	};

	for (const raw of lines) {
		// File-level metadata / headers — copy verbatim, flush any open hunk.
		// `---`/`+++` are only file headers when no hunk is open: inside a hunk a
		// body line whose original content starts with `--`/`++` (e.g. a removed
		// `-- comment` or an added `++i`) would otherwise be mistaken for a
		// header. Real file headers always precede the first `@@` of a file.
		const noHunkOpen = newLines === null && oldLines === null;
		if (
			raw.startsWith("diff --git") ||
			raw.startsWith("index ") ||
			raw.startsWith("old mode ") ||
			raw.startsWith("new mode ") ||
			raw.startsWith("new file mode") ||
			raw.startsWith("deleted file mode") ||
			raw.startsWith("similarity index") ||
			raw.startsWith("rename from") ||
			raw.startsWith("rename to") ||
			raw.startsWith("copy from") ||
			raw.startsWith("copy to") ||
			raw.startsWith("Binary files") ||
			(noHunkOpen && raw.startsWith("---")) ||
			(noHunkOpen && raw.startsWith("+++"))
		) {
			flush();
			out.push(raw);
			continue;
		}

		// Hunk header — start a fresh hunk.
		if (raw.startsWith("@@")) {
			flush();
			out.push(raw);
			newLines = [];
			oldLines = [];
			continue;
		}

		// No hunk open yet (e.g. stray lines before the first @@). Pass through.
		if (newLines === null || oldLines === null) {
			out.push(raw);
			continue;
		}

		const sign = raw.length > 0 ? raw[0] : " ";
		if (sign === "+") {
			newLines.push(raw.slice(1));
		} else if (sign === "-") {
			oldLines.push(raw.slice(1));
		} else if (sign === " ") {
			const body = raw.slice(1);
			newLines.push(body);
			oldLines.push(body);
		} else {
			// e.g. "\ No newline at end of file" — attach to both open sides.
			newLines.push(raw);
			oldLines.push(raw);
		}
	}

	flush();
	return out.join("\n");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// A colon cannot occur in a Git ref. This is an internal scope, not a ref.
const INITIAL_COMMIT_PREFIX = ":initial:";

export function initialCommitReviewSha(baseRef: string | undefined) {
	if (!baseRef?.startsWith(INITIAL_COMMIT_PREFIX)) return undefined;
	const sha = baseRef.slice(INITIAL_COMMIT_PREFIX.length);
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
		throw new Error("Invalid initial-commit review scope.");
	return sha;
}

async function isInitialCommit(cwd: string, sha: string): Promise<boolean> {
	// Traversal hides parents at shallow boundaries. Inspect the original
	// commit headers instead; replacement refs must not manufacture a root.
	const result = await runGit(
		["--no-replace-objects", "cat-file", "commit", sha],
		cwd,
	);
	const headers = result.stdout.split("\n\n", 1)[0] ?? "";
	if (!headers.startsWith("tree ") || /^parent /m.test(headers)) return false;
	// Grafts can add parents without replacing the commit object. Require
	// the ancestry used by diff-tree to agree with the raw zero-parent proof.
	const ancestry = await runGit(
		[
			"--no-replace-objects",
			"rev-list",
			"--parents",
			"--max-count=1",
			sha,
			"--",
		],
		cwd,
	);
	if (ancestry.stdout.trim() !== sha) return false;
	// Captured checkout/file reads may honor replacement refs even though
	// the pinned root diff does not. Never mix those two views of a commit.
	const replacements = await runGit(
		["--no-replace-objects", "replace", "-l"],
		cwd,
	);
	return replacements.stdout.trim() === "";
}

/** Only automatic scope selection may expand a genuine initial commit. */
export async function resolveInitialCommitReviewBase(
	cwd: string,
	baseRef: string,
	reviewedHeadSha: string,
): Promise<string> {
	try {
		const head = await resolveCommit(cwd, "HEAD");
		if (head !== reviewedHeadSha || !(await isInitialCommit(cwd, head)))
			return baseRef;
		// HEAD~1 is the default selector's fallback when no default branch
		// exists (for example, an initial commit on a custom branch).
		if (baseRef === "HEAD~1") {
			try {
				await resolveCommit(cwd, baseRef);
			} catch {
				return `${INITIAL_COMMIT_PREFIX}${head}`;
			}
			return baseRef;
		}
		if ((await resolveCommit(cwd, baseRef)) === head)
			return `${INITIAL_COMMIT_PREFIX}${head}`;
	} catch {
		// No proof of an initial commit: retain the original comparison.
		// Its normal validation/empty-range guard remains fail-closed.
	}
	return baseRef;
}

async function reviewDiffArguments(
	cwd: string,
	baseRef: string | undefined,
	format: "patch" | "numstat" | "names",
): Promise<string[]> {
	const initial = initialCommitReviewSha(baseRef);
	const options = [
		...(format === "patch"
			? ["-p"]
			: format === "numstat"
				? ["--numstat"]
				: ["--name-only", "-z"]),
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
	];
	if (initial) {
		if (
			(await resolveCommit(cwd, "HEAD")) !== initial ||
			!(await isInitialCommit(cwd, initial))
		)
			throw new Error(
				"Initial-commit review scope does not match a root HEAD.",
			);
		return [
			"--no-replace-objects",
			"diff-tree",
			"--root",
			"--no-commit-id",
			"-r",
			...options,
			initial,
			"--",
		];
	}
	const base = baseRef ? `${await resolveCommit(cwd, baseRef)}..HEAD` : "HEAD";
	return ["diff", ...options, base, "--"];
}

/** NUL-delimited paths preserve Git filenames without shell or quote decoding. */
export async function listChangedFilesSinceBase(
	cwd: string,
	baseRef: string,
): Promise<string[]> {
	const result = await runGit(
		await reviewDiffArguments(cwd, baseRef, "names"),
		cwd,
	);
	return result.stdout.split("\0").filter(Boolean);
}

/** Refs are data, including valid names containing shell metacharacters. */
async function resolveCommit(cwd: string, ref: string): Promise<string> {
	const result = await runGit(
		["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
		cwd,
	);
	const sha = result.stdout.trim();
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
		throw new Error("Git did not resolve a commit.");
	return sha;
}

/** Shell-free, bounded Git execution. Failed scope discovery never means clean. */
async function runGit(
	args: string[],
	cwd: string,
	allowedCodes = [0],
	stdin?: string,
): Promise<{ stdout: string; exitCode: number }> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let bytes = 0;
		let failure: Error | undefined;
		const proc = spawn(
			REVIEW_GIT_EXECUTABLE,
			reviewGitArguments([
				args[0] === "check-ignore"
					? "--no-literal-pathspecs"
					: "--literal-pathspecs",
				"--no-optional-locks",
				...args,
			]),
			{
				cwd,
				env: reviewGitEnvironment(),
				shell: false,
				stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"],
			},
		);
		const fail = (message: string) => {
			failure ??= new Error(message);
			proc.kill("SIGKILL");
		};
		const timer = setTimeout(
			() => fail("Git review scope command timed out."),
			60_000,
		);
		proc.stdout?.on("data", (data: Buffer) => {
			bytes += data.length;
			if (bytes > 16 * 1024 * 1024)
				fail("Git review scope output exceeded its limit.");
			else if (!failure) chunks.push(data);
		});
		proc.on("error", () => {
			failure ??= new Error("Git review scope command could not start.");
		});
		proc.on("close", (code) => {
			clearTimeout(timer);
			if (failure) reject(failure);
			else if (code === null || !allowedCodes.includes(code))
				reject(
					new Error(
						`Git review scope command failed (exit ${code ?? "signal"}).`,
					),
				);
			else
				resolve({
					stdout: Buffer.concat(chunks).toString("utf8"),
					exitCode: code,
				});
		});
		proc.stdin?.on("error", () => fail("Git review scope input failed."));
		if (stdin !== undefined) proc.stdin?.end(Buffer.from(stdin, "utf8"));
	});
}
