/**
 * Simplified LSP Client for Pi
 *
 * Manages JSON-RPC communication with a single language server process.
 * Inspired by pi-lens and OMO LSP implementations.
 */

import { spawn } from "node:child_process";
import type { ResolvedOfficialNodeHostTool } from "./official-node-host-tool.js";

export type LspHostToolIdentity = Pick<
	ResolvedOfficialNodeHostTool,
	| "tool"
	| "entryPath"
	| "interpreter"
	| "packageRoot"
	| "packageName"
	| "packageVersion"
	| "baselineVersion"
	| "baselineDrift"
>;

import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import {
	createMessageConnection,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node.js";
import { observeLinuxProcessGroup } from "./linux-process-group.js";
import { normalizePath, uriToNormalizedPath } from "./path-utils.js";

// ── Types ──────────────────────────────────────────────────────────────

export interface LSPDiagnostic {
	severity?: 1 | 2 | 3 | 4;
	message: string;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
	code?: string | number;
	source?: string;
}

export interface LSPLocation {
	uri: string;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
}

export interface LSPDocumentSymbol {
	name: string;
	kind: number;
	range: LSPLocation["range"];
	selectionRange?: LSPLocation["range"];
	children?: LSPDocumentSymbol[];
}

export interface LSPWorkspaceEdit {
	changes?: Record<string, { range: LSPLocation["range"]; newText: string }[]>;
	documentChanges?: unknown[];
}

// ── Helpers ───────────────────────────────────────────────────────────

/**
 * Normalize a documentSymbol response item.
 *
 * The LSP spec allows two response types for textDocument/documentSymbol:
 * - DocumentSymbol: has `range` at the top level
 * - SymbolInformation: has `range` nested inside `location`
 *
 * Some servers (notably pyright, bash-language-server) return SymbolInformation
 * for flat files. This normalizes both to DocumentSymbol shape.
 */
function normalizeDocumentSymbol(
	raw: Record<string, unknown>,
): LSPDocumentSymbol {
	// Already DocumentSymbol shape (has top-level range)
	if (raw.range && typeof raw.range === "object") {
		return {
			name: String(raw.name ?? ""),
			kind: Number(raw.kind ?? 0),
			range: raw.range as LSPDocumentSymbol["range"],
			selectionRange: raw.selectionRange as LSPDocumentSymbol["selectionRange"],
			children: Array.isArray(raw.children)
				? raw.children.map((c: Record<string, unknown>) =>
						normalizeDocumentSymbol(c),
					)
				: undefined,
		};
	}

	// SymbolInformation shape (range nested inside location)
	const loc = raw.location as Record<string, unknown> | undefined;
	if (loc && typeof loc.range === "object") {
		return {
			name: String(raw.name ?? ""),
			kind: Number(raw.kind ?? 0),
			range: loc.range as LSPDocumentSymbol["range"],
			children: undefined,
		};
	}

	// Fallback: return a zero-range symbol so callers don't crash
	return {
		name: String(raw.name ?? "<unknown>"),
		kind: Number(raw.kind ?? 0),
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
	};
}

// ── Client ─────────────────────────────────────────────────────────────

interface LSPClientState {
	connection: MessageConnection;
	process: ReturnType<typeof spawn>;
	diagnostics: Map<string, LSPDiagnostic[]>;
	publications: Map<
		string,
		{ version: number | null; diagnostics: LSPDiagnostic[]; receivedAt: number }
	>;
	closed: Promise<void>;
	documentVersions: Map<string, number>;
	openDocuments: Set<string>;
	alive: boolean;
	shuttingDown: boolean;
}

type ChildProcessLike = ReturnType<typeof spawn>;

function canWriteToProcess(process: ChildProcessLike): boolean {
	return Boolean(
		process.stdin &&
			!process.stdin.destroyed &&
			process.stdin.writable &&
			process.exitCode === null &&
			!process.killed,
	);
}

function isIgnorableShutdownError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as Error & { code?: string }).code;
	return (
		code === "ERR_STREAM_DESTROYED" ||
		code === "EPIPE" ||
		error.message.includes("Connection is closed") ||
		error.message.includes("write after a stream was destroyed") ||
		error.message.includes("write EPIPE") ||
		error.message.includes("broken pipe")
	);
}

async function sendNotificationSafely(
	connection: MessageConnection,
	method: string,
	params: unknown,
): Promise<void> {
	await Promise.resolve(
		connection.sendNotification(method as never, params as never) as unknown,
	);
}

async function sendRequestSafely<T>(
	connection: MessageConnection,
	method: string,
	params: unknown,
): Promise<T> {
	return await Promise.resolve(
		connection.sendRequest(method as never, params as never) as Promise<T>,
	);
}

export class LSPClient {
	private state: LSPClientState | null = null;
	private stoppingPromise: Promise<void> | null = null;
	private readonly root: string;
	private readonly command: string[];
	private readonly timeoutMs: number;
	private nextDocumentVersion = 0;
	private startingPromise: Promise<void> | null = null;
	private serverInfoVersion: string | undefined;
	private hostToolIdentity: LspHostToolIdentity | undefined;
	private readonly env: NodeJS.ProcessEnv | undefined;

	constructor(
		root: string,
		command: string[],
		timeoutMs = 15_000,
		env?: NodeJS.ProcessEnv,
	) {
		this.root = root;
		this.command = command;
		this.timeoutMs = timeoutMs;
		this.env = env === undefined ? undefined : { ...env };
	}

	setHostToolIdentity(identity: LspHostToolIdentity): void {
		const {
			tool,
			entryPath,
			interpreter,
			packageRoot,
			packageName,
			packageVersion,
			baselineVersion,
			baselineDrift,
		} = identity;
		this.hostToolIdentity = {
			tool,
			entryPath,
			interpreter,
			packageRoot,
			packageName,
			packageVersion,
			baselineVersion,
			baselineDrift,
		};
	}

	getHostToolIdentity(): LspHostToolIdentity | undefined {
		return this.hostToolIdentity ? { ...this.hostToolIdentity } : undefined;
	}

	getServerInfoVersion(): string | undefined {
		return this.serverInfoVersion;
	}

	async start(signal?: AbortSignal): Promise<void> {
		if (this.startingPromise) return this.startingPromise;
		if (this.isAlive()) return;
		this.startingPromise = this.startOwned(signal).finally(() => {
			this.startingPromise = null;
		});
		return this.startingPromise;
	}

	private async startOwned(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (this.state) await this.stop();
		this.serverInfoVersion = undefined;

		let stderrBuffer = "";
		const proc = spawn(this.command[0], this.command.slice(1), {
			cwd: this.root,
			env: this.env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			detached: process.platform !== "win32",
		});

		const closed = new Promise<void>((resolve) => {
			proc.once("close", () => resolve());
		});
		proc.on("error", () => {
			/* JSON-RPC/start reports the failure; always observe spawn errors. */
		});
		if (!proc.stdin || !proc.stdout || !proc.stderr) {
			throw new Error(`Failed to spawn LSP server: ${this.command.join(" ")}`);
		}

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrBuffer = (stderrBuffer + chunk.toString("utf-8")).slice(-65536);
		});

		// Check immediate exit
		if (proc.exitCode !== null) {
			throw new Error(
				`LSP server exited immediately (code: ${proc.exitCode}). Stderr: ${stderrBuffer.trim() || "(none)"}`,
			);
		}

		const connection = createMessageConnection(
			new StreamMessageReader(proc.stdout),
			new StreamMessageWriter(proc.stdin),
		);

		const diagnostics = new Map<string, LSPDiagnostic[]>();
		const documentVersions = new Map<string, number>();
		const openDocuments = new Set<string>();

		const publications: LSPClientState["publications"] = new Map();
		connection.onNotification(
			"textDocument/publishDiagnostics",
			(params: unknown) => {
				if (!params || typeof params !== "object") return;
				const value = params as {
					uri?: unknown;
					version?: unknown;
					diagnostics?: unknown;
				};
				if (typeof value.uri !== "string") return;
				let file: string;
				try {
					file = uriToNormalizedPath(value.uri);
				} catch {
					return;
				}
				if (!openDocuments.has(file)) return;
				const version = documentVersions.get(file);
				if (typeof value.version === "number" && value.version !== version)
					return;
				const valid =
					(value.version === undefined ||
						Number.isSafeInteger(value.version)) &&
					Array.isArray(value.diagnostics) &&
					value.diagnostics.length <= 2000 &&
					value.diagnostics.every(isDiagnostic);
				const current = valid ? (value.diagnostics as LSPDiagnostic[]) : [];
				publications.set(file, {
					// Versionless diagnostics can be displayed, but cannot prove freshness.
					version:
						valid && Number.isSafeInteger(value.version)
							? (value.version as number)
							: null,
					diagnostics: current,
					receivedAt: Date.now(),
				});
				diagnostics.set(file, current);
			},
		);

		connection.onRequest("workspace/configuration", async () => [{}]);
		connection.onRequest("client/registerCapability", async () => {});
		connection.onRequest("window/workDoneProgress/create", async () => {});

		connection.onError((error) => {
			if (this.state?.shuttingDown && isIgnorableShutdownError(error)) {
				return;
			}
			console.error("[LSP] connection error:", error);
		});

		connection.onClose(() => {
			if (this.state) this.state.alive = false;
		});

		this.state = {
			connection,
			process: proc,
			diagnostics,
			publications,
			closed,
			documentVersions,
			openDocuments,
			alive: true,
			shuttingDown: false,
		};
		connection.listen();

		// Initialize
		try {
			const initialized: unknown = await this.withTimeout(
				connection.sendRequest("initialize", {
					processId: process.pid,
					rootUri: pathToFileURL(this.root).href,
					workspaceFolders: [
						{ name: "workspace", uri: pathToFileURL(this.root).href },
					],
					capabilities: {
						textDocument: {
							definition: {},
							references: {},
							documentSymbol: {},
							rename: {},
							hover: {},
							publishDiagnostics: { versionSupport: true },
						},
						workspace: {
							workspaceFolders: true,
							applyEdit: true,
						},
					},
				}),
				this.timeoutMs,
				signal,
			);
			if (
				initialized &&
				typeof initialized === "object" &&
				"serverInfo" in initialized
			) {
				const info = initialized.serverInfo;
				if (
					info &&
					typeof info === "object" &&
					"version" in info &&
					typeof info.version === "string" &&
					info.version.length > 0 &&
					info.version.length <= 128 &&
					![...info.version].some(
						(char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
					)
				)
					this.serverInfoVersion = info.version;
			}
		} catch (err) {
			await this.stop();
			throw new Error(
				`LSP initialize failed for ${this.command.join(" ")}. ${err instanceof Error ? err.message : String(err)} Stderr: ${stderrBuffer.trim() || "(none)"}`,
			);
		}

		try {
			await this.withTimeout(
				sendNotificationSafely(connection, "initialized", {}),
				this.timeoutMs,
				signal,
			);
		} catch (error) {
			await this.stop();
			throw new Error(
				`LSP initialized notification failed for ${this.command.join(" ")}. ${error instanceof Error ? error.message : String(error)} Stderr: ${stderrBuffer.trim() || "(none)"}`,
			);
		}
	}

	/** Retain the client until direct close and POSIX group settlement. */
	async stop(): Promise<void> {
		if (this.stoppingPromise) return this.stoppingPromise;
		if (!this.state) return;
		const state = this.state;
		state.alive = false;
		state.shuttingDown = true;
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (process.platform !== "win32" && state.process.pid)
					process.kill(-state.process.pid, signal);
				else if (
					state.process.exitCode === null &&
					state.process.signalCode === null
				)
					state.process.kill(signal);
			} catch {
				/* No signal result proves settlement; observe close and group below. */
			}
		};
		this.stoppingPromise = (async () => {
			try {
				if (canWriteToProcess(state.process)) {
					try {
						await this.withTimeout(
							sendRequestSafely(state.connection, "shutdown", {}),
							Math.min(this.timeoutMs, 250),
						);
						await this.withTimeout(
							sendNotificationSafely(state.connection, "exit", {}),
							100,
						);
					} catch {
						/* Escalate even if shutdown RPC fails or never answers. */
					}
				}
			} finally {
				try {
					state.connection.dispose();
				} catch {
					/* Termination still owns cleanup. */
				}
				kill("SIGTERM");
				const escalation = setTimeout(() => kill("SIGKILL"), 250);
				await state.closed;
				clearTimeout(escalation);
				if (process.platform !== "win32" && state.process.pid) {
					kill("SIGKILL");
					for (;;) {
						try {
							process.kill(-state.process.pid, 0);
							if (
								process.platform === "linux" &&
								(await observeLinuxProcessGroup(state.process.pid)) ===
									"zombie-only"
							)
								break;
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
						}
						kill("SIGKILL");
						await new Promise((resolve) => setTimeout(resolve, 50));
					}
				}
			}
		})().finally(() => {
			if (this.state === state) this.state = null;
			this.stoppingPromise = null;
		});
		return this.stoppingPromise;
	}

	isAlive(): boolean {
		return (this.state?.alive ?? false) && !this.startingPromise;
	}

	// ── Document sync ──────────────────────────────────────────────────

	async syncFile(filePath: string, signal?: AbortSignal): Promise<number> {
		signal?.throwIfAborted();
		const handle = await fs.promises.open(
			filePath,
			fs.constants.O_RDONLY |
				(fs.constants.O_NOFOLLOW ?? 0) |
				(fs.constants.O_NONBLOCK ?? 0),
		);
		let content: string;
		try {
			const before = await handle.stat();
			if (!before.isFile() || before.size > 4 * 1024 * 1024)
				throw new Error("LSP input must be a regular file up to 4 MiB");
			const bytes = Buffer.alloc(before.size + 1);
			let offset = 0;
			while (offset < bytes.length) {
				signal?.throwIfAborted();
				const result = await handle.read(
					bytes,
					offset,
					bytes.length - offset,
					offset,
				);
				if (!result.bytesRead) break;
				offset += result.bytesRead;
			}
			const after = await handle.stat();
			if (
				offset !== before.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.size !== after.size
			)
				throw new Error("LSP input changed during synchronization");
			content = bytes.subarray(0, offset).toString("utf8");
		} finally {
			await handle.close();
		}
		return this.syncDocumentText(filePath, content, signal);
	}

	async syncFiles(
		filePaths: string[],
		signal?: AbortSignal,
	): Promise<Map<string, number>> {
		const versions = new Map<string, number>();
		for (const filePath of filePaths)
			versions.set(
				normalizePath(filePath),
				await this.syncFile(filePath, signal),
			);
		return versions;
	}

	async closeDocument(
		filePath: string,
		expectedVersion?: number,
	): Promise<void> {
		if (!this.state) return;
		const state = this.state;
		const normalized = normalizePath(filePath);
		if (
			!state.openDocuments.has(normalized) ||
			(expectedVersion !== undefined &&
				state.documentVersions.get(normalized) !== expectedVersion)
		)
			return;

		const uri = pathToFileURL(filePath).href;
		if (!state.shuttingDown && canWriteToProcess(state.process)) {
			try {
				await this.withTimeout(
					sendNotificationSafely(state.connection, "textDocument/didClose", {
						textDocument: { uri },
					}),
					Math.min(this.timeoutMs, 250),
				);
			} catch (error) {
				// Only suppress stream/connection errors during active shutdown.
				if (!(state.shuttingDown && isIgnorableShutdownError(error))) {
					throw error;
				}
			}
		}
		state.openDocuments.delete(normalized);
		state.diagnostics.delete(normalized);
		state.publications.delete(normalized);
		state.documentVersions.delete(normalized);
	}

	async waitForDiagnostics(ms = 500): Promise<void> {
		await new Promise((r) => setTimeout(r, ms));
	}

	getCachedDiagnostics(filePath: string): LSPDiagnostic[] {
		if (!this.state) return [];
		return this.state.diagnostics.get(normalizePath(filePath)) ?? [];
	}

	async waitForCurrentDiagnostics(
		versions: Map<string, number>,
		options: { timeoutMs: number; settleMs: number; signal?: AbortSignal },
	): Promise<Map<string, LSPDiagnostic[]>> {
		const state = this.state;
		const deadline = Date.now() + options.timeoutMs;
		for (;;) {
			if (!state || state !== this.state || !state.alive || state.shuttingDown)
				throw new Error("LSP server closed before current diagnostics");
			const current = new Map<string, LSPDiagnostic[]>();
			let latest = 0;
			for (const [file, version] of versions) {
				const publication = state.publications.get(file);
				if (
					publication?.version === version &&
					Date.now() >= publication.receivedAt + options.settleMs
				) {
					current.set(file, publication.diagnostics);
					latest = Math.max(latest, publication.receivedAt);
				}
			}
			if (
				current.size === versions.size &&
				Date.now() >= latest + options.settleMs
			)
				return current;
			if (options.signal?.aborted) {
				if ((options.signal.reason as Error)?.name === "TimeoutError")
					return current;
				options.signal.throwIfAborted();
			}
			if (Date.now() >= deadline) return current;
			await new Promise<void>((resolve) =>
				setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))),
			);
		}
	}

	private async syncDocumentText(
		filePath: string,
		content: string,
		signal?: AbortSignal,
	): Promise<number> {
		const state = this.state;
		if (
			!state?.alive ||
			state.shuttingDown ||
			!canWriteToProcess(state.process)
		)
			throw new Error("LSP client not available");
		const uri = pathToFileURL(filePath).href;
		const normalized = normalizePath(filePath);
		const version = ++this.nextDocumentVersion;
		if (!Number.isSafeInteger(version))
			throw new Error("LSP document version exhausted");
		const wasOpen = state.openDocuments.has(normalized);
		state.documentVersions.set(normalized, version);
		state.publications.delete(normalized);
		state.diagnostics.delete(normalized);
		state.openDocuments.add(normalized);
		const method = wasOpen ? "textDocument/didChange" : "textDocument/didOpen";
		const params = wasOpen
			? { textDocument: { uri, version }, contentChanges: [{ text: content }] }
			: {
					textDocument: {
						uri,
						version,
						languageId: this.inferLanguageId(filePath),
						text: content,
					},
				};
		await this.withTimeout(
			sendNotificationSafely(state.connection, method, params),
			this.timeoutMs,
			signal,
		);
		return version;
	}

	// ── Navigation ─────────────────────────────────────────────────────

	async definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]> {
		return this.navRequest<LSPLocation>(filePath, "textDocument/definition", {
			position: { line: line - 1, character },
		});
	}

	async references(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]> {
		return this.navRequest<LSPLocation>(filePath, "textDocument/references", {
			position: { line: line - 1, character },
			context: { includeDeclaration: true },
		});
	}

	async documentSymbol(filePath: string): Promise<LSPDocumentSymbol[]> {
		const raw = await this.navRequest<unknown>(
			filePath,
			"textDocument/documentSymbol",
			{},
		);
		if (!Array.isArray(raw)) return [];
		return raw.map((s) =>
			normalizeDocumentSymbol(s as Record<string, unknown>),
		);
	}

	async rename(
		filePath: string,
		line: number,
		character: number,
		newName: string,
	): Promise<LSPWorkspaceEdit | null> {
		const result = await this.rawNavRequest<LSPWorkspaceEdit>(
			filePath,
			"textDocument/rename",
			{ position: { line: line - 1, character }, newName },
		);
		return result ?? null;
	}

	async prepareRename(
		filePath: string,
		line: number,
		character: number,
	): Promise<unknown> {
		return this.rawNavRequest(filePath, "textDocument/prepareRename", {
			position: { line: line - 1, character },
		});
	}

	// ── Diagnostics ────────────────────────────────────────────────────

	async diagnostics(
		filePath: string,
		settleMs = 500,
	): Promise<LSPDiagnostic[]> {
		if (!this.state) return [];
		await this.syncFile(filePath);
		await this.waitForDiagnostics(settleMs);
		return this.getCachedDiagnostics(filePath);
	}

	// ── Helpers ────────────────────────────────────────────────────────

	private async navRequest<T>(
		filePath: string,
		method: string,
		params: Record<string, unknown>,
	): Promise<T[]> {
		const result = await this.rawNavRequest<unknown>(filePath, method, params);
		if (!result) return [];
		if (Array.isArray(result)) return result as T[];
		return [result as T];
	}

	private async rawNavRequest<T>(
		filePath: string,
		method: string,
		params: Record<string, unknown>,
	): Promise<T | undefined> {
		if (!this.state) throw new Error("LSP client not started");
		if (this.state.shuttingDown || !canWriteToProcess(this.state.process)) {
			return undefined;
		}
		const uri = pathToFileURL(filePath).href;

		await this.syncFile(filePath);
		if (
			!this.state ||
			this.state.shuttingDown ||
			!canWriteToProcess(this.state.process)
		) {
			return undefined;
		}
		await this.waitForDiagnostics(300);
		if (
			!this.state ||
			this.state.shuttingDown ||
			!canWriteToProcess(this.state.process)
		) {
			return undefined;
		}

		try {
			return await this.withTimeout(
				sendRequestSafely<T>(this.state.connection, method, {
					textDocument: { uri },
					...params,
				}),
				this.timeoutMs,
			);
		} catch (error) {
			// Only suppress stream/connection errors during active shutdown.
			// During normal operation these indicate a real server failure.
			if (this.state?.shuttingDown && isIgnorableShutdownError(error)) {
				return undefined;
			}
			throw error;
		}
	}

	private async withTimeout<T>(
		promise: Promise<T>,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<T> {
		signal?.throwIfAborted();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abort: (() => void) | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`LSP request timeout after ${timeoutMs}ms`)),
						timeoutMs,
					);
					abort = () => reject(new Error("LSP operation cancelled"));
					signal?.addEventListener("abort", abort, { once: true });
					if (signal?.aborted) abort();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
			if (abort) signal?.removeEventListener("abort", abort);
		}
	}

	private inferLanguageId(filePath: string): string {
		const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
		const map: Record<string, string> = {
			ts: "typescript",
			tsx: "typescriptreact",
			js: "javascript",
			jsx: "javascriptreact",
			py: "python",
			rs: "rust",
			go: "go",
			sh: "shellscript",
			bash: "shellscript",
			yaml: "yaml",
			yml: "yaml",
			json: "json",
			jsonc: "jsonc",
		};
		return map[ext] ?? ext;
	}
}

function isDiagnostic(value: unknown): value is LSPDiagnostic {
	if (!value || typeof value !== "object") return false;
	const diagnostic = value as LSPDiagnostic;
	const position = (point: { line: number; character: number } | undefined) =>
		point &&
		Number.isSafeInteger(point.line) &&
		point.line >= 0 &&
		Number.isSafeInteger(point.character) &&
		point.character >= 0;
	return (
		typeof diagnostic.message === "string" &&
		diagnostic.message.length <= 16384 &&
		position(diagnostic.range?.start) === true &&
		position(diagnostic.range?.end) === true &&
		(diagnostic.severity === undefined ||
			[1, 2, 3, 4].includes(diagnostic.severity)) &&
		(diagnostic.code === undefined ||
			typeof diagnostic.code === "number" ||
			typeof diagnostic.code === "string")
	);
}
