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
import { DEFAULT_CONFIG } from "../src/linter/config-loader.js";
import { createLinterOrchestrator } from "../src/linter/orchestrator.js";
import {
	ownedCommandLimits,
	runOwnedCommand,
} from "../src/linter/owned-command.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";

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

function executable(pid: number): boolean {
	if (!alive(pid)) return false;
	if (process.platform !== "linux") return true;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return !["Z", "X", "x"].includes(stat.slice(stat.lastIndexOf(") ") + 2)[0]);
	} catch {
		return alive(pid);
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
				expect(executable(pid)).toBe(false);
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

	it.skipIf(process.platform === "win32")(
		"reports failed termination before direct-child close and retains ownership",
		async () => {
			let pid = 0;
			let noticed = false;
			let successorDone = false;
			let successor: Promise<unknown> | undefined;
			let firstKill!: () => void;
			const attempted = new Promise<void>((resolve) => {
				firstKill = resolve;
			});
			const running = runOwnedCommand({
				command: process.execPath,
				args: ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
				timeoutMs: 100,
				processGroup: {
					kill: (child) => {
						pid = child;
						firstKill();
						throw Object.assign(new Error("denied"), { code: "EPERM" });
					},
					exists: (child) => {
						try {
							process.kill(-child, 0);
							return true;
						} catch {
							return false;
						}
					},
				},
				onCleanupUnconfirmed: () => {
					noticed = true;
				},
			});
			try {
				await attempted;
				expect(noticed).toBe(true);
				expect(pid).toBeGreaterThan(0);
				expect(alive(pid)).toBe(true);
				successor = runOwnedCommand({
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
					timeoutMs: 2000,
				}).then((result) => {
					successorDone = true;
					return result;
				});
				await new Promise((done) => setTimeout(done, 30));
				expect(successorDone).toBe(false);
			} finally {
				if (pid) process.kill(-pid, "SIGKILL");
				await running;
				await successor;
			}
		},
	);

	it("limits six real concurrent commands to four overlapping lifetimes", async () => {
		const script =
			"console.log(JSON.stringify({kind:'start',at:process.hrtime.bigint().toString()}));setTimeout(()=>console.log(JSON.stringify({kind:'end',at:process.hrtime.bigint().toString()})),300)";
		const results = await Promise.all(
			Array.from({ length: 6 }, () =>
				runOwnedCommand({
					command: process.execPath,
					args: ["-e", script],
					timeoutMs: 5000,
				}),
			),
		);
		const events: Array<{ kind: string; at: string }> = [];
		for (const result of results) {
			expect(result.exitCode).toBe(0);
			events.push(
				...result.output
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
			);
		}
		events.sort((a, b) =>
			BigInt(a.at) < BigInt(b.at)
				? -1
				: BigInt(a.at) > BigInt(b.at)
					? 1
					: a.kind === "end"
						? -1
						: 1,
		);
		let active = 0;
		let peak = 0;
		for (const event of events) {
			active += event.kind === "start" ? 1 : -1;
			peak = Math.max(peak, active);
		}
		expect(peak).toBeLessThanOrEqual(4);
		expect(active).toBe(0);
		expect(events).toHaveLength(12);
	});

	it("aborts a running TERM-resistant command and waits for confirmed child death", async () => {
		const cwd = root();
		const pidFile = join(cwd, "abort-pid");
		const controller = new AbortController();
		const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)`;
		const running = runOwnedCommand({
			command: process.execPath,
			args: ["-e", script],
			timeoutMs: 5000,
			signal: controller.signal,
		});
		let pid = 0;
		try {
			await vi.waitFor(() => {
				pid = Number(readFileSync(pidFile, "utf8"));
				expect(pid).toBeGreaterThan(0);
			});
			controller.abort();
			const result = await running;
			expect(result.exitCode).toBeNull();
			expect(result.output).toContain("cancelled");
			expect(alive(pid)).toBe(false);
		} finally {
			controller.abort();
			if (pid && alive(pid)) process.kill(pid, "SIGKILL");
			await running;
		}
	});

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
	it("shutdown cancels and waits for the actual pipeline child before releasing the slot", async () => {
		const cwd = root();
		const file = join(cwd, "a.py");
		const pidFile = join(cwd, "pid");
		const script = join(cwd, "lint.cjs");
		writeFileSync(file, "x = 1\n");
		writeFileSync(
			script,
			`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`,
		);
		const config = {
			...DEFAULT_CONFIG,
			cooldownMs: 0,
			reportMode: "report-only" as const,
			linters: {
				".py": {
					type: "cli" as const,
					name: "fixture",
					command: process.execPath,
					args: [script],
				},
			},
		};
		const messages: unknown[] = [];
		const ctx = {
			cwd,
			hasUI: false,
			isIdle: () => true,
			sessionManager: { getBranch: () => [], getSessionFile: () => null },
		};
		const orchestrator = createLinterOrchestrator(
			{ sendMessage: (m: unknown) => messages.push(m) } as never,
			{
				existsSync: (await import("node:fs")).existsSync,
				loadLinterConfig: async () => config,
				createPipeline: () => createLinterPipeline({ cwd, config }),
				setTimeout,
				statSync: (await import("node:fs")).statSync,
				writeLinterReportSidecar: async () => {
					throw new Error("unused");
				},
				recoverLinterReportSidecar: async () => {
					throw new Error("unused");
				},
				isQualityGatesSubAgentRuntime: () => false,
			},
		);
		await orchestrator.initialize(ctx as never);
		await orchestrator.onToolExecutionEnd(
			{ toolCallId: "write", result: { details: { modifiedFiles: [file] } } },
			ctx as never,
		);
		const run = orchestrator.onTurnEnd(ctx as never);
		await vi.waitFor(() =>
			expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+$/),
		);
		const pid = Number(readFileSync(pidFile, "utf8"));
		const stopping = orchestrator.shutdown(ctx as never);
		expect(orchestrator.getStateSnapshot().runInProgress).toBe(true);
		await stopping;
		await run;
		expect(alive(pid)).toBe(false);
		expect(messages).toEqual([]);
		expect(orchestrator.getStateSnapshot().runInProgress).toBe(false);
	});
});
