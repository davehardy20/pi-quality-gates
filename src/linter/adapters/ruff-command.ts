import { constants, promises as fs } from "node:fs";
import { readHostToolsRegistry } from "../../shared/host-tools-registry.js";
import { nativeExecution } from "../../shared/native-execution.js";
import { type CleanupNotice, runOwnedCommand } from "../owned-command.js";
import type { ToolExecutionProvenance } from "../types.js";
import {
	admitHostPath,
	biomeEnvironment,
	isNativeExecutable,
	projectDirectories,
	trustedBiomePath,
} from "./biome-command.js";

export function ruffEnvironment(trustedPath?: string): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(biomeEnvironment(undefined, trustedPath)).filter(
			([key]) => !key.toUpperCase().startsWith("RUFF_"),
		),
	);
}

interface RuffExecution {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	provenance: ToolExecutionProvenance;
}

/** Caller must carry the private loader-origin route; custom commands never call this. */
export async function resolveRuffExecution(
	args: string[],
	cwd: string,
	options: {
		configPath?: string;
		timeoutMs: number;
		signal?: AbortSignal;
		onCleanupUnconfirmed?: CleanupNotice;
	},
): Promise<RuffExecution | { error: string } | undefined> {
	const started = performance.now();
	try {
		const descriptor = readHostToolsRegistry(options.configPath)?.tools.ruff;
		// Preserve the legacy generic route exactly when no Ruff entry exists.
		if (!descriptor) return undefined;
		const remaining = () =>
			Math.floor(options.timeoutMs - (performance.now() - started));
		const cwdPhysical = await fs.realpath(cwd);
		const projectRoot =
			(await projectDirectories(cwdPhysical)).at(-1) ?? cwdPhysical;
		if (!(await admitHostPath(descriptor.sharedCommand, projectRoot)))
			return {
				error:
					"Configured Ruff must be external to the checked project and node_modules/.bin",
			};
		const physical = await fs.realpath(descriptor.sharedCommand);
		if (
			!(await fs.stat(physical)).isFile() ||
			!(await isNativeExecutable(physical))
		)
			return {
				error:
					"Configured Ruff must be a native executable; script wrappers are unsupported",
			};
		await fs.access(physical, constants.X_OK);
		const env = ruffEnvironment(await trustedBiomePath(projectRoot));
		if (remaining() <= 0 || options.signal?.aborted)
			return { error: "Ruff identity/version deadline expired or cancelled" };
		const probe = await runOwnedCommand({
			...nativeExecution(physical, ["--version"]),
			cwd,
			env,
			timeoutMs: Math.min(5000, remaining()),
			signal: options.signal,
			onCleanupUnconfirmed: options.onCleanupUnconfirmed,
		});
		const version =
			probe.output.length <= 256
				? /^ruff ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(
						probe.output.trim(),
					)?.[1]
				: undefined;
		if (probe.exitCode !== 0 || !version)
			return { error: "Ruff identity/version could not be verified" };
		if (remaining() <= 0 || options.signal?.aborted)
			return { error: "Ruff identity/version deadline expired or cancelled" };
		return {
			...nativeExecution(physical, args),
			env,
			timeoutMs: remaining(),
			provenance: {
				tool: "ruff",
				source: "shared",
				executable: physical,
				nativeBinary: physical,
				version,
				projectRoot,
				baselineVersion: descriptor.baselineVersion,
				baselineDrift: version !== descriptor.baselineVersion,
			},
		};
	} catch {
		return {
			error:
				"Invalid global host tool registry or configured Ruff; correct ~/.pi/host-tools.json and its executable",
		};
	}
}
