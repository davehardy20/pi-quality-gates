import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	countDiffLinesFast,
	filterGitignoredFiles,
	gatherDiff,
	listChangedFilesSinceBase,
	resolveMergeBase,
} from "../src/shared/review-scope.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function fixture(base: string) {
	const cwd = mkdtempSync(join(tmpdir(), "review-scope-safety-"));
	roots.push(cwd);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "user.name", "Fixture");
	writeFileSync(join(cwd, "file.txt"), "before\n");
	git("add", ".");
	git("commit", "-qm", "base");
	git("check-ref-format", "--branch", base);
	git("branch", base);
	const baseSha = git("rev-parse", "HEAD");
	writeFileSync(join(cwd, "file.txt"), "after\n");
	git("add", ".");
	git("commit", "-qm", "change");
	return { cwd, git, baseSha };
}

describe("review scope command safety", () => {
	it.each([
		"ordinary-base",
		"base$(touch$" + "{IFS}SHELL_EXPANDED)",
		"base`touch$" + "{IFS}SHELL_EXPANDED`",
	])(
		"treats the valid Git ref %s literally in every scope helper",
		async (base) => {
			const { cwd, baseSha } = fixture(base);
			expect(await listChangedFilesSinceBase(cwd, base)).toEqual(["file.txt"]);
			expect(await countDiffLinesFast(["file.txt"], cwd, base)).toBe(2);
			expect((await gatherDiff(["file.txt"], cwd, 4000, base)).text).toContain(
				"+after",
			);
			expect(await resolveMergeBase(cwd, "HEAD", base)).toBe(baseSha);
			expect(existsSync(join(cwd, "SHELL_EXPANDED"))).toBe(false);
		},
	);

	it("rejects an unresolved ref rather than reporting zero changes or an empty diff", async () => {
		const { cwd } = fixture("base");
		await expect(
			countDiffLinesFast(["file.txt"], cwd, "missing-ref"),
		).rejects.toThrow();
		await expect(
			gatherDiff(["file.txt"], cwd, 4000, "missing-ref"),
		).rejects.toThrow();
	});

	it("refuses option-shaped refs before any Git diff can run", async () => {
		const { cwd } = fixture("base");
		await expect(
			listChangedFilesSinceBase(cwd, "--output=UNEXPECTED"),
		).rejects.toThrow();
		expect(existsSync(join(cwd, "UNEXPECTED..HEAD"))).toBe(false);
	});

	it("preserves literal Unicode, whitespace and shell punctuation in file paths", async () => {
		const { cwd } = fixture("base");
		const file = "café ' ;$ file.txt";
		writeFileSync(join(cwd, file), "one\ntwo\n");
		expect(await countDiffLinesFast([file], cwd)).toBe(2);
		expect((await gatherDiff([file], cwd, 4000)).text).toContain("+two");
		expect(await filterGitignoredFiles([file], cwd)).toEqual([file]);
	});
});
