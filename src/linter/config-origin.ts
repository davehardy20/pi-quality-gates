import type { LinterConfig } from "./types.js";

// Not part of JSON configuration. Only the loader can establish default origin.
const ORIGINS = Symbol("linter-definition-origins");
type OriginConfig = LinterConfig & {
	[ORIGINS]?: Readonly<Record<string, boolean>>;
};
export function stampLinterOrigins(
	config: LinterConfig,
	explicit: Record<string, unknown> = {},
): LinterConfig {
	Object.defineProperty(config, ORIGINS, {
		value: Object.freeze(
			Object.fromEntries(
				Object.keys(config.linters).map((extension) => [
					extension,
					!Object.hasOwn(explicit, extension),
				]),
			),
		),
		enumerable: false,
		writable: false,
		configurable: false,
	});
	return config;
}

export function isDefaultRuffRoute(
	config: LinterConfig,
	extension: string,
): boolean {
	const linter = config.linters[extension];
	return (
		(config as OriginConfig)[ORIGINS]?.[extension] === true &&
		linter?.type === "cli" &&
		linter.command === "ruff"
	);
}
