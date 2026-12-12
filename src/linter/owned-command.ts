import { spawn } from "node:child_process";
import { observeLinuxProcessGroup } from "../shared/linux-process-group.js";

const OUTPUT_BYTES = 1024 * 1024;
const MAX_PROCESSES = 4;
let active = 0;
const waiters = new Set<() => void>();
const quarantines = new Set<symbol>();
export type CleanupNotice = (message: string) => void;

async function acquire(signal?: AbortSignal): Promise<void> {
	while (active >= MAX_PROCESSES || quarantines.size > 0) {
		signal?.throwIfAborted();
		await new Promise<void>((resolve, reject) => {
			const wake = () => {
				cleanup();
				resolve();
			};
			const abort = () => {
				cleanup();
				reject(new Error("Linter command cancelled before start"));
			};
			const cleanup = () => {
				waiters.delete(wake);
				signal?.removeEventListener("abort", abort);
			};
			waiters.add(wake);
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
		});
	}
	signal?.throwIfAborted();
	active++;
}

/** Own the slot until actual close, including after timeout/cancellation. */
export async function runOwnedCommand(options: {
	command: string;
	args: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs: number;
	signal?: AbortSignal;
	onCleanupUnconfirmed?: CleanupNotice;
	/** Inject only OS group operations; the child and close event remain real. */
	processGroup?: {
		kill(pid: number, signal: NodeJS.Signals): void;
		exists(pid: number): boolean | Promise<boolean>;
	};
}): Promise<{ output: string; exitCode: number | null }> {
	const { command, args, cwd, env, timeoutMs, signal } = options;
	const group = options.processGroup ?? {
		kill: (pid: number, sig: NodeJS.Signals) => {
			process.kill(-pid, sig);
		},
		exists: async (pid: number) => {
			try {
				process.kill(-pid, 0);
				return (
					process.platform !== "linux" ||
					(await observeLinuxProcessGroup(pid)) !== "zombie-only"
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
				throw error;
			}
		},
	};
	try {
		await acquire(signal);
	} catch {
		return { output: `Error running ${command}: cancelled`, exitCode: null };
	}
	try {
		return await new Promise((resolve) => {
			const proc = spawn(command, args, {
				cwd,
				env,
				shell: false,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			});
			const chunks: Buffer[] = [];
			let bytes = 0;
			let failure: string | null = null;
			let escalation: ReturnType<typeof setTimeout> | undefined;
			let settlementTimer: ReturnType<typeof setTimeout> | undefined;
			const quarantine = Symbol("owned-process-group");
			let unconfirmed = false;
			const notifyUnconfirmed = () => {
				if (unconfirmed) return;
				unconfirmed = true;
				quarantines.add(quarantine);
				failure = [
					failure,
					"process termination unconfirmed; new commands held until settlement",
				]
					.filter(Boolean)
					.join("; ");
				try {
					options.onCleanupUnconfirmed?.(failure);
				} catch {
					/* notification cannot release ownership */
				}
			};
			const kill = (sig: NodeJS.Signals) => {
				try {
					if (process.platform !== "win32" && proc.pid)
						group.kill(proc.pid, sig);
					else if (proc.exitCode === null && proc.signalCode === null)
						proc.kill(sig);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
						// Keep ownership until close even if termination fails. No synthetic
						// result can release a still-running child or its inherited pipes.
						notifyUnconfirmed();
					}
				}
			};
			const stop = (reason: string) => {
				if (failure) return;
				failure = reason;
				kill("SIGTERM");
				escalation = setTimeout(() => kill("SIGKILL"), 250);
				settlementTimer = setTimeout(notifyUnconfirmed, 1000);
			};
			const abort = () => stop("cancelled");
			const timer = setTimeout(
				() => stop(`timed out after ${timeoutMs}ms`),
				timeoutMs,
			);
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			const data = (chunk: Buffer) => {
				if (failure) return;
				bytes += chunk.byteLength;
				if (bytes > OUTPUT_BYTES) {
					stop(`output exceeded ${OUTPUT_BYTES} bytes`);
					return;
				}
				chunks.push(Buffer.from(chunk));
			};
			proc.stdout.on("data", data);
			proc.stderr.on("data", data);
			proc.on("error", (error) => {
				failure ??= error.message;
			});
			proc.once("close", async (code) => {
				clearTimeout(timer);
				if (escalation) clearTimeout(escalation);
				signal?.removeEventListener("abort", abort);
				// End any remaining descendants in our POSIX process group even when
				// the direct child exited normally. Windows only confirms the direct
				// child; it has no portable process-group primitive in Node.
				if (process.platform !== "win32") {
					kill("SIGKILL");
					// Direct-child close can precede descendant exit. Retain the global
					// slot until this owned process group no longer exists.
					const deadline = Date.now() + 1000;

					try {
						while (proc.pid) {
							try {
								if (!(await group.exists(proc.pid))) break;
							} catch {
								/* not proof of exit */
							}
							if (!unconfirmed && Date.now() >= deadline) notifyUnconfirmed();
							kill("SIGKILL");
							await new Promise((done) =>
								setTimeout(done, unconfirmed ? 1000 : 25),
							);
						}
					} finally {
						quarantines.delete(quarantine);
					}
				}
				if (settlementTimer) clearTimeout(settlementTimer);
				quarantines.delete(quarantine);
				resolve({
					output: failure
						? `Error running ${command}: ${failure}`
						: Buffer.concat(chunks).toString("utf8"),
					exitCode: failure ? null : code,
				});
			});
		});
	} finally {
		active--;
		for (const wake of [...waiters]) wake();
	}
}

export const ownedCommandLimits = {
	outputBytes: OUTPUT_BYTES,
	processes: MAX_PROCESSES,
} as const;
