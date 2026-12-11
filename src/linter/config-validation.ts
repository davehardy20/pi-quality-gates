import type { LinterConfig } from "./types.js";

export class LinterConfigurationError extends Error {
	constructor(
		readonly configPath: string,
		readonly field: string,
		reason: string,
	) {
		super(`Invalid linter configuration ${configPath}: ${field} ${reason}`);
		this.name = "LinterConfigurationError";
	}
}
function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parse JSON as data; values never become diagnostics or executable runners. */
export function validateLinterConfiguration(
	value: unknown,
	path: string,
): Partial<LinterConfig> {
	function fail(field: string, reason: string): never {
		throw new LinterConfigurationError(path, field, reason);
	}
	const keys = (
		obj: Record<string, unknown>,
		allowed: string[],
		field: string,
	) => {
		if (Object.keys(obj).some((key) => !allowed.includes(key)))
			fail(field, "contains an unsupported field");
	};
	const integer = (v: unknown, field: string, min: number, max: number) => {
		if (
			v !== undefined &&
			(typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
		)
			fail(field, `must be an integer from ${min} to ${max}`);
	};
	const member = (v: unknown, field: string, allowed: unknown[]) => {
		if (v !== undefined && !allowed.includes(v))
			fail(field, "has an unsupported value");
	};
	const text = (v: unknown, field: string, max = 4096) => {
		if (
			typeof v !== "string" ||
			!v.trim() ||
			v.length > max ||
			v.includes("\0")
		)
			fail(field, "must be a bounded nonempty string");
	};
	if (!object(value)) fail("root", "must be an object");
	keys(
		value,
		["linters", "cooldownMs", "timeoutMs", "reportMode", "runtimeMode", "lsp"],
		"root",
	);
	integer(value.cooldownMs, "cooldownMs", 0, 3_600_000);
	integer(value.timeoutMs, "timeoutMs", 1, 600_000);
	member(value.reportMode, "reportMode", ["report-only", "auto-follow-up"]);
	member(value.runtimeMode, "runtimeMode", ["auto", "parent", "sub-agent"]);
	if (value.lsp !== undefined) {
		if (!object(value.lsp)) fail("lsp", "must be an object");
		const lsp = value.lsp;
		keys(
			lsp,
			[
				"enabled",
				"settleMs",
				"timeoutMs",
				"minSeverity",
				"extensions",
				"maxFilesPerWorkspace",
			],
			"lsp",
		);
		member(lsp.enabled, "lsp.enabled", [true, false]);
		integer(lsp.settleMs, "lsp.settleMs", 0, 30_000);
		integer(lsp.timeoutMs, "lsp.timeoutMs", 1, 600_000);
		integer(lsp.maxFilesPerWorkspace, "lsp.maxFilesPerWorkspace", 1, 1000);
		member(lsp.minSeverity, "lsp.minSeverity", [
			"error",
			"warning",
			"info",
			"hint",
		]);
		if (
			lsp.extensions !== undefined &&
			(!Array.isArray(lsp.extensions) ||
				lsp.extensions.length > 256 ||
				!lsp.extensions.every(
					(ext) =>
						typeof ext === "string" && /^\.[a-zA-Z0-9_-]{1,32}$/.test(ext),
				))
		)
			fail("lsp.extensions", "must be bounded file extensions");
	}
	if (value.linters !== undefined) {
		if (!object(value.linters) || Object.keys(value.linters).length > 256)
			fail("linters", "must be a bounded object");
		for (const [extension, definition] of Object.entries(value.linters)) {
			const field = /^\.[a-zA-Z0-9_-]{1,32}$/.test(extension)
				? `linters.${extension}`
				: "linters";
			if (field === "linters") fail(field, "contains an invalid extension");
			if (!object(definition)) fail(field, "must be a linter definition");
			member(definition.type, `${field}.type`, ["cli", "api"]);
			if (definition.name === undefined) fail(`${field}.name`, "is required");
			text(definition.name, `${field}.name`, 128);
			if (definition.type === "cli") {
				keys(
					definition,
					["type", "name", "command", "args", "mode", "rootMarker"],
					field,
				);
				if (definition.command === undefined)
					fail(`${field}.command`, "is required");
				text(definition.command, `${field}.command`);
				if (
					!Array.isArray(definition.args) ||
					definition.args.length > 256 ||
					!definition.args.every(
						(arg) =>
							typeof arg === "string" &&
							arg.length <= 4096 &&
							!arg.includes("\0"),
					)
				)
					fail(`${field}.args`, "must be bounded string arguments");
				member(definition.mode, `${field}.mode`, [
					"per-file",
					"workspace",
					"project-root",
				]);
				if (definition.rootMarker !== undefined)
					text(definition.rootMarker, `${field}.rootMarker`, 256);
			} else if (definition.type === "api") {
				keys(definition, ["type", "name"], field);
				member(definition.name, `${field}.name`, ["markdownlint", "go"]);
			} else fail(`${field}.type`, "must name a supported linter type");
		}
	}
	return value as Partial<LinterConfig>;
}
