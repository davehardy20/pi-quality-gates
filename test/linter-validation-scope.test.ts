import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLinterPipeline } from "../src/linter/pipeline.js";
import { buildCodeExcerptSection } from "../src/linter/report-builder.js";

const roots: string[] = [];
const root = () => {
	const p = realpathSync(mkdtempSync(join(tmpdir(), "qg-scope-")));
	roots.push(p);
	return p;
};
afterEach(() => {
	for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});

describe("validation scope", () => {
	it("does not excerpt a foreign diagnostic or use it to clean the input", async () => {
		const cwd = root();
		const input = join(cwd, "a.md");
		const foreign = join(root(), "secret.md");
		writeFileSync(input, "input\n");
		writeFileSync(foreign, "PRIVATE-CANARY\n");
		const pipeline = createLinterPipeline({
			cwd,
			adapters: [
				{
					key: "api:markdownlint",
					name: "fixture",
					run: async () => ({
						kind: "findings",
						affectedFiles: [foreign],
						report: `${foreign}:1:1 finding`,
						signature: "fixture",
					}),
				},
			],
		});
		const result = await pipeline.runChecks([input]);
		expect(result.kind).toBe("findings");
		expect(result.cleanFiles).toEqual([]);
		expect(result.affectedFiles).toEqual([]);
		expect(result.report).not.toContain("PRIVATE-CANARY");
	});
	it("preserves scoped project diagnostics outside changed inputs", async () => {
		const cwd = root();
		const input = join(cwd, "a.md");
		const sibling = join(cwd, "b.md");
		writeFileSync(input, "input\n");
		writeFileSync(sibling, "PROJECT-SOURCE\n");
		const pipeline = createLinterPipeline({
			cwd,
			adapters: [
				{
					key: "api:markdownlint",
					name: "fixture",
					run: async () => ({
						kind: "findings",
						affectedFiles: [sibling],
						report: `${sibling}:1:1 finding`,
						signature: "fixture",
						validationScope: { files: [input], projectRoots: [cwd] },
						projectValidations: [{ root: cwd, key: "fixture", clean: false }],
					}),
				},
			],
		});
		const result = await pipeline.runChecks([input]);
		expect(result.affectedFiles).toEqual([sibling]);
		expect(result.checkedFiles).toEqual([input]);
		expect(result.report).toContain("PROJECT-SOURCE");
		expect(result.projectValidations?.[0]?.clean).toBe(false);
	});
	it("rejects leaf and parent symlink escapes, nonregular and oversized excerpt sources", async () => {
		const cwd = root();
		const outside = root();
		const target = join(outside, "secret.md");
		writeFileSync(target, "PRIVATE-CANARY\n");
		const link = join(cwd, "link.md");
		symlinkSync(target, link);
		symlinkSync(outside, join(cwd, "linked"));
		const parentLink = join(cwd, "linked", "secret.md");
		const big = join(cwd, "big.md");
		writeFileSync(big, "PRIVATE-CANARY".repeat(30000));
		const directory = join(cwd, "directory.md");
		mkdirSync(directory);
		const files = [link, parentLink, big, directory];
		if (process.platform !== "win32") {
			const fifo = join(cwd, "fifo.md");
			expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
			files.push(fifo);
		}
		const report = files.map((file) => `${file}:1:1 finding`).join("\n");
		const excerpts = await buildCodeExcerptSection(report, cwd, {
			files: [],
			projectRoots: [cwd],
		});
		expect(excerpts).toBe("");
		// An explicit file list must not bypass the physical root through a parent symlink.
		expect(
			await buildCodeExcerptSection(`${parentLink}:1:1 finding`, cwd, {
				files: [parentLink],
				projectRoots: [],
			}),
		).toBe("");
	});
	it("bounds individual excerpt lines and requires an explicit scope", async () => {
		const cwd = root();
		const file = join(cwd, "long.md");
		writeFileSync(file, "x".repeat(200000));
		expect(await buildCodeExcerptSection(`${file}:1:1 finding`, cwd)).toBe("");
		const excerpt = await buildCodeExcerptSection(`${file}:1:1 finding`, cwd, {
			files: [file],
			projectRoots: [],
		});
		expect(excerpt).toContain("Code excerpts");
		expect(excerpt.length).toBeLessThan(1000);
	});
});
