import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_CONFIG,
	loadLinterConfig,
} from "../src/linter/config-loader.js";
import { __test__ } from "../src/linter/pipeline.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
describe("loader-owned Ruff routes", () => {
	it.each([".py", ".pyi"])(
		"keeps identical explicit %s and inherited default routes separate in grouping",
		async (extension) => {
			const root = mkdtempSync(join(tmpdir(), "qg-ruff-origin-"));
			roots.push(root);
			mkdirSync(join(root, ".pi"));
			writeFileSync(
				join(root, ".pi/linter.config.json"),
				JSON.stringify({
					linters: { [extension]: DEFAULT_CONFIG.linters[extension] },
				}),
			);
			const config = await loadLinterConfig(root);
			const adapters = __test__.buildAdaptersFromConfig(config);
			const ruff = adapters.filter((a) => a.name === "Ruff");
			expect(ruff).toHaveLength(2);
			const files = [join(root, "one.py"), join(root, "two.pyi")];
			const groups = __test__.groupFilesByAdapter(files, adapters, config);
			expect([...groups.values()]).toEqual(
				expect.arrayContaining([[files[0]], [files[1]]]),
			);
		},
	);
	it("keeps untagged snapshots on the legacy adapter route", () => {
		const config = { ...DEFAULT_CONFIG };
		const ruff = __test__
			.buildAdaptersFromConfig(config)
			.filter((a) => a.name === "Ruff");
		expect(ruff).toHaveLength(1);
		expect(ruff[0].key).not.toContain("owner-ruff");
	});
});
