import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ownedCommandLimits,
	runOwnedCommand,
} from "../src/linter/owned-command.js";

const roots: string[] = [];
const root = () => {
	const p = realpathSync(mkdtempSync(join(tmpdir(), "qg-owned-")));
	roots.push(p);
	return p;
};
afterEach(() => {
	for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("owned linter processes", () => {
	it("returns successful output and reports failed spawn", async () => {
		expect(
			await runOwnedCommand({
				command: process.execPath,
				args: ["-e", "console.log('done')"],
				timeoutMs: 2000,
			}),
		).toEqual({ output: "done\n", exitCode: 0 });
		expect(
			(
				await runOwnedCommand({
					command: "/not/a/command",
					args: [],
					timeoutMs: 2000,
				})
			).exitCode,
		).toBeNull();
	});
	it("bounds output, terminates overflow and never returns partial success", async () => {
		const result = await runOwnedCommand({
			command: process.execPath,
			args: [
				"-e",
				"setInterval(()=>process.stdout.write('x'.repeat(65536)),0)",
			],
			timeoutMs: 5000,
		});
		expect(result.exitCode).toBeNull();
		expect(result.output).toContain(
			`output exceeded ${ownedCommandLimits.outputBytes}`,
		);
		expect(result.output.length).toBeLessThan(1000);
	});
	it.skipIf(process.platform === "win32")(
		"waits for timeout cleanup of a TERM-resistant child and inherited-pipe descendant",
		async () => {
			const cwd = root();
			const pids = join(cwd, "pids");
			const child = join(cwd, "child.cjs");
			writeFileSync(
				child,
				"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
			);
			const parent = join(cwd, "parent.cjs");
			writeFileSync(
				parent,
				`const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,[${JSON.stringify(child)}],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(pids)},JSON.stringify([process.pid,child.pid]));`,
			);
			const result = await runOwnedCommand({
				command: process.execPath,
				args: [parent],
				cwd,
				timeoutMs: 300,
			});
			expect(result.exitCode).toBeNull();
			expect(result.output).toContain("timed out");
			for (const pid of JSON.parse(readFileSync(pids, "utf8")))
				expect(alive(pid)).toBe(false);
		},
	);
	it.skipIf(process.platform === "win32")(
		"reports unconfirmed group settlement and holds successors until eventual confirmation",
		async () => {
			let released = false;
			let notices = 0;
			let successorDone = false;
			const run = runOwnedCommand({
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
				timeoutMs: 2000,
				processGroup: {
					kill: () => {},
					exists: () => {
						if (!released)
							throw Object.assign(new Error("denied"), { code: "EPERM" });
						return false;
					},
				},
				onCleanupUnconfirmed: () => {
					notices++;
				},
			});
			await vi.waitFor(() => expect(notices).toBe(1), { timeout: 2500 });
			const successor = runOwnedCommand({
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
				timeoutMs: 2000,
			}).then((result) => {
				successorDone = true;
				return result;
			});
			await new Promise((done) => setTimeout(done, 50));
			expect(successorDone).toBe(false);
			released = true;
			expect((await run).exitCode).toBeNull();
			expect((await successor).exitCode).toBe(0);
		},
	);

	it("does not spawn a pre-cancelled command", async () => {
		const signal = AbortSignal.abort();
		const result = await runOwnedCommand({
			command: process.execPath,
			args: ["-e", "process.exit(99)"],
			timeoutMs: 500,
			signal,
		});
		expect(result.exitCode).toBeNull();
		expect(result.output).toContain("cancelled");
	});
});
