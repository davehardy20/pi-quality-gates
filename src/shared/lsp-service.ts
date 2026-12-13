/**
 * Shared LSP service for Pi
 *
 * Owns the LSP client cache and provides helpers used by both
 * lsp-tools.ts and post-turn-linter.
 */

import { constants, promises as fs } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
	getInstallInstructions,
	installLanguageServer,
} from "./lsp-auto-installer.js";
import { LSPClient, type LSPDiagnostic } from "./lsp-client.js";
import {
	findServerForFile,
	findWorkspaceRoot,
	getAutoInstallEnabled,
} from "./lsp-server-resolver.js";
import { resolveManagedLspCommand } from "./managed-lsp-command.js";

// ── Client cache ───────────────────────────────────────────────────────

const clients = new Map<string, LSPClient>(); // key: "serverId:root"
const pendingStarts = new Map<string, Promise<LSPClient | null>>();
let stoppingAllPromise: Promise<void> | null = null;
let shuttingDown = false;

/** Minimal context subset required by the LSP service. */
export interface LspServiceContext {
	ui: {
		notify: (message: string, type?: "info" | "warning" | "error") => void;
		setStatus: (key: string, text: string | undefined) => void;
	};
	hasUI: boolean;
}

export function getAliveLspClientKeys(): string[] {
	return Array.from(clients.entries())
		.filter(([, c]) => c.isAlive())
		.map(([k]) => k);
}

export function updateLspStatus(ctx: LspServiceContext): void {
	if (!ctx.hasUI) return;
	const alive = getAliveLspClientKeys();
	if (alive.length === 0) {
		ctx.ui.setStatus("lsp", undefined);
		return;
	}
	const names = alive.map((k) => k.split(":")[0]);
	const unique = [...new Set(names)];
	ctx.ui.setStatus("lsp", `🌐 LSP: ${unique.join(", ")}`);
}

export interface LspStartupOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Background validation must never install dependencies. */
	allowInstall?: boolean;
}

export async function getLspClient(
	filePath: string,
	ctx: LspServiceContext,
	options: LspStartupOptions = {},
): Promise<LSPClient | null> {
	options.signal?.throwIfAborted();
	if (shuttingDown || stoppingAllPromise) return null;

	const server = findServerForFile(filePath);
	if (!server) return null;

	const root = findWorkspaceRoot(filePath);
	const key = `${server.id}:${root}`;

	const pendingStart = pendingStarts.get(key);
	if (pendingStart) {
		// A background check cannot inherit an unrelated install/start operation.
		if (options.allowInstall === false) return null;
		return waitForSharedStart(pendingStart, options);
	}
	const existingClient = clients.get(key);
	if (existingClient?.isAlive()) return existingClient;

	// Register the complete operation before its first await (including install).
	const startupPromise = Promise.resolve().then(async () => {
		let client: LSPClient | null = null;
		try {
			if (existingClient) {
				await existingClient.stop();
				clients.delete(key);
			}
			options.signal?.throwIfAborted();
			if (shuttingDown || stoppingAllPromise) return null;
			const binaryName = server.command[0];
			const managed = resolveManagedLspCommand(server.command, root);
			const binaryExists =
				managed || (await executableExists(binaryName, root));
			if (!binaryExists) {
				if (options.allowInstall === false || !getAutoInstallEnabled()) {
					safeNotify(
						ctx,
						`LSP: ${server.id} is unavailable. Install manually: ${getInstallInstructions(binaryName)}`,
						"error",
					);
					return null;
				}
				safeNotify(
					ctx,
					`LSP: ${server.id} not found. Attempting auto-install...`,
					"info",
				);
				const installed = await installLanguageServer(
					server.id,
					binaryName,
					root,
				);
				if (!installed) {
					safeNotify(
						ctx,
						`LSP: Failed to install ${server.id}. ${getInstallInstructions(binaryName)}`,
						"error",
					);
					return null;
				}
			}
			options.signal?.throwIfAborted();
			if (shuttingDown || stoppingAllPromise) return null;
			client = new LSPClient(
				root,
				managed ? [managed.command, ...managed.args] : server.command,
				options.timeoutMs,
				managed?.env,
			);
			if (managed) client.setHostToolIdentity(managed);
			// Keep ownership visible even during initialization/failed-start cleanup.
			clients.set(key, client);
			await client.start(options.signal);
			if (shuttingDown || stoppingAllPromise || options.signal?.aborted) {
				await client.stop();
				clients.delete(key);
				return null;
			}
			updateLspStatus(ctx);
			return client;
		} catch (err) {
			if (client) {
				await client.stop();
				clients.delete(key);
			}
			if (!(shuttingDown || stoppingAllPromise))
				safeNotify(
					ctx,
					`LSP: Failed to start ${server.id}: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			return null;
		} finally {
			pendingStarts.delete(key);
		}
	});

	pendingStarts.set(key, startupPromise);
	return startupPromise;
}

export async function getCachedDiagnostics(
	filePath: string,
	ctx: LspServiceContext,
): Promise<LSPDiagnostic[]> {
	const client = await getLspClient(filePath, ctx);
	if (!client) return [];
	return client.getCachedDiagnostics(filePath);
}

export async function stopAllLspClients(ctx: LspServiceContext): Promise<void> {
	if (stoppingAllPromise) return stoppingAllPromise;

	shuttingDown = true;
	stoppingAllPromise = (async () => {
		await Promise.allSettled(
			Array.from(clients.values(), (client) => stopClientForShutdown(client)),
		);
		await Promise.allSettled(Array.from(pendingStarts.values()));
		clients.clear();
		updateLspStatus(ctx);
	})().finally(() => {
		clients.clear();
		stoppingAllPromise = null;
		shuttingDown = false;
	});

	return stoppingAllPromise;
}

async function stopClientForShutdown(client: LSPClient): Promise<void> {
	try {
		await client.stop();
	} catch (error) {
		// Only ignore stream/connection races during shutdown;
		// unexpected errors should still be logged.
		if (isIgnorableShutdownStopError(error)) {
			return;
		}
		console.error("[LSP] unexpected error stopping client:", error);
	}
}

function isIgnorableShutdownStopError(error: unknown): boolean {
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

function safeNotify(
	ctx: LspServiceContext,
	message: string,
	level: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	}
}

async function executableExists(
	command: string,
	root: string,
): Promise<boolean> {
	const extensions =
		process.platform === "win32"
			? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")]
			: [""];
	const candidates =
		isAbsolute(command) || command.includes("/") || command.includes("\\")
			? [isAbsolute(command) ? command : join(root, command)]
			: (process.env.PATH ?? "")
					.split(delimiter)
					.map((directory) => join(directory || root, command));
	for (const candidate of candidates)
		for (const extension of extensions) {
			try {
				const path = candidate + extension;
				const stat = await fs.stat(path);
				if (!stat.isFile()) continue;
				await fs.access(
					path,
					process.platform === "win32" ? constants.F_OK : constants.X_OK,
				);
				return true;
			} catch {
				/* try next PATH entry */
			}
		}
	return false;
}

async function waitForSharedStart(
	pending: Promise<LSPClient | null>,
	options: LspStartupOptions,
): Promise<LSPClient | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		return await Promise.race([
			pending,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), options.timeoutMs ?? 15000);
				abort = () => resolve(null);
				options.signal?.addEventListener("abort", abort, { once: true });
				if (options.signal?.aborted) abort();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (abort) options.signal?.removeEventListener("abort", abort);
	}
}
