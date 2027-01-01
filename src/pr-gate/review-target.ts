import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	REVIEW_GIT_EXECUTABLE,
	reviewGitArguments,
	reviewGitEnvironment,
} from "../shared/review-git.js";

export class ReviewTargetError extends Error {}

function expand(value: string): string {
	return value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value;
}
function within(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return (
		relative === "" ||
		(!relative.startsWith("..") && !path.isAbsolute(relative))
	);
}
/** Fixed native Git, never a binary selected through the repository's PATH. */
export function reviewGit(cwd: string, args: string[]): string {
	return execFileSync(REVIEW_GIT_EXECUTABLE, reviewGitArguments(args), {
		cwd: expand(cwd),
		env: reviewGitEnvironment(),
		encoding: "utf8",
		timeout: 10000,
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}
export function reviewGitRoot(cwd: string): string {
	return realpathSync(reviewGit(cwd, ["rev-parse", "--show-toplevel"]));
}
/** Owner-global policy only: target project settings cannot grant access. */
export function resolveReviewTarget(
	sessionCwd: string,
	requested?: string,
	settingsPath = path.join(homedir(), ".pi/agent/settings.json"),
): string {
	if (requested === undefined) {
		try {
			return reviewGitRoot(sessionCwd);
		} catch {
			return sessionCwd;
		}
	}
	if (
		typeof requested !== "string" ||
		!requested.trim() ||
		requested.includes("\0")
	)
		throw new ReviewTargetError("Invalid review cwd.");
	const expanded = expand(requested);
	if (!path.isAbsolute(expanded))
		throw new ReviewTargetError(
			"Review cwd must be absolute or start with ~/.",
		);
	const target = realpathSync(expanded);
	if (!statSync(target).isDirectory())
		throw new ReviewTargetError("Review cwd must be a directory.");
	const home = realpathSync(homedir());
	if (target === path.parse(target).root || target === home)
		throw new ReviewTargetError(
			"Review cwd cannot select the filesystem or home root.",
		);
	const current = realpathSync(sessionCwd);
	let settings: {
		safeTools?: {
			allowCrossRepositoryCwd?: unknown;
			trustedWorkspaceRoots?: unknown;
		};
	} = {};
	try {
		settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	} catch (error) {
		if (
			!within(current, target) &&
			(error as NodeJS.ErrnoException).code !== "ENOENT"
		)
			throw new ReviewTargetError("Cannot read owner repository policy.");
	}
	const roots = [
		{ logical: path.resolve(expand(sessionCwd)), canonical: current },
	];
	const configured = settings.safeTools?.trustedWorkspaceRoots;
	if (Array.isArray(configured))
		for (const root of configured) {
			if (typeof root === "string")
				try {
					roots.push({
						logical: path.resolve(expand(root)),
						canonical: realpathSync(expand(root)),
					});
				} catch {
					/* Unavailable trusted roots grant nothing. */
				}
		}
	const lexical = path.resolve(expanded);
	// A lexical path inside an admitted root cannot escape through a symlink.
	if (
		roots.some(
			(root) =>
				(within(root.logical, lexical) || within(root.canonical, lexical)) &&
				!within(root.canonical, target),
		)
	)
		throw new ReviewTargetError("Review cwd escapes its trusted root.");
	const legacy = roots.some((root) => within(root.canonical, target));
	const requireCrossRepositoryPermission = () => {
		if (
			settings.safeTools?.allowCrossRepositoryCwd !== undefined &&
			typeof settings.safeTools.allowCrossRepositoryCwd !== "boolean"
		)
			throw new ReviewTargetError(
				"Invalid owner safeTools.allowCrossRepositoryCwd; expected boolean.",
			);
		if (settings.safeTools?.allowCrossRepositoryCwd !== true)
			throw new ReviewTargetError(
				"Cross-repository cwd is disabled; enable safeTools.allowCrossRepositoryCwd in owner settings.",
			);
	};
	if (!legacy) requireCrossRepositoryPermission();
	let boundary = target;
	while (!existsSync(path.join(boundary, ".git"))) {
		const parent = path.dirname(boundary);
		if (parent === boundary)
			throw new ReviewTargetError("Review cwd must select a Git worktree.");
		boundary = parent;
	}
	const original = statSync(target);
	const rootIdentity = statSync(boundary);
	const gitIdentity = lstatSync(path.join(boundary, ".git"));
	const root = reviewGitRoot(target);
	if (
		root !== boundary ||
		reviewGit(target, ["rev-parse", "--is-bare-repository"]) !== "false"
	)
		throw new ReviewTargetError(
			"Review cwd must select a non-bare Git worktree at its actual root.",
		);
	if (root === path.parse(root).root || root === home)
		throw new ReviewTargetError(
			"Review repository cannot be the filesystem or home root.",
		);
	// Review captures the entire Git root, not only the requested subdirectory.
	// A narrow trusted directory cannot grant access to its untrusted siblings.
	if (!roots.some((scope) => within(scope.canonical, root))) {
		let sessionRoot: string | undefined;
		try {
			sessionRoot = reviewGitRoot(current);
		} catch {
			/* No originating repository scope. */
		}
		// No-cwd review already covers the originating repository, including when
		// the Pi session starts in a repository subdirectory.
		if (root !== sessionRoot) requireCrossRepositoryPermission();
	}

	const same = (
		a: { dev: number; ino: number },
		b: { dev: number; ino: number },
	) => a.dev === b.dev && a.ino === b.ino;
	if (
		realpathSync(expanded) !== target ||
		!same(original, statSync(target)) ||
		!same(rootIdentity, statSync(root)) ||
		!same(gitIdentity, lstatSync(path.join(root, ".git")))
	)
		throw new ReviewTargetError(
			"Review repository changed during target resolution.",
		);
	return root;
}

/** Shell-style argv only for slash commands; never executed as shell source. */
export function parseReviewArgs(raw: string): {
	cwd?: string;
	positional?: string;
	status: boolean;
} {
	const values: string[] = [];
	const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s"']+)/g;
	let end = 0;
	for (const match of raw.matchAll(pattern)) {
		if (raw.slice(end, match.index).trim())
			throw new ReviewTargetError("Invalid quoted arguments.");
		values.push(
			match[1] !== undefined
				? match[1].replace(/\\(["\\])/g, "$1")
				: (match[2] ?? match[3]),
		);
		end = (match.index ?? 0) + match[0].length;
	}
	if (raw.slice(end).trim())
		throw new ReviewTargetError("Invalid quoted arguments.");
	let cwd: string | undefined;
	let positional: string | undefined;
	let status = false;
	for (let i = 0; i < values.length; i++) {
		const value = values[i];
		if (value === "--cwd") {
			if (cwd !== undefined || !values[i + 1])
				throw new ReviewTargetError("Use one --cwd path.");
			cwd = values[++i];
		} else if (value === "status" || value === "--status") status = true;
		else {
			if (positional !== undefined || value.startsWith("--"))
				throw new ReviewTargetError("Unexpected review argument.");
			positional = value;
		}
	}
	return { cwd, positional, status };
}
