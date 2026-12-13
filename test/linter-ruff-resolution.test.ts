import {
	chmodSync,
	copyFileSync,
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
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliAdapter } from "../src/linter/adapters/cli.js";
import {
	resolveRuffExecution,
	ruffEnvironment,
} from "../src/linter/adapters/ruff-command.js";
import {
	DEFAULT_CONFIG,
	loadLinterConfig,
} from "../src/linter/config-loader.js";
import { createLinterPipeline } from "../src/linter/pipeline.js";

const roots: string[] = [];
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-ruff-")));
	roots.push(root);
	const project = join(root, "project"),
		home = join(root, "home"),
		host = join(root, "host");
	for (const dir of [
		join(project, ".git"),
		join(project, ".pi"),
		join(home, ".pi"),
		host,
	])
		mkdirSync(dir, { recursive: true });
	const file = join(project, "one.py");
	writeFileSync(file, "import os\n");
	const marker = join(root, "calls"),
		command = join(host, "ruff");
	writeFileSync(
		command,
		`#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2))+'\\n');\n`,
	);
	chmodSync(command, 0o755);
	const configPath = join(home, ".pi/host-tools.json");
	vi.stubEnv("HOME", home);
	vi.stubEnv("PATH", host);
	return { root, project, home, host, file, marker, command, configPath };
}
function registry(f: ReturnType<typeof fixture>, command: string) {
	writeFileSync(
		f.configPath,
		JSON.stringify({
			schemaVersion: 1,
			tools: { ruff: { sharedCommand: command, baselineVersion: "0.17.7" } },
		}),
		{ mode: 0o600 },
	);
}
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
describe("Ruff owner routing and native boundary", () => {
	it.each(["absent", "missing"])(
		"keeps the unmanaged default exactly generic for %s registry",
		async (mode) => {
			const f = fixture();
			if (mode === "missing")
				writeFileSync(
					f.configPath,
					JSON.stringify({
						schemaVersion: 1,
						tools: {
							"future-tool": {
								sharedCommand: "/never/run",
								baselineVersion: "1.2.3",
							},
						},
					}),
					{ mode: 0o600 },
				);
			const result = await createLinterPipeline({ cwd: f.project }).runChecks([
				f.file,
			]);
			expect(result.kind).toBe("clean");
			expect(result.toolExecutions ?? []).toEqual([]);
			expect(JSON.parse(readFileSync(f.marker, "utf8"))).toEqual([
				"check",
				"--output-format=concise",
				f.file,
			]);
		},
	);
	it("fails the eligible default without execution on invalid registry", async () => {
		const f = fixture();
		writeFileSync(f.configPath, "{malformed SECRET}", { mode: 0o600 });
		const result = await createLinterPipeline({ cwd: f.project }).runChecks([
			f.file,
		]);
		expect(result.kind).toBe("tool-error");
		expect(result.report).not.toContain("SECRET");
		expect(existsSync(f.marker)).toBe(false);
	});
	it("never consults invalid registry for an identical explicit bare Ruff definition", async () => {
		const f = fixture();
		writeFileSync(f.configPath, "invalid", { mode: 0o600 });
		writeFileSync(
			join(f.project, ".pi/linter.config.json"),
			JSON.stringify({ linters: { ".py": DEFAULT_CONFIG.linters[".py"] } }),
		);
		const config = await loadLinterConfig(f.project);
		const result = await createLinterPipeline({
			cwd: f.project,
			config,
		}).runChecks([f.file]);
		expect(result.kind).toBe("clean");
		expect(result.toolExecutions ?? []).toEqual([]);
		expect(readFileSync(f.marker, "utf8")).not.toContain("--version");
	});
	it("keeps direct untagged adapters legacy even when a managed entry is broken", async () => {
		const f = fixture();
		registry(f, "/not/installed/ruff");
		const result = await createCliAdapter({
			linter: DEFAULT_CONFIG.linters[
				".py"
			] as import("../src/linter/types.js").CliLinterDefinition,
		}).run([f.file], f.project);
		expect(result.kind).toBe("clean");
		expect(readFileSync(f.marker, "utf8")).not.toContain("--version");
	});
	it("rejects managed scripts and missing configured commands without PATH fallback", async () => {
		const f = fixture();
		for (const command of [f.command, join(f.host, "missing")]) {
			registry(f, command);
			const result = await createLinterPipeline({ cwd: f.project }).runChecks([
				f.file,
			]);
			expect(result.kind).toBe("tool-error");
			expect(existsSync(f.marker)).toBe(false);
		}
	});
	it("rejects a project native binary and an external alias into the project", async () => {
		const f = fixture(),
			inside = join(f.project, "ruff-native");
		copyFileSync(process.execPath, inside);
		chmodSync(inside, 0o755);
		const alias = join(f.host, "alias");
		symlinkSync(inside, alias);
		for (const command of [inside, alias]) {
			registry(f, command);
			const result = await resolveRuffExecution(["check"], f.project, {
				configPath: f.configPath,
				timeoutMs: 5000,
			});
			expect(result).toMatchObject({
				error: expect.stringContaining("external"),
			});
		}
	});
	it("requires observed Ruff identity even for a real external native binary", async () => {
		const f = fixture();
		registry(f, process.execPath);
		expect(
			await resolveRuffExecution(["check"], f.project, {
				configPath: f.configPath,
				timeoutMs: 5000,
			}),
		).toMatchObject({ error: expect.stringContaining("identity/version") });
	});
	it("honours an exhausted budget and cancellation before probing", async () => {
		const f = fixture();
		registry(f, process.execPath);
		const controller = new AbortController();
		controller.abort();
		for (const options of [
			{ timeoutMs: 0 },
			{ timeoutMs: 5000, signal: controller.signal },
		])
			expect(
				await resolveRuffExecution([], f.project, {
					configPath: f.configPath,
					...options,
				}),
			).toMatchObject({ error: expect.stringContaining("deadline") });
	});
	it("strips inherited Ruff and loader overrides for both identity and checks", () => {
		fixture();
		for (const key of [
			"RUFF_CACHE_DIR",
			"ruff_config",
			"NODE_OPTIONS",
			"PYTHONPATH",
			"DYLD_INSERT_LIBRARIES",
			"LD_PRELOAD",
			"BASH_ENV",
		])
			vi.stubEnv(key, "poison");
		vi.stubEnv("LANG", "en_GB.UTF-8");
		const env = ruffEnvironment("/trusted/bin");
		expect(env.PATH).toBe("/trusted/bin");
		expect(env.LANG).toBe("en_GB.UTF-8");
		for (const key of [
			"RUFF_CACHE_DIR",
			"ruff_config",
			"NODE_OPTIONS",
			"PYTHONPATH",
			"DYLD_INSERT_LIBRARIES",
			"LD_PRELOAD",
			"BASH_ENV",
		])
			expect(env[key]).toBeUndefined();
	});
});
