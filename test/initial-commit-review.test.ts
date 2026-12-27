import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ignore from "ignore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPassTokenStore } from "../src/pr-gate/pass-token-store.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import type { PrReviewDispatchDeps } from "../src/pr-gate/pr-review-dispatch.js";
import {
	createReviewerExecution,
	type ReviewerExecution,
} from "../src/pr-gate/reviewer.js";
import {
	applyDiffFilters,
	countDiffLinesFast,
	gatherDiff,
	initialCommitReviewSha,
	listChangedFilesSinceBase,
	resolveInitialCommitReviewBase,
} from "../src/shared/review-scope.js";
import {
	createDispatchContext,
	createDispatchFixture,
	createFixtureReviewerExecution,
} from "./dispatch-fixtures.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function fixture(format: "sha1" | "sha256") {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "initial-review-")));
	roots.push(cwd);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q", "--initial-branch=main", `--object-format=${format}`);
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "Fixture");
	git("config", "commit.gpgsign", "false");
	git("config", "core.hooksPath", join(cwd, "disabled-hooks"));
	writeFileSync(join(cwd, "first.txt"), "initial first\n");
	writeFileSync(join(cwd, "café '$ file.txt"), "initial second\nlast line\n");
	git("add", ".");
	git("commit", "-qm", "initial");
	return { cwd, git, head: git("rev-parse", "HEAD") };
}

async function review(
	f: ReturnType<typeof fixture>,
	baseRef?: string,
	deps: Partial<PrReviewDispatchDeps> = {},
) {
	const runAttempt = vi.fn<ReviewerExecution["runAttempt"]>(async () => ({
		report: null,
		rawOutput: "inert reviewer fixture",
		exitCode: 1,
		timedOut: false,
		stderr: "inert reviewer fixture",
		command: "fixture",
	}));
	const tokens = createPassTokenStore();
	const dispatch = createDispatchFixture({
		getHeadSha: () => f.git("rev-parse", "HEAD"),
		reviewerExecution: createFixtureReviewerExecution(runAttempt),
		...deps,
	});
	const result = await dispatch.dispatch({
		ctx: createDispatchContext(f.cwd),
		state: { tokens, config: { enabled: true } },
		pi: {} as ExtensionAPI,
		baseRef,
	});
	return { runAttempt, tokens, result };
}

describe.each(["sha1", "sha256"] as const)(
	"initial-commit review (%s)",
	(format) => {
		it("sends the complete root commit to the reviewer without a remote or parent", async () => {
			const { cwd, head } = fixture(format);
			const runAttempt = vi.fn<ReviewerExecution["runAttempt"]>(async () => ({
				report: null,
				rawOutput: "inert reviewer fixture",
				exitCode: 1,
				timedOut: false,
				stderr: "inert reviewer fixture",
				command: "fixture",
			}));
			const tokens = createPassTokenStore();
			const dispatch = createDispatchFixture({
				getHeadSha: () => head,
				reviewerExecution: createFixtureReviewerExecution(runAttempt),
			});
			const result = await dispatch.dispatch({
				ctx: createDispatchContext(cwd),
				state: { tokens, config: { enabled: true } },
				pi: {} as ExtensionAPI,
			});
			expect(runAttempt).toHaveBeenCalledOnce();
			const input = runAttempt.mock.calls[0]?.[0];
			expect(input).toMatchObject({
				headSha: head,
				files: ["café '$ file.txt", "first.txt"],
			});
			expect(input?.diff).toContain("initial first");
			expect(input?.diff).toContain("initial second");
			expect(input?.diff).toContain("last line");
			expect(result.blocked).toBe(true);
			expect(tokens.hasPass(head)).toBe(false);
		});

		it("uses one pinned scope for paths, counts, filters and capped content", async () => {
			const { cwd, head } = fixture(format);
			const base = await resolveInitialCommitReviewBase(cwd, "main", head);
			expect(initialCommitReviewSha(base)).toBe(head);
			const files = await listChangedFilesSinceBase(cwd, base);
			expect(files).toEqual(["café '$ file.txt", "first.txt"]);
			expect(await countDiffLinesFast(files, cwd, base)).toBe(3);
			const filtered = await applyDiffFilters(files, cwd, {
				skipFilter: {
					loaded: true,
					patternCount: 1,
					ig: ignore().add("first.txt"),
				},
			});
			expect(filtered).toEqual(["café '$ file.txt"]);
			expect(await countDiffLinesFast(filtered, cwd, base)).toBe(2);
			const diff = await gatherDiff(filtered, cwd, 4000, base);
			expect(diff.truncated).toBe(false);
			expect(diff.text).toContain("+initial second");
			expect(diff.text).not.toContain("initial first");
			expect((await gatherDiff(files, cwd, 2, base)).truncated).toBe(true);
			writeFileSync(
				join(cwd, "untracked.txt"),
				"must not enter the snapshot\n",
			);
			expect(
				await countDiffLinesFast([...files, "untracked.txt"], cwd, base),
			).toBe(3);
			expect(
				(await gatherDiff([...files, "untracked.txt"], cwd, 4000, base)).text,
			).not.toContain("must not enter the snapshot");
		});

		it("reproduces the empty-range blocker without initial-scope selection", async () => {
			const result = await review(fixture(format), undefined, {
				resolveInitialCommitBase: async (_cwd, base) => base,
			});
			expect(result.runAttempt).not.toHaveBeenCalled();
			expect(result.result.message).toContain("Nothing to review");
		});

		it("keeps distinct default commits even when their trees are identical", async () => {
			const f = fixture(format);
			const other = f.git("commit-tree", "HEAD^{tree}", "-m", "another root");
			f.git("update-ref", "refs/remotes/origin/main", other);
			expect((await review(f)).runAttempt).not.toHaveBeenCalled();
			expect(
				await resolveInitialCommitReviewBase(f.cwd, "origin/main", f.head),
			).toBe("origin/main");
		});

		it("blocks empty snapshots, excluded scopes and excessive changed lines", async () => {
			const f = fixture(format);
			const excluded = await review(f, undefined, {
				applyDiffFilters: async () => [],
			});
			expect(excluded.runAttempt).not.toHaveBeenCalled();
			expect(excluded.result.blocked).toBe(true);
			const oversized = await review(f, undefined, {
				reviewConfig: { ...PR_REVIEW_CONFIG, maxChangedLines: 2 },
			});
			expect(oversized.runAttempt).not.toHaveBeenCalled();
			expect(oversized.result.blocked).toBe(true);
			f.git("rm", "--", "first.txt", "café '$ file.txt");
			f.git("commit", "--amend", "--allow-empty", "-qm", "empty initial");
			const empty = await review(f);
			expect(empty.runAttempt).not.toHaveBeenCalled();
			expect(empty.result.message).toContain("Nothing to review");
		});

		it("passes initial scope to host diff gathering and retains the prompt cap", async () => {
			const f = fixture(format);
			const baseRef = `:initial:${f.head}`;
			const gather = vi.fn(gatherDiff);
			const result = await createReviewerExecution({
				gatherDiff: gather,
				getPromptsDir: () =>
					join(import.meta.dirname, "../src/pr-gate/prompts"),
			}).runAttempt({
				task: "review the initial snapshot",
				files: ["first.txt"],
				cwd: f.cwd,
				baseRef,
				config: { ...PR_REVIEW_CONFIG, maxReviewerPromptChars: 1 },
			});
			expect(gather.mock.calls[0]?.[3]).toBe(baseRef);
			const gathered = await gather.mock.results[0]?.value;
			expect(gathered?.text).toContain("initial first");
			expect(result.promptBudgetExceeded).toBe(true);
		});

		it("rejects grafted default-branch roots rather than omitting initial files", async () => {
			const f = fixture(format);
			const changed = "café '$ file.txt";
			writeFileSync(join(f.cwd, changed), "grafted parent content\n");
			f.git("add", "--", changed);
			const tree = f.git("write-tree");
			const parent = f.git("commit-tree", tree, "-m", "grafted parent");
			f.git("restore", "--staged", "--worktree", "--", changed);
			writeFileSync(
				join(f.cwd, ".git", "info", "grafts"),
				`${f.head} ${parent}\n`,
			);
			// Demonstrate the unsafe native root diff: the unchanged file is absent.
			expect(
				f
					.git(
						"--no-replace-objects",
						"diff-tree",
						"--root",
						"--no-commit-id",
						"-r",
						"--name-only",
						"-z",
						f.head,
						"--",
					)
					.split("\0")
					.filter(Boolean),
			).toEqual([changed]);
			expect(await resolveInitialCommitReviewBase(f.cwd, "main", f.head)).toBe(
				"main",
			);
			const rejected = await review(f);
			expect(rejected.result.blocked).toBe(true);
			expect(rejected.runAttempt).not.toHaveBeenCalled();
			expect(rejected.tokens.hasPass(f.head)).toBe(false);
			const forced = `:initial:${f.head}`;
			await expect(listChangedFilesSinceBase(f.cwd, forced)).rejects.toThrow();
			await expect(
				countDiffLinesFast([changed, "first.txt"], f.cwd, forced),
			).rejects.toThrow();
			await expect(
				gatherDiff([changed, "first.txt"], f.cwd, 4000, forced),
			).rejects.toThrow();
		});

		it("preserves a valid parent fallback supplied by grafted history", async () => {
			const f = fixture(format);
			f.git("branch", "-m", "trunk");
			const other = f.git("commit-tree", "HEAD^{tree}", "-m", "graft");
			writeFileSync(
				join(f.cwd, ".git", "info", "grafts"),
				`${f.head} ${other}\n`,
			);
			expect(
				await resolveInitialCommitReviewBase(f.cwd, "HEAD~1", f.head),
			).toBe("HEAD~1");
		});

		it("supports an initial commit on a non-default branch", async () => {
			const f = fixture(format);
			f.git("branch", "-m", "trunk");
			expect((await review(f)).runAttempt).toHaveBeenCalledOnce();
		});

		it.each([
			"HEAD",
			"main",
			"missing-ref",
			"HEAD^{tree}",
			":initial:HEAD",
			":initial:invalid",
		])("does not expand the explicit base %s", async (baseRef) => {
			const f = fixture(format);
			const result = await review(
				f,
				baseRef === ":initial:HEAD" ? `:initial:${f.head}` : baseRef,
			);
			expect(result.runAttempt).not.toHaveBeenCalled();
			expect(result.result.blocked).toBe(true);
			expect(result.tokens.hasPass(f.head)).toBe(false);
		});

		it("keeps ordinary same-HEAD comparisons empty after another commit", async () => {
			const f = fixture(format);
			writeFileSync(join(f.cwd, "first.txt"), "second commit\n");
			f.git("commit", "-qam", "second");
			const result = await review(f);
			expect(result.runAttempt).not.toHaveBeenCalled();
			expect(result.result.message).toContain("Nothing to review");
		});

		it("rejects stale and non-root internal scopes", async () => {
			const f = fixture(format);
			const stale = await resolveInitialCommitReviewBase(f.cwd, "main", f.head);
			writeFileSync(join(f.cwd, "first.txt"), "second commit\n");
			f.git("commit", "-qam", "second");
			const notRoot = `:initial:${f.git("rev-parse", "HEAD")}`;
			for (const base of [stale, notRoot, ":initial:invalid"]) {
				await expect(listChangedFilesSinceBase(f.cwd, base)).rejects.toThrow();
				await expect(
					countDiffLinesFast(["first.txt"], f.cwd, base),
				).rejects.toThrow();
				await expect(
					gatherDiff(["first.txt"], f.cwd, 4000, base),
				).rejects.toThrow();
			}
		});

		it("does not interpret a shallow non-root tip as an initial commit", async () => {
			const f = fixture(format);
			writeFileSync(join(f.cwd, "first.txt"), "second commit\n");
			f.git("commit", "-qam", "second");
			const shallow = realpathSync(
				mkdtempSync(join(tmpdir(), "shallow-review-")),
			);
			roots.push(shallow);
			f.git("clone", "-q", "--depth=1", pathToFileURL(f.cwd).href, shallow);
			const git = (...args: string[]) =>
				execFileSync("git", ["-C", shallow, ...args], {
					encoding: "utf8",
				}).trim();
			const head = git("rev-parse", "HEAD");
			expect(git("rev-parse", "--is-shallow-repository")).toBe("true");
			expect(await resolveInitialCommitReviewBase(shallow, "main", head)).toBe(
				"main",
			);
			await expect(
				listChangedFilesSinceBase(shallow, `:initial:${head}`),
			).rejects.toThrow();
		});

		it("rejects replacements even when the original commit is a genuine root", async () => {
			const f = fixture(format);
			const other = f.git("commit-tree", "HEAD^{tree}", "-m", "replacement");
			f.git("replace", f.head, other);
			expect(await resolveInitialCommitReviewBase(f.cwd, "main", f.head)).toBe(
				"main",
			);
			await expect(
				listChangedFilesSinceBase(f.cwd, `:initial:${f.head}`),
			).rejects.toThrow();
		});

		it("does not let a replacement object hide real commit parents", async () => {
			const f = fixture(format);
			writeFileSync(join(f.cwd, "first.txt"), "second commit\n");
			f.git("commit", "-qam", "second");
			const head = f.git("rev-parse", "HEAD");
			f.git("replace", head, f.head);
			expect(await resolveInitialCommitReviewBase(f.cwd, "main", head)).toBe(
				"main",
			);
			await expect(
				listChangedFilesSinceBase(f.cwd, `:initial:${head}`),
			).rejects.toThrow();
		});
	},
);
