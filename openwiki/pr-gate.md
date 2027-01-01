<!-- markdownlint-disable MD013 MD032 -->

# PR Gate

Gates `git_safe push` / `gh_safe pr_create` behind a **PASS token**. The hook vetoes publishing until the current HEAD has been reviewed. A review is requested two ways, both over the **same shared coordinator**: the human `/pr-review` command, or the agent-callable `pr_review` custom tool. On PASS it stamps a token for that HEAD.

## Architecture overview

```text
Agent calls git_safe push / gh_safe pr_create
         │
         ▼
   push-gate-hook (tool_call interceptor)     ← src/pr-gate/push-gate-hook.ts
         │
         ▼
   decidePushGate                              ← src/pr-gate/gate-decision.ts
         │                              ▲
         │ hasPass(sha)?           stampPass(PASS report)
         ▼                              │
   allow / block / escalate         pr-review-dispatch.ts
         │                              │
         │                         reviewer.ts (spawn child Pi)
         │                              │
         │                         parseReviewReport
         │                              │
   /pr-review command ──────────────► dispatch ──► ReviewReport
```

**Core design principle**: The gate **only vetoes** — it never calls `gh_safe`/`git_safe` push/pr_create itself (actor separation). The main agent remains the sole publisher.

Mixed Node/Vitest packages retain per-file ownership during validation planning.
Supported literal `node --test` scripts in the owning package can claim marked
test entries through explicit package-relative file/glob selectors, even when
Vitest is a dependency. The selected declaration's single `--import` runtime is
preserved. A single `--test-concurrency=N` option is accepted when `N` is a
canonical positive decimal safe integer. This is ownership metadata only; safe
runners control execution concurrency. Split-form values remain unsupported.
An explicit declaration without an import stays native; neighbouring
Node or Vitest TypeScript files cannot add an inferred loader. Named child-package
Node declarations are checked before inheriting root runner settings, even when
the child has no `scripts.test` or local Vitest dependency. Other entries retain
the existing package fallback and Vitest config routing. Workspace cwd,
typechecks, scoped lint and per-file budgets remain.

Planning reads bounded JSON and tokenizes literal argv only; it does not execute
scripts, configs or test sources. Unsupported direct Node options/shell grammar,
unscoped directory discovery and conflicting matched runtimes retain blocked
required calls. Equivalent overlapping declarations produce one call. Complex
shell wrappers are not interpreted as ownership declarations. A blocked call
prevents reviewer invocation/PASS; model prose cannot replace trusted completion
evidence. See `node-test-ownership.ts` and `test/pr-gate-mixed-runners.test.ts`.

## Explicit repository targets

`pr_review` accepts optional `cwd` (an absolute or `~/` path), and
`/pr-review [baseRef] --cwd "/path/to/repository with spaces"` selects the same
worktree. Subdirectories resolve to its canonical Git top-level. Selection
leaves the parent session/process cwd unchanged and does not discover or load
that project's extensions. Scope, configuration, source files, HEAD and the
captured read-only validation checkout all come from the selected repository.

Current-workspace and `safeTools.trustedWorkspaceRoots` targets retain their
existing admission. Other existing non-bare Git repositories/linked worktrees
require owner-global `safeTools.allowCrossRepositoryCwd: true` in
`~/.pi/agent/settings.json` (default false). Project settings cannot enable it. Because review captures the entire Git root, trusting only a target subdirectory does not authorize its parent repository; the full root must be trusted or the owner cross-repository opt-in enabled. A session already inside that repository retains its existing review scope.
Home/filesystem root, missing/non-Git targets and trusted-root symlink escapes
are refused. Native target inspection uses fixed system Git, not target PATH.
This selector grants no publication or credential authority.

Poll with `pr_review operation=status` or `/pr-review-status`; the active or
last terminal run retains its actual `cwd`. Add `cwd`/`--cwd` to filter to a
particular repository. Cancel with `operation=cancel` or
`/pr-review-cancel [runId] [--cwd <repo>]`; a conflicting target or run ID cannot
cancel a successor. Omitted control targets use the stored run rather than the
parent session folder. One review owns the session's execution slot at a time.

PASS tokens, incremental baselines and outcome caches are independent per
canonical worktree and exact HEAD, including worktrees at the same commit.
`git_safe push` and `gh_safe pr_create` continue to resolve their explicit
`cwd` and require that target's PASS. Review completion is never publication.
The optional orchestrator reviewer bridge relays the captured checkout `cwd`
to its trusted deadline adapter and child dispatch; a result reporting another
cwd is refused. The normal host bridge remains the default.

## PASS token flow

Tokens are stored in-memory via `PassTokenStore` (`src/pr-gate/pass-token-store.ts`) — a closure over `Map<string, PassToken>` keyed by sha, within a canonical-worktree-specific gate state.

| Method | Behaviour |
| --- | --- |
| `hasPass(sha)` | Check if token exists for sha |
| `stampPass(token)` | Store token — **only `reportStatus: "PASS"` stamps**; empty/whitespace shas rejected; silently no-ops otherwise |
| `get(sha)` | Retrieve token |
| `lastPassSha()` | Sha of the most recently stamped PASS token (falls back to the newest remaining token on `invalidate`); `null` when empty. Used by **incremental review** (`incrementalReview` toggle) to scope the next review to `lastPassSha..HEAD` |
| `invalidate(sha)` | Remove token for sha. Called when a fresh review report arrives (`decidePushGate` invalidates the current HEAD token first so new evidence supersedes an earlier PASS) and by the coordinator on an explicit `baseRef` re-review kickoff, before dispatch runs |
| `clear()` | Remove all tokens |
| `size` | Count |

**Token lifecycle:**
1. **Created**: source dispatch owns final authorization through `decidePushGate`, which stamps a token when a `reviewReport` with `status === "PASS"` arrives (full coverage, not truncated, and no CRITICAL or WARNING findings). A contradictory PASS is refused; CRITICAL security findings still escalate, and NIT-only PASS remains valid.
2. **Checked**: `push-gate-hook` calls `decidePushGate` which checks `tokens.hasPass(headSha)`.
3. **Invalidated**: when a new review report arrives for the same sha (`decidePushGate` calls `tokens.invalidate(headSha)` before evaluating it — CRITICAL/ISSUES/CANNOT_REVIEW/PARTIAL outcomes can no longer be rescued by a previously stamped PASS), on an explicit base-ref re-review, and automatically when HEAD changes (new commit = new sha, old token doesn't match). No persistence — session reload clears all tokens (fail-safe default: re-review required).

## Gate decision logic

`src/pr-gate/gate-decision.ts` — the pure decision core. Given `{ action, headSha, baseSha, tokens, reviewReport? }`, returns a `GateDecision` with `verdict: "allow"|"block"|"escalate"|"noop"`.

**Complete truth table:**

| action | headSha | reviewReport | tokens.hasPass | → verdict |
| --- | --- | --- | --- | --- |
| `other` | * | * | * | **noop** (pass through) |
| `push`/`pr_create` | * | CRITICAL security | * | **escalate** (`requiresHumanAck: true`) |
| `push`/`pr_create` | valid | status=PASS, `diffCoverage.truncated` | * | **block** (PARTIAL — partial coverage; no stamp) |
| `push`/`pr_create` | valid | status=PASS with CRITICAL (non-security) or WARNING findings | * | **block** (contradictory evidence; no stamp) |
| `push`/`pr_create` | valid | status=PASS, no CRITICAL/WARNING findings, full/absent coverage | * | **allow** (+ stamps token) |
| `push`/`pr_create` | valid | ISSUES | * | **block** (fix loop steer) |
| `push`/`pr_create` | valid | CANNOT_REVIEW | * | **block** (investigate) |
| `push`/`pr_create` | valid | (none) | true | **allow** |
| `push`/`pr_create` | valid | (none) | false | **block** (run /pr-review) |
| `push`/`pr_create` | empty | (none) | * | **block** (cannot prove pass) |
| unrecognized | * | * | * | **block** (fail-closed) |

**Invariants:**
- The **only** way to `verdict = "allow"` is a PASS token for the exact HEAD sha, or a fresh full-coverage PASS report with no CRITICAL or WARNING findings (which also stamps the token).
- CRITICAL security findings **always escalate** regardless of anything else.
- Empty/malformed HEAD sha **always blocks**.
- Unrecognised actions **always block** (fail-closed).

## Push gate hook

`src/pr-gate/push-gate-hook.ts` — the `tool_call` interceptor. Registered via `registerPushGateHook(pi, deps)`.

**Hook logic:**
1. Only inspects calls to `git_safe` or `gh_safe` (`GATED_TOOL_NAMES`).
2. If gate disabled → pass through.
3. Infers action from `event.input` (checks `.action`, `.command`, `.args[0]`).
4. Only `push` and `pr_create` are gated (`DEFAULT_GATED_ACTIONS`); other git/gh actions pass through.
5. Resolves HEAD sha — **any error or empty sha results in BLOCK** (fail-safe).
6. Delegates to `decidePushGate`, maps verdict to `{ block: true, reason }` or `undefined` (allow).
7. Unknown verdict → block (fail-closed).

**FAIL-SAFE contract**: any error (git rev-parse failure, throwing getter, malformed input) → BLOCK, never allow. This hook only vetoes — it never stamps tokens and never publishes.

## Child Pi reviewer dispatch

**Initial commits.** Without an explicit base, a genuine parentless HEAD is
reviewed as a full initial snapshot when the default base is that same commit
or the default `HEAD~1` fallback has no parent. Parent headers are read from the
original commit object, without replacement refs; shallow history alone is not
proof of an initial commit. Git's effective parent list must also be empty:
grafts can add parents without changing the raw object, and `--root` would
otherwise compare against those parents instead of including the full snapshot.
Active replacement refs also prevent initial-scope selection, so the root diff
and captured file reads cannot see different content. A distinct default baseline and every explicit comparison keep their
existing meaning, including empty/invalid ranges.

The internal scope `:initial:<HEAD SHA>` is not a Git ref. Listing, line counts
and patches use `git --no-replace-objects diff-tree --root` pinned to that SHA,
with literal paths and disabled external diff/textconv. This supports SHA-1
and SHA-256 without manufacturing an empty-tree object. The same scope reaches
the captured checkout and the repository-direct bridge; the latter inspects
the initial snapshot, not `HEAD..HEAD`. Existing filters, unfiltered inventory,
line/prompt limits, truncation blockers, validation evidence and exact-HEAD
PASS guards still apply. Empty or fully excluded initial snapshots stay blocked.

`src/pr-gate/pr-review-dispatch.ts` — `createPrReviewDispatch(partialDeps?)` returns `{ dispatch }`.

**Dispatch flow:**
1. Resolve HEAD sha → block if unknown.
2. If already has PASS token (and not re-review) → early return "already has PASS".
3. Check `isLinterClean(ctx)` → block if linter reported findings.
4. Run `runPrReview()`:
   - Resolve base ref (defaults: `origin/master` → `origin/main` → `master` → `main` → `HEAD~1`). When `incrementalReview` is on (default) and no explicit base ref was given, `resolveIncrementalBaseRef` scopes the review to `lastPassSha..HEAD` (PR-Agent incremental review); it falls back to the default full-range base when there is no PASS token yet, the last-PASS sha is the current HEAD, or the sha no longer resolves in the repo.
   - List changed files via `git diff --name-only` (`listChangedFilesSinceBase` in `src/shared/review-scope.ts`; all Git invocations use isolated argv arrays, never composed shell strings, and reject disallowed exit codes).
   - Load and apply `.gitignore` plus `.pi/reviewer.skip` filters to the review file scope; block if every changed file is excluded.
   - Count changed lines in the filtered scope → reject if it exceeds `maxChangedLines` (5000), before loading default global policy/model metadata.
   - Load trusted validation policy for the active canonical repository only. Unrelated overrides are syntax/budget checked without filesystem inspection.
   - Pass the filtered file list to repository-direct review. For legacy/injected execution, gather a capped diff (`maxDiffLines` = 4000). The orchestrator bridge (`PI_PR_REVIEW_BRIDGE=orchestrator`) skips parent diff materialization.
   - Extract original task from session entries.
   - Generate test execution plan; resolve default reviewer models only after scope and preparation checks pass.
   - Call `reviewerExecution.runAttempt()`.
5. Parse report:
   - No parseable report → block with sidecar hint.
   - CRITICAL security finding → escalate.
   - **PASS but missing/failed test execution** → convert to `CANNOT_REVIEW` and block.
   - **PASS but diff truncated** (`diffCoverage.truncated`) → **PARTIAL**: block, no stamp; surface omitted lines and coverage %.
   - PASS (full coverage) → stamp token, return `stamped=true`.
   - CANNOT_REVIEW → block.
   - ISSUES → block and return the report plus fix instructions together. The coordinator releases running state, then delivers one terminal `sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"`.

### `isLinterClean`

`isLinterClean(ctx)` scans the session branch for the most recent `post-turn-linter-status` entry. Returns `true` if clean or no entry exists. This is the bridge between the linter subsystem and the PR gate — review is blocked until the linter reports clean.

## Held startup-admission work (68e0)

The 1.3.0 [startup audit and canary checkpoint](reviewer-startup-admission.md)
records CLI pre-tool effects and a local, unregistered startup-only harness.
Its injected SDK fixtures are not real startup acceptance. No accepted cold
loader is shipped and neither reviewer bridge imports the harness; the real
canary and activation remain held. This older admission work is separate from
ordinary trusted single-user SDK reviews below; it is not an extra approval or
attestation requirement for them. Tool allowlists and `--no-session` alone are
not an OS sandbox.

## Reviewer engine

Task-template placeholders are substituted once over the original template.
Inserted task, file, diff, validation-plan and extra-instruction text remains
literal, including dollar replacement sequences and placeholder-looking text.
The final rendered prompt is the string checked against the prompt budget and
passed to the SDK worker over private IPC.

`src/pr-gate/index.ts` selects the reviewer execution bridge at startup
(`PrReviewerBridgeMode`, env `PI_PR_REVIEW_BRIDGE`). The **default `host`
bridge** binds `reviewer.ts` to `reviewer-sdk-spawn.ts`, which starts the fixed
`reviewer-sdk-worker.mjs` in a Node child against the trusted installed Pi 1.3.0,
1.7.0, 1.9.0, 1.9.1 or 1.10.0 SDK. These are exact allowed versions, not a minimum or wildcard;
unknown revisions fail before credentials or SDK imports. The development
dependency in this repository pins 1.9.1 exactly, and Node's minimum is
22.19.0. Pi 1.8.0 and untested patches such as 1.9.2 and 1.10.1 are not admitted;
prerelease and build-metadata variants are not admitted either. The optional
`npm run test:sdk-compat` contract checks a trusted installation selected by
`PI_REVIEWER_SDK_ROOT` using real SDK modules and the normal worker, fabricated
credentials and simulated HTTP provider responses. See [Testing](testing.md).
Pi 1.10.0 admission applies only to this reviewer bridge. The evaluation harness
retains its separate version checks and rejects 1.10.0 pending its own contract.
The held startup-admission
harness above remains unchanged. The worker uses explicit in-memory settings,
credentials and session storage, closed
resources, and constructs exactly four read-only inspection tools plus eight
mandatory custom safe Git/validation tools. The configured legacy
`CLOSED_REVIEWER_TOOLS` list in `reviewer-closed-session.ts` is a larger
compatibility allowlist; the worker actually instantiates only the
`sdk.createReadOnlyTools(cwd)` output validated as `read`, `grep`, `find`, `ls`
and the eight `CLOSED_REVIEWER_SAFE_TOOLS` entries
(`git_inspect_safe`, `run_biome`, `run_vitest`, `run_typecheck`, `run_pytest`,
`run_cargo_test`, `run_node_test`, `run_ruff`) loaded from the trusted safe-tools
extension; each must load exactly once or startup refuses. Only the selected
tool definitions and context redactor are retained; discovered
extensions, commands, hooks, skills and prompt templates are not loaded. No CLI
startup or Apple container is involved. `PI_PR_REVIEW_BRIDGE=orchestrator`
opts into the orchestrator verifier bridge, which dispatches a host-side
orchestrate `verifier`/`pr-review` child (no container is involved).

The four inspection tools (`read`, `grep`, `find`, `ls`) can inspect code anywhere
that the reviewer process can read it, including external SDK checkouts and
symlinked dependencies. No code-root or file-extension allowlist applies.
Relative paths resolve against the review checkout and symlinks resolve to
canonical targets. Input bounds, file-kind checks and the deadline still apply:
direct reads require regular files; searches and listings accept files or
directories. Broken links, cycles and malformed paths fail safely. Secret
redaction remains enabled; code inspection does not authorize execution,
credential disclosure, mutation or publication. This is not an OS sandbox or
protection against hostile concurrent writers.

The eight safe Git/validation tools are wrapped by `createValidationRootGuard`
(`reviewer-closed-session.ts`): their `cwd` argument is resolved and required to
stay inside the captured checkout (validation and Git evidence belong to that
checkout even though inspection tools may read external dependency/SDK source).

### Captured (immutable) review checkout

The default host bridge wraps `reviewer.ts` execution in
`createImmutableReviewerExecution` (`src/pr-gate/immutable-review-checkout.ts`),
outside the model retry loop, so the review runs against a detached copy of the
captured commit rather than the live worktree:

- `createImmutableReviewCheckout` requires an exact 40/64-hex commit SHA and
  materializes `git worktree add --detach` into a private temporary root. Git
  runs with an empty `core.hooksPath` (no checkout hooks execute),
  `core.fsmonitor=false`, and repository-configured clean/smudge/process/required
  filters disabled, so no repository-selected code runs on the host during
  materialization. Unsupported filter configuration keys refuse.
- Installed root/workspace `node_modules` are copied into the captured checkout
  (never installed), bounded to 100,000 entries, depth 64, 128 MiB per file and
  1 GiB total, under the review deadline. During dependency copying, entries
  named `.git`, `.cache`, `.vite`, `.vite-temp`, `.vitest` and `.turbo` are skipped.
  Workspace/package-manager symlinks are rewritten to point inside the captured
  checkout; dependency symlinks resolving outside the source repository are
  refused — external links need a repository-local installation.
  Regular files are opened without following a final symlink and copied through
  a bounded 64 KiB buffer. Actual bytes are checked against both quotas before
  each write, including files growing after their metadata was inspected. An
  overflow probe may read one extra byte; that byte is never written. Abort and
  deadline guards run between chunks, descriptors close on every outcome, and
  failed preparation removes the partial checkout. Executable modes are applied
  only after a successful copy. This does not freeze same-user source mutations
  or establish an OS sandbox.
- Tracked symlinks must resolve inside the captured checkout (fail-closed).
- Test-plan paths and JSON-embedded roots are remapped to the captured cwd; the
  task gains an explicit instruction to review and validate the captured commit
  only — the live checkout is not validation evidence. Required Vitest call
  cwds are remapped with a containment check against the source repository.
- After the attempt, `assertUnchanged()` re-verifies tracked-link containment,
  the exact HEAD sha and a clean `git diff --no-ext-diff --no-textconv HEAD`.
- Unconfirmed reviewer termination (including an explicit unconfirmed result without a PID)
  nulls the report, retains the checkout and active cleanup slot until actual close, and never establishes PASS. Cleanup
  failure also retains the directory and blocks PASS. Git operations are
  deadline-guarded with timeouts.
- This isolates the review from live-checkout edits made while the reviewer
  runs; it is not an OS sandbox against the same user, and it is not a generic
  copy/import sandbox: tracked files come from Git, installed dependency files
  are copied (with the skips above), while ignored live build outputs and
  dependency caches are excluded. The wrapper does not separately import ambient
  user settings or auth stores; tracked repository files retain their contents.
  Parent-selected auth goes to the reviewer over explicit private IPC,
  as described under [Reviewer engine](#reviewer-engine).

#### Self-review of the repository that registers the reviewer tools

`src/pr-gate/reviewer-sdk-spawn.ts` refuses a review checkout that contains the
registered safe-tools root or the SDK root, because the closed reviewer would
otherwise load its own runtime out of the tree it is judging. Containment alone
is useless for the repositories the gate exists to protect: the review cwd sits
outside the source repository, while `sourceCwd` is that repository and is also
where the tools are registered from. Two separate rules then apply. An SDK that
lives inside the reviewed repository is always refused; no diff rule can establish
that the reviewer is not running SDK code from the tree under review. The
registered tool root is refused only when the change under review touches
`<package>/src/extensions/`, the directory those tools are loaded from, so a
captured self-review remains possible while the change cannot supply the
reviewer's tools. Admission reads the unfiltered changed-path inventory
(`changedPaths` on the attempt), never the filter-reduced `files` list, because
`.pi/reviewer.skip` entries could otherwise hide a tool-source change. That rule
is deliberately coarse (the whole tool-source directory rather than an import
closure) so it errs towards refusal, and a change that trips it falls back to the
external reviewer instead of an ungated local review.

Required validation is machine-owned: structured planner calls become a captured
manifest, and supervised native results must reconcile before dispatch may
stamp. Markdown remains readable but cannot authorize required calls. See
[required-validation proof v1](required-validation-proof.md).

**Orchestrator bridge dispatch** (`PI_PR_REVIEW_BRIDGE=orchestrator`):
- Nonempty plans use an owned captured checkout and require the owner adapter's `required-validation-v1` callback capability, exact closed tool wrapping and confirmed lifecycle/disposal. Missing capability refuses NOT_RUN before registration/follow-up. Older adapters remain usable for empty plans only.
- Creates a unique `PR_REVIEW_REQUEST_ID`.
- Sends a bounded parent follow-up containing request/head/base metadata, a capped task/test-plan summary, and at most 32 capped file paths.
- Deliberately excludes the full diff; the verifier child inspects `baseRef..HEAD` directly, or the full pinned initial snapshot for an initial scope.
- Listens for the matching `tool_result` from `orchestrate`.
- Parses a well-formed report even when `orchestrate` marks the result as an error, but stamps PASS only with explicit request-ID correlation, the exact recorded HEAD, and all normal PASS blockers satisfied; the raw error exit remains preserved. Malformed or uncorrelated error output fails closed.
- Bounds result capture at 262,144 characters and fails closed on overflow.
- Fails closed if `orchestrate` is unavailable, the request times out, or the session shuts down. Shutdown clears pending timers/correlation state.

The launcher captures worker/session/provider-observer/validation-contract source at extension registration, resolves
only the selected builtin HTTPS provider through the actual caller context, and
sends its resolved credential over private IPC, not argv, environment or files.
OAuth-only providers use a credential-free SDK config overlay and an in-memory
borrowed access token; no OAuth record or refresh token is copied. Expiry refuses
and requires a fresh parent-resolved attempt. Unsupported SDK versions, custom
native providers, changed recipients and missing mandatory tools refuse without
CLI fallback. SDK management/cache/temp paths are directed into the private child
root before SDK import; this is not a filesystem or network sandbox. On POSIX,
the launcher creates a mode-0700 `qgr-*` root under canonical `/tmp`, capped at
32 UTF-8 bytes, rather than nesting under the caller's potentially long `TMPDIR`.
This leaves room for nested validation fixtures and Unix sockets while keeping
SDK temporary files inside the owned root. Windows retains the platform temp
base. The parent process's environment is unchanged.

`reviewer-closed-session.ts` constructs the session from explicit runtime ports.
The worker emits a report only after a nonempty completed assistant answer and
awaited disposal; earlier PASS text cannot survive a failed or unfinished answer.
`reviewer.ts` retains bounded supervision, cancellation and confirmed-close checks.
Confirmed close removes the owned prompt directory even when the review fails;
failures retain their separately written diagnostics, and unconfirmed closure keeps
the prompt PID/root with cleanup attached until closure can be confirmed. The SDK
launcher likewise removes its `qgr-*` bootstrap root on every exit once a child has
closed or never spawned, retains it only while a child's closure is unconfirmed
(with cleanup attached to the pending result), and leaves evaluation roots owned by
their cleanup capability until discarded. Worker diagnostics retain bounded error
causes after credential redaction, before
truncation. No stack, prompt, auth store or environment dump is logged.

Provider fallback uses a correlated `reviewer_retryable_failure` v1 control
event, emitted only after disposal and confirmed successful worker close. It
permits an eligible next model after a genuinely empty terminal answer or a
structured transient provider failure, before any tool execution. The worker
observes only HTTP 408/429/502/503/504 at the selected HTTPS provider origin and
base-path boundary, with a matching nonredirected final URL, or supported SDK
structured diagnostics when no HTTP response was observed. Error-message prose
never supplies retry authority. The worker-local fetch observer delegates the
original request unchanged, retains no body/headers/URLs and restores fetch on
exit. A newer response, prompt epoch, tool call, cancellation or deadline revokes
stale observations. Authentication, startup, validation, malformed IPC, overflow,
timeout and unconfirmed termination never permit SDK fallback. Each attempt
resolves authentication again, rechecks independent-model eligibility and shares
the original overall deadline. Retries cannot stamp PASS themselves. Legacy
injected/direct integrations retain their existing empty-output fallback.

Successful host SDK reviews also retain a diagnostic runtime receipt in the
completion message details and `/pr-review-status`. Startup protocol v2 binds
the worker-observed provider/model and exact SDK version to the parent's resolved
registry selection, alongside SDK/Node/tool source hashes and the twelve loaded
tools. The parent adds the reviewed HEAD, effective base ref, exit status,
timeout and confirmed-close observations. The allowlisted receipt is capped at
16 KiB and excludes credentials, headers, prompts and raw child output. Missing
or oversized observations remain unavailable; they do not change PASS policy.
The latest receipt clears when a new review starts or the extension reloads.
These are process/file observations, not loaded-image or provider attestation,
startup admission, or an authorization token. Older successful runs cannot be
retroactively supplied with observations they did not retain.

The default host bridge still materializes a capped diff (`maxDiffLines` = 4000)
and passes it to the child;
the orchestrator bridge sets `inspectRepositoryDirectly` and skips parent diff
materialization. Both bridges delegate report parsing to the shared parser in
`src/shared/review-report.ts`.

Legacy direct child capture is also pre-close bounded: 1,048,576 characters per JSON line, 262,144 characters of assistant output, and 65,536 characters of stderr. Overflow produces a parse-failure sidecar and cannot stamp PASS.

**Report parsing** (`parseReviewReport`, in `src/shared/review-report.ts`):
- Finds `## Review Report` marker occurrences anywhere (case-insensitive). The host reviewer concatenates assistant stream parts without separators, so the marker can glue onto preceding narration (`citation.## Review Report`) — line-start anchoring lost valid reports.
- Ambiguity-aware candidate selection: a marker occurrence is a complete candidate only when a `STATUS:` field line appears between it and the next `##` heading. Exactly one complete candidate parses; zero (prose mention, bare echo) or ≥2 (a complete nested/quoted report) fail closed. Marker classification is a linear scan over precomputed heading/STATUS positions.
- Shape guard: the selected match must be followed by a canonical `### Findings` heading — narration with a prose marker, a stray `STATUS` line, and unrelated sections fails closed instead of minting a report.
- Extracts `STATUS:`, `CONFIDENCE:` fields.
- Parses `#### [SEVERITY] title` finding blocks → extracts File, Category, Rule, Issue, Evidence, Suggestion, and the optional Effort estimate (minutes; `Finding.effort` is `number | null | undefined`).
- Parses bullet-list sections: "What was verified", "What could not be verified".
- Parses "Test execution" subsection (Status, Summary, Sidecar).
- Parses "Summary" free text.

**Prompt rendering:**
- `readSystemPrompt(promptsDir)` → reads `system.md`.
- `renderTaskTemplate(promptsDir, task, files, diff, testPlan?, extraInstructions?)` → renders `task-template.md` with `{{TASK}}`, `{{FILES}}`, `{{DIFF}}`, `{{TEST_PLAN}}`, `{{EXTRA_INSTRUCTIONS}}` placeholders.
- `renderSystemPrompt(rawSystemPrompt, config)` → applies the optional `ReviewConfig.reviewOptions` toggles (C4: `todoScan`, `canSplit`, `effortEstimate`, mirroring PR-Agent's `require_*` flags) by substituting `{{REVIEW_OPTIONAL_DOMAINS}}` and `{{EFFORT_FIELD}}` placeholders in `system.md`. Deterministic; `canSplit` is on by default, `todoScan`/`effortEstimate` are off.

## Reviewer tool policy

`src/pr-gate/pr-review-config.ts` defines review limits and uses the fixed
`CLOSED_REVIEWER_TOOLS` allowlist (read, grep, find, ls, the LSP/inspection
tools, `git_inspect_safe`, the `run_*` validation runners including `run_ruff`,
and other read-only helpers). This is the **configured/legacy** policy that
guards dependency-injected reviewer execution; the SDK worker constructs only
the four inspection plus eight safe tools described under
[Reviewer engine](#reviewer-engine). The
blocklist remains an independent startup check. No publication or general shell
tool is granted.

The SDK launcher requires Ruff registration and successful tool loading before
model prompting, even for non-Python reviews. The orchestrator bridge forwards
the required Ruff call but cannot change the external verifier profile's grants.
An unavailable runner cannot be replaced with a shell command or package script.
Updating the active SafeTools checkout and reloading Pi requires owner approval;
this source integration does not change global settings or grant tools.

**`PR_REVIEW_CONFIG`** (source: `src/pr-gate/pr-review-config.ts`):
- Model: **selected at review time, not hardcoded.** `resolvePrReviewConfig()` (`resolveReviewerModelConfig`) reads the ordered `profiles.reviewer` profile from `~/.pi/agent/model-fallbacks.json` (legacy `worker` profile still supported when no `reviewer` profile exists). Candidates are then filtered through `selectIndependentReviewerModels` (`src/shared/reviewer-model-policy.ts`), which excludes the active session model and every assistant-model identity recorded in the current session branch — only host/session metadata supplies authors; task prose, user messages and repository files never declare author identity. Comparisons trim whitespace and ignore case; candidate order is preserved. With no usable profile, only distinct session-scoped fallback models are eligible. If no distinct eligible model remains, selection throws `CANNOT_REVIEW` — an implicit runtime default cannot grant PASS. When no author metadata is available at all, explicit candidates are allowed and the policy records `authorIdentity: "unknown"` (independence is not claimed as verified); author provenance covers the current session, not the complete Git authorship history. Dispatch logs the selected identity, author-identity kind and exclusion counts, never credentials. The policy is enforced at the enforcement sinks: `reviewer.ts` refuses to spawn a model outside the policy, `reviewer-sdk-spawn.ts` re-checks the resolved SDK registry identity, and the orchestrator bridge requires a deadline adapter declaring `modelSelectionProtocol: "reviewer-model-selection-v1"` (binding the registered ordered policy to selection and every retry via `beforeAttempt(actualModel)`) and refuses PASS when selection was not verified by the trusted runtime. The `PR_REVIEW_CONFIG.model` literal is `null` and is only a source placeholder.
- `timeoutMs: 45 * 60_000` (45 minutes)
- `maxDiffLines: 4000`, `maxChangedLines: 5000`
- `maxReviewerPromptChars: 100_000` (optional; `0` or negative disables the guard). Fail-closed prompt budget: an over-budget rendered task prompt never spawns the reviewer child — dispatch surfaces a blocked prompt-budget scope-reduction message instead. Evidence is never auto-trimmed to fit (a PASS must be based on the full diff).
- Tool policy intentionally excludes host publishing and durable state mutation

**`PR_REVIEWER_FORBIDDEN_TOOLS`**: bash, `container_safe` (host-only reviewer — the container bridge is revoked, and the blocklist fails closed on accidental re-grant via `assertPrReviewerToolPolicy()`), git_safe, gh_safe, write/edit-style
mutation tools, and all mulch/seeds mutating tools. This allowlist protects
legacy/dependency-injected reviewer execution.

The configured reviewer bridge runs the review, always host-side. The default
`host` bridge runs `git_inspect_safe` and custom validation runners on the
host; the `orchestrator` bridge (`PI_PR_REVIEW_BRIDGE=orchestrator`) dispatches
a host-side orchestrate `verifier`/`pr-review` child, where the parent
instruction permits built-in read-only Git only; when a safe validation runner
is unavailable, that validation is recorded as NOT_RUN and package scripts
from the reviewed checkout never run on the host. Host mutation and publishing
remain forbidden on both paths, and unverifiable HEAD/base state still fails
closed.

**`assertPrReviewerToolPolicy()`**: startup-time safety check — throws if any
forbidden tool appears in `PR_REVIEW_CONFIG.tools`.

## Test execution plan

`src/pr-gate/test-execution.ts` — detects project ecosystem and recommends safe validation runner commands.

**Ecosystem detection** (`detectProjectEcosystem`): checks for `package.json`, `Cargo.toml`, `pyproject.toml`/`setup.py`, `go.mod`.

**TypeScript framework detection** (`detectTypeScriptTestFramework`): picks `run_vitest` when Vitest is a declared dep/devDep, else `run_node_test` when `scripts.test` runs `node --test`; defaults to Vitest. Explicit owning-package runner settings take precedence over root settings. Metadata-only packages use the root runner, loader, cwd and repository-relative paths, preserving root-owned cross-workspace test suites. Explicit package runners never inherit root loaders; `tsx` inference stays within the selected runner's manifest, including JS-only tests with explicit imports.

**Node runtime detection** (`detectNodeTestLoader`): when the selected runner's test script contains `--import` or a `--loader`/`--experimental-loader` flag, the script is parsed with bounded **literal argv tokenization only** (`literalNodeScriptTokens`, max 16,384 characters; shell grammar such as `$`, backticks, `;&|<>()#~`, line continuations and unterminated quotes refuses). The command token must have the literal basename `node`/`node.exe`; `--loader` runtimes refuse with a request to use an explicit `--import` runtime; exactly one literal `--import` specifier is required (multiple, missing, option-like or glob/metacharacter specifiers refuse). The loader is then preserved on every `run_node_test` call as `--import <specifier>`. Nothing is ever evaluated — scripts are read as text only.

**Workspace discovery** (`workspace-validation.ts`): statically reads `package.json` workspace arrays/`packages` objects and pnpm YAML package lists (pnpm lists take precedence). Supports literal paths, simple globs including `**`, and `!` exclusions. Executable config and repository package scripts are never evaluated. Explicit package test calls carry canonical package `cwd` plus package-relative `paths`; trusted timeout overrides remain keyed by the original repository-relative path. Root test calls and lint paths remain repository-relative.

Every discovered root/workspace `tsconfig.json` gets a required `run_typecheck` call; workspace configurations use the runner's repository-relative `project` argument. Unchanged package projects remain included. If no project exists, the root typecheck remains mandatory; a changed TS file without an owning workspace project and without a root project also retains that failing root check. Unrelated workspace checks cannot replace missing coverage.

Discovery accepts contained file symlinks without traversing them; metadata consumption still enforces file/size bounds. It rejects traversal, external symlink targets, symlinked workspace directories, malformed metadata, brace/extglob patterns and repeated negation. Bounds are 256 KiB per metadata file, 64 patterns of at most 256 characters, 2,000 visited directories and depth 16; `node_modules`/`.git` are excluded. Incomplete discovery fails closed, never silently drops required checks. This is planning/path validation, not subprocess isolation or owner-admitted execution enforcement.

**Recommended commands per ecosystem:**

| Ecosystem | Commands | Scope |
| --- | --- | --- |
| TypeScript (vitest) | `run_vitest <test-files>` → `run_typecheck` (per project) → `run_biome <changed supported files>` | Targeted first |
| TypeScript (`node --test`) | `run_node_test <test-files>` → `run_typecheck` (per project) → `run_biome <changed supported files>` | Targeted first |
| Python | `run_pytest <test-files>` → broad `run_pytest` → `run_ruff <changed-python-files>` | Targeted tests plus required lint |
| Rust | `run_cargo_test` | All |
| Go | No runner commands, discovery only | — |

Python targeted entries are selected by **basename pattern**: a changed file qualifies only when its POSIX basename matches `test_*.py` or `*_test.py` (directory membership alone does not qualify a file, and changed helpers/sources outside that pattern are excluded from the targeted list). JS/TS uses `isJavaScriptTestEntry` with its selected framework instead (Vitest/Node test/spec basenames, plus Node's `test`/`test-*`/`*_test` names for `node --test`); every other ecosystem uses the shared `isTestFile` filename heuristic. Because this selection is conservative, the plan's broad discovery call and reviewer inspection still cover non-matching entries.

Every ecosystem, including mixed-language and otherwise unknown projects, also
requires `run_ruff` for filtered changed existing `.py`/`.pyi` files. Paths are
normalized and deduplicated; deleted files and directories are omitted. Invalid
paths and existing symlinks escaping the workspace fail planning. Review-excluded
paths never become lint arguments. Calls use JSON `paths` and an explicit trusted
default timeout, independently of targeted pytest overrides and partitions; Ruff
also counts toward the aggregate review deadline.

Each required call must complete with PASS during the review. Pytest success and
earlier post-turn lint do not replace Ruff evidence. Unavailable or incomplete
lint remains NOT_RUN; executed lint failures remain FAIL. The existing report gate
refuses PASS for missing or non-PASS Test execution. This remains a planning and
review-report contract for ordinary calls, not independently collected per-call
execution telemetry. Selected-config Vitest calls additionally use the trusted
host completion guard described below.

### Explicit Vitest config ownership

`vitest-routing.ts` reads the optional repository-root `.pi/vitest-routing.json`:

```json
{
  "version": 1,
  "routes": [
    { "files": ["test/active.test.ts"], "config": null },
    { "files": ["test/legacy-a.test.ts", "test/legacy-b.test.ts"], "config": "vitest.legacy.config.ts" },
    { "files": ["test/guarded.live.test.ts"], "config": "vitest.live.config.ts" }
  ]
}
```

This is untrusted ownership metadata, not permission to relax required checks,
run scripts or activate guests. Unknown keys (including `env`), malformed JSON,
duplicate JSON keys, unsupported versions, missing files and unsafe paths block
review. Bounds: 64 KiB JSON, **1–128 routes** (a non-empty array of at most 128
route objects), 2,048 total exact test files and 512 characters per path. No
globs, absolute paths, traversal, backslashes, controls,
option-like components or external symlink targets. Test aliases (including
hardlinks) cannot acquire multiple owners. The descriptor read is bounded and
checked for concurrent changes. Config contents are never read or evaluated by
planning; ownership is declared explicitly, not inferred from names or scripts.

With a declaration, every changed Vitest entry needs exactly one owner, including
an explicit `null` for default-config entries. All declarations must name existing
test entries and config files; maintain them when deleting or renaming files.
Invalid metadata blocks even when only source/config files changed. Required
entries remain in the plan as NOT_RUN; the dispatcher refuses the plan before
starting a reviewer, independently of any model claim. Without a declaration,
existing default-only projects retain their calls. An explicit `--config`/`-c`
script flag is only a signal to require ownership, never proof of membership.
This does not statically discover every alternative CLI spelling or custom test
entry; the reviewer must still inspect custom discovery and source/helper changes.

Configs must be contained both lexically and physically in the selected owning
runner directory. Declaration paths are repository-relative; structured required
tool JSON carries `config` relative to the selected `cwd`, separately from
`paths`. Per-file ordering, Node loaders, independent typechecks/lint and trusted
repository-relative timeout keys are unchanged. No environment settings are
copied from package scripts or metadata.

The host transports selected-config calls separately from the prompt into the
closed reviewer session. It verifies the loaded runner's string `config` schema
before prompting, wraps only `run_vitest`, and requires private completion records
for all selected-config calls before accepting the terminal answer. The awaited
trusted result must contain `details.vitestCollection` version 1, source
`vitest-json-reporter`, status `complete`, with the exact canonical cwd, selected
config, whole-file paths and null test-name filter. Every collected identity must
be a canonical contained file; duplicates, malformed counters, failures and totals
over 100,000 assertions are rejected. Collection is bounded to 2,048 files and
requires a SHA-256/size receipt for a report of at most 4 MiB. The exact required
file must have at least one passed, skipped or todo assertion; a different file
matching a substring and `passWithNoTests` empty success do not qualify.

Successful exit, completed validation, requested timeout and timing fields remain
required. Private reporter arguments are not parsed from display commands.
Text-only PASS, default-config fallback, extra filters, timeouts and missing calls
cannot satisfy the guard. A failed rerun revokes completion; stale concurrent
success cannot replace a newer attempt. Unsupported receipt versions fail closed.
No environment opt-in is permitted. Unguarded legacy host spawners and the
orchestrator bridge refuse selected-config obligations. Ordinary calls retain
the existing report contract.

The orchestrator bridge has no equivalent trusted receipt interface and therefore
returns NOT_RUN for selected-config plans without dispatching a reviewer; use the
host bridge. This is not a source-only claim that external verifier capabilities
have changed. SafeTools removes inherited `PI_*` activation flags before spawning
Vitest. Selected config collection can legitimately produce only skips: report
those skips plainly, never as actual guest/container/model readiness or acceptance.

Runtime proof used generated, subsequently deleted harmless files: explicit legacy
config collected two passing cases; guarded config collected one skipped case
(exit 0, no sentinel body); the same file under default config collected zero
cases (exit 1). No live workload was activated.

### Exhaustive Python partitions (opt-in)

By default, Python still requires targeted whole-file checks followed by one
unfiltered full-suite call. An owner may instead declare a two-way partition
in **`~/.pi/agent/settings.json`**; repository settings cannot supply it:

```json
{
  "qualityGates": {
    "reviewValidation": {
      "pytestPartitions": {
        "/absolute/canonical/repository": {
          "keyword": "fresh_installed",
          "matchingTimeoutMs": 210000,
          "remainingTimeoutMs": 300000
        }
      }
    }
  }
}
```

For that exact repository, the planner replaces only the broad call with:

- `run_pytest {"keyword":"not (fresh_installed)","timeoutMs":300000}`
- `run_pytest {"keyword":"fresh_installed","timeoutMs":210000}`

Both calls retain the **same full collection scope** as the original call;
no narrower paths or second independent filter may be configured. Their
selectors are complementary, so together they select the original suite.
Targeted whole-file checks and their existing timeout overrides remain intact.
Both full-suite calls are required: a targeted subset cannot replace either;
empty selection, failure or timeout is not successful completion.

`keyword` must be one ASCII identifier (letter/underscore, then letters,
digits/underscores; at most 128 characters), excluding `and`, `or`, `not`
case-insensitively. Expressions, paths, excludes and unknown fields are refused.
Both timeout fields are optional, defaulting to `reviewValidation.defaultTimeoutMs`
(300000 ms by default), never to the safe runner's shorter default. Each must
fit the existing trusted safe-runner ceiling; both count toward the existing
aggregate reviewer deadline and maximum. Invalid policy fails closed before
reviewer startup. Inactive repository entries get syntax/budget validation,
not filesystem inspection, just like `repoOverrides`.

This is a planning contract, not per-test execution telemetry or subprocess
isolation. Existing reviewer evidence and exact-HEAD checks still apply. Tool
availability and external verifier grants remain separate from partition
configuration.

**Invariant**: A PASS requires successful completion of every proposed validation
call. If the parent's generated plan contains exactly zero calls and no
executable validation applies (for example, a docs-only bootstrap), the reviewer
may instead report `NOT_APPLICABLE` with a reason. Dispatch checks the structured
parent plan count, overwriting bridge-provided counts; reviewer prose cannot
waive a required check. Missing plan metadata does not permit the exception.
This status records applicability, not executed tests or runtime readiness.
Unavailable relevant checks remain `NOT_RUN` and block; failures and timeouts
cannot become `NOT_APPLICABLE`.

The default `host` bridge
runs the safe validation runners (e.g. `run_typecheck`) against the repository
checkout; the `orchestrator` bridge runs them through its host-side orchestrate
verifier child (no container is involved).

**Reviewer budget discipline** (prompt items 4–5 in `system.md`): the reviewer's
wall-clock is finite — the dispatcher SIGTERMs the child at `timeoutMs`, so
validation is sampling, not exhaustive CI (prefer per-file runs and
`testNamePattern` subsets). A runner that times out at full-file/combined scope
must never be re-run "with a longer window"; the scope is recorded as timed out
under "What could not be verified" (`NOT_RUN`), optionally covered by a targeted
subset. A timed-out suite is incomplete evidence, not a finding against the
diff.

**Mandatory test execution**: A review report that says PASS but omits `### Test execution` or reports `FAIL`/`NOT_RUN` is overridden to `CANNOT_REVIEW` and blocked, even for a zero-call plan. `NOT_APPLICABLE` is accepted only with the parent-confirmed zero-call plan described above (enforced in `pr-review-dispatch.ts`).

## Auto-review trigger

`src/pr-gate/auto-review-trigger.ts` contains the retired post-turn auto-review helper.
The package no longer registers it from `src/pr-gate/index.ts`; explicit `/pr-review`
or a governed Seeds closeout path should request review intentionally.

Manual `/pr-review` still bypasses PASS-token early return when a base ref is supplied,
and the push/pr_create gate remains fail-closed until the exact HEAD has a PASS token.

## Reviewer skip filter

`src/pr-gate/reviewer-skip.ts` — parses `.pi/reviewer.skip` files (gitignore format) to exclude files from review diff scope. Uses the `ignore` npm package. Returns a NOOP filter on ENOENT.

## Per-repo extra instructions

`src/pr-gate/reviewer-skip.ts` → `loadExtraInstructions` reads a plain text/markdown file (default `.pi/review-instructions.md`) and appends it to the reviewer task prompt via the `{{EXTRA_INSTRUCTIONS}}` placeholder in `task-template.md`. Absent/empty/whitespace-only files are silent (no section emitted), mirroring `loadSkipFilter`. Loaded and merged into the review config by `src/pr-gate/pr-review-dispatch.ts` → `resolveExtraInstructions`.

**Trust boundary & guards** (trusted repo config, same tier as `.pi/reviewer.skip`):

- **Host-bridge only**: rendered by the host reviewer bridge (`renderTaskTemplate`). The orchestrator (`inspectRepositoryDirectly`) bridge renders its own instruction and cannot forward extra instructions, so they are skipped there with a one-time note.
- **Self-injection guard**: if `.pi/review-instructions.md` is itself in the PR's changed-files set, it is **not** loaded — a PR must not inject instructions into its own review. The instructions take effect from the next review after the file merges to the protected base.

## Review scope and diff

`src/shared/review-scope.ts` — shared diff gathering and file filtering. All Git commands run through a single `runGit` helper with **isolated argv arrays** (no shell string composition, no shell quoting of file names); base refs are first resolved to a full commit sha, and expected exit codes are declared per command so failures stay explicit:

- `gatherDiff(files, cwd, maxLines, baseRef?, filterOptions?, structured?)` — generates `git diff --no-ext-diff --no-textconv <resolved-base>..HEAD -- <files>`, handles untracked files via `git diff --no-index /dev/null`, and returns a `DiffCapResult { text, truncated, omittedLines }`. It **caps the RAW diff before** `toStructuredHunks` (so the cap is meaningful in raw-line terms and no hunk block is cut mid-transform); the truncation notice is appended after structuring. When `structured` is true, rewrites the diff into deterministic `__new hunk__` / `__old hunk__` blocks (PR-Agent labelled-hunk format) via `toStructuredHunks`. The `truncated`/`omittedLines` signal threads to `ReviewReport.diffCoverage` and drives the PARTIAL verdict.
- `listChangedFilesSinceBase(cwd, baseRef)` — `git diff --name-only` used by dispatch for the changed-file scope.
- `toStructuredHunks(diff)` — pure, deterministic transform: per hunk it emits a `__new hunk__` block (added + context lines) and an `__old hunk__` block (removed + context lines), file headers verbatim. Improves reviewer grounding; on by default, controlled via `ReviewConfig.useStructuredHunks`.
- `countDiffLinesFast(files, cwd, baseRef?)` — uses `git diff --numstat` for cheap counting.
- `filterGitignoredFiles(files, cwd)` — uses `git check-ignore --stdin -z`.
- `extractOriginalTask(entries)` — scans session entries in reverse for last user message text.

**Filtering order**: (1) `.gitignore` via `git check-ignore`, then (2) `.pi/reviewer.skip` via `ignore` package.

## Prompts

Located in `src/pr-gate/prompts/`:

| File | Purpose |
| --- | --- |
| `system.md` | Full system prompt — all 7 review domains inline, test execution instructions, output format |
| `task-template.md` | Task prompt template with `{{TASK}}`, `{{FILES}}`, `{{DIFF}}`, `{{TEST_PLAN}}`, `{{EXTRA_INSTRUCTIONS}}` placeholders |

The 7 review domains (source: `src/shared/review-checklist.md`):
1. Task Completion
2. Correctness & Logic
3. Error Handling & Robustness
4. Security (OWASP-Informed)
5. Code Quality & Maintainability
6. Testing & Verification
7. Documentation & Contracts

## Commands

Registered in `src/pr-gate/index.ts`:

| Command / Tool | Behavior |
| --- | --- |
| `/pr-review [baseRef]` | Run PR review for current HEAD. Optional base ref arg. `status` subcommand shows state. |
| `/pr-review-status` | Show PR review state |
| `/pr-gate-status` | Show push gate state (enabled, gated actions, tokens) |
| `/pr-gate-toggle [on\|off]` | Enable or disable push gate |
| `/pr-gate-test-block` | Simulate hook decision without actually pushing |
| `pr_review` (LLM tool) | Agent-callable custom tool that requests the same review as `/pr-review` over the shared coordinator (configured reviewer bridge). Asynchronous kickoff; returns compact structured state. |

## Agent-callable `pr_review` tool

> The full agent's-perspective runbook — kickoff states, the end-to-end loop,
> and the consolidated safety contract — lives in
> [Agent-Driven Review Workflow](agent-review-workflow.md). The mechanism
> details below remain the canonical reference for this file.

`src/pr-gate/pr-review-tool.ts` defines a Pi custom tool named `pr_review`,
registered once from `src/pr-gate/index.ts` via `pi.registerTool(...)`. It lets
an autonomous agent request the gate-compatible review without a human running
`/pr-review`.

**Shared coordinator (single source of truth).** Both `/pr-review` and
`pr_review` go through `createReviewCoordinator()` in
`src/pr-gate/review-coordinator.ts` — one dispatch instance, one in-progress
 guard, one exact-HEAD token store, and one set of eligibility checks. There is
no second review or stamping path.

**Asynchronous by design.** The tool's `execute` runs the synchronous
eligibility checks and kicks off the background dispatch, then returns compact
kickoff state. It never blocks on completion — awaiting the follow-up would
deadlock (a tool result cannot run until the current tool batch completes).

Completion depends on the configured reviewer bridge:

- **host (default):** `src/pr-gate/reviewer.ts` spawns a headless child Pi that
  runs read-only validation and returns the report; the dispatch resumes and
  stamps a PASS token only for the exact reviewed HEAD.
- **orchestrator** (`PI_PR_REVIEW_BRIDGE=orchestrator`): the dispatch does NOT
  await the later `orchestrate` tool result; the matching `tool_result` handler
  in `orchestrator-reviewer-execution.ts` resumes the dispatch, parses the
  child's report, and stamps the same exact-HEAD PASS token.

**Kickoff states** (`ReviewKickoffStatus`): `started` | `already-passed` |
`in-progress` | `blocked` | `disabled`. The result carries only status,
identifying state (head sha, base ref, epoch-ms `startedAt` when a review was
kicked off), and a concise message — never bulky
report/diff/findings content (kept behind the dispatch result + sidecar
hygiene).

**Actor separation (firm).** `pr_review` and the coordinator NEVER call
`git_safe`, `gh_safe`, push, `pr_create`, update, or merge. They only request a
review and stamp gate state. The main agent remains the sole publisher through
the gated safe tools; the push gate stays fail-closed until the exact HEAD has
a PASS token. An agent that calls `pr_review` and a publishing tool in the same
parallel batch cannot bypass the gate — publication remains blocked until a
completed PASS is visible on the exact HEAD.

**Explicit base ref.** Supplying `baseRef` is treated consistently in both
wrappers as an intentional re-review: it bypasses the `already-passed` early
return even when the HEAD already has a token.

## Change-entrypoints

| To change... | Start at | Watch out for |
| --- | --- | --- |
| Gated actions (push/pr_create) | `src/pr-gate/push-gate-hook.ts` → `DEFAULT_GATED_ACTIONS` | Must also update `inferAction` |
| Gate decision logic | `src/pr-gate/gate-decision.ts` → `decidePushGate` | Must maintain fail-closed invariants |
| PASS token behaviour | `src/pr-gate/pass-token-store.ts` | Only "PASS" stamps; no persistence |
| Reviewer tool allowlist | `src/pr-gate/pr-review-config.ts` → `PR_REVIEW_CONFIG` | Run `assertPrReviewerToolPolicy()` |
| Reviewer model resolution | `src/pr-gate/pr-review-config.ts` → `resolveReviewerModelConfig` (imports `selectIndependentReviewerModels` from `src/shared/reviewer-model-policy.ts`); dispatch wiring in `src/pr-gate/pr-review-dispatch.ts` → `resolveRuntimeReviewConfig` (collects session + assistant-author identities) | Ordered `profiles.reviewer` (legacy `worker`) candidates minus trusted session authors; no eligible model → CANNOT_REVIEW; source literal stays `null` |
| Reviewer timeout/diff limits | `src/pr-gate/pr-review-config.ts` | Affects child Pi spawn and cost |
| Reviewer bridge (host vs orchestrator) | `src/pr-gate/index.ts` → `resolveReviewerBridgeMode` / `PI_PR_REVIEW_BRIDGE` | Host default; orchestrator = host-side verifier child, no container |
| Child Pi spawn args | `src/pr-gate/reviewer.ts` → `buildReviewerPiArgs` | Tool list must match policy |
| Report parsing format | `src/shared/review-report.ts` → `parseReviewReport` | Must match prompt output format in `system.md` |
| Base ref fallback chain | `src/pr-gate/pr-review-dispatch.ts` → `resolveBaseRef` | Ordered: origin/master → origin/main → master → main → HEAD~1 |
| Incremental review scoping | `src/pr-gate/pr-review-dispatch.ts` → `resolveIncrementalBaseRef` + `PassTokenStore.lastPassSha` | Default-on via `incrementalReview`; always falls back to full-range base on any doubt |
| Auto-review guards | `src/pr-gate/auto-review-trigger.ts` → `decideAutoReview` | Sticky `lastReviewedSha` prevents loops |
| Test execution recommendations | `src/pr-gate/test-execution.ts` | All via safe runners (`run_*`) on the host; unavailable runners record NOT_RUN |
| Agent review kickoff logic | `src/pr-gate/review-coordinator.ts` → `createReviewCoordinator` | Shared by `/pr-review` and `pr_review`; keep parity |
| `pr_review` tool contract | `src/pr-gate/pr-review-tool.ts` | Tool stays async; never publishes |

## Invariants

1. The gate **only vetoes** — it never publishes.
2. Only `reportStatus: "PASS"` stamps a token.
3. Empty/malformed HEAD sha **always blocks**.
4. Unrecognised actions **always block** (fail-closed).
5. CRITICAL security findings **always escalate**.
6. PASS requires completed proposed validation, or explicit `NOT_APPLICABLE` for a parent-confirmed zero-call plan. Missing/failed/incomplete tests → `CANNOT_REVIEW`.
7. A truncated diff never yields a full PASS. When `ReviewReport.diffCoverage.truncated` is true (the text-diff path capped the diff below `maxDiffLines`), a PASS report is an effective **PARTIAL**: `decidePushGate` blocks (no token stamp) and `autoPassOnNitOnly` cannot auto-stamp even for an all-NIT report with a test PASS. CRITICAL escalation still takes precedence. The direct-inspection path (orchestrator bridge) reviews the full `baseRef..HEAD` diff, so it carries no truncation (full coverage; `diffCoverage` absent).
8. Tokens are sha-scoped, not branch-scoped.
9. No persistence — session reload clears all tokens. A fresh review report for the same sha and an explicit base-ref re-review kickoff both revoke a previously stamped PASS token before it can be reused.
10. Auto-review sticky guard: once attempted, same HEAD not auto-attempted again.
11. Legacy/injected reviewer execution has no bash; the orchestrator bridge's verifier child may use built-in read-only Git only. When a safe validation runner is unavailable, that validation is recorded as NOT_RUN; package scripts from the reviewed checkout never run on the host. Neither path permits host mutation or publishing.
12. `/pr-review` and `pr_review` share one coordinator, one in-progress guard, one dispatch instance, and one exact-HEAD token store — no duplicate review or stamping path.
13. `pr_review` is asynchronous: `execute` only kicks off the background dispatch and returns compact state; it never awaits the follow-up `orchestrate` result (no deadlock).
14. `pr_review` and the coordinator **never publish** — no `git_safe`/`gh_safe` push/pr_create/update/merge. The push gate stays fail-closed until the exact HEAD has a PASS token, so a parallel `pr_review` + publish batch cannot bypass it.
15. An explicit `baseRef` is an intentional re-review in both wrappers (bypasses the `already-passed` early return).
16. Incremental review is default-on (`incrementalReview`) and fail-safe: an explicit base ref, a missing/stale last-PASS sha, or a last-PASS sha equal to HEAD all fall back to the default full-range review — a narrower scope is never silently assumed.
17. Below-threshold auto-PASS is opt-in (`PrGateConfig.autoPassOnNitOnly` / `decidePushGate.autoPassOnNitOnly`, default OFF). When ON it auto-stamps a PASS only for an ISSUES report whose findings are all NIT (no CRITICAL/WARNING) **and** whose test execution status is an explicit `PASS` (NOT_RUN/absent/FAIL do not qualify — auto-PASS is a relaxation, so it demands a positive test signal) **and** whose diff was **not** truncated (`diffCoverage.truncated` must be false/absent). It never relaxes CRITICAL security escalation.

## Common failure modes

- **Token cleared on reload**: Session reload clears in-memory tokens. Re-run `/pr-review` after reload.
- **Linter not clean**: Review blocked by `isLinterClean`. Fix linter findings first.
- **Diff too large**: Diffs exceeding `maxChangedLines` (5000) are rejected before review. Use `.pi/reviewer.skip` to exclude files.
- **PARTIAL review (truncated diff)**: The text-diff path caps the diff at `maxDiffLines` (4000). A PASS on a truncated diff is an effective **PARTIAL** and blocks publish (`ReviewReport.diffCoverage.truncated`). Split the PR (or raise the cap deliberately) and re-review for full coverage.
- **Report parse failure**: Child Pi output without a parseable `## Review Report` block → diagnostics retained in a fresh private `pi-reviewer-failure-*` directory under the system temporary directory (or an internally supplied private temporary root), never `~/.pi/reviewer-failures/`. The blocked message reports the recovery path. Each directory is mode 0700, its files mode 0600, and diagnostic JSON and prompt are each limited to 1 MiB. Check `sidecar.json` for raw output and `reviewer-prompt.md` for the prompt; temporary diagnostics may disappear during system cleanup. `classifyReviewerFailure` (`src/pr-gate/reviewer.ts`) matches known stderr signatures (e.g. pi-compact-plus stale-extension-context crashes during auto-compaction in the ephemeral reviewer child) and appends an actionable remediation hint to the blocked message — additive only; the verdict stays fail-closed. The child sets `COMPACT_PLUS_DISABLE_AUTO_COMPACTION=true` as the kill switch.
- **Test execution missing**: Report says PASS but no `### Test execution` section → overridden to `CANNOT_REVIEW`. Ensure the reviewer runs test commands.
- **Base ref not found**: If `origin/master` doesn't exist, falls back through the chain. Verify the base ref exists.
- **Reviewer prompt exceeded safety budget**: The rendered task prompt exceeded `maxReviewerPromptChars` (default 100000), so the reviewer child was never spawned. The blocked message from dispatch asks you to reduce scope — split unrelated/generated changes out, narrow the base ref for incremental re-review, or shrink large generated docs/fixtures — then re-run `/pr-review`. Do not raise the knob to bypass the guard. Setting it to `0` or negative disables it (not recommended).
- **Duplicate commands**: If Pi loads both this package and old local extension files. Disable old local extensions.

## Safe-edit guidance

- **Changing gate logic**: Always maintain the fail-closed contract. Any ambiguity or error → block. Add test cases to `test/pr-gate-gate-decision.test.ts`.
- **Adding a gated action**: Update `DEFAULT_GATED_ACTIONS` and `GATED_TOOL_NAMES`, ensure `inferAction` handles the new action shape.
- **Changing the reviewer tool list**: Update `PR_REVIEW_CONFIG.tools` and `PR_REVIEWER_FORBIDDEN_TOOLS`. Run `assertPrReviewerToolPolicy()` to verify. **Never** grant bash or mutating tools to the child reviewer.
- **Changing report format**: The parser in `parseReviewReport` (`src/shared/review-report.ts`) and the output format in `system.md` are tightly coupled. Update both together. Add test cases to `test/reviewer.test.ts`.
- **Changing diff limits**: Update `maxDiffLines` and `maxChangedLines` in `pr-review-config.ts`. These are cost guards.

## Source map

| File | Purpose |
| --- | --- |
| `src/pr-gate/index.ts` | Extension entry point, command + tool registration, state factory |
| `src/pr-gate/gate-decision.ts` | Pure decision core (`decidePushGate`) |
| `src/pr-gate/push-gate-hook.ts` | `tool_call` interceptor (veto-only) |
| `src/pr-gate/pass-token-store.ts` | In-memory PASS token store |
| `src/pr-gate/pr-review-dispatch.ts` | Review orchestration |
| `src/pr-gate/reviewer.ts` | Bounded child supervision and report parsing delegation |
| `src/pr-gate/immutable-review-checkout.ts` | Captured detached HEAD checkout, dependency copy, integrity recheck and cleanup |
| `src/pr-gate/reviewer-sdk-spawn.ts` | Trusted SDK/tool selection, credential IPC and private worker bootstrap |
| `src/pr-gate/reviewer-sdk-worker.mjs` | Explicit SDK runtime, closed tools/resources, completed-answer checks and redacted diagnostics |
| `src/pr-gate/reviewer-closed-session.ts` | Injectable session construction, closed resource loader and disposal |
| `src/shared/review-report.ts` | Shared `parseReviewReport` — turns reviewer text output into a `ReviewReport` |
| `src/shared/reviewer-model-policy.ts` | Independent reviewer model selection: canonical identities, author exclusions, eligibility |
| `src/pr-gate/pr-review-config.ts` | Reviewer tool policy, review limits, and runtime model resolution |
| `src/pr-gate/auto-review-trigger.ts` | Linter-clean → auto-review bridge |
| `src/pr-gate/reviewer-skip.ts` | `.pi/reviewer.skip` parser |
| `src/pr-gate/test-execution.ts` | Ecosystem detection and test command recommendation |
| `src/pr-gate/workspace-validation.ts` | Bounded static workspace and TypeScript project discovery |
| `src/pr-gate/vitest-routing.ts` | Bounded explicit test/config ownership; no config evaluation |
| `src/pr-gate/review-coordinator.ts` | Shared review-start coordinator (`/pr-review` + `pr_review`) |
| `src/pr-gate/pr-review-tool.ts` | Agent-callable `pr_review` custom tool definition |
| `src/pr-gate/prompts/system.md` | Reviewer system prompt |
| `src/pr-gate/prompts/task-template.md` | Reviewer task template |

### Compiled Node test planning

For a package whose test script has the bounded literal shape
`tsc && node --test ...`, targeted TypeScript tests map through the package's
`tsconfig.json` to emitted JavaScript paths and `prebuild: "tsc"`. The safe runner
compiles in the owned review checkout before resolving fresh output. Source
files remain the keys for trusted timeout overrides. Explicit source loaders
and ordinary direct JavaScript projects keep their existing behavior; a `tsx`
dev dependency alone does not add a loader to compiled output.
JavaScript stays direct when JavaScript emit is disabled, or when it lies
outside explicit `rootDir` (an import that pulled it into emit would fail the
required prebuild). With JavaScript emit enabled, root-selected inputs map to
output; other JS inside `rootDir` refuses as ambiguous, including shadowed
siblings. Imports can add compiler inputs beyond `files`/`include` roots;
this static planner does not resolve a module graph. Tests already inside the
output directory are refused.
Only a runner owning a changed test needs its prebuild script inspected, so an
unused root script cannot block independently configured workspace tests.

This is static JSONC inspection, including a bounded repository-contained
relative `extends` chain. Root/output and selection paths resolve relative to
the configuration declaring them. Shared captured repository inputs/configs
are supported; runtime and auxiliary output paths must remain in the selected
package. Unknown emit mappings, escaping paths, project references, no emit,
declaration-only output, combined bundles, null file-selection fields, linked compiler configurations/test
sources and unsupported script grammar refuse
with a reason. Repository scripts/configuration are never evaluated by planning.
Wildcard selection uses a bounded TypeScript-style component matcher rather
than generic globs: hidden/minified files, implicit dependency directories,
literal exceptions, exclusion prefixes and sibling extension priority are
checked against compiler parser oracles. One shared plan budget bounds wildcard
work; exhaustion and invalid trailing recursive includes refuse before review.
The compiler invocation remains the existing trusted bare `tsc`, without flags
or an alternate project option.

Filename targeting remains conservative. This feature does not promise a broad
Node suite for every source/helper change; reviewers must inspect relevant test
coverage as the discovery guidance already requests. A generated file path or
passing typecheck is not proof of complete semantic test coverage.

## Parent outcome and assessment retention

See [Read the separate parent outcome](agent-review-workflow.md#read-the-separate-parent-outcome)
for the v1 status fields, cached-token origin rules, material-scope semantics and
host-only proof-blocked terminal-assessment retention. The private producer facts
are defined in `review-observations.ts`; `review-outcome.ts` is an observation
builder, never a token sink. Dispatch remains the sole existing gate/stamp path.
The coordinator owns cancellation cleanup through terminal delivery.

Finding explanations may include trigger, execution path, impact, introduction,
counterevidence, verification, evidence confidence and root cause. Old Markdown
without them remains readable. These model-authored explanations never lower or
erase parsed WARNING/CRITICAL severity. The shipped SDK prompt lists its actual
four inspection and eight safe-validation tools and promises no extra tools.
