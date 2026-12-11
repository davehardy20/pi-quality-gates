import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	getLspClient,
	type LspServiceContext,
	stopAllLspClients,
} from "../src/shared/lsp-service.js";

it("does not make background lint inherit a pending legacy startup, and bounds shared waits", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-lsp-service-")));
	const previousHome = process.env.HOME;
	const abort = new AbortController();
	const ctx: LspServiceContext = {
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {} },
	};
	let legacy: ReturnType<typeof getLspClient> | undefined;
	try {
		process.env.HOME = root;
		mkdirSync(join(root, ".pi"));
		const pidFile = join(root, "server.pid");
		const script = join(root, "hang.cjs");
		writeFileSync(
			script,
			`require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.stdin.resume();setInterval(()=>{},1000);`,
		);
		writeFileSync(
			join(root, ".pi", "lsp-config.yaml"),
			JSON.stringify({
				servers: {
					typescript: {
						command: [process.execPath, script],
						extensions: [".ts"],
					},
				},
			}),
		);
		const file = join(root, "a.ts");
		writeFileSync(file, "const a=1;\n");
		legacy = getLspClient(file, ctx, { timeoutMs: 2000, signal: abort.signal });
		const deadline = Date.now() + 1500;
		while (!existsSync(pidFile) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 5));
		expect(existsSync(pidFile)).toBe(true);
		const before = Date.now();
		expect(
			await getLspClient(file, ctx, { allowInstall: false, timeoutMs: 30 }),
		).toBeNull();
		expect(Date.now() - before).toBeLessThan(100);
		expect(await getLspClient(file, ctx, { timeoutMs: 20 })).toBeNull();
		expect(Date.now() - before).toBeLessThan(150);
		abort.abort();
		expect(await legacy).toBeNull();
		await stopAllLspClients(ctx);
		expect(() =>
			process.kill(Number(readFileSync(pidFile, "utf8")), 0),
		).toThrow();
	} finally {
		abort.abort();
		await legacy;
		await stopAllLspClients(ctx);
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	}
});
