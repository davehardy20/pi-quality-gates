<!-- markdownlint-disable MD013 MD022 MD031 MD032 -->

# Testing

## Commands

```bash
npm run typecheck   # tsc --noEmit — type-check only
npm run lint        # biome check src test — lint/format gate over the whole src/ and test/ trees (same scope as CI)
npm run test        # vitest run — run all tests once (CI mode)
npm run test:watch  # vitest — watch mode
npm run build       # tsc -p tsconfig.build.json → dist/
npm run mutation    # stryker run — mutation testing (see below)
npm run audit       # npm audit --audit-level=high — enforced in CI when a lockfile exists
```

**Stryker mutation testing**: `stryker.config.json` runs the Vitest runner against `src/**/*.ts` (per-test coverage analysis, thresholds 60/80, no `break`). Its explicit `forks` pool matches ordinary Vitest's process isolation: the managed-LSP fixtures change `HOME`, and Node's native home-directory lookup does not follow worker-thread environment changes. Stryker's default thread pool can therefore read the real host registry instead of the fixture registry. Retain the fork pool and the fixture's fresh-diagnostic assertions. Mutation testing is expensive (full suite per mutant) — run it locally for targeted CRAP-risk work, not on every change. It ignores `dist`, `coverage`, `node_modules`, `.seeds/**` and `.omo/**`.

Formatting/linting is via Biome **2.6.11** (exact package pin and matching `/biome.json` schema); the `npm run lint` script runs `biome check src test`, checking the whole `src`/`test` trees — the same scope CI checks. PR-review Biome validation is not this gate: review proposes `run_biome` over the existing changed supported JS/TS/JSON/JSONC files, scoped by the repository's own Biome `files.includes` (see [Biome scope in PR-review validation](review-biome-scope.md)). Required typechecking stays whole-project per discovered `tsconfig.json`. The owner shared baseline belongs in `~/.pi/toolchain.json`; declared project dependencies retain precedence unless an owner override is explicit. Inspect persisted tool provenance when diagnosing contradictory results.

Runtime: Node **>=22.19.0** (`package.json` engines). Development dependencies pin `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` at exact **1.9.1**; the reviewer SDK admission list accepts exact 1.3.0, 1.7.0, 1.9.0, 1.9.1 or 1.10.0 installations (see [PR Gate](pr-gate.md)). `package.json` also carries npm `overrides` (cross-spawn, minimatch, katex, qs) to keep the audit graph clean — CI enforces `npm run audit` when a lockfile is present, so keep overrides in sync with any dependency bump.

Markdown formatting stays with markdownlint; Biome's new Markdown formatter is disabled so it does not rewrite review templates. Preserve the lockfile's existing two-space indentation when updating dependencies. Biome treats lockfiles as protected files and cannot format them, even with an explicit path or formatter override.

### Dependency update policy

Dependabot proposes weekly dependency updates, with separate Vitest/coverage, Pi SDK and Stryker groups so coupled packages stay together, including major updates. Stryker's Vitest runner requires the matching core version; qualify upgrades together with a targeted mutation run. Other minor/patch updates share the `routine-updates` group; their major updates remain individual review items. The five-PR limit bounds simultaneous version-update PRs, not the lifetime number: more proposals can appear after an earlier batch is merged or closed. Future grouped update PRs are expected while weekly monitoring is enabled.

TypeScript major version updates are ignored until a separate migration is qualified: TypeScript 7.0 removes the JavaScript compiler API used by the compiled-Node, Biome-resolution and reviewer-SDK fixtures. Keep the current TypeScript 5.9 compiler and its API coverage rather than removing those tests to accept an incompatible bump. Patch/minor updates and security alerts remain enabled.

### Optional SDK authentication contract

`test/reviewer-sdk-auth-check.test.ts` runs the contract script against fabricated SDK modules only; ordinary Vitest never imports an installed SDK for this coverage.

`scripts/reviewer-sdk-auth-check.mjs` is a separate, optional check of a trusted installed SDK **1.3.0, 1.7.0, 1.9.0, 1.9.1 or 1.10.0**. Obtain explicit approval before running `node --test scripts/reviewer-sdk-auth-check.mjs`; `PI_REVIEWER_SDK_ROOT` can select another trusted installation. It clears ambient credential variables, supplies fabricated in-memory keys, disables catalog refresh/networking, and scans its private temporary directory while keys are bound and after removal. Scan limits or symlinks fail closed. It creates no reviewer session or PASS token and requests no model stream.

These are bounded persistence checkpoints, not proof against transient writes or an OS sandbox. They do not establish live-provider compatibility, startup-canary admission or Gondolin acceptance. The installed-SDK command is not part of normal CI and requires separate authorization.

### Optional SDK session compatibility contract

`scripts/reviewer-sdk-compat-check.mjs` runs the production SDK worker against a
trusted installed SDK, with inert safe-tool/context-policy fixtures and an
OpenAI-compatible simulated provider transport. `npm run test:sdk-compat` builds the current parent code and runs
both optional SDK contracts; select the installation with
`PI_REVIEWER_SDK_ROOT=/absolute/path/to/pi-coding-agent`. Authorization to test an
SDK upgrade covers these isolated checks; they are not part of ordinary Vitest
or CI runs. Admission tests using fabricated SDK modules are not a substitute
for this installed-SDK contract. Pi 1.10.0 admission is reviewer-only; keep the
evaluation harness's separate version checks unchanged until its own
`test:evaluation-compat` contract has been validated for that installation.

The child receives no ambient credentials or HOME, uses private settings and
sessions, and refuses real socket connections. The simulated provider asserts
the exact twelve advertised tools (no implicit `api`, discovery, edit or shell
tools), no discovered AGENTS context, successful read/safe-tool execution,
rejection of a safe-tool call outside the captured root, and rejection of a
hallucinated `bash` call. It also checks the admitted SDK's awaited listener/tool-event boundary used for linter initialization backpressure. It then returns a fixed report through the real SDK's
stream/event lifecycle and checks successful worker completion and the exact
reported SDK version. A poison project extension and discarded safe-tools
lifecycle hook detect ambient loading. No real safe command, provider request or
PASS-token stamping occurs. The worker contract passes real SDK events through
the production parent supervisor, checks selected-terminal provenance, private
assessment round-trips for failed/missing proof, and separate assessment and
PASS/FAIL/NOT_RUN native status. Live provider/installed-extension smoke tests remain
separate; the held startup harness remains unchanged.

## Framework

Managed LSP tests use the same `host-node-tool-cases.json` conformance fixture as the doctor foundation. `test/managed-lsp-command.test.ts` covers exact official layouts, Pyright physical pairing, raw project/.bin aliases, no-follow bounded manifests, preserved arguments and unmanaged routes, disabled/custom authority, invalid-registry no-install, stripped loader/credential environment and distinct package/protocol evidence. Valid versionless diagnostic arrays remain available in the display cache, but their publications have no version and cannot satisfy the current-evidence gate. The JSON-RPC regression covers versionless findings and clean publications, invalid versions and payloads, alongside exact-version coverage. Real JSON-RPC fixtures exercise initialization and current-version diagnostics through the existing client/service lifecycle; protocol versions may be absent and are never inferred from Node. The existing lifecycle/deadline/current-diagnostic suite remains required. No runtime package installation is added.

Managed Ruff qualification is a required step of the existing Node CI job. It installs `ruff==0.17.7` as a test dependency into a venv outside the checkout, locates its actual native payload using official distribution metadata (`scripts/locate-native-ruff.py`), and runs `node scripts/ruff-native-smoke.mjs /absolute/native/ruff` after building. The smoke verifies actual native identity before registering it, findings/clean/tool errors, project required-version policy, baseline drift, persisted provenance and both identical-custom/default routing orders. It does not install or upgrade runtime tools. Locally, use a trusted native Ruff0.17.7 payload for this command. Unit regressions cover absent/invalid/new registries, inert future metadata, owner/file modes, project aliases, script rejection, cancellation and legacy custom execution.

- **Vitest 5.1.2** with matching **@vitest/coverage-v8 5.1.2** — both packages are pinned exactly. All tests use explicit imports: `import { describe, expect, it } from "vitest"` (with `vi` for mocking).
- Globals are available via `tsconfig.json` types: `["node", "vitest/globals"]`, but explicit imports are used everywhere.
- Config: `/vitest.config.ts` — Node environment, no aliases or coverage settings. Retains all Vitest defaults and explicitly excludes `**/dist/**`, `.seeds/**` and `**/.stryker-tmp/**`; Vitest 4 no longer excludes `dist` by default. Leftover Stryker sandboxes must not duplicate or execute copied tests during ordinary runs.

`test/review-brief.test.ts` covers strict explicit/prepared/context precedence,
branch history limits, honest unknowns, UTF-8 bounds and literal hostile data.
Coordinator and command/tool tests check admission ordering and branch storage;
real host-template and orchestrator relay tests preserve a complete 16 KiB brief
or refuse before dispatch when the complete prompt cannot fit.

## Mocking strategy

**No `vi.mock()` module mocking is used anywhere.** All mocking is manual via **dependency injection**:

- Production functions accept a deps/options object with injectable implementations.
- Tests provide fake implementations inline.
- `vi.fn()` is used for individual function spies (e.g., `setStatus`, `dispatch`, `runAttempt`).
- Mock Pi APIs are built with `createMockPi()` factory functions returning `{ pi, commands, messages }` or `{ pi, handlers }`.

This is a deliberate architectural choice — modules expose `__test__` namespaces for otherwise-private functions, and factory functions accept injectable dependencies.

## Conventions

| Convention | Details |
| --- | --- |
| **File naming** | `<topic>.test.ts` — flat in `/test/`, no subdirectories |
| **Suite naming** | `describe("<module-name>: <function>")` or `describe("<feature name>")` |
| **Test naming** | `it("<imperative or declarative statement>")` — behaviour-focused |
| **No `.spec.ts`** | All tests use `.test.ts` suffix |
| **No test setup files** | Each file manages its own lifecycle (`beforeEach`/`afterEach`) |
| **Imports** | From `../src/` using `.js` extensions (NodeNext resolution) |
| **Indent** | Most files use tabs; 4 specific test files use 2-space indent per `biome.json` override |

Files with 2-space indent (biome.json override):
- `test/linter-cli-adapter.test.ts`
- `test/pr-gate-gate-decision.test.ts`
- `test/pr-gate-integration.test.ts`
- `test/pr-gate-push-gate-hook.test.ts`

## Test file map

### Linter tests

`test/biome-config.test.ts` checks the exact Biome pin/lock/schema agreement and Markdown formatting ownership while keeping source linting and formatting enabled.

`test/vitest-package-contract.test.ts` checks exact paired Vitest/coverage pins, every resolved Vitest/coverage/mocker copy, and removal of Tinypool after the Vitest 4 pool migration. Review this contract alongside the dependency graph when upgrading again. `test/vitest-discovery.test.ts` exercises real discovery without importing fixtures: legitimate tests remain visible while archived Seeds tests, dependencies and built output stay excluded. Temporary roots are canonicalized before discovery so macOS symlink aliases do not change path comparisons.

| File | Type | Coverage |
| --- | --- | --- |
| `test/index.test.ts` | Unit + integration | Post-turn linter file detection, arg tokenization, JSONC config parsing, markdownlint formatting, summary-first message building, sidecar write/recover, built-in ignored file filtering, path utilities, reviewer helpers (`buildReviewerPiArgs`, `parseReviewReport`, `capDiff`, `extractOriginalTask`), reviewer-skip logic. Uses `__test__` export from `src/linter/index.js`. |
| `test/linter-linux-process-group.test.ts` | Integration | Portable process-state parsing and refusal cases; real Linux subreaper/zombie contract via `scripts/linter-linux-zombie-check.mjs` on Linux CI. |
| `test/linter-owned-command.test.ts` | Integration | Runner and real orchestrator shutdown: output bounds, abort, TERM resistance, inherited pipes, unconfirmed POSIX settlement and successor quarantine. Windows descendants remain unverified. |
| `test/linter-cli-adapter.test.ts` | Unit | CLI adapter working-directory resolution and `gofmt` finding normalization. Creates temp dirs with `mkdtempSync`. Uses `__test__` from `src/linter/adapters/cli.js`. |
| `test/linter-go-adapter.test.ts` | Unit | Default `.go` routing and Go adapter composition of `gofmt -l` with module-scoped `go vet ./...`, including merged findings and tool errors. |
| `test/linter-validation-scope.test.ts` | Integration | Foreign/project diagnostics, parent/leaf symlink/FIFO/oversize excerpt refusal and display bounds. |
| `test/linter-pipeline.test.ts` | Integration | Full linter pipeline — markdownlint execution, CLI linters, project-root/workspace modes, multi-file grouping, checked/skipped coverage, tool-error handling, code excerpts, outcome merging, LSP adapter independence. Creates real executable fake linter scripts. |
| `test/markdownlint-characterization.test.ts` | Integration | **Characterization tests** locking byte-level output of `runMarkdownlint`, `formatMarkdownlintResults`, and adapter `.run()`. Designed to be unmodified during refactoring. File header documents the refactor invariant. |
| `test/post-turn-linter-coverage.test.ts` | Unit/integration | Verifies the orchestrator reports actual checked and skipped files instead of counting every queued path as checked. |
| `test/post-turn-linter-state.test.ts` | Unit/integration | Unresolved-check persistence across turns/branch restore, cooldown queue draining, per-file finding retention, clean-cache discipline and status-message `unresolvedFiles` reporting. |
| `test/post-turn-linter-fix-prompt.test.ts` | Unit/integration | Verifies fix prompt instructs agent to continue active task. Uses `createLinterOrchestrator` with fully-mocked deps. Simulates full lifecycle: `initialize` → `onToolExecutionEnd` → `onTurnEnd`. |
| `test/sidecar.test.ts` | Integration | Secret redaction, sidecar write with metadata, recovery modes (metadata/preview/slice/full), session ID derivation, recovery arg parsing, env-var sidecar directory. Real filesystem I/O. |
| `test/lsp-auto-installer-characterization.test.ts` | Characterization | `installLanguageServer` observable fallback chain: existing binary, rustup for rust-analyzer, `go install` for gopls, npm global install, local project install (lockfile-detected package manager: bun/pnpm/yarn/npm), undefined on unsupported/failed. Skipped on Windows; controls `PATH` with temp dirs and fake executables. |

Linter remediation regressions: `linter-config-validation.test.ts` covers typed bounds, config precedence, nonregular/oversize input, no credential/value echo and safe recovery. `linter-overflow-ledger.test.ts` covers persistent bounded epochs, concurrent transitions, digest-bound replay, hard limits and retirement debt; state tests cover 1,001-file drains, hard-cap recovery with later mutations, root/session restore and confirmed deletion versus access failure. `linter-lsp-evidence.test.ts` runs controlled real JSON-RPC servers for fresh/empty/stale/versionless/malformed publication, close/reopen versions, crashes, deadlines and TERM-resistant cleanup. `lsp-service-lifecycle.test.ts` checks a background caller cannot inherit a legacy pending startup/install. No provider/network call is needed for these tests.

An isolated real Pyright 1.1.409 smoke on Node22.24.0 with Docker networking disabled produced a versioned type finding, then a fresh empty publication after correction, and confirmed process cleanup. This establishes that installed server's exercised behavior, not every LSP server; versionless servers remain deliberately unverified.

### PR gate tests

| File | Type | Coverage |
| --- | --- | --- |
| `test/pr-gate-gate-decision.test.ts` | Unit | Push gate verdicts: allow/block/escalate/noop. Exhaustive `decidePushGate` testing with factory `makeReport(overrides)`. Security escalation: only CRITICAL + security triggers; CRITICAL + correctness goes to fix loop. |
| `test/pr-gate-push-gate-hook.test.ts` | Unit/integration | `tool_call` interceptor: registration, non-gated pass-through, push/pr_create gating, stale sha, fail-safe (throwing/empty HEAD), disable config, action allowlist, observation vs stamping separation. |
| `test/pr-gate-integration.test.ts` | Integration | End-to-end push gate cycle: block → review PASS → token stamped → allow → new commit → block again. Fix-loop and escalation scenarios. Uses real `decidePushGate` + `createPassTokenStore` + `registerPushGateHook`. Does NOT spawn a real reviewer child. |
| `test/pr-gate-pass-token-store.test.ts` | Unit | Token store CRUD: stamp, has, get, invalidate, clear, idempotency, defensive rejections. Uses `@ts-expect-error` for wrong `reportStatus`. |
| `test/pr-gate-pr-review-config.test.ts` | Unit | Reviewer tool policy: no forbidden tools granted, bash blocked, specific safe tools present. Tests `assertPrReviewerToolPolicy()`. |
| `test/pr-gate-pr-review-dispatch.test.ts` | Integration | Review dispatch flow: PASS stamping, missing/failed test execution blocking, ISSUES fix instruction, CRITICAL escalation, already-passed fast-path, HEAD resolution failure, linter-not-clean guard, no-files-changed guard, unparseable report, explicit base ref, re-review override. Uses dependency-injected mocks. |
| `test/pr-gate-auto-review-trigger.test.ts` | Unit | Auto-review decision logic: all six gating conditions. Includes regression test for sticky guard (failed review must not loop). Captures `turn_end` handlers from mock `pi.on()`. |
| `test/pr-gate-index-commands.test.ts` | Unit/integration | Extension entry point: slash command + `pr_review` tool registration, status display, linter-clean precondition, UI status updates, command/tool coordinator parity. Uses `createMockPi()`/`createMockContext()` factories. |
| `test/pr-gate-no-tests.test.ts` | Inert integration | Zero-call plan rendering, explicit `NOT_APPLICABLE` parsing and exact-HEAD stamping; required/missing/failed/incomplete validation still blocks, bridge-supplied counts cannot waive required calls, and truncated coverage still blocks. |
| `test/pr-gate-test-execution.test.ts` | Unit + integration | Project ecosystem detection, test command recommendation, plan formatting. Tests against real project root. Creates temp dirs with `go.mod`. |
| `test/pr-gate-python-partitions.test.ts` | Unit | Trusted global partition policy, literal selector and path safety, complementary full-scope plans, unchanged defaults/targeted checks and per-call/aggregate budgets. Fabricated projects/settings only. |
| `test/pr-gate-python-partition-dispatch.test.ts` | Inert integration | Complete partition and Ruff plan through dispatch, host task rendering and fake orchestrator ports; incomplete lint reports and excessive total budgets block PASS. No real SDK, reviewer, credentials or Git. |
| `test/path-containment.test.ts` | Unit | Shared `isWithinDirectory` lexical containment contract and its `displayPath` consumption; only the CLI linter adapter and `displayPath` import `isWithinDirectory`. |
| `test/pr-gate-ruff-validation.test.ts` | Unit | Required existing-file Python lint across ecosystems; deleted, excluded, unsafe and symlink paths; JSON arguments; closed/legacy tool grants and active prompts. No Ruff execution. |
| `test/pr-gate-workspace-validation.test.ts` | Unit | Fabricated pnpm/npm/Yarn workspace fixtures: package-local runners/loaders, all-project typechecking, missing project coverage, JSON argument rendering, trusted timeout keys, metadata/path safety and discovery bounds. |
| `test/reviewer-startup-canary.test.ts` | Unit | Inert startup/bind/dispose ports; closed resources, no model/tools/extensions, authority/time/cancellation and awaited cleanup. No SDK import. |
| `test/reviewer-startup-adapter.test.ts` | Unit | Six exact structural Pi 1.3.0 module ports, own-property ABI checks, receiver preservation and redacted refusal. Fabricated namespaces only. |
| `test/reviewer-startup-loader.test.ts` | Cold-child fixture | Disposable Node children: pinned ESM/CommonJS/native TypeScript, changed/unlisted sources, sticky caught denials, builtin lookup and denied permissions. No installed Pi import. |
| `test/reviewer-startup-process.test.ts` | Unit | Parent deadlines, bounded streams, cancellation/revocation, close confirmation, PID/root retention and awaited cleanup. Fabricated child events. |
| `test/reviewer-startup-cold.test.ts` | Cold-child fixture | Fixed worker against fabricated SDK files; source/bootstrap/owner checks, poison-read denial, exact predicted trace, late-import sealing, cancellation provenance and owned-root cleanup. Not actual SDK compatibility or startup admission. |
| `test/pr-review-dispatch.test.ts` | Integration | Single focused test: dispatch surfaces sidecar path on unparsable output. |
| `test/review-coordinator.test.ts` | Unit | Shared coordinator eligibility/in-progress guard: disabled, unknown HEAD, dirty linter, already-passed, explicit base-ref re-review, in-progress dedup, PASS/escalation background messages, compact kickoff contract (no bulky content). |
| `test/pr-review-tool.test.ts` | Unit | `pr_review` custom tool: contract exposure, kickoff/already-passed/base-ref/linter/HEAD/disabled/in-progress states, no bulky details, non-deadlocking async execute. |
| `test/reviewer-sdk-auth-check.test.ts` | Fabricated child fixture | Optional auth-contract checks: active-key and post-removal persistence, nested files, bounded traversal, symlink rejection, SDK metadata and cleared ambient credentials. Never imports the installed SDK. |
| `test/reviewer-sdk-worker.test.ts` | Fabricated child fixture | Supervised SDK startup, private credential IPC, closed resources/tools, model selection, redacted failures and confirmed-close cleanup. A long ambient `TMPDIR` regression binds a real nested Unix socket under the private mode-0700 short root (POSIX only). Never imports the installed SDK or calls a model. |
| `test/reviewer-runtime-receipt.test.ts` | Unit | Public runtime-observation projection: observed fallback model, lifecycle unknowns, credential/raw-output exclusion and bounded receipt omission. Dispatch and index-command fixtures also verify exact scope binding and completion/status recovery without another review. |
| `test/reviewer-model-policy.test.ts` | Unit | Canonical model identities, trusted-author exclusions, unknown-author provenance, order preservation, no-eligible-model refusal and eligibility re-checks. |
| `test/immutable-review-checkout.test.ts` | Integration (real Git fixtures) | Captured detached-HEAD checkout: hook/filter disabling, tracked-link containment, dependency-copy separation, workspace links, integrity recheck, cleanup, unconfirmed-termination retention and pre-aborted cancellation. Dependency byte boundaries include the ordinary 84,933,216-byte executable, fixed 128 MiB/file and 1 GiB aggregate limits, deterministic source growth before/during copying, actual bytes charged before writes, final-link replacement refusal, and in-flight abort/deadline descriptor/checkout cleanup. Uses real Git/filesystem fixtures and injected filesystem reads; no timing sleeps. |
| `test/reviewer.test.ts` | Unit | Report parser: well-formed report, malformed test execution status, missing marker, case-insensitivity, embedded-in-large-output (500KB prefix). |
| `test/review-scope-command-safety.test.ts` | Integration (real Git fixtures) | Literal metacharacter refs and file paths across scope helpers, commit resolution and fail-closed Git errors without shell expansion. |
| `test/dependency-compatibility.test.ts` | Unit | Patched dependency behaviour: `minimatch` glob matching and `escapeGlob` literal-punctuation escaping, real `micromark` rendering of inline and block math (inline/display/katex classes), and disabled untrusted math hyperlinks. |

## Patterns for adding tests

### Mock Pi API
```typescript
function createMockPi() {
    const commands = new Map();
    const messages: any[] = [];
    const handlers = new Map();
    const pi = {
        registerCommand(name, def) { commands.set(name, def); },
        on(event, handler) { handlers.set(event, handler); },
        sendMessage(msg) { messages.push(msg); },
        sendUserMessage(msg) { messages.push(msg); },
        // ... other methods as needed
    };
    return { pi, commands, messages, handlers };
}
```

### Dependency injection
```typescript
// Production: factory accepts deps
const orchestrator = createLinterOrchestrator(pi, {
    existsSync: mockExists,
    loadLinterConfig: mockLoadConfig,
    createPipeline: mockCreatePipeline,
    // ...
});

// Test: provide mocks
```

### Temp directories
```typescript
beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-"));
});
afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
function makeFile(relPath, content) {
    const fullPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
    return fullPath;
}
```

### `__test__` namespace
Internal functions exposed for testing:
```typescript
// In source:
export const __test__ = { detectModifiedFilesFromToolEvent, tokenizeArgs };

// In test:
import linterTest from "../src/linter/index.js";
const { detectModifiedFilesFromToolEvent } = linterTest.__test__;
```

### Characterization tests
When locking behaviour before refactoring, add a file-level comment documenting the invariant:
```typescript
// Characterization tests for the markdownlint adapter refactor (pl-c5fc).
// These tests lock the observable output of runMarkdownlint and must
// not change during the refactor.
```

## Integration vs unit split

| Integration (real I/O or real engines) | Unit (pure logic / mocked deps) |
| --- | --- |
| `linter-pipeline.test.ts` | `index.test.ts` (partial) |
| `markdownlint-characterization.test.ts` | `pr-gate-gate-decision.test.ts` |
| `sidecar.test.ts` | `pr-gate-pass-token-store.test.ts` |
| `pr-gate-integration.test.ts` | `pr-gate-auto-review-trigger.test.ts` |
| `pr-gate-test-execution.test.ts` | `reviewer.test.ts` |
| `index.test.ts` (sidecar portions) | `pr-gate-pr-review-config.test.ts` |
| | `linter-cli-adapter.test.ts` |

## What to run before submitting changes

```bash
# Always:
npm run typecheck
npm run lint
npm run test

# `npm run lint` runs `biome check src test`, covering the whole `src`/`test` trees (the same scope CI checks).
```

If you change gate decision logic: add cases to `test/pr-gate-gate-decision.test.ts`.
If you change report format: update `test/reviewer.test.ts` and the prompt in `src/pr-gate/prompts/system.md`.
If you change adapter behaviour: add characterization-style tests following `test/markdownlint-characterization.test.ts` patterns.

### Cross-repository compiled Node contract

After building both checkouts, run the optional local contract against the
**merged** safe-tools prerequisite (supply its exact merge SHA):

```bash
PI_SAFE_TOOLS_ROOT=/path/to/pi-safe-tools \
PI_SAFE_TOOLS_EXPECTED_HEAD=<40-character-merge-sha> \
node scripts/reviewer-node-prebuild-check.mjs
```

The script refuses another safe-tools revision. It generates audited literal
Git fixtures, creates the normal owned captured checkout, plans the emitted
Node call and executes the actual built safe runner. It asserts fresh output
exists only in that checkout, source bytes remain unchanged, and a compiler
failure records tests as `not-run`. A direct JavaScript test also consumes a
fresh compiled TypeScript module in the captured checkout. Ambiguous shadowed
and import-reachable JS fixtures prove planning refuses; separate control calls
show emitted and original entries can have different outcomes. Output records revision IDs and bounded
phase evidence. It does not install dependencies, call a model or publish.
This optional integration supplements the deterministic planner tests; run it
again against merged source for acceptance.

### Required-validation contracts

`npx vitest run test/required-validation.test.ts test/orchestrator-validation.test.ts`
exercises manifest, collector, reconciliation, callback and lifecycle contracts
with fabricated trusted tool ports. Worker IPC, dispatch and owned-checkout tests
cover enforcement at their respective boundaries, including a prose-only PASS,
missing/wrong/duplicate receipts and unconfirmed termination. The optional SDK
compatibility script checks receipt ordering, a missing required call, failed
Node phases and no-tool retry against the actual selected SDK. See
[required validation proof](required-validation-proof.md) for the trust boundary
and bounds. Inert adapter tests do not prove an external runtime implements v1.

### Outcome and assessment lifecycle regressions

`review-outcome.test.ts` covers native-proof status, blocking counts, honest
scope/identity and exact-token/state cache binding. `review-observations.test.ts`
checks the selected-terminal lifecycle predicate, UTF-8 cap, once-redacted exact
bytes and private file permissions/digests. `review-assessment-retention.test.ts`
combines PASS/ISSUES assessments with native FAIL/NOT_RUN, checks complete tails
beyond the UI preview, and proves raw/stderr/overflow paths cannot restore an
assessment. `review-coordinator-retention.test.ts` exercises cancellation between
dispatch and delivery, shutdown disposal and failed-cleanup slot ownership.
SDK launcher/worker tests cover wrong identity, earlier/final messages and byte
bounds; actual installed-SDK contracts remain separate from fabricated fixtures.

### Closed terminal supervision

The SDK supervisor accepts one successful selected terminal assistant answer,
with confirmed close, identity and lifecycle. It caps terminal text at 262,144
UTF-8 bytes before and after redaction, parses those same bytes once, and rejects
multiple terminal answers or byte overflow. Private assessment facts are bound
to their exact immutable producer object; structural copies cannot establish
redaction provenance at the assessment writer. These facts grant no token.

Production dispatch projects these private facts into non-authorizing outcomes;
see [the outcome workflow](agent-review-workflow.md#read-the-separate-parent-outcome).
The host path retains proof-blocked supervised assessments privately; unsupported
orchestrator terminal provenance remains unavailable in v1.

### Optional evaluator transport contract

`npm run test:evaluation-compat` builds and exercises the owner-only bounded
SDK evaluation launcher. Select a trusted admitted SDK with
`PI_REVIEWER_SDK_ROOT=/absolute/path/to/pi-coding-agent`. This isolated optional
contract uses fabricated keys, inert tool sources, simulated HTTP and denied
real sockets; it never calls a provider or runs the live quality corpus.

Positive cases verify the actual SDK request ceiling (8192 becomes 4096; 1024
stays 1024), copying model metadata after authentication, the twelve closed
tools, root restrictions, response/error identity and fetch restoration.
Negative probes are fixed code in one existing inert contract tool during a
real SDK tool turn. They deliberately issue over-budget or unsupported requests;
they do not claim that the SDK normally generates those malformed requests.
Unknown body/ceiling/path shapes and redirects refuse before further transport.
Foreign fetch traffic delegates unchanged and makes the observation invalid.
The wrapper retains counters and fixed enums, never request/response text,
headers, URLs or credentials, and never consumes a response body.

The evaluator mode is an owner-only factory option, absent from public tools,
repository settings and the default reviewer path. It uses one lifetime budget:
20 selected requests, 128 KiB of serialized JSON per request, and a requested
completion ceiling of 4096. These limits do not measure aggregate billed cost.
Every observation states `networkContained: false` and
`GLOBAL_FETCH_ONLY_UNINSTRUMENTED_TRANSPORT_COMPLETENESS_UNKNOWN`.

An exact launcher-owned capability waits for actual/eventual worker close and
removes its private bootstrap and nested prompt subtree. Failure keeps pending
ownership with no report or terminal assessment. Normal-mode cleanup is unchanged.
An eventual evaluator owner must additionally await immutable capture cleanup,
assessment discard and its own temporary failure-directory removal before saving
sanitized results or starting a successor. Temporary diagnostic writes are possible;
there is no no-disk-writes claim. Live evaluation remains a separate opt-in step.

### Optional synthetic reviewer fixtures

`npm run test:evaluation-fixtures` builds the owner workflow and validates ten
fresh, deterministic synthetic repositories through the actual built safe-tools
runners. It makes no model requests and does not assess review quality. See
[Reviewer evaluation](review-evaluation.md) for toolchain copying, label isolation,
cleanup and the separately gated live evaluation plan.

The private evaluator can additionally receive a pathless immutable-checkout
cleanup capability through owner-only code injection. Constructor cleanup waits
for construction to settle; the wrapper exposes a second view that also waits
for all execution and integrity checks, and for the saved original child-close
promise on unconfirmed termination. Cleanup failure holds ownership and cannot
create a captured-material fact. `review-evaluation-capture-cleanup.test.ts`
exercises real Git worktrees, early failures, eager discard, cancellation,
unconfirmed close and locked-worktree cleanup failure. Normal reviewer capture
and PASS-token authority are unchanged.

`npm run test:evaluation-backend` is a separate owner contract after build. It
uses fabricated credentials and simulated HTTP with real SDK/dispatcher/capture
and actual safe validators; its output is contract evidence, never quality data.
It exercises complete execution, missing native proof with retained-assessment
cleanup, cancellation after dispatch, prompt-budget refusal before auth, bounded
CLI refusal/provenance and RPC exit/held/malformed lifetimes. The ordinary Vitest
suite covers private command and capability settlement without an installed SDK.
See [Reviewer evaluation](review-evaluation.md) before choosing the separate
live smoke command, which makes exactly two fixed tuning-case attempts.
