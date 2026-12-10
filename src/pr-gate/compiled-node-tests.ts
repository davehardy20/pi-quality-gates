import * as fs from "node:fs";
import * as path from "node:path";
import {
	type CompilerSelectionBudget,
	createCompilerSelectionBudget,
	matchesCompilerSelection,
} from "./compiler-selection.js";

const MAX_FILE = 64 * 1024;
const MAX_TOTAL = 256 * 1024;
const MAX_DEPTH = 8;
const record = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid static Node compiler metadata.");
	return value as Record<string, unknown>;
};
function inside(root: string, value: string): boolean {
	const relative = path.relative(root, value);
	return (
		relative === "" ||
		(!path.isAbsolute(relative) &&
			relative !== ".." &&
			!relative.startsWith(`..${path.sep}`))
	);
}
function existingParent(root: string, value: string): string {
	if (!inside(root, value))
		throw new Error("Node compiler path escapes the captured repository.");
	let parent = value;
	while (!fs.existsSync(parent)) {
		const next = path.dirname(parent);
		if (next === parent) throw new Error("Missing compiler path.");
		parent = next;
	}
	if (!inside(root, fs.realpathSync(parent)))
		throw new Error("Node compiler path follows an escaping link.");
	return value;
}

/** JSONC comments and trailing commas only; no code/config evaluation. */
function jsonc(text: string): unknown {
	let cleaned = "";
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			cleaned += char;
			if (char === "\\") {
				const next = text[++i];
				if (!next) throw new Error("Invalid JSONC escape.");
				cleaned += next;
			} else if (char === '"') quoted = false;
		} else if (char === '"') {
			quoted = true;
			cleaned += char;
		} else if (char === "/" && text[i + 1] === "/") {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
			cleaned += " ";
		} else if (char === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) throw new Error("Invalid JSONC comment.");
			i = end + 1;
			cleaned += " ";
		} else cleaned += char;
	}
	if (quoted) throw new Error("Invalid JSONC string.");
	let result = "";
	quoted = false;
	for (let i = 0; i < cleaned.length; i++) {
		const char = cleaned[i];
		if (quoted) {
			result += char;
			if (char === "\\") result += cleaned[++i];
			else if (char === '"') quoted = false;
		} else if (char === '"') {
			quoted = true;
			result += char;
		} else if (char === ",") {
			let next = i + 1;
			while (/\s/.test(cleaned[next] ?? "") && next < cleaned.length) next++;
			result += cleaned[next] === "}" || cleaned[next] === "]" ? " " : char;
		} else result += char;
	}
	try {
		return JSON.parse(result);
	} catch {
		throw new Error("Invalid bounded Node compiler JSONC metadata.");
	}
}
interface Declared {
	value: unknown;
	directory: string;
}
interface Config {
	options: Record<string, Declared>;
	files?: Declared;
	include?: Declared;
	exclude?: Declared;
}
function reader(root: string) {
	let total = 0;
	return (file: string): string => {
		const real = fs.realpathSync(file);
		if (!inside(root, real))
			throw new Error("Node compiler metadata escapes the repository.");
		const fd = fs.openSync(real, "r");
		try {
			const before = fs.fstatSync(fd);
			if (
				!before.isFile() ||
				before.size > MAX_FILE ||
				total + before.size > MAX_TOTAL
			)
				throw new Error("Node compiler metadata exceeds bounds.");
			const buffer = Buffer.alloc(before.size + 1);
			let bytes = 0;
			while (bytes < buffer.length) {
				const count = fs.readSync(
					fd,
					buffer,
					bytes,
					buffer.length - bytes,
					bytes,
				);
				if (!count) break;
				bytes += count;
			}
			const after = fs.fstatSync(fd);
			const current = fs.statSync(real);
			if (
				current.dev !== before.dev ||
				current.ino !== before.ino ||
				current.size !== before.size ||
				bytes !== before.size ||
				after.size !== before.size ||
				after.mtimeMs !== before.mtimeMs ||
				fs.realpathSync(file) !== real
			)
				throw new Error("Node compiler metadata changed while reading.");
			total += bytes;
			return buffer.subarray(0, bytes).toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	};
}
function configChain(
	root: string,
	entry: string,
	read: (file: string) => string,
	seen = new Set<string>(),
): Config {
	const real = fs.realpathSync(entry);
	// TypeScript resolves relative options at the logical config pathname.
	// Following a link here would silently use a different declaring directory.
	if (real !== path.resolve(entry))
		throw new Error("Symlinked Node compiler configurations are unsupported.");
	if (seen.size >= MAX_DEPTH || seen.has(real))
		throw new Error("Node compiler inheritance is cyclic or exceeds bounds.");
	seen.add(real);
	const directory = path.dirname(real);
	const value = record(jsonc(read(real)));
	if (value.references !== undefined)
		throw new Error(
			"Node compiler project references are unsupported for a bare prebuild.",
		);
	let config: Config = { options: {} };
	if (value.extends !== undefined) {
		const parent = value.extends;
		if (
			typeof parent !== "string" ||
			parent.length > 1024 ||
			!/^\.\.?\//.test(parent) ||
			parent.includes("\\") ||
			path.isAbsolute(parent) ||
			/[\p{Cc}]/u.test(parent)
		)
			throw new Error(
				"Node compiler extends must be a literal relative repository path.",
			);
		let parentPath = existingParent(root, path.resolve(directory, parent));
		if (!fs.existsSync(parentPath) && !parentPath.endsWith(".json"))
			parentPath += ".json";
		config = configChain(root, parentPath, read, seen);
	}
	if (value.compilerOptions !== undefined)
		for (const [key, option] of Object.entries(record(value.compilerOptions)))
			config.options[key] = { value: option, directory };
	for (const key of ["files", "include", "exclude"] as const)
		if (value[key] !== undefined)
			config[key] = { value: value[key], directory };
	return config;
}
function directoryOption(
	root: string,
	option: Declared | undefined,
	name: string,
): string {
	if (
		!option ||
		typeof option.value !== "string" ||
		!option.value ||
		option.value.length > 1024 ||
		path.isAbsolute(option.value) ||
		path.win32.isAbsolute(option.value) ||
		option.value.includes("\\") ||
		/[\p{Cc}*?{}]/u.test(option.value)
	)
		throw new Error(
			`Node compiler ${name} must be an explicit bounded relative path.`,
		);
	return existingParent(root, path.resolve(option.directory, option.value));
}
function selectedBy(
	root: string,
	source: string,
	declared: Declared | undefined,
	defaults?: string[],
	defaultDirectory = root,
	kind: "files" | "include" | "exclude" = "include",
	budget = createCompilerSelectionBudget(),
): boolean {
	const patterns = declared === undefined ? defaults : declared.value;
	if (!Array.isArray(patterns) || patterns.length > 64)
		throw new Error(
			"Node compiler file selection is unsupported or excessive.",
		);
	const directory = declared?.directory ?? defaultDirectory;
	return patterns
		.map((pattern) => {
			if (
				typeof pattern !== "string" ||
				!pattern ||
				pattern.length > 1024 ||
				path.isAbsolute(pattern) ||
				path.win32.isAbsolute(pattern) ||
				/[\\!\p{Cc}{}[\]]/u.test(pattern)
			)
				throw new Error("Node compiler selection pattern is unsupported.");
			const target = path.resolve(directory, pattern);
			if (!inside(root, target))
				throw new Error("Node compiler selection escapes the repository.");
			if (kind === "files") {
				if (/[*?]/.test(pattern))
					throw new Error("Node compiler files must be literal.");
				return path.resolve(source) === target;
			}
			return matchesCompilerSelection(pattern, directory, source, kind, budget);
		})
		.some(Boolean);
}

/** Recognize exactly a bare compiler followed by Node's test runner. Scripts
 * are signals only: no script arguments are ever executed. */
export function hasCompiledNodeTests(cwd: string): boolean {
	const root = fs.realpathSync(cwd);
	let pkg: Record<string, unknown>;
	try {
		pkg = record(JSON.parse(reader(root)(path.join(root, "package.json"))));
	} catch {
		throw new Error("Invalid bounded Node test manifest.");
	}
	const script = record(pkg.scripts ?? {}).test;
	if (typeof script !== "string") return false;
	if (!/^\s*tsc(?:\s|$)/.test(script)) {
		if (/&&.*\bnode\s+--test/.test(script))
			throw new Error(
				"Node test prebuild script is not a supported literal bare tsc shape.",
			);
		return false;
	}
	if (
		script.length > 16384 ||
		!/^\s*tsc\s*&&\s*node\s+--test(?:\s|$)/.test(script) ||
		/[\r\n;$`<>|]/.test(script) ||
		(script.match(/&&/g)?.length ?? 0) !== 1 ||
		/--(?:import|loader|experimental-loader)\b/.test(script)
	)
		throw new Error(
			"Compiled Node tests require literal tsc && node --test with no compiler flags, loaders or additional commands.",
		);
	// Remaining text is bounded filename/glob signal, never runtime argv.
	const rest = script.replace(/^\s*tsc\s*&&\s*node\s+--test/, "").trim();
	if (
		rest &&
		!/^(?:[A-Za-z0-9_./*? -]+|'[A-Za-z0-9_./*? -]+'|"[A-Za-z0-9_./*? -]+")$/.test(
			rest,
		)
	)
		throw new Error(
			"Compiled Node test selectors are not a supported literal signal.",
		);
	if (/(?:^|\s)['"]?--?/.test(rest))
		throw new Error(
			"Compiled Node script flags are unsupported; selectors must be literal paths.",
		);
	return true;
}

export function mapCompiledNodeTest(
	repository: string,
	cwd: string,
	file: string,
	selectionBudget: CompilerSelectionBudget = createCompilerSelectionBudget(),
): string {
	const root = fs.realpathSync(repository);
	const packageRoot = fs.realpathSync(cwd);
	if (!inside(root, packageRoot))
		throw new Error("Node compiler package escapes repository.");
	const config = configChain(
		root,
		path.join(packageRoot, "tsconfig.json"),
		reader(root),
	);
	const options = config.options;
	if (
		options.noEmit?.value === true ||
		options.emitDeclarationOnly?.value === true ||
		options.outFile !== undefined
	)
		throw new Error("Node compiler must emit individual runtime test files.");
	if (
		(options.incremental?.value === true ||
			options.composite?.value === true) &&
		!options.tsBuildInfoFile
	)
		throw new Error(
			"Incremental Node prebuild needs an explicit contained tsBuildInfoFile.",
		);
	for (const option of ["declarationDir", "tsBuildInfoFile"])
		if (options[option])
			existingParent(
				packageRoot,
				directoryOption(root, options[option], option),
			);
	const rootDir = directoryOption(root, options.rootDir, "rootDir");
	const outDir = directoryOption(root, options.outDir, "outDir");
	existingParent(packageRoot, outDir);
	const defaultExcludes: Declared = {
		directory: packageRoot,
		value: [
			outDir,
			...(options.declarationDir
				? [directoryOption(root, options.declarationDir, "declarationDir")]
				: []),
		].map(
			(directory) =>
				path.relative(packageRoot, directory).split(path.sep).join("/") || ".",
		),
	};
	const logicalSource = path.resolve(packageRoot, file);
	const source = fs.realpathSync(logicalSource);
	if (source !== logicalSource)
		throw new Error("Symlinked Node test sources have no proven emit mapping.");
	if (!inside(packageRoot, source))
		throw new Error("Node test escapes its selected package.");
	if (inside(outDir, source))
		throw new Error("Node test is outside the proven compiler source scope.");
	const selectionFor = (file: string) => {
		const explicit = config.files
			? selectedBy(
					root,
					file,
					config.files,
					undefined,
					packageRoot,
					"files",
					selectionBudget,
				)
			: false;
		const included = selectedBy(
			root,
			file,
			config.include,
			config.files ? [] : ["**/*"],
			packageRoot,
			"include",
			selectionBudget,
		);
		const excluded = selectedBy(
			root,
			file,
			config.exclude ?? defaultExcludes,
			[],
			packageRoot,
			"exclude",
			selectionBudget,
		);
		return { explicit, selected: explicit || (included && !excluded) };
	};
	const selection = selectionFor(source);
	const extension = path.extname(source);
	// Match TypeScript's per-basename extension groups. Explicit files remain
	// compiler inputs; a .d.ts sibling intentionally does not suppress .js.
	const higher: Record<string, string[]> = {
		".tsx": [".ts"],
		".js": [".ts", ".tsx"],
		".mjs": [".mts", ".d.mts"],
		".cjs": [".cts", ".d.cts"],
	};
	const shadowed =
		!selection.explicit &&
		(higher[extension] ?? []).some((ext) => {
			const sibling = source.slice(0, -extension.length) + ext;
			if (!fs.existsSync(sibling) || !fs.statSync(sibling).isFile())
				return false;
			if (fs.realpathSync(sibling) !== sibling)
				throw new Error("Symlinked competing compiler inputs are unsupported.");
			return selectionFor(sibling).selected;
		});
	const compilerInput = selection.selected && !shadowed;
	const allowJs =
		options.allowJs?.value === undefined
			? options.checkJs?.value === true
			: options.allowJs.value === true;
	// Roots are not the full program: imports can pull excluded/shadowed JS
	// into emit. Without allowJs it stays direct; outside explicit rootDir a
	// successful tsc cannot emit it. Other non-root JS has no proven route.
	if (/\.(?:js|mjs|cjs)$/.test(source) && (!allowJs || !compilerInput)) {
		if (allowJs && inside(rootDir, source))
			throw new Error(
				"JavaScript test emit is ambiguous: it is not a proven compiler root and may be import-reachable. Use explicit compiler test roots or a supported direct-source layout.",
			);
		return path.relative(packageRoot, source).split(path.sep).join("/");
	}
	if (!inside(rootDir, source) || source === rootDir)
		throw new Error("Node test is outside the proven compiler source scope.");
	if (!compilerInput)
		throw new Error("Node test is excluded from the compiler emit scope.");
	if (/\.d\.(?:ts|mts|cts)$/.test(source))
		throw new Error("Declaration files do not emit runtime tests.");
	let outputExtension: string;
	if (extension === ".mts") outputExtension = ".mjs";
	else if (extension === ".cts") outputExtension = ".cjs";
	else if (extension === ".ts") outputExtension = ".js";
	else if (
		extension === ".tsx" &&
		["react", "react-jsx", "react-jsxdev"].includes(
			options.jsx?.value as string,
		)
	)
		outputExtension = ".js";
	else if ([".js", ".mjs", ".cjs"].includes(extension) && allowJs)
		outputExtension = extension;
	else
		throw new Error(
			"Node test extension has no proven JavaScript emit mapping.",
		);
	const target = existingParent(
		root,
		path.join(
			outDir,
			path.relative(rootDir, source).slice(0, -extension.length) +
				outputExtension,
		),
	);
	existingParent(packageRoot, target);
	return path.relative(packageRoot, target).split(path.sep).join("/");
}
