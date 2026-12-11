// No parent LLM turn: only the explicitly loaded private owner command.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { parseEvaluationRecord } from "../dist/pr-gate/review-evaluation-results.js";

const objectKeys = (value, allowed) =>
	value &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	Object.keys(value).every((key) => allowed.includes(key));
const sha = (value) =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function validEvaluationOwnerFrame(value) {
	if (value?.version !== 1 || typeof value.ownershipHeld !== "boolean")
		return false;
	if (value.status === "REFUSED")
		return (
			objectKeys(value, ["version", "status", "reason", "ownershipHeld"]) &&
			["OWNER_COMMAND_REFUSED", "OWNER_RUN_REFUSED"].includes(value.reason)
		);
	if (
		value.kind !== "TUNING_SMOKE_ONLY" ||
		value.requestedCases !== 2 ||
		value.heldoutModelCases !== 0
	)
		return false;
	if (value.status === "REFUSED_OUTPUT_BUDGET")
		return objectKeys(value, [
			"version",
			"kind",
			"status",
			"ownershipHeld",
			"requestedCases",
			"attemptedCases",
			"heldoutModelCases",
			"stopped",
			"aggregateCost",
		]);
	if (
		!objectKeys(value, [
			"version",
			"kind",
			"ownershipHeld",
			"heldoutModelCases",
			"requestedCases",
			"attemptedCases",
			"stopped",
			"cases",
			"aggregateCost",
		]) ||
		!Array.isArray(value.cases) ||
		value.cases.length > 2 ||
		value.attemptedCases !== value.cases.length ||
		typeof value.stopped !== "boolean" ||
		(!value.stopped && value.cases.length !== 2)
	)
		return false;
	for (const [index, item] of value.cases.entries()) {
		if (
			!item ||
			item.caseId !== ["case-001", "case-008"][index] ||
			![0, 1].includes(item.workerAttempts) ||
			typeof item.cleanupConfirmed !== "boolean"
		)
			return false;
		if (item.status === "REFUSED_OUTPUT_BUDGET") {
			if (
				!objectKeys(item, [
					"caseId",
					"runId",
					"status",
					"workerAttempts",
					"cleanupConfirmed",
				])
			)
				return false;
			continue;
		}
		if (
			!objectKeys(item, [
				"caseId",
				"runId",
				"configurationSha256",
				"modelPolicy",
				"result",
				"refused",
				"cleanupConfirmed",
				"workerAttempts",
				"elapsedMs",
				"prompt",
				"sdk",
				"transport",
				"nativeValidation",
				"outcome",
				"toolchain",
				"terminalUsage",
				"aggregateCost",
			]) ||
			(item.result &&
				(!parseEvaluationRecord(item.result) ||
					item.result.caseId !== item.caseId))
		)
			return false;
		const shapes = {
			modelPolicy: ["authorIdentity", "sha256"],
			prompt: [
				"taskChars",
				"systemChars",
				"combinedChars",
				"taskBytes",
				"systemBytes",
				"taskSha256",
				"systemSha256",
			],
			sdk: [
				"sdkVersion",
				"model",
				"correlationId",
				"hashes",
				"nodeSha256",
				"toolSha256",
				"guardSha256",
				"evaluationDigest",
			],
			transport: [
				"version",
				"configurationDigest",
				"requestCount",
				"sentRequests",
				"requestBytes",
				"foreignCount",
				"refusal",
				"restored",
				"networkContained",
				"transportCompleteness",
			],
			nativeValidation: [
				"planDigest",
				"version",
				"status",
				"requiredCount",
				"completedCount",
				"failedCount",
				"missingCount",
				"additionalCount",
				"attemptCount",
			],
			outcome: [
				"observedMarkdownStatus",
				"reviewStatus",
				"validationStatus",
				"scopeStatus",
				"blockingFindingCount",
				"publishEligible",
			],
			toolchain: ["lockDigest", "contentDigest", "files", "bytes", "versions"],
			terminalUsage: ["scope", "value"],
		};
		for (const [key, allowed] of Object.entries(shapes))
			if (item[key] !== null && !objectKeys(item[key], allowed)) return false;
		if (
			item.sdk &&
			(!objectKeys(item.sdk.model, ["provider", "id"]) ||
				!objectKeys(item.sdk.hashes, [
					"auth",
					"models",
					"settings",
					"sessions",
					"extensions",
					"sdk",
				]) ||
				!Object.values(item.sdk.hashes).every(sha))
		)
			return false;
		if (
			item.toolchain &&
			(!sha(item.toolchain.lockDigest) ||
				!sha(item.toolchain.contentDigest) ||
				!item.toolchain.versions ||
				Object.entries(item.toolchain.versions).some(
					([name, version]) =>
						name.length > 128 ||
						!/^[A-Za-z0-9_@/.-]+$/.test(name) ||
						typeof version !== "string" ||
						!/^[0-9A-Za-z.+-]{1,64}$/.test(version),
				))
		)
			return false;
	}
	return true;
}

export async function runPrivateEvaluation(qualityRoot, safeRoot) {
	return await new Promise((resolve, reject) => {
		const child = spawn(
			"pi",
			[
				"--no-extensions",
				"-e",
				join(qualityRoot, "src/pr-gate/review-evaluation-owner.ts"),
				"-e",
				join(safeRoot, "src/extensions/safe-command-tools.ts"),
				"-e",
				join(safeRoot, "src/extensions/secret-guard.ts"),
				"--no-approve",
				"--no-mcp",
				"--no-skills",
				"--no-context-files",
				"--no-session",
				"--offline",
				"--tools",
				"read,grep,find,ls,git_inspect_safe,run_biome,run_vitest,run_typecheck,run_pytest,run_cargo_test,run_node_test,run_ruff",
				"--mode",
				"rpc",
			],
			{
				cwd: qualityRoot,
				env: { ...process.env, PI_OFFLINE: "1" },
				stdio: ["pipe", "pipe", "ignore"],
			},
		);
		child.stdin.on("error", () => {
			if (!result) refused = true;
		});
		let buffer = "",
			result,
			refused = false;
		const send = (command) => {
			if (!child.stdin.destroyed)
				child.stdin.write(
					`${JSON.stringify({ type: "prompt", message: command })}\n`,
				);
		};
		const timeout = setTimeout(() => {
			refused = true;
			send("/__qg-evaluation-cancel");
		}, 600000);
		let closeTimer;
		child.once("spawn", () => send("/__qg-evaluation-start"));
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString();
			if (Buffer.byteLength(buffer) > 262144) {
				refused = true;
				buffer = "";
				send("/__qg-evaluation-cancel");
				return;
			}
			for (;;) {
				const end = buffer.indexOf("\n");
				if (end < 0) break;
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				let event;
				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}
				if (
					event.type !== "message_end" ||
					event.message?.customType !== "qg-evaluation-result"
				)
					continue;
				if (result) {
					refused = true;
					continue;
				}
				const value = event.message.details;
				const encoded = JSON.stringify(value);
				if (
					typeof encoded !== "string" ||
					Buffer.byteLength(encoded) > 65536 ||
					!validEvaluationOwnerFrame(value)
				) {
					refused = true;
					send("/__qg-evaluation-cancel");
					continue;
				}
				result = value;
				clearTimeout(timeout);
				if (value.ownershipHeld) return; // Retain the owner process for diagnosis.
				child.stdin.end();
				closeTimer = setTimeout(() => child.kill("SIGTERM"), 15000); // All owned resources settled first.
			}
		});
		child.once("error", () => {
			clearTimeout(timeout);
			clearTimeout(closeTimer);
			reject(Error("Private evaluation owner unavailable."));
		});
		child.once("close", () => {
			clearTimeout(timeout);
			clearTimeout(closeTimer);
			if (!result || refused || result.ownershipHeld)
				reject(Error("Private evaluation incomplete or ownership unknown."));
			else resolve(result);
		});
	});
}
