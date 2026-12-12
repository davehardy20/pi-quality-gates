import { constants, promises as fs, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Owner-only machine configuration; never read from a checked project. */
export interface BiomeToolchainConfig {
	sharedCommand: string;
	overrideCommand?: string;
	baselineVersion: string;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const INVALID_CONFIG =
	"Invalid global toolchain configuration; correct ~/.pi/toolchain.json";
export function defaultToolchainConfigPath(): string {
	return join(homedir(), ".pi", "toolchain.json");
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Kept as a small package-local adapter; safe-tools uses the same wire contract. */
export function parseToolchainConfig(value: unknown): BiomeToolchainConfig {
	if (
		!record(value) ||
		value.schemaVersion !== 1 ||
		Object.keys(value).some(
			(key) => !["schemaVersion", "biome"].includes(key),
		) ||
		!record(value.biome)
	)
		throw new Error(INVALID_CONFIG);
	const biome = value.biome;
	if (
		Object.keys(biome).some(
			(key) =>
				!["sharedCommand", "overrideCommand", "baselineVersion"].includes(key),
		)
	)
		throw new Error(INVALID_CONFIG);
	const command = (path: unknown): path is string =>
		typeof path === "string" &&
		path.length <= 4096 &&
		isAbsolute(path) &&
		!Array.from(path).some(
			(character) =>
				character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
		);
	if (
		!command(biome.sharedCommand) ||
		(biome.overrideCommand !== undefined && !command(biome.overrideCommand)) ||
		typeof biome.baselineVersion !== "string" ||
		!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(biome.baselineVersion) ||
		biome.baselineVersion.length > 64
	)
		throw new Error(INVALID_CONFIG);
	return {
		sharedCommand: biome.sharedCommand,
		baselineVersion: biome.baselineVersion,
		...(biome.overrideCommand === undefined
			? {}
			: { overrideCommand: biome.overrideCommand }),
	};
}

export async function readToolchainConfig(
	path = defaultToolchainConfigPath(),
): Promise<BiomeToolchainConfig | undefined> {
	try {
		let before: Stats;
		try {
			before = await fs.lstat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		if (!before.isFile() || before.size > MAX_CONFIG_BYTES)
			throw new Error(INVALID_CONFIG);
		const file = await fs.open(
			path,
			constants.O_RDONLY |
				(constants.O_NOFOLLOW ?? 0) |
				(constants.O_NONBLOCK ?? 0),
		);
		try {
			const stat = await file.stat();
			if (
				!stat.isFile() ||
				stat.size > MAX_CONFIG_BYTES ||
				stat.dev !== before.dev ||
				stat.ino !== before.ino
			)
				throw new Error(INVALID_CONFIG);
			const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await file.read(
					buffer,
					length,
					buffer.length - length,
					length,
				);
				if (!bytesRead) break;
				length += bytesRead;
			}
			if (length > MAX_CONFIG_BYTES) throw new Error(INVALID_CONFIG);
			return parseToolchainConfig(
				JSON.parse(buffer.subarray(0, length).toString("utf8")),
			);
		} finally {
			await file.close();
		}
	} catch {
		throw new Error(INVALID_CONFIG);
	}
}
