// No parent LLM turn: only the explicitly loaded private owner command.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { validEvaluationOwnerFrame } from "../dist/pr-gate/review-evaluation-wire.js";

export { validEvaluationOwnerFrame };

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
		const decoder = new StringDecoder("utf8");
		child.stdout.on("data", (chunk) => {
			buffer += decoder.write(chunk);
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
