import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	accountDependencyCopyBytes,
	createImmutableReviewCheckout,
	createImmutableReviewerExecution,
} from "../src/pr-gate/immutable-review-checkout.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import type {
	ReviewerAttemptInput,
	ReviewerResult,
} from "../src/pr-gate/reviewer.js";
import { createValidationRootGuard } from "../src/pr-gate/reviewer-closed-session.js";
import { createReviewDeadline } from "../src/shared/review-deadline.js";

const roots: string[] = [];
const checkouts: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
	for (const checkout of checkouts.splice(0)) await checkout.dispose();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "review-snapshot-test-")),
	);
	roots.push(root);
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "Fixture");
	writeFileSync(join(cwd, "source.ts"), "captured source\n");
	writeFileSync(join(cwd, "package.json"), "{}");
	writeFileSync(join(cwd, ".gitignore"), "node_modules/\n*.generated.js\n");
	git("add", ".");
	git("commit", "-qm", "fixture");
	return {
		root,
		cwd,
		git,
		get sha() {
			return git("rev-parse", "HEAD");
		},
	};
}
function sparseDependency(file: string, bytes: number) {
	const fd = openSync(file, "wx", 0o700);
	try {
		ftruncateSync(fd, bytes);
		writeSync(fd, Buffer.from("start"), 0, 5, 0);
		writeSync(fd, Buffer.from("end"), 0, 3, bytes - 3);
	} finally {
		closeSync(fd);
	}
	chmodSync(file, 0o751);
}

const pass: ReviewerResult = {
	report: {
		status: "PASS",
		confidence: "HIGH",
		findings: [],
		verified: [],
		unverifiable: [],
		summary: "fixture",
		testExecution: { status: "PASS", summary: "fixture" },
	},
	rawOutput: "fixture",
	exitCode: 0,
	timedOut: false,
	stderr: "",
	command: "fixture",
};

describe("dependency copy byte accounting", () => {
	it("accepts the fixed 128 MiB per-file boundary", () => {
		expect(accountDependencyCopyBytes(0, 128 * 1024 * 1024)).toBe(
			128 * 1024 * 1024,
		);
		expect(accountDependencyCopyBytes(0, 0)).toBe(0);
	});

	it("rejects a file one byte over 128 MiB even below the total budget", () => {
		expect(() => accountDependencyCopyBytes(0, 128 * 1024 * 1024 + 1)).toThrow(
			"per-file byte limit",
		);
	});

	it("preserves the independent 1 GiB aggregate boundary across files", () => {
		let copied = 0;
		for (let file = 0; file < 8; file++)
			copied = accountDependencyCopyBytes(copied, 128 * 1024 * 1024);
		expect(copied).toBe(1024 * 1024 * 1024);
		expect(accountDependencyCopyBytes(copied, 0)).toBe(copied);
		// A one-byte file fits the per-file cap; only the total can reject it.
		expect(() => accountDependencyCopyBytes(copied, 1)).toThrow(
			"total byte limit",
		);
	});

	it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
		"refuses invalid accounting input %s",
		(value) => {
			expect(() => accountDependencyCopyBytes(value, 0)).toThrow(
				"invalid byte accounting",
			);
			expect(() => accountDependencyCopyBytes(0, value)).toThrow(
				"invalid byte accounting",
			);
		},
	);
});

describe("captured review checkout", () => {
	it.each(["absolute", "relative", "chained"])(
		"rejects %s tracked links into the live checkout",
		async (kind) => {
			const f = fixture();
			const target =
				kind === "relative"
					? `${"../".repeat(20)}${f.cwd.slice(1)}/source.ts`
					: join(f.cwd, "source.ts");
			symlinkSync(target, join(f.cwd, "alias.ts"));
			if (kind === "chained") symlinkSync("alias.ts", join(f.cwd, "chain.ts"));
			f.git("add", ".");
			f.git("commit", "-qm", "source links");
			const inner = vi.fn(async () => pass);
			const result = await createImmutableReviewerExecution({
				runAttempt: inner,
			}).runAttempt(
				{
					cwd: f.cwd,
					headSha: f.sha,
					config: PR_REVIEW_CONFIG,
					task: "fixture",
				} as ReviewerAttemptInput,
				{} as never,
			);
			expect(result.report).toBeNull();
			expect(result.rawOutput).toContain("Tracked symlink");
			expect(inner).not.toHaveBeenCalled();
			expect(
				f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
			).toHaveLength(1);
		},
	);

	it("permits tracked links whose real targets stay in the captured checkout", async () => {
		const f = fixture();
		symlinkSync("source.ts", join(f.cwd, "alias.ts"));
		f.git("add", ".");
		f.git("commit", "-qm", "internal link");
		const checkout = await createImmutableReviewCheckout(
			f.cwd,
			f.sha,
			createReviewDeadline(60_000),
		);
		checkouts.push(checkout);
		writeFileSync(join(f.cwd, "source.ts"), "live edit");
		expect(readFileSync(join(checkout.cwd, "alias.ts"), "utf8")).toBe(
			"captured source\n",
		);
		await checkout.assertUnchanged();
	});

	it("isolates source, installed dependencies, and ignored live build artifacts", async () => {
		const f = fixture();
		mkdirSync(join(f.cwd, "node_modules/pkg"), { recursive: true });
		writeFileSync(
			join(f.cwd, "node_modules/pkg/index.js"),
			"captured dependency",
		);
		writeFileSync(join(f.cwd, "stale.generated.js"), "live only");
		mkdirSync(join(f.cwd, "node_modules/.vite"));
		writeFileSync(
			join(f.cwd, "node_modules/.vite/stale.js"),
			"live transformed code",
		);
		const checkout = await createImmutableReviewCheckout(
			f.cwd,
			f.sha,
			createReviewDeadline(60_000),
		);
		checkouts.push(checkout);
		writeFileSync(join(f.cwd, "source.ts"), "transient live fix\n");
		writeFileSync(
			join(f.cwd, "node_modules/pkg/index.js"),
			"live dependency edit",
		);
		expect(readFileSync(join(checkout.cwd, "source.ts"), "utf8")).toBe(
			"captured source\n",
		);
		expect(
			readFileSync(join(checkout.cwd, "node_modules/pkg/index.js"), "utf8"),
		).toBe("captured dependency");
		expect(existsSync(join(checkout.cwd, "stale.generated.js"))).toBe(false);
		expect(existsSync(join(checkout.cwd, "node_modules/.vite"))).toBe(false);
		await checkout.assertUnchanged();
	});

	it("copies an ordinary dependency executable larger than 64 MiB", async () => {
		const f = fixture();
		const relative = "node_modules/@biomejs/cli-darwin-arm64/biome";
		const installed = join(f.cwd, relative);
		mkdirSync(dirname(installed), { recursive: true });
		// Exact size of the installed binary that blocked native SDK acceptance.
		const bytes = 84_933_216;
		sparseDependency(installed, bytes);
		const checkout = await createImmutableReviewCheckout(
			f.cwd,
			f.sha,
			createReviewDeadline(60_000),
		);
		checkouts.push(checkout);
		const copied = join(checkout.cwd, relative);
		expect(statSync(copied).size).toBe(bytes);
		expect(statSync(copied).mode & 0o777).toBe(0o751);
		const fd = openSync(copied, "r");
		try {
			const start = Buffer.alloc(5);
			const end = Buffer.alloc(3);
			expect(readSync(fd, start, 0, 5, 0)).toBe(5);
			expect(readSync(fd, end, 0, 3, bytes - 3)).toBe(3);
			expect(start.toString()).toBe("start");
			expect(end.toString()).toBe("end");
		} finally {
			closeSync(fd);
		}
		await checkout.assertUnchanged();
		await checkout.dispose();
		expect(existsSync(checkout.cwd)).toBe(false);
		expect(
			f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});

	it("refuses an oversized dependency file and removes its temporary worktree", async () => {
		const f = fixture();
		const installed = join(f.cwd, "node_modules/pkg/oversized");
		mkdirSync(dirname(installed), { recursive: true });
		sparseDependency(installed, 128 * 1024 * 1024 + 1);
		await expect(
			createImmutableReviewCheckout(f.cwd, f.sha, createReviewDeadline(60_000)),
		).rejects.toThrow("per-file byte limit");
		expect(statSync(installed).size).toBe(128 * 1024 * 1024 + 1);
		expect(
			f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});

	it("rewrites workspace dependency links to the captured package", async () => {
		const f = fixture();
		mkdirSync(join(f.cwd, "packages/widget"), { recursive: true });
		writeFileSync(join(f.cwd, "packages/widget/package.json"), "{}");
		writeFileSync(join(f.cwd, "packages/widget/index.js"), "captured widget");
		f.git("add", ".");
		f.git("commit", "-qm", "workspace");
		mkdirSync(join(f.cwd, "node_modules"));
		symlinkSync(
			join(f.cwd, "packages/widget"),
			join(f.cwd, "node_modules/widget"),
		);
		const checkout = await createImmutableReviewCheckout(
			f.cwd,
			f.sha,
			createReviewDeadline(60_000),
		);
		checkouts.push(checkout);
		writeFileSync(join(f.cwd, "packages/widget/index.js"), "live widget");
		expect(realpathSync(join(checkout.cwd, "node_modules/widget"))).toBe(
			join(checkout.cwd, "packages/widget"),
		);
		expect(
			readFileSync(join(checkout.cwd, "node_modules/widget/index.js"), "utf8"),
		).toBe("captured widget");
	});

	it("refuses tracked dependency links without writing through them", async () => {
		const f = fixture();
		const outside = join(f.root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "sentinel"), "untouched");
		symlinkSync(outside, join(f.cwd, "node_modules"));
		f.git("add", "-f", "node_modules");
		f.git("commit", "-qm", "tracked link");
		await expect(
			createImmutableReviewCheckout(f.cwd, f.sha, createReviewDeadline(60_000)),
		).rejects.toThrow("Tracked symlink");
		expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("untouched");
		expect(
			f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});

	it("does not execute checkout hooks or smudge filters", async () => {
		const f = fixture();
		const hook = join(f.root, "hook-ran");
		const filter = join(f.root, "filter-ran");
		const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
		writeFileSync(
			join(f.cwd, ".git/hooks/post-checkout"),
			`#!/bin/sh\nprintf hook > ${quote(hook)}\n`,
		);
		chmodSync(join(f.cwd, ".git/hooks/post-checkout"), 0o700);

		writeFileSync(join(f.cwd, ".gitattributes"), "source.ts filter=probe\n");
		f.git("add", ".gitattributes");
		f.git("commit", "-qm", "attributes");
		f.git(
			"config",
			"filter.probe.smudge",
			`printf filter > ${quote(filter)}; cat`,
		);
		f.git(
			"config",
			"filter.probe.clean",
			`printf filter > ${quote(filter)}; cat`,
		);
		f.git("config", "filter.probe.required", "true");
		const checkout = await createImmutableReviewCheckout(
			f.cwd,
			f.sha,
			createReviewDeadline(60_000),
		);
		checkouts.push(checkout);
		await checkout.assertUnchanged();
		expect(existsSync(hook)).toBe(false);
		expect(existsSync(filter)).toBe(false);
		expect(readFileSync(join(checkout.cwd, "source.ts"), "utf8")).toBe(
			"captured source\n",
		);
	});

	it("retains an owned checkout and PID when reviewer termination is unconfirmed", async () => {
		const f = fixture();
		let captured = "";
		const execution = createImmutableReviewerExecution({
			runAttempt: async (input) => {
				captured = input.cwd;
				return { ...pass, pid: process.pid, terminationConfirmed: false };
			},
		});
		const result = await execution.runAttempt({
			task: "review",
			files: ["source.ts"],
			cwd: f.cwd,
			headSha: f.sha,
			config: PR_REVIEW_CONFIG,
		});
		expect(result.report).toBeNull();
		expect(result.pid).toBe(process.pid);
		expect(existsSync(captured)).toBe(true);
		// This fixture did not spawn a reviewer process; dispose its retained copy.
		checkouts.push({
			async dispose() {
				f.git("worktree", "remove", "--force", captured);
				rmSync(dirname(captured), { recursive: true, force: true });
			},
		});
	});

	it("refuses cancelled preparation without invoking a reviewer or retaining Git registration", async () => {
		const f = fixture();
		const controller = new AbortController();
		controller.abort();
		const runAttempt = vi.fn(async () => pass);
		const result = await createImmutableReviewerExecution({
			runAttempt,
		}).runAttempt({
			task: "review",
			files: ["source.ts"],
			cwd: f.cwd,
			headSha: f.sha,
			config: PR_REVIEW_CONFIG,
			signal: controller.signal,
		});
		expect(result.report).toBeNull();
		expect(runAttempt).not.toHaveBeenCalled();
		expect(
			f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});

	it.each([false, true])(
		"cleans up after execution and rejects captured-source mutation=%s",
		async (mutate) => {
			const f = fixture();
			let captured = "";
			const ctx = { marker: "actual caller context" };
			const runAttempt = vi.fn(
				async (input: ReviewerAttemptInput, actual: unknown) => {
					captured = input.cwd;
					expect(actual).toBe(ctx);
					expect(input.testPlan).toContain(captured);
					expect(input.testPlan).not.toContain(f.cwd);
					writeFileSync(join(f.cwd, "source.ts"), "transient live edit");
					expect(readFileSync(join(captured, "source.ts"), "utf8")).toBe(
						"captured source\n",
					);
					writeFileSync(join(f.cwd, "source.ts"), "captured source\n");
					if (mutate)
						writeFileSync(
							join(captured, "source.ts"),
							"reviewer changed source",
						);
					return pass;
				},
			);
			const execution = createImmutableReviewerExecution({ runAttempt });
			const result = await execution.runAttempt(
				{
					task: "review",
					files: ["source.ts"],
					cwd: f.cwd,
					headSha: f.sha,
					config: PR_REVIEW_CONFIG,
					testPlan: `run_typecheck ${JSON.stringify({ cwd: f.cwd })}`,
				},
				ctx as never,
			);
			expect(result.report?.status ?? null).toBe(mutate ? null : "PASS");
			expect(existsSync(captured)).toBe(false);
			expect(
				f.git("worktree", "list", "--porcelain").match(/^worktree /gm),
			).toHaveLength(1);
		},
	);
});

describe("review validation root", () => {
	it("binds default and nested validation cwd and rejects live/external/symlink roots", async () => {
		const f = fixture();
		const captured = join(f.root, "captured");
		mkdirSync(captured);
		mkdirSync(join(captured, "package"));
		symlinkSync(f.cwd, join(captured, "escape"));
		const execute = vi.fn(
			async (_id: string, params: { cwd?: string }) => params,
		);
		const tools = createValidationRootGuard(
			[{ name: "run_vitest", execute }],
			captured,
		);
		expect(await tools[0].execute("id", {})).toEqual({ cwd: captured });
		expect(await tools[0].execute("id", { cwd: "package" })).toEqual({
			cwd: join(captured, "package"),
		});
		await expect(tools[0].execute("id", { cwd: f.cwd })).rejects.toThrow(
			"captured checkout",
		);
		await expect(
			tools[0].execute("id", { cwd: join(captured, "escape") }),
		).rejects.toThrow("captured checkout");
		expect(execute).toHaveBeenCalledTimes(2);
	});
});
