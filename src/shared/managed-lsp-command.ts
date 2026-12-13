import { readHostToolsRegistry } from "./host-tools-registry.js";
import { resolveOfficialNodeHostTool } from "./official-node-host-tool.js";

/** Only canonical bare commands opt in; custom and absolute commands stay legacy. */
export function resolveManagedLspCommand(
	command: string[],
	root: string,
	configPath?: string,
) {
	const id = command[0];
	if (id !== "pyright-langserver" && id !== "typescript-language-server")
		return undefined;
	const registry = readHostToolsRegistry(configPath);
	if (!registry?.tools[id]) return undefined;
	const resolved = resolveOfficialNodeHostTool(id, registry, {
		cwd: root,
		excludedRoots: [root],
	});
	return { ...resolved, args: [...resolved.args, ...command.slice(1)] };
}
