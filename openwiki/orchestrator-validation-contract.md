# Orchestrator validation contract v1

The private validation helpers participate in production required-validation
checks. Dispatch uses `validation-plan.ts` to transport the structured planner
calls and `validation-runtime.ts`'s `matchesRequiredValidationProof` to check
required evidence before its existing PASS decision. The matcher never stamps
a token. The SDK worker and orchestrator callbacks both use the existing
`collectedRequiredFile` verifier for selected-config Vitest evidence.

`orchestrator-validation.ts` binds an owned manifest to fresh attempt epochs,
wraps exactly twelve admitted tools and forbids retry after any tool invocation.
Only a clean typed no-tool provider completion permits a new epoch. Duplicate
current callbacks invalidate proof; old-epoch completion is inert. The common
collector and receipt observer remain the native-call and lifecycle boundary.
Private symbols carry owner evidence and cleanup lifetimes, never model JSON.

Teardown signals cancellation, waits 5 seconds, forces termination and waits
another 5 seconds. A rejected or unresolved actual-close notifier retains a
private lifetime; it does not prove closure. Confirmed close precedes disposal,
and the eventual notifier survives the original review abort. The immutable
wrapper retains unconfirmed checkouts and the coordinator holds its active slot.

Nonempty orchestrator plans require the owner adapter's `required-validation-v1`
capability. Missing capability refuses before registration or follow-up. Older
adapters retain the zero-plan path; the new callback contract does not establish
compatibility with an external runtime. See [production proof and trust boundaries](required-validation-proof.md).

The contract tests use inert owner tools and lifecycle ports. SDK worker tests
exercise receipt tampering through private IPC; the optional compatibility
script tests actual supported SDKs with fabricated keys/tools and simulated HTTP.
These tests do not measure model review quality or authorize publication.
