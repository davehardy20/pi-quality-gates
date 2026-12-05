import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isWithinDirectory } from "../src/shared/path-utils.js";
import { displayPath } from "../src/shared/report-sidecar.js";

describe("shared lexical directory containment", () => {
	it.each([
		["repo/child/file.ts", true, "child/file.ts"],
		["repo-sibling/file.ts", false, undefined],
		["repo/..unusual/file.ts", true, "..unusual/file.ts"],
		["repo/../outside.ts", false, undefined],
		["repo", false, undefined],
	])("handles %s consistently", (file, inside, displayed) => {
		const root = resolve("repo");
		const absolute = resolve(file);
		expect(isWithinDirectory(absolute, root)).toBe(inside);
		expect(displayPath(absolute, root)).toBe(displayed ?? absolute);
	});
});
