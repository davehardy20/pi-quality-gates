import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveOfficialNodeHostTool } from "../src/shared/official-node-host-tool.js";

it("resolves official paired entries with a trusted interpreter and private environment", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-node-host-")));
	try {
		const project = join(root, "project"),
			pkg = join(root, "global", "pyright");
		mkdirSync(project);
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, "index.js"), "");
		writeFileSync(join(pkg, "langserver.index.js"), "");
		writeFileSync(
			join(pkg, "package.json"),
			JSON.stringify({
				name: "pyright",
				version: "1.1.409",
				bin: {
					pyright: "index.js",
					"pyright-langserver": "langserver.index.js",
				},
			}),
		);
		const registry = {
			schemaVersion: 1,
			tools: {
				pyright: {
					sharedCommand: join(pkg, "index.js"),
					baselineVersion: "1.1.409",
				},
				"pyright-langserver": {
					sharedCommand: join(pkg, "langserver.index.js"),
					baselineVersion: "1.1.409",
				},
			},
		};
		const result = resolveOfficialNodeHostTool("pyright-langserver", registry, {
			cwd: project,
			env: {
				PATH: "/usr/bin",
				NODE_OPTIONS: "--require poison",
				SECRET: "hidden",
			},
		});
		expect(result.command).toBe(process.execPath);
		expect(result.args).toEqual([join(pkg, "langserver.index.js")]);
		expect(result.packageVersion).toBe("1.1.409");
		expect(result.companion?.packageRoot).toBe(pkg);
		expect(result.env).toEqual({ PATH: "/usr/bin" });
		const bin = join(root, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		symlinkSync(
			join(pkg, "langserver.index.js"),
			join(bin, "pyright-langserver"),
		);
		registry.tools["pyright-langserver"].sharedCommand = join(
			bin,
			"pyright-langserver",
		);
		expect(() =>
			resolveOfficialNodeHostTool("pyright-langserver", registry, { cwd: "/" }),
		).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
