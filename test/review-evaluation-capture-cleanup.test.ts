import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createImmutableReviewCheckout,
	createImmutableReviewerExecution,
	type ImmutableReviewCleanup,
} from "../src/pr-gate/immutable-review-checkout.js";
import { PR_REVIEW_CONFIG } from "../src/pr-gate/pr-review-config.js";
import { CAPTURED_MATERIAL } from "../src/pr-gate/review-observations.js";
import type { ReviewerResult } from "../src/pr-gate/reviewer.js";
import { PENDING_REVIEW_CLEANUP } from "../src/pr-gate/validation-runtime.js";
import { createReviewDeadline } from "../src/shared/review-deadline.js";

const roots: string[] = [];
const manualCaptures: Array<{ source: string; cwd: string }> = [];
function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: "pipe",
	}).trim();
}
afterEach(() => {
	for (const value of manualCaptures.splice(0)) {
		try {
			git(value.source, "worktree", "unlock", value.cwd);
		} catch {}
		try {
			git(value.source, "worktree", "remove", "--force", value.cwd);
		} catch {}
		rmSync(dirname(value.cwd), { recursive: true, force: true });
	}
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function deferred() {
	let resolve = () => {};
	let reject = (_error: Error) => {};
	const promise = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
function fixture() {
	const cwd = realpathSync(
		mkdtempSync(join(tmpdir(), "qg-capture-owner-test-")),
	);
	roots.push(cwd);
	writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
	writeFileSync(join(cwd, "source.mjs"), "export const value = 1;\n");
	git(cwd, "init", "--quiet");
	git(cwd, "add", ".");
	git(
		cwd,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"--quiet",
		"-m",
		"Baseline",
	);
	return { cwd, head: git(cwd, "rev-parse", "HEAD") };
}
const pass = (): ReviewerResult => ({
	report: {
		status: "PASS",
		confidence: "HIGH",
		findings: [],
		verified: [],
		unverifiable: [],
		summary: "Fixture",
	},
	rawOutput: "",
	stderr: "",
	exitCode: 0,
	timedOut: false,
	terminationConfirmed: true,
	command: "fixture",
});
function input(value: ReturnType<typeof fixture>, signal?: AbortSignal) {
	return {
		runId: "11111111-1111-4111-8111-111111111111",
		cwd: value.cwd,
		headSha: value.head,
		task: "Review behavior",
		files: ["source.mjs"],
		config: { ...PR_REVIEW_CONFIG, timeoutMs: 30000 },
		signal,
	};
}

describe("private constructor cleanup capability", () => {
	it("gates an eager raw discard until construction has stopped using the root", async () => {
		const source = fixture();
		const started = deferred();
		const release = deferred();
		let cleanup!: ImmutableReviewCleanup;
		let eager!: Promise<void>;
		let settled = false;
		let root = "";
		const pending = createImmutableReviewCheckout(
			source.cwd,
			source.head,
			createReviewDeadline(30000),
			undefined,
			{
				onOwnedCleanup: (cap) => {
					cleanup = cap;
					eager = cap.discard();
					void eager.then(() => {
						settled = true;
					});
				},
				createHooks: async (hooks) => {
					root = dirname(hooks);
					started.resolve();
					await release.promise;
					await mkdir(hooks, { mode: 0o700 });
				},
			},
		);
		await started.promise;
		expect(Object.keys(cleanup)).toEqual(["discard"]);
		expect(Object.isFrozen(cleanup)).toBe(true);
		expect(cleanup.discard()).toBe(eager);
		expect(settled).toBe(false);
		expect(existsSync(root)).toBe(true);
		release.resolve();
		const checkout = await pending;
		expect(checkout.dispose()).toBe(eager);
		await eager;
		expect(existsSync(root)).toBe(false);
		expect(
			git(source.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});
	it("owns hooks and callback failures without leaking paths or losing cleanup", async () => {
		for (const failure of ["hooks", "callback"]) {
			const source = fixture();
			let cleanup!: ImmutableReviewCleanup;
			let root = "";
			await expect(
				createImmutableReviewCheckout(
					source.cwd,
					source.head,
					createReviewDeadline(30000),
					undefined,
					{
						onOwnedCleanup: (cap) => {
							cleanup = cap;
							if (failure === "callback")
								throw new Error("private callback path");
						},
						createHooks: async (hooks) => {
							root = dirname(hooks);
							throw new Error("private hooks path");
						},
					},
				),
			).rejects.toThrow("Immutable evaluation checkout refused.");
			const pending = cleanup.discard();
			expect(cleanup.discard()).toBe(pending);
			await pending;
			if (root) expect(existsSync(root)).toBe(false);
		}
	});
	it("cleans an actual partial worktree when dependency population fails", async () => {
		const source = fixture();
		mkdirSync(join(source.cwd, "node_modules/tool"), { recursive: true });
		writeFileSync(
			join(source.cwd, "node_modules/tool/file"),
			"trusted dependency\n",
		);
		let cleanup!: ImmutableReviewCleanup;
		let observedWorktree = false;
		await expect(
			createImmutableReviewCheckout(
				source.cwd,
				source.head,
				createReviewDeadline(30000),
				undefined,
				{
					onOwnedCleanup: (cap) => {
						cleanup = cap;
					},
					lstat: async (path) => {
						observedWorktree = git(
							source.cwd,
							"worktree",
							"list",
							"--porcelain",
						).includes("pi-review-checkout-");
						if (path.endsWith("/tool/file"))
							throw new Error("private dependency path");
						return lstat(path);
					},
				},
			),
		).rejects.toThrow("Immutable evaluation checkout refused.");
		expect(observedWorktree).toBe(true);
		await cleanup.discard();
		expect(
			git(source.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm),
		).toHaveLength(1);
	});
});

describe("private execution-gated cleanup view", () => {
	it("protects inner execution and integrity checking from an eager owner finally", async () => {
		const source = fixture();
		const started = deferred();
		const release = deferred();
		let cap!: ImmutableReviewCleanup;
		let eager!: Promise<void>;
		let settled = false;
		let captured = "";
		const wrapped = createImmutableReviewerExecution(
			{
				runAttempt: async (attempt) => {
					captured = attempt.cwd;
					started.resolve();
					await release.promise;
					expect(existsSync(join(captured, "source.mjs"))).toBe(true);
					return pass();
				},
			},
			{
				onOwnedCleanup: (value) => {
					cap = value;
					eager = value.discard();
					void eager.then(() => {
						settled = true;
					});
				},
			},
		);
		const pending = wrapped.runAttempt(input(source));
		await started.promise;
		expect(settled).toBe(false);
		expect(existsSync(captured)).toBe(true);
		release.resolve();
		const result = await pending;
		expect(result[CAPTURED_MATERIAL]?.integrityConfirmed).toBe(true);
		expect(result[CAPTURED_MATERIAL]?.cleanupConfirmed).toBe(true);
		expect(cap.discard()).toBe(eager);
		await eager;
		expect(existsSync(captured)).toBe(false);
	});
	it("releases render refusal and cancellation without a semantic capture fact", async () => {
		for (const mode of ["refusal", "cancel"]) {
			const source = fixture();
			const controller = new AbortController();
			let cap!: ImmutableReviewCleanup;
			let captured = "";
			const wrapped = createImmutableReviewerExecution(
				{
					runAttempt: async (attempt) => {
						captured = attempt.cwd;
						if (mode === "refusal") throw new Error("private render path");
						controller.abort();
						return pass();
					},
				},
				{
					onOwnedCleanup: (value) => {
						cap = value;
					},
				},
			);
			const result = await wrapped.runAttempt(input(source, controller.signal));
			expect(result.report).toBe(null);
			expect(result[CAPTURED_MATERIAL]).toBeUndefined();
			expect(result.rawOutput).not.toContain("private render path");
			await cap.discard();
			expect(existsSync(captured)).toBe(false);
		}
	});
	it("waits saved original pending before capture removal without self-await", async () => {
		const source = fixture();
		const childClose = deferred();
		let cap!: ImmutableReviewCleanup;
		let captured = "";
		const wrapped = createImmutableReviewerExecution(
			{
				runAttempt: async (attempt) => {
					captured = attempt.cwd;
					return {
						...pass(),
						terminationConfirmed: false,
						pid: 123,
						[PENDING_REVIEW_CLEANUP]: childClose.promise,
					};
				},
			},
			{
				onOwnedCleanup: (value) => {
					cap = value;
				},
			},
		);
		const result = await wrapped.runAttempt(input(source));
		expect(result.report).toBe(null);
		expect(result[CAPTURED_MATERIAL]).toBeUndefined();
		expect(result[PENDING_REVIEW_CLEANUP]).toBe(cap.discard());
		expect(existsSync(captured)).toBe(true);
		childClose.resolve();
		await result[PENDING_REVIEW_CLEANUP];
		expect(existsSync(captured)).toBe(false);
	});
	it("holds ownership on original pending rejection and on actual Git cleanup failure", async () => {
		for (const mode of ["pending", "locked"]) {
			const source = fixture();
			const close = deferred();
			let cap!: ImmutableReviewCleanup;
			let captured = "";
			const wrapped = createImmutableReviewerExecution(
				{
					runAttempt: async (attempt) => {
						captured = attempt.cwd;
						manualCaptures.push({ source: source.cwd, cwd: captured });
						if (mode === "locked") {
							git(source.cwd, "worktree", "lock", captured);
							return pass();
						}
						return {
							...pass(),
							terminationConfirmed: false,
							pid: 123,
							[PENDING_REVIEW_CLEANUP]: close.promise,
						};
					},
				},
				{
					onOwnedCleanup: (value) => {
						cap = value;
					},
				},
			);
			const result = await wrapped.runAttempt(input(source));
			const pending = cap.discard();
			const failure = expect(pending).rejects.toThrow(
				"Immutable evaluation cleanup unconfirmed.",
			);
			if (mode === "pending")
				close.reject(new Error("Original child lifetime unconfirmed"));
			await failure;
			expect(cap.discard()).toBe(pending);
			expect(result.report).toBe(null);
			expect(result[CAPTURED_MATERIAL]).toBeUndefined();
			expect(existsSync(captured)).toBe(true);
		}
	});
});
