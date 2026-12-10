# Private orchestrator validation contract (inactive)

`orchestrator-validation.ts`, `validation-runtime.ts` and `validation-plan.ts` are private prerequisites
for required-validation activation. They have no production importers in this
change. Exporting the existing local Vitest collection verifier adds no caller
or behavior. These helpers grant no token or default bridge capability.

The callback state machine binds an owned manifest to fresh attempt epochs,
wraps exactly twelve admitted tools and forbids retry after any tool invocation.
Only a clean typed no-tool provider completion permits a new epoch. Duplicate
current callbacks invalidate proof; old-epoch completion is inert. The common
collector and receipt observer remain the native-call and lifecycle boundary.
The symbols carry private owner evidence and cleanup lifetimes, never model JSON.

Teardown signals cancellation, waits 5 seconds, forces termination and waits
another 5 seconds. A rejected or unresolved actual-close notifier retains a
private lifetime; it does not prove closure. Confirmed close precedes disposal,
and the eventual notifier survives the original review abort.

`test/orchestrator-validation-contract.test.ts` uses inert owner tools and
lifecycle ports. It does not start a reviewer, access credentials or establish
compatibility with an external runtime. The separate activation must wire both
bridges, dispatch, captured integrity/cleanup and the coordinator slot before
required-validation proof can affect PASS. See [the proof foundation](required-validation-proof.md).

The planner transport and owner proof matcher are pure private helpers with no
production callers here. Data-only fixture support prepares later activation
tests, including optional SDK receipt-tampering inputs; ordinary SDK tests keep
their existing behavior. `validation-plan-contract.test.ts` exercises transport
and fail-closed matching without authorizing any review.
