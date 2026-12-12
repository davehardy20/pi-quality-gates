import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runOwnedCommand } from "../src/linter/owned-command.js";
import { nativeExecution } from "../src/shared/native-execution.js";

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-native-execution-"));
	roots.push(root);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("native execution without shell substitution", () => {
	it.each(["MZ", "\x7fELF"])(
		"does not run executable text beginning with %j",
		(magic) => {
			const root = fixture();
			const marker = join(root, "executed");
			const command = join(root, "biome");
			writeFileSync(
				command,
				`${magic}\nprintf called > '${marker}'\nprintf 'Version: 2.6.10\\n'\n`,
			);
			chmodSync(command, 0o755);
			const launch = nativeExecution(command, ["--version"]);
			const result = spawnSync(launch.command, launch.args, {
				cwd: root,
				encoding: "utf8",
				env: {},
				timeout: 5000,
				shell: false,
			});
			expect(result.status).not.toBe(0);
			expect(existsSync(marker)).toBe(false);
		},
	);
	it("executes a real native target with literal arguments", () => {
		const literal = "literal ; $(printf injected)";
		const launch = nativeExecution(process.execPath, [
			"-e",
			"process.stdout.write(process.argv[1])",
			"--",
			literal,
		]);
		const result = spawnSync(launch.command, launch.args, {
			encoding: "utf8",
			env: {},
			timeout: 5000,
			shell: false,
		});
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(literal);
	});
	it.skipIf(process.platform === "win32")(
		"fails closed when execve is unavailable",
		() => {
			const root = fixture();
			const marker = join(root, "executed");
			const launch = nativeExecution(process.execPath, [
				"-e",
				`require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`,
			]);
			launch.args[2] = `process.execve=undefined;${launch.args[2]}`;
			const result = spawnSync(launch.command, launch.args, {
				cwd: root,
				encoding: "utf8",
				env: {},
				timeout: 5000,
				shell: false,
			});
			expect(result.status).toBe(126);
			expect(result.stderr).toContain("Native execution unavailable");
			expect(existsSync(marker)).toBe(false);
		},
	);
	it("retains direct CreateProcess execution on Windows", () => {
		expect(nativeExecution("C:\\tools\\biome.exe", ["check"], "win32")).toEqual(
			{ command: "C:\\tools\\biome.exe", args: ["check"] },
		);
	});
	it.skipIf(process.platform === "win32")(
		"keeps timeout cleanup and the next owned command usable",
		async () => {
			const root = fixture();
			const launch = nativeExecution(process.execPath, [
				"-e",
				"setInterval(()=>{},1000)",
			]);
			const held = await runOwnedCommand({
				...launch,
				cwd: root,
				env: {},
				timeoutMs: 100,
			});
			expect(held.exitCode).toBeNull();
			expect(held.output).toContain("timed out");
			const next = await runOwnedCommand({
				...nativeExecution(process.execPath, [
					"-e",
					"process.stdout.write('next')",
				]),
				cwd: root,
				env: {},
				timeoutMs: 5000,
			});
			expect(next.exitCode).toBe(0);
			expect(next.output).toBe("next");
		},
	);
});
