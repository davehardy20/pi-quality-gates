import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  __test__ as cliAdapterTest,
  createCliAdapter,
} from "../src/linter/adapters/cli.js";
import {
  DEFAULT_CONFIG,
  getLinterForFile,
} from "../src/linter/config-loader.js";
import type { CliLinterDefinition } from "../src/linter/types.js";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

const biomeLinter: CliLinterDefinition = {
  type: "cli",
  command: "biome",
  args: ["check"],
  name: "Biome",
};

const ruffLinter: CliLinterDefinition = {
  type: "cli",
  command: "ruff",
  args: ["check", "--output-format=concise"],
  name: "Ruff",
};

/**
 * Temporary directory roots for the cwd fallback cases. Marker-free-ness comes
 * from the injected lookup below, not from the host temp directory layout, so
 * these stay valid when TMPDIR points inside a checkout.
 */
function makeTempRoots(label: string): {
  tempDir: string;
  repoDir: string;
  scratchDir: string;
} {
  const tempDir = temporaryRoot(`pi-quality-gates-biome-${label}-`);
  const repoDir = join(tempDir, "repo");
  const scratchDir = join(tempDir, "scratch");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  return { tempDir, repoDir, scratchDir };
}

/** Marker-root lookup reporting no marker, isolating the fallback paths. */
function noMarkerRoot(): string | null {
  return null;
}

describe("linter cli adapter", () => {
  it("binds successful project coverage to both actual physical roots", async () => {
    const roots = [
      temporaryRoot("qg-project-a-"),
      temporaryRoot("qg-project-b-"),
    ];
    const files = roots.map((root) => {
      writeFileSync(join(root, ".lint-root"), "");
      const file = join(root, "x.py");
      writeFileSync(file, "x = 1\n");
      return file;
    });
    const adapter = createCliAdapter({
      linter: {
        type: "cli",
        name: "project",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        mode: "project-root",
        rootMarker: ".lint-root",
      },
    });
    const result = await adapter.run(files, roots[0]);
    expect(result.kind).toBe("clean");
    expect(result.validationScope?.files).toEqual([...files].sort());
    expect(result.validationScope?.projectRoots).toEqual(
      roots.map((root) => realpathSync(root)).sort(),
    );
    expect(result.projectValidations).toHaveLength(2);
    expect(result.projectValidations).toEqual(
      expect.arrayContaining(
        roots.map((root) => ({
          root: realpathSync(root),
          key: adapter.key,
          clean: true,
        })),
      ),
    );
  });

  it.each(["ruff", "/trusted/bin/ruff", "C:\\tools\\ruff.exe"])(
    "recognizes only Ruff's exit-zero success banner for %s",
    (command) => {
      expect(
        cliAdapterTest.normalizeCliOutput(command, "All checks passed!\n", 0),
      ).toBe("");
      expect(
        cliAdapterTest.normalizeCliOutput(
          command,
          "x.py:1:1: F401 unused\n",
          0,
        ),
      ).toContain("F401");
      expect(
        cliAdapterTest.normalizeCliOutput(command, "All checks passed!", 1),
      ).toBe("All checks passed!");
    },
  );

  it.skipIf(process.platform === "win32")(
    "classifies actual Ruff command executions including --exit-zero diagnostics and abnormal errors",
    async () => {
      const cwd = temporaryRoot("qg-ruff-status-");
      const command = join(cwd, "ruff");
      const file = join(cwd, "x.py");
      writeFileSync(file, "x = 1\n");
      writeFileSync(
        command,
        `#!${process.execPath}\nif(process.argv.includes('--fail')) {console.error('invalid configuration');process.exit(2)}; if(process.argv.includes('--exit-zero')) console.log('x.py:1:1: F401 unused'); else console.log('All checks passed!');`,
        { mode: 0o755 },
      );
      const run = (args: string[]) =>
        createCliAdapter({
          linter: { type: "cli", name: "Ruff", command, args },
        }).run([file], cwd);
      expect((await run(["check"])).kind).toBe("clean");
      expect((await run(["check", "--exit-zero"])).kind).toBe("findings");
      expect((await run(["check", "--fail"])).kind).toBe("tool-error");
    },
  );

  it("does not suppress another command's output", () => {
    expect(
      cliAdapterTest.normalizeCliOutput("custom", "All checks passed!", 0),
    ).toBe("All checks passed!");
  });

  it("preserves earlier findings, later failures and later clean batch coverage", async () => {
    const cwd = temporaryRoot("qg-partial-cli-");
    const files = Array.from({ length: 151 }, (_, i) =>
      join(cwd, `${String(i).padStart(3, "0")}.py`),
    );
    for (const file of files) writeFileSync(file, "x = 1\n");
    const script = join(cwd, "lint.cjs");
    writeFileSync(
      script,
      "const files=process.argv.slice(2);if(files.some(f=>f.endsWith('050.py')))process.exit(2);if(files.some(f=>f.endsWith('000.py'))){console.log(files[0]+':1:1 FIRST-FINDING');process.exit(1)}",
    );
    const result = await createCliAdapter({
      linter: {
        type: "cli",
        command: process.execPath,
        args: [script],
        name: "fixture",
      },
    }).run(files, cwd);
    expect(result.kind).toBe("findings");
    expect(result.report).toContain("FIRST-FINDING");
    expect(result.report).toContain("exit 2 without diagnostics");
    expect(result.checkedFiles).toHaveLength(151);
    expect(result.toolErrorFiles).toEqual(files.slice(50, 100));
    expect(result.cleanFiles).toEqual([
      ...files.slice(1, 50),
      ...files.slice(100),
    ]);
    expect(result.hasToolErrors).toBe(true);
  });

  it("reports a silent nonzero exit as a tool error", async () => {
    const adapter = createCliAdapter({
      linter: {
        type: "cli",
        name: "silent",
        command: process.execPath,
        args: ["-e", "process.exit(1)", "--"],
      },
    });
    const result = await adapter.run([import.meta.filename], process.cwd());
    expect(result.kind).toBe("tool-error");
    expect(result.report).toContain("exit 1");
  });

  it("runs per-file Biome checks from the file project root", () => {
    const tempDir = temporaryRoot("pi-quality-gates-biome-root-");
    const externalRepo = join(tempDir, "external-repo");
    const srcDir = join(externalRepo, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(externalRepo, "biome.json"), "{}\n");

    const filePath = join(srcDir, "index.ts");
    writeFileSync(filePath, "export const value = 1;\n");

    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        filePath,
        "/Users/dave/.pi",
        biomeLinter,
      ),
    ).toBe(externalRepo);
  });

  it("keeps non-Biome per-file linters on the caller cwd", () => {
    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        "/tmp/project/app.py",
        "/caller/repo",
        ruffLinter,
      ),
    ).toBe("/caller/repo");
  });

  it("never gives Biome a cwd that excludes an out-of-tree file", () => {
    // Scratch files written outside any project have no BIOME_ROOT_MARKERS
    // ancestor. Handing them to the caller's Biome run crashes it:
    // "path is expected to be under the root".
    const { repoDir, scratchDir } = makeTempRoots("out-of-tree");
    const filePath = join(scratchDir, "probe.cjs");
    writeFileSync(filePath, "export const value = 1;\n");

    const executionCwd = cliAdapterTest.resolvePerFileExecutionCwd(
      filePath,
      repoDir,
      biomeLinter,
      noMarkerRoot,
    );

    expect(executionCwd).not.toBe(repoDir);
    // The chosen cwd must contain the file Biome is asked to check.
    expect(executionCwd).toBe(scratchDir);
  });

  it("keeps an in-tree Biome file with no marker root on the caller cwd", () => {
    const { repoDir } = makeTempRoots("in-tree");
    const filePath = join(repoDir, "src", "index.ts");
    writeFileSync(filePath, "export const value = 1;\n");

    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        filePath,
        repoDir,
        biomeLinter,
        noMarkerRoot,
      ),
    ).toBe(repoDir);
  });

  it("does not treat a same-prefix sibling directory as inside the caller cwd", () => {
    // A directory named <repoDir>-sibling shares the caller cwd's string
    // prefix but is not inside it; Biome would still crash on it.
    const { repoDir } = makeTempRoots("prefix");
    const siblingDir = `${repoDir}-sibling`;
    mkdirSync(siblingDir, { recursive: true });
    const filePath = join(siblingDir, "probe.cjs");
    writeFileSync(filePath, "export const value = 1;\n");

    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        filePath,
        repoDir,
        biomeLinter,
        noMarkerRoot,
      ),
    ).toBe(siblingDir);
  });

  it("keeps a dot-dot-prefixed subdirectory inside the caller cwd", () => {
    const { repoDir } = makeTempRoots("dot-dot-prefix");
    const nestedDir = join(repoDir, "..unusual");
    const filePath = join(nestedDir, "probe.cjs");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(filePath, "export const value = 1;\n");

    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        filePath,
        repoDir,
        biomeLinter,
        noMarkerRoot,
      ),
    ).toBe(repoDir);
  });

  it("does not rely on the host temp directory being free of marker ancestors", () => {
    // If TMPDIR points inside a checkout, an ancestor marker root exists above
    // these paths and marker discovery wins. The injected lookup, not the host
    // layout, is what keeps the fallback cases above reachable.
    const { tempDir, repoDir, scratchDir } = makeTempRoots("ancestor-marker");
    writeFileSync(join(tempDir, "package.json"), '{"name":"ancestor"}\n');
    const filePath = join(scratchDir, "probe.cjs");
    writeFileSync(filePath, "export const value = 1;\n");

    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(filePath, repoDir, biomeLinter),
    ).toBe(tempDir);
    expect(
      cliAdapterTest.resolvePerFileExecutionCwd(
        filePath,
        repoDir,
        biomeLinter,
        noMarkerRoot,
      ),
    ).toBe(scratchDir);
  });

  it("normalizes gofmt file output into actionable findings", () => {
    expect(
      cliAdapterTest.normalizeCliOutput("gofmt", "/tmp/project/main.go\n", 0),
    ).toBe(
      "/tmp/project/main.go:1:1 [warning] GOFMT file is not gofmt-formatted",
    );
  });

  it("normalizes go vet path prefixes", () => {
    expect(
      cliAdapterTest.normalizeCliOutput(
        "go",
        "vet: ./broken.go:2:28: undefined: missing\n",
        1,
      ),
    ).toBe("./broken.go:2:28: undefined: missing");
  });

  it("passes Ruff concise output through normalizeCliOutput unchanged", () => {
    // Ruff's default `text` format renders ASCII-art boxes where the path lands
    // on a ` --> path:line:col` line that the pipeline cannot parse. The default
    // config must force `--output-format=concise` so findings look like
    // `path:line:col: code message`, matching cppcheck/gofmt/biome conventions.
    const concise =
      "/repo/app.py:1:8: F401 [*] `os` imported but unused\nFound 1 error.\n[*] 1 fixable with the `--fix` option.";
    expect(cliAdapterTest.normalizeCliOutput("ruff", concise, 1)).toBe(concise);
  });

  it("extracts affected files from Ruff concise output", () => {
    const concise =
      "/repo/app.py:1:8: F401 [*] `os` imported but unused\nFound 1 error.";
    expect(cliAdapterTest.extractAffectedFiles(concise, "/repo")).toEqual([
      "/repo/app.py",
    ]);
  });

  it("normalizes Biome formatter diagnostics into affected files", () => {
    const biomeReport = [
      "Checked 1 file in 4ms. No fixes applied.",
      "Found 1 error.",
      "",
      "test/example.ts format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      "",
      "  × Formatter would have printed the following content:",
      "  ",
      "    10 10 │   const value = 1;",
      "    11    │ - ······DEFAULT_AGENT_PROFILES.profiles[",
      "    12    │ - ········profileName·as·AgentProfileName",
      "    13    │ - ······],",
      "       11 │ + ······DEFAULT_AGENT_PROFILES.profiles[profileName·as·AgentProfileName],",
      "    14 12 │   export { value };",
    ].join("\n");

    const normalized = cliAdapterTest.normalizeCliOutput(
      "biome",
      biomeReport,
      1,
    );

    expect(normalized).toContain(
      "test/example.ts:11:1 format Formatter would have printed different content — fix: replace with: DEFAULT_AGENT_PROFILES.profiles[profileName as AgentProfileName],",
    );
    expect(cliAdapterTest.extractAffectedFiles(normalized, "/repo")).toEqual([
      "/repo/test/example.ts",
    ]);
  });

  it("uses a generic Biome formatter fix hint for multiline replacements", () => {
    const biomeReport = [
      "Checked 1 file in 4ms. No fixes applied.",
      "Found 1 error.",
      "",
      "test/example.ts format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      "",
      "  × Formatter would have printed the following content:",
      "  ",
      "    10    │ - ······const·value·=·DEFAULT_AGENT_PROFILES.profiles[profileName·as·AgentProfileName];",
      "       10 │ + ······const·value·=",
      "       11 │ + ········DEFAULT_AGENT_PROFILES.profiles[profileName·as·AgentProfileName];",
    ].join("\n");

    expect(
      cliAdapterTest.normalizeCliOutput("biome", biomeReport, 1),
    ).toContain(
      "test/example.ts:10:1 format Formatter would have printed different content — fix: run biome format",
    );
  });

  it("uses a generic Biome formatter fix hint for removal-only diffs", () => {
    const biomeReport = [
      "Checked 1 file in 4ms. No fixes applied.",
      "Found 1 error.",
      "",
      "test/example.ts format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      "",
      "  × Formatter would have printed the following content:",
      "  ",
      "    10 10 │   const value = 1;",
      "    11    │ - ",
      "    12 11 │   export { value };",
    ].join("\n");

    expect(
      cliAdapterTest.normalizeCliOutput("biome", biomeReport, 1),
    ).toContain(
      "test/example.ts:11:1 format Formatter would have printed different content — fix: run biome format",
    );
  });

  it("normalizes Biome diagnostic headers with their message", () => {
    const biomeReport = [
      "Checked 1 file in 3ms. No fixes applied.",
      "Found 2 errors.",
      "",
      "agent/extensions/shared/orchestrator-agent-spec.ts:116:1 parse ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      "",
      "  × Expected a statement but instead found '}'.",
      "  ",
      "    114 │   return spec;",
      "    115 │ }",
      "  > 116 │ }",
      "        │ ^",
      "  ",
      "    139 141 │         \"agent/extensions/shared/orchestrator-agent-spec.ts:116:1 parse Expected a statement but instead found '}'.\",",
      "",
      "agent/extensions/shared/orchestrator-agent-spec.ts format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      "",
      "  × Code formatting aborted due to parsing errors. To format code with errors, enable the 'formatter.formatWithErrors' option.",
    ].join("\n");

    const normalized = cliAdapterTest.normalizeCliOutput(
      "biome",
      biomeReport,
      1,
    );

    expect(normalized).toContain(
      "agent/extensions/shared/orchestrator-agent-spec.ts:116:1 parse Expected a statement but instead found '}'.",
    );
    expect(normalized).not.toContain(
      "format Formatter would have printed different content",
    );
    expect(cliAdapterTest.extractAffectedFiles(normalized, "/repo")).toEqual([
      "/repo/agent/extensions/shared/orchestrator-agent-spec.ts",
    ]);
  });

  it("does not misparse Ruff default-format output as a clean path", () => {
    // Guards the regression: the default `text` format emits ` --> path:line`,
    // which the location regex captures as ` --> path` (corrupted).
    const defaultFormat =
      "F401 [*] `os` imported but unused\n --> /repo/app.py:1:8";
    const files = cliAdapterTest.extractAffectedFiles(defaultFormat, "/repo");
    expect(files).not.toContain("/repo/app.py");
  });

  it("default config routes .py and .pyi to Ruff with concise output", () => {
    expect(getLinterForFile("/repo/app.py", DEFAULT_CONFIG)).toEqual({
      type: "cli",
      command: "ruff",
      args: ["check", "--output-format=concise"],
      name: "Ruff",
    });
    expect(getLinterForFile("/repo/types.pyi", DEFAULT_CONFIG)).toEqual({
      type: "cli",
      command: "ruff",
      args: ["check", "--output-format=concise"],
      name: "Ruff",
    });
  });

  it("default config suppresses cppcheck environmental noise on C-family files", () => {
    // cppcheck runs without system include paths in the lint sandbox, so every
    // `#include <...>` line reports missingIncludeSystem, and --enable=all emits
    // an informational checkersReport banner the findings parser counts as a
    // finding. Both are environmental false positives that latch the PR-review
    // lint gate on C-file edit turns (see .pi-d197 in davehardy20/pi-config).
    const noiseSuppressions = [
      "--suppress=missingIncludeSystem",
      "--suppress=checkersReport",
    ];
    const expectedArgs: Record<string, string[]> = {
      ".c": ["--enable=all", "--std=c11", "--quiet", "--template=gcc"],
      ".cpp": ["--enable=all", "--std=c++17", "--quiet", "--template=gcc"],
      ".cc": ["--enable=all", "--std=c++17", "--quiet", "--template=gcc"],
      ".h": ["--enable=all", "--quiet", "--template=gcc"],
      ".hpp": ["--enable=all", "--std=c++17", "--quiet", "--template=gcc"],
    };
    for (const [ext, baseArgs] of Object.entries(expectedArgs)) {
      expect(
        getLinterForFile(`/repo/native/source${ext}`, DEFAULT_CONFIG),
        ext,
      ).toEqual({
        type: "cli",
        command: "cppcheck",
        args: [...baseArgs, ...noiseSuppressions],
        name: "cppcheck",
      });
    }
  });
});
