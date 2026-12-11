import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	observeLinuxProcessGroup,
	parseLinuxProcessStat,
} from "../src/shared/linux-process-group.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function proc(records: Array<[number, string, number]>) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-proc-")));
	roots.push(root);
	for (const [pid, state, group] of records) {
		mkdirSync(join(root, String(pid)));
		writeFileSync(
			join(root, String(pid), "stat"),
			`${pid} (name ) with spaces) ${state} 1 ${group} 0 0\n`,
		);
	}
	return root;
}
describe("Linux group settlement observation", () => {
	it.skipIf(process.platform !== "linux")(
		"settles an actual zombie-only group before its controlled subreaper reaps it",
		() => {
			const output = execFileSync(
				process.execPath,
				["scripts/linter-linux-zombie-check.mjs"],
				{
					cwd: process.cwd(),
					encoding: "utf8",
					timeout: 15000,
					maxBuffer: 16384,
				},
			);
			expect(JSON.parse(output)).toMatchObject({
				status: "PASS",
				descendantState: "Z",
				zombieGroupExists: true,
				childCloseConfirmed: true,
			});
		},
		20000,
	);

	it("parses state and pgrp without confusing comm parentheses", () => {
		expect(
			parseLinuxProcessStat("12 (name ) with spaces) Z 1 777 0", 12),
		).toEqual({ state: "Z", group: 777 });
		expect(parseLinuxProcessStat("13 (wrong pid) Z 1 777 0", 12)).toBeNull();
	});
	it("recognizes only complete zombie/dead groups as terminated", async () => {
		expect(
			await observeLinuxProcessGroup(
				777,
				proc([
					[12, "Z", 777],
					[13, "X", 777],
					[14, "S", 888],
				]),
			),
		).toBe("zombie-only");
	});
	it("retains ownership when a matching executable member is alive", async () => {
		expect(
			await observeLinuxProcessGroup(
				777,
				proc([
					[12, "Z", 777],
					[13, "S", 777],
				]),
			),
		).toBe("live");
	});
	it("retains ownership for absent, malformed, unavailable or oversized observations", async () => {
		expect(await observeLinuxProcessGroup(777, proc([[12, "Z", 888]]))).toBe(
			"unknown",
		);
		const root = proc([[12, "Z", 777]]);
		writeFileSync(join(root, "12", "stat"), "malformed");
		expect(await observeLinuxProcessGroup(777, root)).toBe("unknown");
		writeFileSync(join(root, "12", "stat"), "x".repeat(5000));
		expect(await observeLinuxProcessGroup(777, root)).toBe("unknown");
		expect(await observeLinuxProcessGroup(777, join(root, "missing"))).toBe(
			"unknown",
		);
	});
});
