import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runQueuedLspChecks } from "../src/linter/adapters/lsp.js";
import { LSPClient } from "../src/shared/lsp-client.js";
import { resetCache } from "../src/shared/lsp-server-resolver.js";
import { getLspClient, stopAllLspClients } from "../src/shared/lsp-service.js";
import { resolveManagedLspCommand } from "../src/shared/managed-lsp-command.js";
import { resolveOfficialNodeHostTool } from "../src/shared/official-node-host-tool.js";

const roots: string[] = [];
const clients: LSPClient[] = [];
const ctx = { hasUI: false, ui: { notify: () => {}, setStatus: () => {} } };
afterEach(async () => {
	await stopAllLspClients(ctx);
	await Promise.all(clients.splice(0).map((client) => client.stop()));
	resetCache();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
function fixture(
	entry = "lib/cli.mjs",
	name = "typescript-language-server",
	version = "5.1.3",
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-managed-lsp-")));
	roots.push(root);
	const project = join(root, "project"),
		pkg = join(root, "host", name),
		entryPath = join(pkg, entry),
		configPath = join(root, "host-tools.json");
	mkdirSync(project);
	mkdirSync(dirname(entryPath), { recursive: true });
	writeFileSync(entryPath, "");
	writeFileSync(
		join(pkg, "package.json"),
		JSON.stringify({ name, version, bin: { [name]: entry } }),
	);
	const registry = {
		schemaVersion: 1,
		tools: { [name]: { sharedCommand: entryPath, baselineVersion: version } },
	};
	writeFileSync(configPath, JSON.stringify(registry), { mode: 0o600 });
	return { root, project, pkg, entryPath, configPath, registry };
}

it.each(
	JSON.parse(
		readFileSync(
			new URL("./fixtures/host-node-tool-cases.json", import.meta.url),
			"utf8",
		),
	) as { id: string; packageName: string; entry: string; version: string }[],
)("conforms to the official layout $id $entry", (row) => {
	const f = fixture(row.entry, row.packageName, row.version);
	if (row.packageName === "pyright") {
		for (const entry of ["index.js", "langserver.index.js"])
			writeFileSync(join(f.pkg, entry), "");
		writeFileSync(
			join(f.pkg, "package.json"),
			JSON.stringify({
				name: "pyright",
				version: row.version,
				bin: {
					pyright: "index.js",
					"pyright-langserver": "langserver.index.js",
				},
			}),
		);
		f.registry.tools = Object.fromEntries(
			["pyright", "pyright-langserver"].map((id, index) => [
				id,
				{
					sharedCommand: join(
						f.pkg,
						index ? "langserver.index.js" : "index.js",
					),
					baselineVersion: row.version,
				},
			]),
		);
	}
	expect(
		resolveOfficialNodeHostTool(row.id, f.registry, { cwd: f.project })
			.entryPath,
	).toBe(join(f.pkg, row.entry));
});

it("preserves arguments, drift and legacy custom authority without reading a bad registry", () => {
	const f = fixture();
	f.registry.tools["typescript-language-server"].baselineVersion = "5.1.2";
	writeFileSync(f.configPath, JSON.stringify(f.registry));
	const resolved = resolveManagedLspCommand(
		["typescript-language-server", "--stdio", "--log-level", "3"],
		f.project,
		f.configPath,
	);
	expect(resolved?.args).toEqual([f.entryPath, "--stdio", "--log-level", "3"]);
	expect(resolved?.baselineDrift).toBe(true);
	writeFileSync(f.configPath, "broken");
	for (const command of [
		f.entryPath,
		"./typescript-language-server",
		"custom-server",
		"rust-analyzer",
	])
		expect(
			resolveManagedLspCommand([command], f.project, f.configPath),
		).toBeUndefined();
	expect(() =>
		resolveManagedLspCommand(
			["typescript-language-server"],
			f.project,
			f.configPath,
		),
	).toThrow();
});

it("keeps absent and valid missing entries on the legacy route", () => {
	const f = fixture();
	expect(
		resolveManagedLspCommand(
			["typescript-language-server"],
			f.project,
			join(f.root, "absent"),
		),
	).toBeUndefined();
	writeFileSync(
		f.configPath,
		JSON.stringify({
			schemaVersion: 1,
			tools: {
				future: { sharedCommand: "/never/executed", baselineVersion: "1.0.0" },
			},
		}),
	);
	expect(
		resolveManagedLspCommand(
			["typescript-language-server"],
			f.project,
			f.configPath,
		),
	).toBeUndefined();
});

it.each([
	"name",
	"bin",
	"version",
	"manifest-link",
	"oversized",
	"entry-escape",
	"project",
	"raw-project",
	"bin-alias",
])("rejects %s before launch", (mode) => {
	const f = fixture();
	if (["name", "bin", "version", "oversized"].includes(mode))
		writeFileSync(
			join(f.pkg, "package.json"),
			mode === "oversized"
				? " ".repeat(65537)
				: JSON.stringify({
						name: mode === "name" ? "other" : "typescript-language-server",
						version: mode === "version" ? "junk" : "5.1.3",
						bin: {
							"typescript-language-server":
								mode === "bin" ? "other.js" : "lib/cli.mjs",
						},
					}),
		);
	if (mode === "manifest-link") {
		const source = join(f.root, "manifest");
		writeFileSync(source, readFileSync(join(f.pkg, "package.json")));
		rmSync(join(f.pkg, "package.json"));
		symlinkSync(source, join(f.pkg, "package.json"));
	}
	if (mode === "entry-escape") {
		const outside = join(f.root, "outside.js");
		writeFileSync(outside, "");
		rmSync(f.entryPath);
		symlinkSync(outside, f.entryPath);
	}
	if (mode === "project") {
		const alias = join(f.project, "alias");
		symlinkSync(f.entryPath, alias);
		f.registry.tools["typescript-language-server"].sharedCommand = alias;
	}
	if (mode === "raw-project") {
		symlinkSync(f.project, join(f.root, "alias"));
		f.registry.tools["typescript-language-server"].sharedCommand =
			`${f.root}/alias/../host/typescript-language-server/lib/cli.mjs`;
	}
	if (mode === "bin-alias") {
		const bin = join(f.root, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		symlinkSync(f.entryPath, join(bin, "typescript-language-server"));
		symlinkSync(bin, join(f.root, "alias"));
		f.registry.tools["typescript-language-server"].sharedCommand = join(
			f.root,
			"alias",
			"typescript-language-server",
		);
	}
	expect(() =>
		resolveOfficialNodeHostTool("typescript-language-server", f.registry, {
			cwd: f.project,
		}),
	).toThrow();
});

it("rejects a physically different Pyright companion package", () => {
	const f = fixture("index.js", "pyright", "1.1.409"),
		other = join(f.root, "other");
	mkdirSync(other);
	writeFileSync(
		join(f.pkg, "package.json"),
		JSON.stringify({
			name: "pyright",
			version: "1.1.409",
			bin: { pyright: "index.js", "pyright-langserver": "langserver.index.js" },
		}),
	);
	writeFileSync(join(other, "langserver.index.js"), "");
	writeFileSync(
		join(other, "package.json"),
		readFileSync(join(f.pkg, "package.json")),
	);
	f.registry.tools["pyright-langserver"] = {
		sharedCommand: join(other, "langserver.index.js"),
		baselineVersion: "1.1.409",
	};
	expect(() =>
		resolveOfficialNodeHostTool("pyright-langserver", f.registry, {
			cwd: f.project,
		}),
	).toThrow("same physical package");
});

function serverSource(log: string, version: unknown) {
	return `
import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),env:process.env}));
function send(v){const j=JSON.stringify(v);process.stdout.write('Content-Length: '+Buffer.byteLength(j)+'\\r\\n\\r\\n'+j)}
function receive(v){if(v.method==='initialize')send({jsonrpc:'2.0',id:v.id,result:{capabilities:{},serverInfo:{name:'test',version:${JSON.stringify(version)}}}});if(v.method==='shutdown')send({jsonrpc:'2.0',id:v.id,result:null});if(v.method==='exit')process.exit(0);if(v.method==='textDocument/didOpen'||v.method==='textDocument/didChange')send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri:v.params.textDocument.uri,version:v.params.textDocument.version,diagnostics:[]}})}
let b=Buffer.alloc(0);process.stdin.on('data',c=>{b=Buffer.concat([b,c]);for(;;){const h=b.indexOf('\\r\\n\\r\\n');if(h<0)return;const n=Number(/Content-Length: (\\d+)/i.exec(b.subarray(0,h).toString())[1]);if(b.length<h+4+n)return;const p=b.subarray(h+4,h+4+n);b=b.subarray(h+4+n);receive(JSON.parse(p));}});`;
}

it.each(["protocol-5.1.3", undefined, 42, "x".repeat(129), "bad\nversion"])(
	"records only a bounded valid protocol version (%s)",
	async (version) => {
		const f = fixture(),
			log = join(f.root, "log.json");
		writeFileSync(f.entryPath, serverSource(log, version));
		const selected = resolveManagedLspCommand(
			["typescript-language-server", "--stdio"],
			f.project,
			f.configPath,
		);
		if (!selected) throw Error("Expected managed test server");
		const client = new LSPClient(
			f.project,
			[selected.command, ...selected.args],
			1000,
			selected.env,
		);
		clients.push(client);
		client.setHostToolIdentity(selected);
		await client.start();
		expect(client.getServerInfoVersion()).toBe(
			typeof version === "string" && version === "protocol-5.1.3"
				? version
				: undefined,
		);
		expect(client.getHostToolIdentity()?.packageVersion).toBe("5.1.3");
	},
);

it("starts a managed server without ambient Node loaders and persists distinct version evidence", async () => {
	const f = fixture(),
		log = join(f.root, "log.json"),
		home = join(f.root, "home");
	mkdirSync(join(home, ".pi"), { recursive: true });
	writeFileSync(f.entryPath, serverSource(log, "server-9"));
	writeFileSync(
		join(home, ".pi", "host-tools.json"),
		JSON.stringify(f.registry),
		{ mode: 0o600 },
	);
	const file = join(f.project, "a.ts");
	writeFileSync(file, "const a=1");
	writeFileSync(join(f.project, "package.json"), "{}");
	const previous = {
		HOME: process.env.HOME,
		NODE_OPTIONS: process.env.NODE_OPTIONS,
		SHARED_TEST_SECRET: process.env.SHARED_TEST_SECRET,
	};
	try {
		process.env.HOME = home;
		process.env.NODE_OPTIONS = "--require /never/execute";
		process.env.SHARED_TEST_SECRET = "hidden";
		resetCache();
		const outcome = await runQueuedLspChecks({
			filePaths: [file],
			cwd: f.project,
			ctx,
			config: { enabled: true, timeoutMs: 1000, settleMs: 0 },
		});
		expect(outcome.kind).toBe("clean");
		expect(outcome.checkedFiles).toEqual([file]);
		expect(outcome.toolExecutions?.[0]).toMatchObject({
			tool: "typescript-language-server",
			packageVersion: "5.1.3",
			version: "5.1.3",
			versionEvidence: "package-manifest",
			serverInfoVersion: "server-9",
			interpreter: process.execPath,
		});
		const observed = JSON.parse(readFileSync(log, "utf8"));
		expect(observed.argv).toEqual(["--stdio"]);
		expect(observed.env.NODE_OPTIONS).toBeUndefined();
		expect(observed.env.SHARED_TEST_SECRET).toBeUndefined();
		await stopAllLspClients(ctx);
		rmSync(log);
		writeFileSync(join(home, ".pi", "host-tools.json"), "broken");
		const notices: string[] = [];
		expect(
			await getLspClient(
				file,
				{
					hasUI: true,
					ui: {
						setStatus: () => {},
						notify: (message) => notices.push(message),
					},
				},
				{ timeoutMs: 200 },
			),
		).toBeNull();
		expect(existsSync(log)).toBe(false);
		expect(notices.join(" ")).toContain("host tool registry");
		expect(notices.join(" ")).not.toContain("auto-install");
		writeFileSync(
			join(home, ".pi", "lsp-config.yaml"),
			JSON.stringify({ servers: { typescript: { disabled: true } } }),
		);
		resetCache();
		expect(await getLspClient(file, ctx, { timeoutMs: 200 })).toBeNull();
		expect(existsSync(log)).toBe(false);
		delete process.env.NODE_OPTIONS;
		writeFileSync(
			join(home, ".pi", "lsp-config.yaml"),
			JSON.stringify({
				servers: {
					typescript: { command: [process.execPath, f.entryPath, "--custom"] },
				},
			}),
		);
		resetCache();
		const custom = await getLspClient(file, ctx, {
			timeoutMs: 1000,
			allowInstall: false,
		});
		expect(custom?.isAlive()).toBe(true);
		expect(custom?.getHostToolIdentity()).toBeUndefined();
		expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({
			argv: ["--custom"],
			env: { SHARED_TEST_SECRET: "hidden" },
		});
	} finally {
		await stopAllLspClients(ctx);
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetCache();
	}
});
