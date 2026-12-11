# Required validation proof v1

`src/pr-gate/required-validation.ts` implements the private required-runner
contract. Production dispatch builds structured calls directly from the planner.
The immutable wrapper remaps them into an owned checkout and creates the manifest
before the SDK launcher accesses credentials. The coordinator supplies the run
UUID; only explicitly injected standalone dispatch may generate its own.
A Markdown Test execution PASS cannot replace this machine-owned evidence.

The parent constructs a version-1 manifest from structured required API calls,
bound to a run UUID, full commit SHA and canonical captured checkout root.
Canonical duplicate descriptors refuse; required calls are never deduplicated.
Normalization follows the tagged safe-runner subset and returns contained,
cwd-relative literal API paths. Missing Node prebuild outputs are permitted as
literal candidates. The trusted safe API owns post-emit containment/existence
checks; phase results do not attest a second resolved path or OS argv.

The collector belongs inside `rootGuard(collector(safeTool))`. It forwards each
attempted tool invocation once and records only awaited native
completion facts; retries remain separate attempts.
Required matching calls receive the canonical admitted parameters. Additional
calls retain their original parameters, including supported filters or env,
and neither satisfy nor invalidate a required call. Their audit entries contain
bounded categories/outcomes, never arbitrary parameters, logs or errors.

Every API attempt gets a start sequence. All must settle before receipt
creation. Reconciliation uses the latest start sequence per required identity,
so a late older success cannot hide a newer failure. Selected-config Vitest
requires a trusted local collection verifier; only its guarded boolean enters
the receipt. Node prebuild requires successful native build and test phases.

Limits are 2,048 required calls, 512 KiB manifest, 4,096 attempts, 512 extras and
1,000,000 UTF-8 receipt bytes. Exhaustion refuses proof without truncation.

Reconciliation alone grants no authority. The SDK supervisor checks receipt
ordering and process-close facts, with failed ordering latched even if later
events look valid. The worker emits exactly one receipt after awaited disposal
and before the terminal answer. The parent requires independently validated
startup identity and clean close under the deadline. Provider retry and receipt
cannot mix; any admitted tool invocation forbids provider fallback. Each retry
has a fresh correlation ID and shares the coordinator run and overall deadline.

For a nonempty plan the orchestrator adapter must advertise
`validationProtocol: "required-validation-v1"` before registration or dispatch.
Its owner callbacks bind each attempt to the captured manifest, wrap exactly the
twelve admitted tools and attest trusted completion/lifecycle facts. These are
adapter observations, not SDK stdout observations. Only a clean no-tool typed
provider failure permits another attempt. Missing capability is NOT_RUN; this
contract does not claim compatibility with older external orchestrator runtimes.
An empty plan needs no new receipt callback; the parent derives applicability.

Both bridges still require captured integrity, cleanup and the final dispatch
checks before authorization. Cancellation uses bounded TERM and KILL grace. An
unconfirmed child, even without a PID, retains its checkout and a private cleanup
lifetime. The coordinator shows cleanup pending and refuses a successor until
actual close and disposal/checkout cleanup settle. Abort does not remove the
eventual-close notifier. Session shutdown drops authority and suppresses delivery.
A late close can release resources, never authorize the failed review.

Run inert contracts with `npx vitest run test/required-validation.test.ts test/orchestrator-validation.test.ts`. SDK worker tests exercise private IPC;
the optional installed-SDK contract checks actual supported SDKs with fabricated
keys/tools and simulated HTTP. None of those inert checks measures review quality.
