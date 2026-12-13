import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	parseHostToolsRegistry,
	readHostToolsRegistry,
} from "../src/shared/host-tools-registry.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
describe("companion host registry", () => {
	const cases: { name: string; valid: boolean; value: unknown }[] = JSON.parse(
		readFileSync(
			new URL("./fixtures/host-tools-registry-cases.json", import.meta.url),
			"utf8",
		),
	);
	it.each(cases)(
		"shares wire conformance: $name",
		(entry: { valid: boolean; value: unknown }) => {
			if (entry.valid)
				expect(() => parseHostToolsRegistry(entry.value)).not.toThrow();
			else expect(() => parseHostToolsRegistry(entry.value)).toThrow();
		},
	);
	it("preserves absence and rejects unsafe file modes and symlinks", () => {
		const root = mkdtempSync(join(tmpdir(), "qg-host-registry-"));
		roots.push(root);
		const path = join(root, "registry.json");
		expect(readHostToolsRegistry(path)).toBeUndefined();
		writeFileSync(path, JSON.stringify({ schemaVersion: 1, tools: {} }), {
			mode: 0o600,
		});
		if (process.platform === "win32") {
			expect(() => readHostToolsRegistry(path)).toThrow(/ownership/);
			return;
		}
		expect(readHostToolsRegistry(path)).toEqual({
			schemaVersion: 1,
			tools: {},
		});
		chmodSync(path, 0o666);
		expect(() => readHostToolsRegistry(path)).toThrow();
		chmodSync(path, 0o600);
		symlinkSync(path, join(root, "link"));
		expect(() => readHostToolsRegistry(join(root, "link"))).toThrow();
	});
});
