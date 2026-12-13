import {
	type BigIntStats,
	lstatSync,
	readlinkSync,
	realpathSync,
	statSync,
} from "node:fs";
import {
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from "node:path";
export function projectBoundary(start: string) {
	for (let current = resolve(start); ; current = dirname(current)) {
		try {
			lstatSync(join(current, ".git"));
			return current;
		} catch {
			/* ascend */
		}
		if (dirname(current) === current) return resolve(start);
	}
}

/** Global bin guards always apply; an optional workspace adds identity exclusion. */
export function deniedHostCandidate(candidate: string, workspace?: string) {
	const roots =
		workspace === undefined
			? []
			: [resolve(workspace), realpathSync(workspace)];
	const inside = (file: string, root: string) => {
		const rel = relative(root, file);
		return (
			rel === "" ||
			(rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
		);
	};
	const controlled = (file: string) =>
		roots.some((root) => inside(file, root)) ||
		file
			.toLowerCase()
			.split(sep)
			.some(
				(part, i, parts) => part === "node_modules" && parts[i + 1] === ".bin",
			);
	// Preserve raw parent components until their preceding symlinks are followed.
	const logical = isAbsolute(candidate) ? candidate : resolve(candidate);
	if (controlled(logical)) return true;
	let current = parse(logical).root;
	const separators = process.platform === "win32" ? /[\\/]/ : /\//;
	let remaining = logical.slice(current.length).split(separators);
	let components = 0;
	let symlinks = 0;
	try {
		const owner =
			workspace === undefined
				? undefined
				: statSync(workspace, { bigint: true });
		// Inode identities are opaque; Node can expose signed nonzero values.
		const validDirectory = (s: BigIntStats) =>
			s.isDirectory() &&
			typeof s.dev === "bigint" &&
			s.dev >= 0n &&
			typeof s.ino === "bigint" &&
			s.ino !== 0n;
		if (owner !== undefined && !validDirectory(owner)) return true;
		const ownerDirectory = (
			file: string,
			s = statSync(file, { bigint: true }),
		) =>
			!validDirectory(s) ||
			(owner !== undefined && s.dev === owner.dev && s.ino === owner.ino);
		if (ownerDirectory(current)) return true;
		while (remaining.length) {
			if (++components > 256) return true;
			const component = remaining.shift();
			if (!component || component === ".") continue;
			if (component === "..") {
				current = dirname(current);
				if (controlled(current) || ownerDirectory(current)) return true;
				continue;
			}
			const next = join(current, component);
			if (controlled(next)) return true;
			const stat = lstatSync(next, { bigint: true });
			if (stat.isSymbolicLink()) {
				if (++symlinks > 40) return true;
				const target = readlinkSync(next);
				const absolute = isAbsolute(target);
				if (absolute) {
					current = parse(target).root;
					if (ownerDirectory(current)) return true;
				}
				remaining = [
					...target.slice(absolute ? current.length : 0).split(separators),
					...remaining,
				];
			} else {
				if (stat.isDirectory()) {
					if (ownerDirectory(next, stat)) return true;
				} else if (remaining.length) return true;
				current = next;
			}
		}
	} catch {
		return true;
	}
	return false;
}
/** Version probes need OS bootstrap/locale values, not parent code loaders or secrets. */
export function hostProbeEnvironment(
	source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const allowed = new Set([
		"path",
		"systemroot",
		"windir",
		"tmp",
		"temp",
		"tmpdir",
		"lang",
		"lc_all",
		"lc_ctype",
		"tz",
	]);
	return Object.fromEntries(
		Object.entries(source).filter(
			([key, value]) =>
				typeof value === "string" && allowed.has(key.toLowerCase()),
		),
	);
}
