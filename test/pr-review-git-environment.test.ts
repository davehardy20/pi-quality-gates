import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createImmutableReviewCheckout } from "../src/pr-gate/immutable-review-checkout.js";
import { defaultIsWorktreeClean } from "../src/pr-gate/pr-review-dispatch.js";
import {
	resolveReviewTarget,
	reviewGit,
} from "../src/pr-gate/review-target.js";
import { createReviewDeadline } from "../src/shared/review-deadline.js";
import {
	gatherDiff,
	listChangedFilesSinceBase,
	resolveMergeBase,
} from "../src/shared/review-scope.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixtures() {
	const root = realpathSync(
		mkdtempSync(path.join(tmpdir(), "review-git-env-")),
	);
	dirs.push(root);
	const git = (cwd: string, args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd,
			encoding: "utf8",
			env: Object.fromEntries(
				Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
			),
		}).trim();
	const repo = (name: string) => {
		const cwd = path.join(root, name);
		mkdirSync(cwd);
		git(cwd, ["init", "-q"]);
		for (const version of ["parent", "head"]) {
			writeFileSync(path.join(cwd, `${name}.txt`), `${name}-${version}\n`);
			git(cwd, ["add", "."]);
			git(cwd, [
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-qm",
				version,
			]);
		}
		return cwd;
	};
	return { root, git, a: repo("A"), b: repo("B") };
}
it("keeps scope, patches, clean-state and immutable validation capture on B despite inherited Git routing/config", async () => {
	const { root, a, b, git } = fixtures();
	const head = git(b, ["rev-parse", "HEAD"]),
		parent = git(b, ["rev-parse", "HEAD~1"]);
	const aBefore = git(a, ["status", "--porcelain"]);
	const aWorktrees = git(a, ["worktree", "list", "--porcelain"]);
	writeFileSync(path.join(a, "A.txt"), "A-dirty\n");
	const injected = {
		GIT_DIR: path.join(a, ".git"),
		GIT_WORK_TREE: a,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "core.worktree",
		GIT_CONFIG_VALUE_0: a,
	};
	const previous = Object.fromEntries(
		Object.keys(injected).map((k) => [k, process.env[k]]),
	);
	Object.assign(process.env, injected);
	try {
		expect(reviewGit(b, ["rev-parse", "HEAD"])).toBe(head);
		expect(await resolveMergeBase(b, "HEAD", "HEAD~1")).toBe(parent);
		expect(await listChangedFilesSinceBase(b, "HEAD~1")).toEqual(["B.txt"]);
		const diff = await gatherDiff(["B.txt"], b, 100, "HEAD~1");
		expect(diff.text).toContain("B-head");
		expect(diff.text).not.toContain("A-dirty");
		expect(defaultIsWorktreeClean(b)).toBe(true);
		const checkout = await createImmutableReviewCheckout(
			b,
			head,
			createReviewDeadline(10000),
		);
		try {
			expect(readFileSync(path.join(checkout.cwd, "B.txt"), "utf8")).toBe(
				"B-head\n",
			);
			expect(reviewGit(checkout.cwd, ["rev-parse", "HEAD"])).toBe(head);
			await checkout.assertUnchanged();
		} finally {
			await checkout.dispose();
		}
	} finally {
		for (const [k, v] of Object.entries(previous)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
	expect(readFileSync(path.join(a, "A.txt"), "utf8")).toBe("A-dirty\n");
	expect(git(a, ["worktree", "list", "--porcelain"])).toBe(aWorktrees);
	expect(aBefore).toBe("");
	expect(git(b, ["status", "--porcelain"])).toBe("");
	expect(root).toBeTruthy();
});
it("rejects escapes through logical current/trusted aliases but admits explicit external aliases", () => {
	const { root, a, b } = fixtures();
	const aliasA = path.join(root, "aliasA"),
		aliasB = path.join(root, "aliasB");
	symlinkSync(a, aliasA);
	symlinkSync(b, aliasB);
	symlinkSync(b, path.join(a, "escape"));
	const settings = path.join(root, "settings.json");
	writeFileSync(
		settings,
		JSON.stringify({
			safeTools: {
				allowCrossRepositoryCwd: true,
				trustedWorkspaceRoots: [aliasA],
			},
		}),
	);
	expect(() =>
		resolveReviewTarget(aliasA, path.join(aliasA, "escape"), settings),
	).toThrow("escapes");
	expect(() =>
		resolveReviewTarget(b, path.join(aliasA, "escape"), settings),
	).toThrow("escapes");
	expect(resolveReviewTarget(a, aliasB, settings)).toBe(b);
});
it("does not widen a trusted subdirectory into an unapproved whole-repository review", () => {
	const { root, a, b, git } = fixtures();
	const allowed = path.join(b, "allowed");
	mkdirSync(allowed);
	const settings = path.join(root, "settings.json");
	const policy = (enabled?: boolean, trusted = allowed) =>
		writeFileSync(
			settings,
			JSON.stringify({
				safeTools: {
					trustedWorkspaceRoots: [trusted],
					...(enabled === undefined
						? {}
						: { allowCrossRepositoryCwd: enabled }),
				},
			}),
		);
	const beforeA = git(a, ["status", "--porcelain"]),
		beforeB = git(b, ["worktree", "list", "--porcelain"]);
	for (const enabled of [undefined, false]) {
		policy(enabled);
		expect(() => resolveReviewTarget(a, allowed, settings)).toThrow(
			"Cross-repository cwd is disabled",
		);
	}
	policy(true);
	expect(resolveReviewTarget(a, allowed, settings)).toBe(b);
	policy(false, b);
	expect(resolveReviewTarget(a, allowed, settings)).toBe(b);
	// A Pi session already within B keeps its existing whole-repository review scope.
	policy(false);
	expect(resolveReviewTarget(allowed, undefined, settings)).toBe(b);
	expect(resolveReviewTarget(allowed, allowed, settings)).toBe(b);
	expect(git(a, ["status", "--porcelain"])).toBe(beforeA);
	expect(git(b, ["worktree", "list", "--porcelain"])).toBe(beforeB);
});
