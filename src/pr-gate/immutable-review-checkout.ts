import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	mkdtemp,
	open,
	opendir,
	realpath,
	rm,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
	createReviewDeadline,
	type ReviewDeadline,
} from "../shared/review-deadline.js";
import {
	REVIEW_GIT_EXECUTABLE,
	reviewGitArguments,
	reviewGitEnvironment,
} from "../shared/review-git.js";
import { createValidationManifest } from "./required-validation.js";
import { CAPTURED_MATERIAL } from "./review-observations.js";
import type { ReviewerExecution, ReviewerResult } from "./reviewer.js";
import { PENDING_REVIEW_CLEANUP } from "./validation-runtime.js";

// Accommodate ordinary native tool binaries without widening the total budget.
const MAX_DEPENDENCY_FILE_BYTES = 128 * 1024 * 1024;
const MAX_DEPENDENCY_TOTAL_BYTES = 1024 * 1024 * 1024;

/** Fixed copy accounting, shared across every root/workspace dependency tree. */
export function accountDependencyCopyBytes(
	copiedBytes: number,
	fileBytes: number,
) {
	if (
		!Number.isSafeInteger(copiedBytes) ||
		!Number.isSafeInteger(fileBytes) ||
		copiedBytes < 0 ||
		fileBytes < 0
	)
		throw new Error("Review dependency copy has invalid byte accounting.");
	if (fileBytes > MAX_DEPENDENCY_FILE_BYTES)
		throw new Error("Review dependency copy exceeds its per-file byte limit.");
	const total = copiedBytes + fileBytes;
	if (total > MAX_DEPENDENCY_TOTAL_BYTES)
		throw new Error("Review dependency copy exceeds its total byte limit.");
	return total;
}

/** Filesystem read port; never supplied by repository configuration. */
export type DependencyChunkReader = (
	file: FileHandle,
	buffer: Buffer,
	length: number,
) => Promise<number>;

const readDependencyChunk: DependencyChunkReader = async (
	file,
	buffer,
	length,
) => (await file.read(buffer, 0, length, null)).bytesRead;

/** Copy regular-file bytes under fixed quotas before each write. The caller
 * owns removal of a partial destination on failure. No whole-file buffering. */
export async function copyDependencyFile(
	from: string,
	to: string,
	copiedBytes: number,
	guard: () => void,
	read: DependencyChunkReader = readDependencyChunk,
): Promise<number> {
	guard();
	const input = await open(
		from,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	let output: FileHandle | undefined;
	try {
		const stat = await input.stat();
		if (!stat.isFile())
			throw new Error("Review dependencies contain an unsupported file kind.");
		accountDependencyCopyBytes(copiedBytes, stat.size);
		guard();
		output = await open(
			to,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			0o600,
		);
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let fileBytes = 0;
		for (;;) {
			guard();
			// Read at most one byte beyond the remaining allowance to detect
			// growth at a boundary; that probe byte is never written.
			const length = Math.min(
				buffer.length,
				MAX_DEPENDENCY_FILE_BYTES - fileBytes + 1,
				MAX_DEPENDENCY_TOTAL_BYTES - copiedBytes - fileBytes + 1,
			);
			const bytesRead = await read(input, buffer, length);
			guard();
			if (
				!Number.isSafeInteger(bytesRead) ||
				bytesRead < 0 ||
				bytesRead > length
			)
				throw new Error("Review dependency copy has invalid read accounting.");
			if (bytesRead === 0) break;
			accountDependencyCopyBytes(copiedBytes, fileBytes + bytesRead);
			await output.writeFile(buffer.subarray(0, bytesRead));
			fileBytes += bytesRead;
		}
		guard();
		await output.chmod(stat.mode & 0o777);
		guard();
		return accountDependencyCopyBytes(copiedBytes, fileBytes);
	} finally {
		try {
			await output?.close();
		} finally {
			await input.close();
		}
	}
}

const execute = promisify(execFile);
const contains = (root: string, file: string) => {
	const path = relative(root, file);
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

export interface ImmutableReviewCleanup {
	discard(): Promise<void>;
}

/** Captured source plus a private copy of installed dependencies. No installs,
 * original ignored build artifacts, settings, or credentials are copied. This
 * isolates live-checkout edits; it is not an OS sandbox against the same user. */
export async function createImmutableReviewCheckout(
	source: string,
	headSha: string,
	deadline: ReviewDeadline,
	signal?: AbortSignal,
	dependencies: {
		lstat?: (path: string) => Promise<Stats>;
		readDependencyChunk?: DependencyChunkReader;
		/** Owner-only evaluator/test seams, never repository or tool input. */
		onOwnedCleanup?: (cleanup: ImmutableReviewCleanup) => void;
		createHooks?: (path: string) => Promise<unknown>;
	} = {},
) {
	const sourceRoot = await realpath(source);
	const ownedRoot = await mkdtemp(
		join(await realpath(tmpdir()), "pi-review-checkout-"),
	);
	const cwd = join(ownedRoot, "checkout");
	let attempted = false;
	const hooks = join(ownedRoot, "empty-hooks");
	let filterOverrides: string[] = [];
	const guard = () => {
		if (signal?.aborted || deadline.remainingMs() <= 0)
			throw new Error("Immutable review checkout cancelled or timed out.");
	};
	const git = async (root: string, args: string[], cleanup = false) => {
		if (!cleanup) guard();
		return execute(
			REVIEW_GIT_EXECUTABLE,
			reviewGitArguments([
				"-c",
				`core.hooksPath=${hooks}`,
				"-c",
				"core.fsmonitor=false",
				...filterOverrides,
				...args,
			]),
			{
				cwd: root,
				env: reviewGitEnvironment(),
				encoding: "utf8",
				maxBuffer: 8 * 1024 * 1024,
				timeout: cleanup
					? 30_000
					: Math.max(1, Math.min(60_000, deadline.remainingMs())),
				...(!cleanup && signal ? { signal } : {}),
			},
		);
	};
	const disposeImpl = async () => {
		if (attempted) {
			const worktrees = (
				await git(sourceRoot, ["worktree", "list", "--porcelain", "-z"], true)
			).stdout.split("\0");
			if (worktrees.includes(`worktree ${cwd}`))
				await git(sourceRoot, ["worktree", "remove", "--force", cwd], true);
			attempted = false;
		}
		await rm(ownedRoot, { recursive: true, force: true });
	};
	let constructionSettled = () => {};
	const construction = new Promise<void>((resolve) => {
		constructionSettled = resolve;
	});
	let cleanupPromise: Promise<void> | undefined;
	const cleanup: ImmutableReviewCleanup | undefined =
		dependencies.onOwnedCleanup
			? Object.freeze({
					discard() {
						cleanupPromise ??= construction.then(disposeImpl).catch(() => {
							throw new Error("Immutable evaluation cleanup unconfirmed.");
						});
						return cleanupPromise;
					},
				})
			: undefined;
	try {
		if (cleanup) dependencies.onOwnedCleanup?.(cleanup);
		await (
			dependencies.createHooks ?? ((path) => mkdir(path, { mode: 0o700 }))
		)(hooks);
		guard();
		if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha))
			throw new Error("A captured commit SHA is required for review.");
		// Materializing a reviewed tree must not execute checkout hooks or
		// repository-selected smudge/process filters on the host.
		let filterKeys = "";
		try {
			filterKeys = (
				await git(sourceRoot, [
					"config",
					"--name-only",
					"--get-regexp",
					"^filter\\..*\\.(clean|smudge|process|required)$",
				])
			).stdout;
		} catch (error) {
			if ((error as { code?: unknown }).code !== 1) throw error;
		}
		filterOverrides = filterKeys
			.split("\n")
			.filter(Boolean)
			.flatMap((key) => {
				if (
					!/^filter\.[^\r\n\0=]+\.(clean|smudge|process|required)$/i.test(key)
				)
					throw new Error("Unsupported Git filter configuration.");
				return [
					"-c",
					`${key}=${key.toLowerCase().endsWith(".required") ? "false" : ""}`,
				];
			});
		attempted = true;
		await git(sourceRoot, ["worktree", "add", "--detach", cwd, headSha]);
		const tracked = (await git(cwd, ["ls-files", "-z"])).stdout
			.split("\0")
			.filter(Boolean);
		const assertTrackedLinksContained = async () => {
			for (const file of tracked) {
				guard();
				const path = join(cwd, file);
				if (!(await lstat(path)).isSymbolicLink()) continue;
				let target: string;
				try {
					target = await realpath(path);
				} catch {
					throw new Error("Tracked symlink has no captured target.");
				}
				if (!contains(cwd, target))
					throw new Error("Tracked symlink escapes the captured checkout.");
			}
		};
		await assertTrackedLinksContained();
		let entries = 0;
		let bytes = 0;
		const copyDependencies = async (
			from: string,
			to: string,
			depth = 0,
		): Promise<void> => {
			guard();
			if (++entries > 100_000 || depth > 64)
				throw new Error("Review dependency copy exceeds its bounded scope.");
			const stat = await (dependencies.lstat ?? lstat)(from);
			if (stat.isSymbolicLink()) {
				const target = await realpath(from);
				if (!contains(sourceRoot, target))
					throw new Error(
						"External dependency links need a repository-local installation for isolated review.",
					);
				// Workspace and package-manager links must resolve inside the captured
				// checkout, never back into the live repository.
				await symlink(join(cwd, relative(sourceRoot, target)), to);
			} else if (stat.isDirectory()) {
				await mkdir(to, { recursive: true, mode: 0o700 });
				const directory = await opendir(from);
				for await (const entry of directory) {
					if (
						[
							".git",
							".cache",
							".vite",
							".vite-temp",
							".vitest",
							".turbo",
						].includes(entry.name)
					)
						continue;
					await copyDependencies(
						join(from, entry.name),
						join(to, entry.name),
						depth + 1,
					);
				}
			} else if (stat.isFile()) {
				bytes = await copyDependencyFile(
					from,
					to,
					bytes,
					guard,
					dependencies.readDependencyChunk,
				);
			} else
				throw new Error(
					"Review dependencies contain an unsupported file kind.",
				);
		};
		const owners = new Set([
			".",
			...tracked
				.filter(
					(file) => file === "package.json" || file.endsWith("/package.json"),
				)
				.map(dirname),
		]);
		for (const owner of owners) {
			const installed = join(sourceRoot, owner, "node_modules");
			try {
				await lstat(installed);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			const destination = join(cwd, owner, "node_modules");
			try {
				await lstat(destination);
				throw new Error(
					"Captured node_modules must not contain tracked files or links.",
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			await copyDependencies(installed, destination);
		}
		guard();
		return {
			cwd: await realpath(cwd),
			async assertUnchanged() {
				guard();
				await assertTrackedLinksContained();
				const current = (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
				if (current !== headSha)
					throw new Error("Captured review HEAD changed.");
				await git(cwd, [
					"diff",
					"--quiet",
					"--no-ext-diff",
					"--no-textconv",
					"HEAD",
					"--",
				]);
			},
			dispose: cleanup?.discard ?? disposeImpl,
		};
	} catch (error) {
		constructionSettled();
		try {
			await (cleanup ? cleanup.discard() : disposeImpl());
		} catch {
			if (cleanup) throw new Error("Immutable evaluation cleanup unconfirmed.");
			throw new Error(
				`Review checkout cleanup failed; retained at ${ownedRoot}.`,
				{ cause: error },
			);
		}
		if (cleanup) throw new Error("Immutable evaluation checkout refused.");
		throw error;
	} finally {
		constructionSettled();
	}
}

function unavailable(message: string): ReviewerResult {
	return {
		report: null,
		rawOutput: message,
		stderr: message,
		exitCode: 1,
		timedOut: false,
		command: "immutable-review-checkout",
	};
}

/** Wrap the host bridge once, outside its model retry loop. The caller's real
 * context/auth authority stays intact; only execution paths point to the copy. */
export function createImmutableReviewerExecution(
	inner: ReviewerExecution,
	options: {
		requiredOnly?: boolean;
		onOwnedCleanup?: (cleanup: ImmutableReviewCleanup) => void;
	} = {},
): ReviewerExecution {
	return {
		inspectRepositoryDirectly: inner.inspectRepositoryDirectly,
		async runAttempt(input, ctx) {
			if (
				options.requiredOnly &&
				!input.requiredValidationRequests?.length &&
				!input.requiredValidation?.calls.length
			)
				return inner.runAttempt(input, ctx);
			const deadline =
				input.deadline ?? createReviewDeadline(input.config.timeoutMs);
			let checkout:
				| Awaited<ReturnType<typeof createImmutableReviewCheckout>>
				| undefined;
			let result: ReviewerResult;
			const materialTruncated = input.diffCoverage?.truncated === true;
			let integrityConfirmed = false;
			let rawCleanup: ImmutableReviewCleanup | undefined;
			let originalInnerPending: Promise<void> | undefined;
			let wrapperFinished = () => {};
			const finished = new Promise<void>((resolve) => {
				wrapperFinished = resolve;
			});
			let viewPromise: Promise<void> | undefined;
			const cleanupView: ImmutableReviewCleanup = Object.freeze({
				discard() {
					viewPromise ??= finished
						.then(async () => {
							await originalInnerPending;
							await rawCleanup?.discard();
						})
						.catch(() => {
							throw new Error("Immutable evaluation cleanup unconfirmed.");
						});
					return viewPromise;
				},
			});
			try {
				checkout = await createImmutableReviewCheckout(
					input.cwd,
					input.headSha ?? "",
					deadline,
					input.signal,
					options.onOwnedCleanup
						? {
								onOwnedCleanup: (cleanup) => {
									rawCleanup = cleanup;
									options.onOwnedCleanup?.(cleanupView);
								},
							}
						: {},
				);
				const source = await realpath(input.cwd);
				const checkoutCwd = checkout.cwd;
				const remap = (path: string) => {
					const absolute = resolve(path);
					if (!contains(source, absolute))
						throw new Error("Validation cwd escapes the source repository.");
					return join(checkoutCwd, relative(source, absolute));
				};
				// Plans are bounded parent-generated instructions with JSON paths.
				let testPlan = input.testPlan;
				for (const root of new Set([input.cwd, source]))
					testPlan = testPlan?.replaceAll(
						JSON.stringify(root).slice(1, -1),
						JSON.stringify(checkout.cwd).slice(1, -1),
					);
				const requests =
					input.requiredValidationRequests ??
					input.requiredValidation?.calls.map((call) => call.request);
				const requiredValidation =
					requests &&
					createValidationManifest(
						{
							runId: input.runId ?? "",
							headSha: input.headSha ?? "",
							checkoutRoot: checkout.cwd,
						},
						requests.map((request) => ({
							tool: request.tool,
							params: {
								...(request.params as Record<string, unknown>),
								cwd: remap((request.params as { cwd: string }).cwd),
							},
						})),
					);
				result = await inner.runAttempt(
					{
						...input,
						deadline,
						requiredValidation,
						cwd: checkout.cwd,
						sourceCwd: input.sourceCwd ?? source,
						testPlan,
						task: `${input.task}\n\nReview and validate the captured commit only in ${checkout.cwd}. The live checkout is not validation evidence.`,
						requiredVitestCalls: input.requiredVitestCalls?.map((call) => ({
							...call,
							cwd: remap(call.cwd),
						})),
					},
					ctx,
				);
				originalInnerPending = result[PENDING_REVIEW_CLEANUP];
				if (
					result.terminationConfirmed === false ||
					(result.pid && result.terminationConfirmed !== true)
				) {
					if (options.onOwnedCleanup) {
						originalInnerPending ??= new Promise<void>(() => {});
						const retainedResult = {
							...result,
							report: null,
							rawOutput:
								"Reviewer termination is unconfirmed; cleanup pending. No PASS.",
						};
						wrapperFinished();
						retainedResult[PENDING_REVIEW_CLEANUP] = cleanupView.discard();
						return retainedResult;
					}
					const retained = checkout;
					const eventual =
						result[PENDING_REVIEW_CLEANUP] ?? new Promise<void>(() => {});
					return {
						...result,
						report: null,
						[PENDING_REVIEW_CLEANUP]: eventual.then(() => retained.dispose()),
						rawOutput: `Reviewer termination is unconfirmed; checkout retained at ${checkout.cwd}. Cleanup pending. No PASS.`,
					};
				}
				await checkout.assertUnchanged();
				integrityConfirmed = true;
			} catch (error) {
				result = unavailable(
					options.onOwnedCleanup
						? "Immutable evaluation review refused."
						: `Immutable review refused: ${error instanceof Error ? error.message : "checkout failure"}`,
				);
			}
			// No checkout access follows this gate: the private view can now join
			// the one lexical disposal, including an eager owner finally.
			wrapperFinished();
			if (rawCleanup) {
				try {
					await cleanupView.discard();
				} catch {
					return unavailable(
						"Immutable evaluation cleanup unconfirmed. No PASS.",
					);
				}
			} else if (checkout) {
				try {
					await checkout.dispose();
				} catch {
					return unavailable(
						`Review checkout cleanup failed; retained at ${checkout.cwd}. No PASS.`,
					);
				}
			}
			return integrityConfirmed &&
				!input.signal?.aborted &&
				deadline.remainingMs() > 0 &&
				input.runId &&
				input.headSha
				? {
						...result,
						[CAPTURED_MATERIAL]: Object.freeze({
							runId: input.runId,
							headSha: input.headSha,
							captureConfirmed: true as const,
							integrityConfirmed: true as const,
							cleanupConfirmed: true as const,
							materialTruncated,
						}),
					}
				: result;
		},
	};
}
