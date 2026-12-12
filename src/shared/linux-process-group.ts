import { constants, promises as fs } from "node:fs";
import { join } from "node:path";

/** /proc/pid/stat fields3(state),5(pgrp); comm can contain spaces/parentheses. */
export function parseLinuxProcessStat(
	text: string,
	pid: number,
): { state: string; group: number } | null {
	const start = text.indexOf(" (");
	const end = text.lastIndexOf(") ");
	if (start < 1 || end <= start || text.slice(0, start) !== String(pid))
		return null;
	const fields = text
		.slice(end + 2)
		.trim()
		.split(/\s+/);
	if (!/^[A-Za-z]$/.test(fields[0] ?? "") || !/^\d+$/.test(fields[2] ?? ""))
		return null;
	const group = Number(fields[2]);
	return Number.isSafeInteger(group) ? { state: fields[0], group } : null;
}

/** Unknown/over-budget observations keep ownership. Only a complete zombie-only
 * scan proves no executable member remains after direct-child close. */
export async function observeLinuxProcessGroup(
	group: number,
	procRoot = "/proc",
): Promise<"live" | "zombie-only" | "unknown"> {
	const deadline = Date.now() + 500;
	let entries = 0;
	let found = false;
	try {
		const directory = await fs.opendir(procRoot);
		for await (const entry of directory) {
			if (Date.now() > deadline || ++entries > 16384) return "unknown";
			if (!/^\d+$/.test(entry.name)) continue;
			const pid = Number(entry.name);
			if (!Number.isSafeInteger(pid)) return "unknown";
			let handle: Awaited<ReturnType<typeof fs.open>>;
			try {
				handle = await fs.open(
					join(procRoot, entry.name, "stat"),
					constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
				);
			} catch (error) {
				if (
					(error as NodeJS.ErrnoException).code === "ENOENT" ||
					(error as NodeJS.ErrnoException).code === "ESRCH"
				)
					continue;
				return "unknown";
			}
			let text: string;
			try {
				const stat = await handle.stat();
				if (!stat.isFile()) return "unknown";
				const bytes = Buffer.alloc(4097);
				const result = await handle.read(bytes, 0, bytes.length, 0);
				if (result.bytesRead > 4096) return "unknown";
				text = bytes.subarray(0, result.bytesRead).toString("utf8");
			} finally {
				await handle.close();
			}
			const record = parseLinuxProcessStat(text, pid);
			if (!record) return "unknown";
			if (record.group !== group) continue;
			found = true;
			if (!["Z", "X", "x"].includes(record.state)) return "live";
		}
		return found ? "zombie-only" : "unknown";
	} catch {
		return "unknown";
	}
}
