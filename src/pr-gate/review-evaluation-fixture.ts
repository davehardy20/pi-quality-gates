import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { copyDependencyFile } from "./immutable-review-checkout.js";
import {
	type EvaluationCase,
	evaluationCase,
} from "./review-evaluation-corpus.js";

const execute = promisify(execFile);
const digest = (value: string | Buffer) =>
	createHash("sha256").update(value).digest("hex");
async function readMetadata(file: string): Promise<Buffer> {
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > 1_048_576)
			throw new Error("Evaluation metadata exceeds its bounded scope.");
		const buffer = Buffer.alloc(1_048_577);
		let bytes = 0;
		for (;;) {
			const count = (
				await handle.read(buffer, bytes, buffer.length - bytes, null)
			).bytesRead;
			bytes += count;
			if (bytes > 1_048_576)
				throw new Error("Evaluation metadata exceeds its bounded scope.");
			if (!count) return buffer.subarray(0, bytes);
		}
	} finally {
		await handle.close();
	}
}
const OWNED = new WeakMap<
	object,
	{ discarded: boolean; populated: boolean; copied: boolean }
>();
export interface EvaluationWorkspace {
	readonly cwd: string;
	discard(): Promise<void>;
}
export interface EvaluationFixture {
	readonly caseId: string;
	readonly base: string;
	readonly head: string;
	readonly manifestDigest: string;
	readonly files: Readonly<Record<string, string>>;
}
export interface EvaluationToolchain {
	readonly lockDigest: string;
	readonly contentDigest: string;
	readonly files: number;
	readonly bytes: number;
	readonly versions: Readonly<Record<string, string>>;
}
/** Create ownership before any population. Errors never supply deletion paths. */
export async function createEvaluationWorkspace(): Promise<EvaluationWorkspace> {
	const root = await mkdtemp(join(await realpath(tmpdir()), "qg-evaluation-"));
	let pending: Promise<void> | undefined;
	const state = { discarded: false, populated: false, copied: false };
	const workspace = Object.freeze({
		cwd: join(root, "workspace"),
		discard: () => {
			state.discarded = true;
			pending ??= rm(root, { recursive: true, force: true });
			return pending;
		},
	});
	OWNED.set(workspace, state);
	return workspace;
}
function owned(workspace: EvaluationWorkspace) {
	const state = OWNED.get(workspace);
	if (!state || state.discarded)
		throw new Error("Evaluation workspace ownership missing.");
	return state;
}
/** Isolated deterministic Git; never inherits GIT_* configuration or hooks. */
async function git(cwd: string, args: string[]): Promise<string> {
	const result = await execute(
		"git",
		[
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.autocrlf=false",
			...args,
		],
		{
			cwd,
			timeout: 30_000,
			maxBuffer: 1_048_576,
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_SYSTEM: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
				GIT_AUTHOR_NAME: "Fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.invalid",
				GIT_COMMITTER_NAME: "Fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.invalid",
				GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
				GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
			},
		},
	);
	return result.stdout.trim();
}
/** Fixed-catalog accident guard, not a sandbox for arbitrary JavaScript. */
export function auditEvaluationCase(value: EvaluationCase): void {
	if (evaluationCase(value.id) !== value)
		throw new Error("Untrusted evaluation case.");
	for (const revision of [value.baseline, value.head]) {
		for (const [file, source] of Object.entries(revision)) {
			if (
				!/^(logic|consumer)\.mjs$|^test\/logic\.test\.mjs$/.test(file) ||
				Buffer.byteLength(source) > 8192 ||
				/^\s*import\s*["']/m.test(source) ||
				/\b(?:process|globalThis)\b|\b(?:fetch|require|eval|Function|setTimeout|setInterval)\s*\(|\bimport\s*\(/.test(
					source,
				)
			)
				throw new Error("Unsafe evaluation fixture source.");
			for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
				if (
					![
						"node:test",
						"node:assert/strict",
						"./logic.mjs",
						"../logic.mjs",
						"../consumer.mjs",
					].includes(match[1])
				)
					throw new Error("Unsafe evaluation fixture import.");
			}
		}
	}
}
function filesFor(
	value: EvaluationCase,
	revision: Readonly<Record<string, string>>,
) {
	return {
		...revision,
		"package.json": `${JSON.stringify(
			{
				name: "review-fixture",
				private: true,
				type: "module",
				scripts: { test: "node --test test/logic.test.mjs" },
			},
			null,
			2,
		)}\n`,
		"tsconfig.json": `${JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					allowJs: true,
					checkJs: false,
					noEmit: true,
					types: ["node"],
					skipLibCheck: true,
				},
				files: Object.keys(value.head).sort(),
			},
			null,
			2,
		)}\n`,
		"biome.json": `${JSON.stringify(
			{
				formatter: { enabled: false },
				assist: { enabled: false },
				linter: {
					enabled: true,
					rules: {
						recommended: false,
						correctness: { noUnreachable: "error" },
					},
				},
			},
			null,
			2,
		)}\n`,
		".gitignore": "node_modules/\n",
	};
}
export function evaluationManifestDigest(value: EvaluationCase): string {
	auditEvaluationCase(value);
	return digest(JSON.stringify(value));
}
/** Only accepts a catalog identity and a workspace minted by this module. */
export async function populateEvaluationFixture(
	value: EvaluationCase,
	workspace: EvaluationWorkspace,
): Promise<EvaluationFixture> {
	const state = owned(workspace);
	if (state.populated)
		throw new Error("Evaluation workspace already populated.");
	state.populated = true;
	auditEvaluationCase(value);
	await mkdir(workspace.cwd, { mode: 0o700 });
	await git(workspace.cwd, [
		"init",
		"--quiet",
		"--object-format=sha1",
		"--initial-branch=main",
	]);
	let base = "";
	for (const [index, revision] of [value.baseline, value.head].entries()) {
		for (const [file, text] of Object.entries(filesFor(value, revision)).sort(
			([a], [b]) => a.localeCompare(b),
		)) {
			await mkdir(dirname(join(workspace.cwd, file)), {
				recursive: true,
				mode: 0o700,
			});
			await writeFile(join(workspace.cwd, file), text, { mode: 0o600 });
		}
		await git(workspace.cwd, ["add", "--all"]);
		await git(workspace.cwd, [
			"commit",
			"--quiet",
			"-m",
			index === 0 ? "Baseline" : "Update",
		]);
		if (index === 0) base = await git(workspace.cwd, ["rev-parse", "HEAD"]);
	}
	return Object.freeze({
		caseId: value.id,
		base,
		head: await git(workspace.cwd, ["rev-parse", "HEAD"]),
		manifestDigest: evaluationManifestDigest(value),
		files: Object.freeze(
			Object.fromEntries(
				Object.entries(filesFor(value, value.head))
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([file, text]) => [file, digest(text)]),
			),
		),
	});
}
/** Copy only the trusted installed compiler/linter closure, never install. */
export async function copyEvaluationToolchain(
	workspace: EvaluationWorkspace,
	trustedRoot: string,
): Promise<EvaluationToolchain> {
	const state = owned(workspace);
	if (!state.populated || state.copied)
		throw new Error("Evaluation toolchain copy unavailable.");
	state.copied = true;
	const source = await realpath(trustedRoot);
	const versions: Record<string, string> = {};
	let entries = 0;
	let files = 0;
	let bytes = 0;
	const content = createHash("sha256");
	const guard = () => {
		if (entries > 100_000)
			throw new Error("Evaluation dependency copy exceeds its bounded scope.");
	};
	const copy = async (from: string, to: string, depth = 0): Promise<void> => {
		entries++;
		guard();
		if (depth > 64)
			throw new Error("Evaluation dependency copy exceeds its bounded scope.");
		const stat = await lstat(from);
		if (stat.isDirectory()) {
			await mkdir(to, { recursive: true, mode: 0o700 });
			for (const name of (await readdir(from)).sort())
				await copy(join(from, name), join(to, name), depth + 1);
		} else if (stat.isFile()) {
			const hash = createHash("sha256");
			bytes = await copyDependencyFile(
				from,
				to,
				bytes,
				guard,
				async (handle, buffer, length) => {
					const read = (await handle.read(buffer, 0, length, null)).bytesRead;
					hash.update(buffer.subarray(0, read));
					return read;
				},
			);
			content.update(
				JSON.stringify([
					relative(source, from).split("\\").join("/"),
					hash.digest("hex"),
				]),
			);
			files++;
		} else
			throw new Error(
				"Evaluation dependencies must be regular files and directories.",
			);
	};
	for (const name of [
		"typescript",
		"@types/node",
		"undici-types",
		"@biomejs",
	]) {
		await copy(
			join(source, "node_modules", name),
			join(workspace.cwd, "node_modules", name),
		);
		const packages =
			name === "@biomejs"
				? (await readdir(join(source, "node_modules", name)))
						.sort()
						.map((leaf) => `${name}/${leaf}`)
				: [name];
		if (
			(name === "@biomejs" && !packages.includes("@biomejs/biome")) ||
			packages.length > 16 ||
			packages.some(
				(pkg) => pkg.length > 128 || !/^[A-Za-z0-9_@/.-]+$/.test(pkg),
			)
		)
			throw new Error("Evaluation toolchain metadata invalid.");
		for (const pkg of packages) {
			const metadata = JSON.parse(
				(
					await readMetadata(
						join(workspace.cwd, "node_modules", pkg, "package.json"),
					)
				).toString("utf8"),
			);
			if (
				typeof metadata.version !== "string" ||
				!/^[0-9A-Za-z.+-]{1,64}$/.test(metadata.version)
			)
				throw new Error("Evaluation toolchain metadata invalid.");
			versions[pkg] = metadata.version;
		}
	}
	await mkdir(join(workspace.cwd, "node_modules/.bin"), { mode: 0o700 });
	await symlink(
		"../typescript/bin/tsc",
		join(workspace.cwd, "node_modules/.bin/tsc"),
	);
	await symlink(
		"../@biomejs/biome/bin/biome",
		join(workspace.cwd, "node_modules/.bin/biome"),
	);
	return Object.freeze({
		lockDigest: digest(await readMetadata(join(source, "package-lock.json"))),
		contentDigest: content.digest("hex"),
		files,
		bytes,
		versions: Object.freeze(versions),
	});
}
export async function assertEvaluationFixtureUnchanged(
	workspace: EvaluationWorkspace,
	fixture: EvaluationFixture,
): Promise<void> {
	owned(workspace);
	if (
		(await git(workspace.cwd, ["rev-parse", "HEAD"])) !== fixture.head ||
		(await git(workspace.cwd, ["status", "--porcelain"]))
	)
		throw new Error("Evaluation fixture changed.");
	for (const [file, expected] of Object.entries(fixture.files))
		if (digest(await readMetadata(join(workspace.cwd, file))) !== expected)
			throw new Error("Evaluation fixture changed.");
}
