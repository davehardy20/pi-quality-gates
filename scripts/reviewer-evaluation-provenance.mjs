// Public repository code only; never settings, credentials, sessions or logs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
} from "node:fs";
import { join, relative } from "node:path";

function git(root, args) {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	}).trim();
}
function fileDigest(file, limit) {
	const fd = openSync(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > limit)
			throw Error("Provenance scope refused.");
		const content = createHash("sha256"),
			buffer = Buffer.alloc(65536);
		let bytes = 0;
		for (;;) {
			const count = readSync(
				fd,
				buffer,
				0,
				Math.min(buffer.length, limit - bytes + 1),
				null,
			);
			bytes += count;
			if (bytes > limit) throw Error("Provenance scope refused.");
			if (!count) break;
			content.update(buffer.subarray(0, count));
		}
		const after = fstatSync(fd);
		if (
			bytes !== before.size ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs
		)
			throw Error("Provenance changed.");
		return { sha256: content.digest("hex"), bytes };
	} finally {
		closeSync(fd);
	}
}
function treeDigest(root, tree) {
	let files = 0,
		entries = 0,
		bytes = 0;
	const content = createHash("sha256");
	const walk = (file, depth = 0) => {
		if (depth > 32 || ++entries > 10000)
			throw Error("Provenance scope refused.");
		const stat = lstatSync(file);
		if (stat.isDirectory())
			for (const name of readdirSync(file).sort())
				walk(join(file, name), depth + 1);
		else {
			if (!stat.isFile() || stat.size > 2097152 || bytes + stat.size > 67108864)
				throw Error("Provenance scope refused.");
			const value = fileDigest(file, Math.min(2097152, 67108864 - bytes));
			files++;
			bytes += value.bytes;
			content.update(JSON.stringify([relative(root, file), value.sha256]));
		}
	};
	walk(join(root, tree));
	return { sha256: content.digest("hex"), files, bytes };
}
export function captureEvaluationProvenance(qualityRoot, safeRoot) {
	const capture = (root) => {
		const head = git(root, ["rev-parse", "HEAD"]),
			tree = git(root, ["rev-parse", "HEAD^{tree}"]);
		if (
			!/^[a-f0-9]{40}$/.test(head) ||
			!/^[a-f0-9]{40}$/.test(tree) ||
			git(root, ["status", "--porcelain"])
		)
			throw Error("Provenance requires clean source.");
		return {
			head,
			tree,
			source: treeDigest(root, "src"),
			compiled: treeDigest(root, "dist"),
		};
	};
	const scripts = Object.fromEntries(
		[
			"reviewer-evaluation-run.mjs",
			"reviewer-evaluation-live.mjs",
			"reviewer-evaluation-provenance.mjs",
		].map((name) => {
			const file = join(qualityRoot, "scripts", name),
				stat = lstatSync(file);
			if (!stat.isFile() || stat.size > 1048576)
				throw Error("Provenance scope refused.");
			return [name, fileDigest(file, 1048576).sha256];
		}),
	);
	const modules = Object.fromEntries(
		[
			"review-evaluation-corpus",
			"review-evaluation-fixture",
			"review-evaluation-results",
			"review-evaluation-runner",
			"review-evaluation-owner",
			"reviewer-evaluation",
			"reviewer-sdk-spawn",
			"immutable-review-checkout",
		].flatMap((name) => [
			[
				`src/pr-gate/${name}.ts`,
				fileDigest(join(qualityRoot, "src/pr-gate", `${name}.ts`), 1048576)
					.sha256,
			],
			[
				`dist/pr-gate/${name}.js`,
				fileDigest(join(qualityRoot, "dist/pr-gate", `${name}.js`), 1048576)
					.sha256,
			],
		]),
	);
	return {
		version: 1,
		modules,
		quality: capture(qualityRoot),
		safeTools: capture(safeRoot),
		scripts,
		observation:
			"PUBLIC_SOURCE_AND_COMPILED_BYTES_ONLY_NO_LOADED_IMAGE_ATTESTATION",
	};
}
