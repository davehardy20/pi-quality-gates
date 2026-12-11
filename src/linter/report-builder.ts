import { constants, promises as fs } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	isWithinDirectory,
	normalizeAndSortPaths,
} from "../shared/path-utils.js";

const CODE_CONTEXT_LINES = 2;
const MAX_EXCERPT_RANGES = 12;

export interface IssueLocation {
	filePath: string;
	lineNumber: number;
}

/** Keep a file's diagnostic blocks (including continuations and excerpts). */
export function retainFileReport(
	report: string,
	filePath: string,
	directory: string,
): string {
	const lines: string[] = [];
	let keep = true;
	let inFence = false;
	for (const line of report.split(/\r?\n/)) {
		if (!inFence && /^---\s+.+\s+---$/.test(line)) {
			keep = true;
		} else if (!inFence) {
			// Diagnostic locations and the code-excerpt range headers both
			// start a block whose following lines belong to the same file.
			const location = line.match(/^(.+?):\d+(?::\d+|[-]\d+)?(?:\s|:|$)/);
			if (location) keep = resolve(directory, location[1]) === filePath;
		}
		if (/^```/.test(line)) inFence = !inFence;
		if (keep) lines.push(line);
	}
	return lines.join("\n").trim();
}

export function extractIssueLocations(
	report: string,
	directory: string,
): IssueLocation[] {
	const locations = new Map<string, Set<number>>();
	const linePattern = /^(.+?):(\d+)(?::\d+)?\b/;

	for (const line of report.split(/\r?\n/)) {
		const match = line.match(linePattern);
		if (!match) continue;

		const rawPath = match[1]?.trim();
		const lineNumber = Number.parseInt(match[2] ?? "", 10);
		if (!rawPath || !Number.isFinite(lineNumber) || lineNumber < 1) continue;
		if (rawPath.startsWith("http://") || rawPath.startsWith("https://"))
			continue;

		const filePath = normalizeAndSortPaths([
			isAbsolute(rawPath) ? rawPath : resolve(directory, rawPath),
		])[0];
		const existing = locations.get(filePath) ?? new Set<number>();
		existing.add(lineNumber);
		locations.set(filePath, existing);
	}

	return Array.from(locations.entries())
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([filePath, lineNumbers]) =>
			Array.from(lineNumbers)
				.sort((a, b) => a - b)
				.map((lineNumber) => ({ filePath, lineNumber })),
		);
}

export function extractAffectedFiles(
	output: string,
	directory: string,
): string[] {
	const locations = extractIssueLocations(output, directory);
	return normalizeAndSortPaths(locations.map((loc) => loc.filePath));
}

export async function buildCodeExcerptSection(
	report: string,
	directory: string,
	scope?: import("./types.js").ValidationScope,
): Promise<string> {
	if (!scope || !report.trim()) return "";

	const issueLocations = extractIssueLocations(report, directory).slice(
		0,
		MAX_EXCERPT_RANGES,
	);
	if (issueLocations.length === 0) return "";

	const byFile = new Map<string, number[]>();
	for (const issue of issueLocations) {
		const lines = byFile.get(issue.filePath) ?? [];
		lines.push(issue.lineNumber);
		byFile.set(issue.filePath, lines);
	}

	const sections: string[] = [];
	const physicalDirectory = await fs.realpath(directory).catch(() => "");
	let readBytes = 0;
	const maxFileBytes = 256 * 1024;
	const maxTotalBytes = 1024 * 1024;
	const roots = await Promise.all(
		scope.projectRoots.map((root) =>
			fs
				.realpath(root)
				.then((actual) => (actual === root ? root : ""))
				.catch(() => ""),
		),
	);

	for (const [filePath, rawLineNumbers] of byFile.entries()) {
		try {
			// Lexical permission is checked before opening; physical identity is checked
			// on the opened descriptor before reading any source bytes.
			if (
				!scope.files.includes(filePath) &&
				!scope.projectRoots.some((root) => isWithinDirectory(filePath, root))
			)
				continue;
			const physical = await fs.realpath(filePath);
			const explicitFile =
				scope.files.includes(filePath) &&
				physicalDirectory &&
				isWithinDirectory(filePath, directory) &&
				physical === resolve(physicalDirectory, relative(directory, filePath));
			const projectFile = roots.some(
				(root) => root && isWithinDirectory(physical, root),
			);
			if (!explicitFile && !projectFile) continue;
			if ((await fs.lstat(filePath)).isSymbolicLink()) continue;
			const handle = await fs.open(
				filePath,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			let fileContent: string;
			try {
				const before = await handle.stat();
				const actual = await fs.stat(physical);
				if (
					!before.isFile() ||
					before.dev !== actual.dev ||
					before.ino !== actual.ino ||
					before.size > maxFileBytes ||
					readBytes + before.size > maxTotalBytes
				)
					continue;
				const buffer = Buffer.alloc(
					Math.min(maxFileBytes + 1, before.size + 1),
				);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				readBytes += bytesRead;
				const after = await handle.stat();
				if (
					bytesRead > maxFileBytes ||
					before.size !== after.size ||
					before.mtimeMs !== after.mtimeMs ||
					before.ctimeMs !== after.ctimeMs ||
					(await fs.realpath(filePath)) !== physical
				)
					continue;
				fileContent = buffer.subarray(0, bytesRead).toString("utf8");
			} finally {
				await handle.close();
			}
			const fileLines = fileContent.split(/\r?\n/);
			const lineNumbers = Array.from(new Set(rawLineNumbers)).sort(
				(a, b) => a - b,
			);
			const highlightedLines = new Set(lineNumbers);
			const ranges: Array<{ start: number; end: number }> = [];

			for (const lineNumber of lineNumbers) {
				const start = Math.max(1, lineNumber - CODE_CONTEXT_LINES);
				const end = Math.min(fileLines.length, lineNumber + CODE_CONTEXT_LINES);
				const previous = ranges.at(-1);
				if (previous && start <= previous.end + 1) {
					previous.end = Math.max(previous.end, end);
				} else {
					ranges.push({ start, end });
				}
			}

			sections.push(
				...ranges.map((range) =>
					formatExcerptBlock(
						filePath,
						fileLines,
						range.start,
						range.end,
						highlightedLines,
					),
				),
			);
		} catch {
			// ignore unreadable files
		}
	}

	if (sections.length === 0) return "";
	return `--- Code excerpts ---\n${sections.join("\n\n")}`;
}

function formatExcerptBlock(
	filePath: string,
	lines: string[],
	startLine: number,
	endLine: number,
	highlightedLines: Set<number>,
): string {
	const content = lines
		.slice(startLine - 1, endLine)
		.map((line, index) => {
			const lineNumber = startLine + index;
			const marker = highlightedLines.has(lineNumber) ? ">" : " ";
			return `${marker} ${String(lineNumber).padStart(4, " ")} | ${line.slice(0, 400)}`;
		})
		.join("\n");

	return `${filePath}:${startLine}-${endLine}\n\`\`\`text\n${content}\n\`\`\``;
}

export const __test__ = {
	extractIssueLocations,
	extractAffectedFiles,
	buildCodeExcerptSection,
};
