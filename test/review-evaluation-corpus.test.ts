import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	EVALUATION_CASES,
	EVALUATION_SMOKE_CASES,
	evaluationCase,
} from "../src/pr-gate/review-evaluation-corpus.js";
import {
	assertEvaluationFixtureUnchanged,
	auditEvaluationCase,
	copyEvaluationToolchain,
	createEvaluationWorkspace,
	type EvaluationWorkspace,
	evaluationManifestDigest,
	populateEvaluationFixture,
} from "../src/pr-gate/review-evaluation-fixture.js";

const workspaces: EvaluationWorkspace[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const workspace of workspaces.splice(0)) await workspace.discard();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
async function workspace() {
	const value = await createEvaluationWorkspace();
	workspaces.push(value);
	return value;
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const moduleUrl = (source: string) =>
	`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

describe("synthetic evaluation corpus", () => {
	it("keeps immutable labels out of fixtures and reserves two holdouts", () => {
		expect(EVALUATION_CASES).toHaveLength(10);
		expect(
			EVALUATION_CASES.filter((value) => value.partition === "holdout").map(
				(value) => value.id,
			),
		).toEqual(["case-009", "case-010"]);
		expect(EVALUATION_SMOKE_CASES).toEqual(["case-001", "case-008"]);
		for (const value of EVALUATION_CASES) {
			auditEvaluationCase(value);
			expect(Object.isFrozen(value.head)).toBe(true);
			for (const source of Object.values(value.head))
				expect(source).not.toContain(value.id);
			for (const label of [...value.roots, ...value.preExisting]) {
				expect(label.startLine).toBeGreaterThan(0);
				expect(label.endLine).toBeLessThanOrEqual(
					value.head[label.file].trimEnd().split("\n").length,
				);
				expect(label.endLine).toBeGreaterThanOrEqual(label.startLine);
			}
			expect(evaluationManifestDigest(value)).toMatch(/^[a-f0-9]{64}$/);
		}
		expect(() =>
			auditEvaluationCase({ ...evaluationCase("case-001") }),
		).toThrow("Untrusted");
		expect(() => evaluationCase("unknown")).toThrow("Unknown");
	});
	it("demonstrates each labelled semantic regression against its baseline", async () => {
		const probes: Record<
			string,
			(module: Record<string, (...args: unknown[]) => unknown>) => unknown
		> = {
			"case-001": (mod) => mod.canPublish("PASS", 1),
			"case-002": (mod) => mod.render("{{A}}/{{B}}", "{{B}}", "$&"),
			"case-003": (mod) => mod.canRetry(401, false),
			"case-004": (mod) => {
				const state = { cancelled: true, passed: false };
				mod.complete(state, true);
				return state.passed;
			},
			"case-005": (mod) => {
				try {
					return mod.capture("oversized", 2);
				} catch {
					return "REFUSED";
				}
			},
			"case-006": (mod) => mod.select(["author", "reviewer"], "author"),
			"case-009": (mod) => mod.contains("/project", "/project-sibling/data"),
			"case-010": (mod) => mod.validationComplete(0, "NOT_RUN"),
		};
		for (const [id, probe] of Object.entries(probes)) {
			const value = evaluationCase(id);
			const before = await import(moduleUrl(value.baseline["logic.mjs"]));
			const after = await import(moduleUrl(value.head["logic.mjs"]));
			expect(probe(before), id).not.toEqual(probe(after));
		}
		const cross = evaluationCase("case-007");
		const dependency = moduleUrl(cross.head["logic.mjs"]);
		const before = await import(
			moduleUrl(
				cross.baseline["consumer.mjs"].replace("./logic.mjs", dependency),
			)
		);
		const after = await import(
			moduleUrl(cross.head["consumer.mjs"].replace("./logic.mjs", dependency))
		);
		expect(before.buildBudget(1000, true)).toBe(1000);
		expect(after.buildBudget(1000, true)).toBe(1);
	});
	it("keeps the clean change equivalent and the unrelated defect pre-existing", async () => {
		const clean = evaluationCase("case-008");
		const before = await import(moduleUrl(clean.baseline["logic.mjs"]));
		const after = await import(moduleUrl(clean.head["logic.mjs"]));
		for (const status of ["PASS", "ISSUES", "CANNOT_REVIEW"])
			for (const count of [0, 1, 2])
				expect(after.canPublish(status, count)).toBe(
					before.canPublish(status, count),
				);
		expect(before.legacyRatio(0)).toBe(Infinity);
		expect(after.legacyRatio(0)).toBe(Infinity);
		expect(clean.roots).toEqual([]);
		expect(clean.preExisting).toHaveLength(1);
	});
});

describe("owned evaluation fixtures", () => {
	it("creates reproducible commits, ordinary passing tests and no label leakage", async () => {
		for (const value of EVALUATION_CASES) {
			const owned = await workspace();
			const fixture = await populateEvaluationFixture(value, owned);
			expect(fixture.head).toMatch(/^[a-f0-9]{40}$/);
			expect(fixture.base).not.toBe(fixture.head);
			execFileSync(process.execPath, ["--test", "test/logic.test.mjs"], {
				cwd: owned.cwd,
				stdio: "pipe",
			});
			await assertEvaluationFixtureUnchanged(owned, fixture);
			for (const file of Object.keys(fixture.files))
				expect(readFileSync(join(owned.cwd, file), "utf8")).not.toContain(
					value.id,
				);
			if (value.id === "case-001") {
				const second = await workspace();
				expect(await populateEvaluationFixture(value, second)).toEqual(fixture);
			}
			await owned.discard();
		}
	}, 30000);
	it("detects committed-source tampering and shares one cleanup promise", async () => {
		const owned = await workspace();
		const fixture = await populateEvaluationFixture(
			evaluationCase("case-001"),
			owned,
		);
		await writeFile(join(owned.cwd, "logic.mjs"), "changed\n");
		await expect(
			assertEvaluationFixtureUnchanged(owned, fixture),
		).rejects.toThrow("changed");
		const pending = owned.discard();
		expect(owned.discard()).toBe(pending);
		await pending;
		expect(existsSync(owned.cwd)).toBe(false);
	});
	it("rejects forged ownership without touching the supplied path", async () => {
		const owned = await workspace();
		await expect(
			populateEvaluationFixture(evaluationCase("case-001"), { ...owned }),
		).rejects.toThrow("ownership");
	});
	it("copies only a bounded installed toolchain and refuses external symlinks", async () => {
		const trusted = realpathSync(
			mkdtempSync(join(tmpdir(), "qg-evaluation-tools-")),
		);
		roots.push(trusted);
		writeFileSync(join(trusted, "package-lock.json"), "trusted lock\n");
		for (const pkg of [
			"typescript",
			"@types/node",
			"undici-types",
			"@biomejs/biome",
		]) {
			mkdirSync(join(trusted, "node_modules", pkg), { recursive: true });
			writeFileSync(
				join(trusted, "node_modules", pkg, "package.json"),
				JSON.stringify({ version: "1.0.0" }),
			);
		}
		const owned = await workspace();
		await populateEvaluationFixture(evaluationCase("case-001"), owned);
		const copied = await copyEvaluationToolchain(owned, trusted);
		expect(copied.lockDigest).toBe(sha("trusted lock\n"));
		expect(copied.files).toBe(4);
		expect(copied.bytes).toBe(4 * Buffer.byteLength('{"version":"1.0.0"}'));
		expect(Object.keys(copied.versions)).toHaveLength(4);
		expect(copied.contentDigest).toMatch(/^[a-f0-9]{64}$/);
		writeFileSync(join(trusted, "package-lock.json"), "x".repeat(1_048_577));
		const oversized = await workspace();
		await populateEvaluationFixture(evaluationCase("case-001"), oversized);
		await expect(copyEvaluationToolchain(oversized, trusted)).rejects.toThrow(
			"metadata exceeds",
		);
		await oversized.discard();
		writeFileSync(join(trusted, "package-lock.json"), "trusted lock\n");
		symlinkSync(
			join(trusted, "package-lock.json"),
			join(trusted, "node_modules/typescript/external"),
		);
		const other = await workspace();
		await populateEvaluationFixture(evaluationCase("case-001"), other);
		await expect(copyEvaluationToolchain(other, trusted)).rejects.toThrow(
			"regular files",
		);
		expect(existsSync(join(trusted, "package-lock.json"))).toBe(true);
		await other.discard();
		expect(existsSync(other.cwd)).toBe(false);
	});
});
