# Required validation proof foundation (inactive)

`src/pr-gate/required-validation.ts` is a private foundation for required-runner
evidence. It currently has **no production callers**. It changes no bridge,
report, PASS token, tool policy or default behavior. Its tests use inert trusted
tool ports, not an SDK, provider or real validation process.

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

Reconciliation alone grants no authority. An inert supervisor observer also
checks event ordering and process-close facts, with failed ordering latched even
if later events look valid. It requires an independently validated startup
identity, receipt before terminal answer and clean close under the deadline.
Provider-retry classification remains a separate supervisor check; retry and
receipt cannot mix. Activation must install these components, emit the receipt
after awaited disposal, and verify captured-checkout integrity and cleanup.
Unsupported orchestrator adapters must fail closed for
nonempty plans. Empty-plan applicability is derived by the parent. These
production integrations remain a separate required change; this foundation
does not complete the validation-proof feature.

Run the inert contracts with `npx vitest run test/required-validation.test.ts`.
