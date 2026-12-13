import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runQueuedLspChecks } from "../src/linter/adapters/lsp.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";
import { LSPClient } from "../src/shared/lsp-client.js";
import type { LspServiceContext } from "../src/shared/lsp-service.js";

const roots: string[] = [];
const clients: LSPClient[] = [];
afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.stop()));
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const ctx: LspServiceContext = {
	hasUI: false,
	ui: { notify: () => {}, setStatus: () => {} },
};
function fixture(mode: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-lsp-evidence-")));
	roots.push(root);
	const log = join(root, "events.jsonl");
	const script = join(root, "server.cjs");
	writeFileSync(
		script,
		`
const fs=require('node:fs');const mode=${JSON.stringify(mode)};const log=${JSON.stringify(log)};
fs.appendFileSync(log,JSON.stringify({pid:process.pid})+'\\n');
if(mode==='noisy-start')process.stderr.write('S'.repeat(1024*1024)+'QG_STDERR_TAIL');
if(mode==='hang-start'||mode==='hang-stop') process.on('SIGTERM',()=>{});
function send(value){const json=JSON.stringify(value);process.stdout.write('Content-Length: '+Buffer.byteLength(json)+'\\r\\n\\r\\n'+json);}
let opened=0;
function receive(value){
 fs.appendFileSync(log,JSON.stringify(value)+'\\n');
 if(value.method==='initialize'){if(mode!=='hang-start'&&mode!=='noisy-start')send({jsonrpc:'2.0',id:value.id,result:{capabilities:{textDocumentSync:1}}});}
 if(value.method==='shutdown'){if(mode!=='hang-stop')send({jsonrpc:'2.0',id:value.id,result:null});}
 if(value.method==='exit')process.exit(0);
 if(value.method==='textDocument/didOpen'||value.method==='textDocument/didChange'){
  opened++;const doc=value.params.textDocument;
  if(mode==='crash')process.exit(2);
  if(mode==='none'||mode==='hang-stop')return;
  if(mode==='partial'&&doc.uri.endsWith('/b.ts'))return;
  const diagnostics=mode==='finding'||mode==='partial'||mode==='versionless-finding'?[{message:'current problem',severity:1,range:{start:{line:0,character:0},end:{line:0,character:1}}}]:mode==='malformed'?[{}]:[];
  const publication={jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri:doc.uri,version:doc.version,diagnostics}};
  if(mode==='stale')publication.params.version--;
  if(mode==='versionless'||mode==='versionless-finding')delete publication.params.version;
  if(mode==='invalid-version')publication.params.version='1';
  if(mode==='delayed-old'){if(opened===1)setTimeout(()=>send(publication),60);return;}
  send(publication);
  if(mode==='out-of-order')setTimeout(()=>send({...publication,params:{...publication.params,version:doc.version-1}}),5);
 }
}
let buffer=Buffer.alloc(0);process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);for(;;){let header=buffer.indexOf('\\r\\n\\r\\n');if(header<0)return;const length=Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0,header).toString())[1]);if(buffer.length<header+4+length)return;const payload=buffer.subarray(header+4,header+4+length);buffer=buffer.subarray(header+4+length);receive(JSON.parse(payload));}});
`,
	);
	const file = join(root, "a.ts");
	writeFileSync(file, "const a = 1;\n");
	const client = new LSPClient(root, [process.execPath, script], 200);
	clients.push(client);
	return {
		root,
		file,
		client,
		log,
		events: () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
	};
}
async function check(
	mode: string,
	extra: { maxFilesPerWorkspace?: number } = {},
) {
	const f = fixture(mode);
	await f.client.start();
	const outcome = await runQueuedLspChecks(
		{
			filePaths: [f.file],
			cwd: f.root,
			ctx,
			config: { enabled: true, timeoutMs: 120, settleMs: 10, ...extra },
		},
		{
			getLspClient: async (_file, _ctx, options) => {
				expect(options?.allowInstall).toBe(false);
				expect(options?.timeoutMs).toBe(120);
				return f.client;
			},
		},
	);
	return { ...f, outcome };
}
describe("current versioned LSP evidence over real JSON-RPC", () => {
	it.each([
		"none",
		"stale",
		"versionless",
		"versionless-finding",
		"invalid-version",
		"malformed",
	])("reports %s publication as unverified", async (mode) => {
		const { outcome, file } = await check(mode);
		expect(outcome.kind).toBe("tool-error");
		expect(outcome.cleanFiles).toEqual([]);
		expect(outcome.toolErrorFiles).toEqual([file]);
		expect(outcome.checkedFiles).toEqual([]);
	});
	it("retains versionless findings for display without claiming current evidence", async () => {
		const f = fixture("versionless-finding");
		await f.client.start();
		const versions = await f.client.syncFiles([f.file]);
		const current = await f.client.waitForCurrentDiagnostics(versions, {
			timeoutMs: 100,
			settleMs: 0,
		});
		expect(current.size).toBe(0);
		expect(f.client.getCachedDiagnostics(f.file)).toEqual([
			expect.objectContaining({ message: "current problem", severity: 1 }),
		]);
	});
	it.each(["empty", "out-of-order"])(
		"accepts current empty publication with %s ordering",
		async (mode) => {
			const { outcome, file, events } = await check(mode);
			expect(outcome.kind).toBe("clean");
			expect(outcome.cleanFiles).toEqual([file]);
			expect(outcome.checkedFiles).toEqual([file]);
			expect(
				events().find((event) => event.method === "initialize").params
					.capabilities.textDocument.publishDiagnostics.versionSupport,
			).toBe(true);
		},
	);
	it("reports fresh findings", async () => {
		const { outcome, file } = await check("finding");
		expect(outcome.kind).toBe("findings");
		expect(outcome.affectedFiles).toEqual([file]);
		expect(outcome.report).toContain("current problem");
	});
	it("retains fresh partial findings when another document never publishes", async () => {
		const f = fixture("partial");
		const second = join(f.root, "b.ts");
		writeFileSync(second, "const b=1;\n");
		await f.client.start();
		const outcome = await runQueuedLspChecks(
			{
				filePaths: [f.file, second],
				cwd: f.root,
				ctx,
				config: { enabled: true, timeoutMs: 120, settleMs: 5 },
			},
			{ getLspClient: async () => f.client },
		);
		expect(outcome.kind).toBe("findings");
		expect(outcome.affectedFiles).toEqual([f.file]);
		expect(outcome.toolErrorFiles).toEqual([second]);
		expect(outcome.cleanFiles).toEqual([]);
	});
	it.each(["missing", "oversized"])(
		"settles a partially synchronized client after a %s input fails",
		async (mode) => {
			const f = fixture("empty");
			const second = join(f.root, "b.ts");
			if (mode === "oversized")
				writeFileSync(second, Buffer.alloc(4 * 1024 * 1024 + 1));
			await f.client.start();
			const outcome = await runQueuedLspChecks(
				{
					filePaths: [f.file, second],
					cwd: f.root,
					ctx,
					config: { enabled: true, timeoutMs: 1000, settleMs: 0 },
				},
				{ getLspClient: async () => f.client },
			);
			expect(outcome.kind).toBe("tool-error");
			expect(outcome.checkedFiles).toEqual([]);
			expect(outcome.toolErrorFiles).toEqual([f.file, second]);
			expect(
				f.events().some((event) => event.method === "textDocument/didOpen"),
			).toBe(true);
			expect(f.client.isAlive()).toBe(false);
			expect(() => process.kill(f.events()[0].pid, 0)).toThrow();
		},
	);

	it.each(["finding", "partial"])(
		"preserves real LSP %s metadata through pipeline composition",
		async (mode) => {
			const f = fixture(mode);
			const files = [f.file];
			const second = join(f.root, "b.ts");
			if (mode === "partial") {
				writeFileSync(second, "const b=1;\n");
				files.push(second);
			}
			await f.client.start();
			const pipeline = createLinterPipeline({
				cwd: f.root,
				loadConfig: () => ({ linters: {}, reportMode: "report-only" as const }),
				adapters: [
					{
						name: "real LSP",
						key: "lsp",
						run: (filePaths, cwd, signal) =>
							runQueuedLspChecks(
								{
									filePaths,
									cwd,
									ctx,
									signal,
									config: { enabled: true, timeoutMs: 500, settleMs: 5 },
								},
								{ getLspClient: async () => f.client },
							),
					},
				],
			});
			const outcome = await pipeline.runChecks(files);
			expect(outcome.kind).toBe("findings");
			expect(outcome.affectedFiles).toEqual([f.file]);
			expect(outcome.findingFiles).toEqual([f.file]);
			expect(outcome.checkedFiles).toEqual([f.file]);
			expect(outcome.cleanFiles).toEqual([]);
			expect(outcome.validationScope?.files).toEqual(files);
			expect(outcome.toolErrorFiles ?? []).toEqual(
				mode === "partial" ? [second] : [],
			);
			expect(outcome.report).toContain("current problem");
		},
	);
	it("normalizes and deduplicates paths before versioned publication lookup", async () => {
		const f = fixture("empty");
		await f.client.start();
		const outcome = await runQueuedLspChecks(
			{
				filePaths: [`${f.root}//./a.ts`, f.file],
				cwd: f.root,
				ctx,
				config: { enabled: true, timeoutMs: 500, settleMs: 5 },
			},
			{ getLspClient: async () => f.client },
		);
		expect(outcome.kind).toBe("clean");
		expect(outcome.checkedFiles).toEqual([f.file]);
		expect(outcome.cleanFiles).toEqual([f.file]);
		expect(outcome.validationScope?.files).toEqual([f.file]);
	});

	it("never reuses a delayed publication after close/reopen", async () => {
		const f = fixture("delayed-old");
		await f.client.start();
		const first = await f.client.syncFiles([f.file]);
		await f.client.closeDocument(f.file);
		const second = await f.client.syncFiles([f.file]);
		expect(second.get(f.file)).toBeGreaterThan(first.get(f.file) ?? 0);
		expect(
			(
				await f.client.waitForCurrentDiagnostics(second, {
					timeoutMs: 100,
					settleMs: 0,
				})
			).size,
		).toBe(0);
	});
	it("marks configured unavailable clients as tool errors", async () => {
		const f = fixture("none");
		const outcome = await runQueuedLspChecks(
			{ filePaths: [f.file], cwd: f.root, ctx, config: { enabled: true } },
			{ getLspClient: async () => null },
		);
		expect(outcome.kind).toBe("tool-error");
		expect(outcome.toolErrorFiles).toEqual([f.file]);
	});
	it("reports requested files omitted by the workspace cap", async () => {
		const f = fixture("empty");
		const second = join(f.root, "b.ts");
		writeFileSync(second, "const b=1;\n");
		await f.client.start();
		const outcome = await runQueuedLspChecks(
			{
				filePaths: [f.file, second],
				cwd: f.root,
				ctx,
				config: {
					enabled: true,
					timeoutMs: 120,
					settleMs: 0,
					maxFilesPerWorkspace: 1,
				},
			},
			{ getLspClient: async () => f.client },
		);
		expect(outcome.kind).toBe("tool-error");
		expect(outcome.cleanFiles).toEqual([f.file]);
		expect(outcome.toolErrorFiles).toEqual([second]);
	});
	it("turns a server crash into failed coverage", async () => {
		const { outcome } = await check("crash");
		expect(outcome.kind).toBe("tool-error");
		expect(outcome.cleanFiles).toEqual([]);
	});
	it("retains only a bounded stderr tail during failed startup", async () => {
		const f = fixture("noisy-start");
		let message = "";
		try {
			await f.client.start();
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			message = error.message;
		}
		expect(message).toContain("QG_STDERR_TAIL");
		expect(message.length).toBeLessThan(70000);
		expect(f.client.isAlive()).toBe(false);
		expect(() => process.kill(f.events()[0].pid, 0)).toThrow();
	});
	it("cancels initialization and confirms the TERM-resistant process is dead", async () => {
		const f = fixture("hang-start");
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 60);
		await expect(f.client.start(abort.signal)).rejects.toThrow();
		const pid = f.events()[0].pid;
		expect(() => process.kill(pid, 0)).toThrow();
		expect(f.client.isAlive()).toBe(false);
	});
	it("bounds an unanswered shutdown and kills a TERM-resistant server", async () => {
		const f = fixture("hang-stop");
		await f.client.start();
		const before = Date.now();
		await f.client.stop();
		expect(Date.now() - before).toBeLessThan(1800);
		expect(() => process.kill(f.events()[0].pid, 0)).toThrow();
	});
	it("cancels diagnostic waiting and settles the server before returning", async () => {
		const f = fixture("none");
		await f.client.start();
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 30);
		const result = await runQueuedLspChecks(
			{
				filePaths: [f.file],
				cwd: f.root,
				ctx,
				config: { enabled: true, timeoutMs: 1000 },
				signal: abort.signal,
			},
			{ getLspClient: async () => f.client },
		);
		expect(result.kind).toBe("tool-error");
		expect(() => process.kill(f.events()[0].pid, 0)).toThrow();
	});
});
