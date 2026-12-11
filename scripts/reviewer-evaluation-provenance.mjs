// Public repository code only; never settings, credentials, sessions or logs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";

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
	if (realpathSync(file) !== file) throw Error("Provenance links refused.");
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
function treeDigest(root, files) {
	if (files.length > 10000) throw Error("Provenance scope refused.");
	let bytes = 0;
	const content = createHash("sha256");
	for (const file of [...files].sort()) {
		const value = fileDigest(
			join(root, file),
			Math.min(2097152, 67108864 - bytes),
		);
		bytes += value.bytes;
		content.update(JSON.stringify([file, value.sha256]));
	}
	return { sha256: content.digest("hex"), files: files.length, bytes };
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
		const source = git(root, ["ls-files", "-z", "--", "src"])
			.split("\0")
			.filter(Boolean);
		if (
			!source.length ||
			source.some(
				(file) =>
					!/^src\/[A-Za-z0-9_./@-]+$/.test(file) ||
					file.split("/").includes(".."),
			)
		)
			throw Error("Provenance source inventory refused.");
		const compiled = source
			.filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
			.flatMap((file) => {
				const base = file.slice(4, -3);
				return [`dist/${base}.js`, `dist/${base}.d.ts`];
			});
		return {
			head,
			tree,
			source: treeDigest(root, source),
			compiled: treeDigest(root, compiled),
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
			"review-evaluation-wire",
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
