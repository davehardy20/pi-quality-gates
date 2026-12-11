/** Explicit CLI extension only; the normal package never registers this port. */
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	createEvaluationSmokeRunner,
	evaluationOwnershipHeld,
} from "./review-evaluation-runner.js";

export function registerEvaluationOwner(
	pi: ExtensionAPI,
	root: string,
	makeRunner = createEvaluationSmokeRunner,
) {
	const run = makeRunner(root, pi);
	const controller = new AbortController();
	let used = false;
	let completion: Promise<void> | undefined;
	const send = (details: unknown) =>
		pi.sendMessage(
			{
				customType: "qg-evaluation-result",
				content: "Private evaluation finished; inspect the bounded result.",
				display: false,
				details,
			},
			{ triggerTurn: false },
		);
	pi.registerCommand("__qg-evaluation-start", {
		description: "Private owner evaluation; not a model tool",
		handler: async (args: string, ctx: ExtensionContext) => {
			if (args.trim() || used) {
				await completion; // A duplicate command cannot announce settlement early.
				send({
					version: 1,
					status: "REFUSED",
					reason: "OWNER_COMMAND_REFUSED",
					ownershipHeld: evaluationOwnershipHeld(),
				});
				return;
			}
			used = true;
			completion = Promise.resolve()
				.then(() => run(ctx, controller.signal))
				.then((result) => {
					send(result);
				})
				.catch(() => {
					send({
						version: 1,
						status: "REFUSED",
						reason: "OWNER_RUN_REFUSED",
						ownershipHeld: evaluationOwnershipHeld(),
					});
				});
		},
	});
	pi.registerCommand("__qg-evaluation-cancel", {
		description: "Cancel private owner evaluation and await cleanup",
		handler: async () => {
			controller.abort();
		},
	});
	pi.on("session_shutdown", async () => {
		controller.abort();
		await completion;
	});
	return { completion: () => completion };
}
export default function evaluationOwner(pi: ExtensionAPI) {
	registerEvaluationOwner(pi, fileURLToPath(new URL("../..", import.meta.url)));
}
