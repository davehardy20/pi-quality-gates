import * as fs from "node:fs";
import * as path from "node:path";
import { Minimatch } from "minimatch";

/** Bounded JSON metadata only, never imports project code or executes scripts. */
export function readTestManifest(
	cwd: string,
	repository?: string,
): Record<string, unknown> | undefined {
	const file = path.join(cwd, "package.json");
	let real: string;
	try {
		real = fs.realpathSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (repository) {
		const relative = path.relative(fs.realpathSync(repository), real);
		if (
			path.isAbsolute(relative) ||
			relative === ".." ||
			relative.startsWith(`..${path.sep}`)
		)
			throw Error("Test manifest escapes the repository.");
	}
	const fd = fs.openSync(
		real,
		fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
	try {
		const before = fs.fstatSync(fd);
		if (!before.isFile() || before.size > 65536)
			throw Error("Test manifest exceeds its bounded scope.");
		const bytes = Buffer.alloc(65537);
		let size = 0;
		while (size < bytes.length) {
			const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
			if (!count) break;
			size += count;
		}
		const after = fs.fstatSync(fd),
			current = fs.statSync(real);
		if (
			size !== before.size ||
			size > 65536 ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			current.dev !== before.dev ||
			current.ino !== before.ino ||
			fs.realpathSync(file) !== real
		)
			throw Error("Test manifest changed while reading.");
		const value: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw Error("Invalid test manifest.");
		return value as Record<string, unknown>;
	} catch {
		// JSON errors can embed project contents; only fixed diagnostics leave planning.
		throw Error("Invalid bounded test manifest or concurrent change.");
	} finally {
		fs.closeSync(fd);
	}
}

export interface NodeTestOwnership {
	script?: string;
	blockedReason?: string;
}
interface Declaration {
	script: string;
	runtime?: string;
	selectors: Minimatch[];
}

/** Only positive, literal package-relative selectors establish Node ownership. */
export function createNodeTestOwnership(
	cwd: string,
	repository: string,
): (file: string) => NodeTestOwnership | undefined {
	const manifest = readTestManifest(cwd, repository);
	const scripts = manifest?.scripts;
	if (scripts === undefined) return () => undefined;
	if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
		throw Error("Invalid test script metadata.");
	const entries = Object.values(scripts);
	if (entries.length > 128)
		throw Error("Test script metadata exceeds its declaration bound.");
	const declarations: Declaration[] = [];
	let blockedReason: string | undefined;
	let patterns = 0;
	for (const script of entries) {
		if (typeof script !== "string") continue;
		let tokens: string[];
		try {
			tokens = literalNodeScriptTokens(script);
		} catch (error) {
			if (
				error instanceof LiteralNodeScriptError &&
				isDirectNodeTestInvocation(error.tokens)
			)
				blockedReason =
					"Unsupported literal Node test declaration; required ownership is unresolved.";
			continue;
		}
		if (!/^node(?:\.exe)?$/.test(path.basename(tokens[0] ?? ""))) continue;
		let testing = false;
		let concurrencySeen = false;
		const imports: string[] = [];
		let selectors: string[] = [];
		let invalid = false;
		for (let index = 1; index < tokens.length; index++) {
			const token = tokens[index];
			if (token === "--test") {
				if (testing) invalid = true;
				testing = true;
				continue;
			}
			if (token.startsWith("--test-concurrency=")) {
				const value = token.slice("--test-concurrency=".length);
				// Ownership metadata only; safe runners control execution concurrency.
				if (
					concurrencySeen ||
					!/^[1-9][0-9]*$/.test(value) ||
					!Number.isSafeInteger(Number(value))
				)
					invalid = true;
				concurrencySeen = true;
				continue;
			}
			if (token === "--import" || token.startsWith("--import=")) {
				const value = token === "--import" ? tokens[++index] : token.slice(9);
				if (!value || value.startsWith("-") || /[\0\r\n*?[\]{}]/.test(value))
					invalid = true;
				else imports.push(value);
				continue;
			}
			if (token === "--") {
				selectors = tokens.slice(index + 1);
				break;
			}
			if (token.startsWith("-")) {
				invalid = true;
				continue;
			}
			// An entry before --test is a program's argv, not Node test-runner metadata.
			if (!testing) break;
			selectors = tokens.slice(index);
			break;
		}
		if (!testing) continue;
		if (imports.length > 1 || !selectors.length) invalid = true;
		const matchers: Minimatch[] = [];
		for (let selector of selectors) {
			if (selector.startsWith("./")) selector = selector.slice(2);
			if (
				++patterns > 256 ||
				!selector ||
				selector.length > 512 ||
				path.posix.normalize(selector) !== selector ||
				path.isAbsolute(selector) ||
				/^[A-Za-z]:/.test(selector) ||
				/[\\{}()!$`<>&|;\p{Cc}]/u.test(selector) ||
				selector
					.split("/")
					.some((p) => !p || p === "." || p === ".." || p.startsWith("-"))
			) {
				invalid = true;
				continue;
			}
			if (!/[*?[]/.test(selector)) {
				try {
					if (fs.statSync(path.join(cwd, selector)).isDirectory()) {
						invalid = true;
						continue;
					}
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			matchers.push(
				new Minimatch(selector, {
					dot: true,
					nobrace: true,
					noext: true,
					nonegate: true,
					nocomment: true,
				}),
			);
		}
		if (invalid) {
			blockedReason =
				"Unsupported or unscoped Node test declaration; required ownership is unresolved.";
			continue;
		}
		declarations.push({ script, runtime: imports[0], selectors: matchers });
	}
	return (file) => {
		if (blockedReason) return { blockedReason };
		const matches = declarations.filter((d) =>
			d.selectors.some((s) => s.match(file)),
		);
		if (!matches.length) return undefined;
		if (matches.some((d) => d.runtime !== matches[0].runtime))
			return {
				blockedReason:
					"Conflicting Node test runtimes claim this required entry.",
			};
		return { script: matches[0].script };
	};
}

class LiteralNodeScriptError extends Error {
	constructor(
		message: string,
		readonly tokens: string[],
	) {
		super(message);
	}
}

/** Inspect only the literal prefix before unsupported grammar, never program argv. */
function isDirectNodeTestInvocation(tokens: string[]): boolean {
	if (!/^node(?:\.exe)?$/.test(path.basename(tokens[0] ?? ""))) return false;
	for (let index = 1; index < tokens.length; index++) {
		const token = tokens[index];
		if (token === "--test") return true;
		if (token === "--import") {
			index++;
			continue;
		}
		if (token === "--" || !token.startsWith("-")) return false;
	}
	return false;
}

/** Bounded literal argv parsing only: never evaluates shell/config text. */
export function literalNodeScriptTokens(script: string): string[] {
	if (script.length > 16_384) {
		let prefix: string[] = [];
		try {
			prefix = literalNodeScriptTokens(script.slice(0, 16_384));
		} catch (error) {
			if (error instanceof LiteralNodeScriptError) prefix = error.tokens;
		}
		throw new LiteralNodeScriptError(
			"Node runtime script exceeds its bounded scope.",
			prefix,
		);
	}
	const tokens: string[] = [];
	let token = "";
	let started = false;
	let quote = "";
	const reject = (message: string): never => {
		throw new LiteralNodeScriptError(
			message,
			started && !quote ? [...tokens, token] : [...tokens],
		);
	};
	for (let i = 0; i < script.length; i++) {
		const char = script[i];
		if (quote === "'") {
			if (char === "'") quote = "";
			else token += char;
			continue;
		}
		if (char === "\\") {
			const next = script[++i];
			if (!next || next === "\n" || next === "\r")
				reject("Unsupported Node runtime script escape.");
			// Double quotes only consume shell-defined escapes; other backslashes
			// remain literal. Outside quotes, escape the next literal character.
			if (quote && !['"', "\\", "$", "`"].includes(next)) token += "\\";
			token += next;
			started = true;
			continue;
		}
		if (
			char === "$" ||
			char === "`" ||
			(!quote && /[;&|<>()#~\r\n]/.test(char))
		)
			reject("Unsupported shell grammar in Node runtime script.");
		if (quote) {
			if (char === quote) quote = "";
			else token += char;
		} else if (char === "'" || char === '"') {
			quote = char;
			started = true;
		} else if (/\s/.test(char)) {
			if (started) tokens.push(token);
			token = "";
			started = false;
		} else {
			token += char;
			started = true;
		}
	}
	if (quote) reject("Unterminated quote in Node runtime script.");
	if (started) tokens.push(token);
	return tokens;
}
