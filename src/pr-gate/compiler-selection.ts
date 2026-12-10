import { isAbsolute, sep } from "node:path";

export interface CompilerSelectionBudget {
	remaining: number;
}
/** One aggregate budget for a complete plan, including sibling checks. */
export const createCompilerSelectionBudget = (): CompilerSelectionBudget => ({
	remaining: 1_000_000,
});
const dependencyDirs = new Set([
	"node_modules",
	"bower_components",
	"jspm_packages",
]);
function take(budget: CompilerSelectionBudget): void {
	if (!Number.isSafeInteger(budget.remaining) || --budget.remaining < 0)
		throw new Error("Node compiler selection exceeds its static work budget.");
}
interface Component {
	value: string;
	literal: boolean;
}

/** TypeScript's literal, star and question-mark component rules, using bounded dynamic programming
 * instead of backtracking regexes. The special .min.js rule applies only to a
 * wildcard consuming the dot of that suffix at the end of the full filename. */
function componentMatches(
	pattern: Component,
	value: string,
	include: boolean,
	final: boolean,
	budget: CompilerSelectionBudget,
): boolean {
	if (pattern.literal) return pattern.value === value;
	if (include && /[*?]/.test(pattern.value) && dependencyDirs.has(value))
		return false;
	let row = new Uint8Array(value.length + 1);
	row[0] = 1;
	for (let p = 0; p < pattern.value.length; p++) {
		const next = new Uint8Array(value.length + 1),
			char = pattern.value[p];
		for (let s = 0; s <= value.length; s++) {
			take(budget);
			const leadingDot = include && p === 0 && s === 1 && value[0] === ".";
			if (char === "*") {
				const minified =
					include && final && s > 0 && value.slice(s - 1) === ".min.js";
				next[s] =
					row[s] || (s > 0 && !leadingDot && !minified ? next[s - 1] : 0);
			} else if (
				s > 0 &&
				row[s - 1] &&
				(char === "?" ? !leadingDot : char === value[s - 1])
			)
				next[s] = 1;
		}
		row = next;
	}
	return row[value.length] === 1;
}

/** Bounded static subset of TypeScript 5.9's file/exclude wildcard semantics
 * (getSubPatternFromSpec): directory shorthand, hidden/dependency directory
 * rules, minified JS and recursive excluded prefixes. No filesystem walk,
 * config evaluation, compiler import or executable code runs here. */
export function matchesCompilerSelection(
	pattern: string,
	directory: string,
	source: string,
	kind: "include" | "exclude",
	budget: CompilerSelectionBudget,
): boolean {
	if (!isAbsolute(directory) || !isAbsolute(source))
		throw new Error("Compiler selection requires canonical absolute paths.");
	const components: Component[] = directory
		.split(sep)
		.map((value) => ({ value, literal: true }));
	let recursive = false;
	for (const value of pattern.split("/")) {
		if (!value || value === ".") continue;
		if (value === "..") {
			if (recursive)
				throw new Error(
					"Parent selection after a recursive wildcard is unsupported.",
				);
			components.pop();
		} else {
			components.push({ value, literal: false });
			if (value === "**") recursive = true;
		}
	}
	const last = components.at(-1)?.value ?? "";
	if (kind === "include" && last === "**")
		throw new Error(
			"Node compiler include cannot end in a recursive wildcard.",
		);
	if (!/[.*?]/.test(last))
		components.push(
			{ value: "**", literal: false },
			{ value: "*", literal: false },
		);
	const parts = source.split(sep);
	let row = new Uint8Array(parts.length + 1);
	row[0] = 1;
	for (const component of components) {
		const next = new Uint8Array(parts.length + 1);
		for (let s = 0; s <= parts.length; s++) {
			take(budget);
			if (!component.literal && component.value === "**") {
				const allowed =
					s > 0 &&
					(kind === "exclude" ||
						(!parts[s - 1].startsWith(".") &&
							!dependencyDirs.has(parts[s - 1])));
				next[s] = row[s] || (allowed ? next[s - 1] : 0);
			} else if (
				s > 0 &&
				row[s - 1] &&
				componentMatches(
					component,
					parts[s - 1],
					kind === "include",
					s === parts.length,
					budget,
				)
			)
				next[s] = 1;
		}
		row = next;
	}
	return kind === "exclude" ? row.some(Boolean) : row[parts.length] === 1;
}
