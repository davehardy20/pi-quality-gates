<!-- markdownlint-disable MD013 MD032 -->

# Post-Turn Linter

Automatically runs lint checks on files modified during each agent turn. Supports markdownlint, Biome, Ruff, Go (`gofmt` plus `go vet`), cppcheck, tflint, cargo clippy, and optional LSP diagnostics.

## Architecture overview

```text
Extension API (src/linter/index.ts)
    └── Orchestrator (src/linter/orchestrator.ts) — lifecycle, events, commands, state
         └── Pipeline (src/linter/pipeline.ts) — config, adapter selection, execution, merging
              ├── Adapters (src/linter/adapters/) — CLI, Markdownlint, Go, LSP
              ├── Report Builder (src/linter/report-builder.ts) — issue parsing, code excerpts
              ├── Outcome Merger (src/linter/outcome-merger.ts) — combine adapter results
              └── Report Hygiene (src/linter/report-hygiene.ts) — summary, sidecar persistence
```

## Lifecycle and modified-file detection

The orchestrator tracks modified files across a turn via tool execution events:

1. **`tool_execution_start`** — records the tool call in `pendingToolFiles`.
2. **`tool_execution_end`** — extracts modified file paths from the tool result.
3. **`turn_end`** — first sweeps the verified-bytes baseline (`sweepOutOfBandChanges`) and re-queues any file whose `mtimeMs`/`size` drifted since its last verdict, catching edits made outside tool events (bash formatters, external editors, git operations). It then runs the linter if: cooldown has elapsed, there are queued files, and no run is in progress. A bare `post-turn-linter-run` runs the same sweep before falling back to the queue, so the documented gate recovery step cannot answer "no files to lint" after an out-of-band rewrite.

Modified-file detection (`src/linter/orchestrator.ts`, `detectModifiedFilesFromToolEvent` / `detectModifiedFilesFromToolResult`) handles these tool names:
- `write`, `edit`, `create_text_file` → path field
- `hashline_edit` → filePath field (and rename field)
- `lsp_rename` → filePath field
- `ast_grep_replace` → paths array

It also checks `result.details.modifiedFiles` (a shared contract) as a fallback.

**Invariants:**
- Only one run at a time (`runInProgress` guard).
- Cooldown enforced: `now - lastRunAt >= cooldownMs`. A run suppressed by cooldown is **rescheduled** (`scheduleLint`), and remaining queued files are drained after a completed run, so queued files are never silently dropped.
- The ready queue is capped at `MAX_MODIFIED_FILES = 1000`; larger events persist bounded overflow obligations. Incomplete coverage remains until every obligation validates or is confirmed deleted. See [overflow recovery](linter-queue-recovery.md).
- `cleanFiles` grants authority only when every covering validator succeeds. Every observed Pi mutation invalidates that authority, even with equal stats; pre-run snapshots and mutation epochs requeue concurrent edits. Failed coverage remains unresolved until a fresh successful check or confirmed deletion. Unchanged-file cache reuse is not performed. A clean LSP result cannot override CLI findings or failed-tool coverage.
- A published verdict describes only the bytes it was computed from. Each pass records post-run `{mtimeMs, size}` for every checked file that was not re-queued as unstable mid-run; `turn_end` re-queues any file whose stats drifted from that baseline, so a stale verdict cannot be re-emitted as if it were current. Detection is stat drift, not content hashing: an out-of-band write that preserves both `mtimeMs` and `size` is not noticed. Baselines are dropped when a file disappears, when it is re-queued mid-run, and on re-initialization or shutdown; re-verifying a file refreshes its retention position, so trimming to the cap evicts the oldest-verified baseline first. When the queue is saturated (`MAX_MODIFIED_FILES`) a detected drift cannot be queued immediately; it stays marked in `pendingDrift` so baseline trimming never evicts the only record of the change. While anything is pending, a clean batch result is downgraded to incomplete coverage, and the pending files are queued and scheduled once the batch drains (or on the next sweep).
- Signature dedup prevents re-reporting identical findings (`lastReportedSignature`).

## Pipeline and adapter model

`src/linter/pipeline.ts` — `createLinterPipeline(options)` creates a `LinterPipeline` with `runChecks`, `summarize`, and `persist` methods.

**`runChecks` flow:**
1. Load config (from options or via `loadLinterConfig`).
2. Build adapters from config (or use injected test adapters).
3. Filter out built-in ignored artifacts (`agent/plans/*.md` and `agent/plans/archive/*.md`).
4. Group files by extension adapter.
5. Run extension adapters sequentially with cancellation checkpoints; owned CLI process concurrency is capped globally at four.
6. Run LSP adapter separately on all filtered files (always last).
7. Merge all results via `mergeValidationOutcomes`.
8. Record `checkedFiles` routed to a validator and `skippedFiles` with no validator. Completed CLI batches preserve exact checked/clean/finding/error coverage even when another batch fails. Each adapter outcome is annotated with per-file `cleanFiles`/`toolErrorFiles`; a file is only marked clean when **every** validator covering it succeeded, so a clean LSP result cannot override CLI findings or missing-tool coverage.
9. If findings: excerpt only authorized physical regular files. No-follow/nonblocking identity checks reject symlink escapes, special/oversize or changed sources. Limits: 256 KiB/file, 1 MiB total, twelve ranges, two context lines, 400 characters/line. Scratch validation remains supported; excerpts outside the context root require project scope.

### Adapter interface

All adapters implement `LinterAdapter` (`src/linter/adapters/types.ts`):

```typescript
interface LinterAdapter {
    readonly name: string;
    readonly key: string;  // unique dedup/grouping key
    run(filePaths: string[], cwd: string, signal?: AbortSignal, onCleanupUnconfirmed?: (message: string) => void): Promise<ValidationOutcome>;
}
```

### CLI adapter (`src/linter/adapters/cli.ts`)

Spawns CLI linters as child processes. Three execution modes:

| Mode | Behavior |
| --- | --- |
| `per-file` (default) | Appends file paths to args; runs in batches of 50 (`BATCH_SIZE`); groups by execution cwd for Biome |
| `workspace` | Groups by project root (walks up to `Cargo.toml`, `package.json`, `.tflint.hcl`, `.git`); no file args |
| `project-root` | Groups by explicit `rootMarker`; no file args |

Tool-specific output controls status. Ruff's exact `All checks passed!` banner with exit zero is clean; exit-zero diagnostics remain findings, and Ruff exits greater than one are tool errors. Command identity recognizes bare/absolute `ruff`/`ruff.exe`; wrapper invocations such as `python -m ruff` retain generic semantics. Existing `gofmt -l` exit-zero findings remain supported. Silent nonzero exits, spawn failures, cancellation, timeouts and output overflow are tool errors.

`src/linter/owned-command.ts`: 1 MiB combined output; four global process slots; TERM then KILL after 250 ms. POSIX slots await direct-child close and no executable group members (including Linux zombie-only settlement). Unconfirmed settlement after 1 second notifies and quarantines new starts until confirmation. Lifecycle cancellation returns after 1.5 seconds with ownership held; the pending lifecycle operation resumes after cleanup. Windows confirms only direct-child close; descendants remain unverified. LSP stderr retains 65,536 characters.

**Biome special handling**: `BIOME_ROOT_MARKERS` (`biome.json`, `biome.jsonc`, `package.json`, `.git`) and `groupFilesByExecutionCwd` run Biome from the project root holding its config. That cwd must always contain the file: Biome aborts with an internal `ignore` crate panic (`Message: path is expected to be under the root`) when an argument lies outside its working directory, and because that crash output carries no path-localized findings the report degrades to a phantom affected file (`Affected files: Source Location: /Users/runner/.cargo/...`). When no marker root exists, the caller cwd is used only if the file lives under it, otherwise the file's own directory — so scratch files written outside any project (for example under `/tmp`) get linted rather than crashing the run.

**Biome selection** (`src/linter/adapters/biome-command.ts`): For the default bare `biome` command, use an owner override if configured, otherwise the checked project's declared `@biomejs/biome`, then the configured shared tool, then PATH when machine configuration is absent. The optional owner-only `~/.pi/toolchain.json` has this closed schema:

```json
{"schemaVersion":1,"biome":{"sharedCommand":"/opt/homebrew/opt/biome/bin/biome","baselineVersion":"2.6.11"}}
```

`overrideCommand` is an optional absolute executable path inside `biome`; it deliberately overrides project pins. `sharedCommand` is only a fallback. Configuration reads are bounded to 64 KiB, regular/no-follow, and reject unknown fields; paths are single absolute executables, never command strings with arguments. Missing selected executables, invalid configuration, invalid dependency ranges or broken declared installations are tool errors, with no silent version switching. `baselineVersion` reports drift; it does not rewrite dependencies or establish project compatibility.

Project discovery is bounded by the nearest Git repository; without Git it uses the nearest owning package or a verified ancestor workspace whose globs include that package. Hoisted workspace installs are supported; unrelated parent projects are not borrowed. Real semver range checks validate the installed package against its declaration. The fixed official `bin/biome` wrapper runs with the current Node and a verified matching platform-native dependency. Physical path containment, 1 MiB regular/no-follow manifest reads and platform/libc checks remain enforced.

Host tools must be native executables or verified official npm/Bun `@biomejs/biome` launchers with a matching native dependency. Generic shell, Node and other script wrappers are rejected before probing, including owner-configured shared/override paths. Directory admission cannot establish the provenance of interpreter/helper symlinks inside that directory. Host npm selection resolves and runs the native target directly without executing the wrapper; provenance records that native executable and optionally the selected wrapper reference, without claiming a wrapper interpreter ran. Declared project dependencies remain the deliberate project-code route; explicit linter commands other than bare `biome` keep their existing behavior. Host-specific native headers provide format diagnostics, not authenticity or a prediction that the OS loader will accept a file: the version probe must still identify Biome, and installed binaries/packages must be trusted.

Host-native probes and checks use a supervised child Node bootstrap calling POSIX `process.execve`, so an OS loader rejection cannot substitute a shell. Missing execve support fails closed. Node 22/24 can abort that child on execve failure; existing parent ownership reports a tool error and settles cleanup. Host core-dump policy is unchanged. Windows keeps direct CreateProcess execution. The bootstrap replaces only the child process, preserving the parent process-group, timeout and cancellation lifecycle. This boundary does not change declared project execution or provide an OS sandbox for trusted native programs.

PATH fallback follows bounded executable provenance (256 components, 40 symbolic links), rejects `node_modules/.bin` or checked-project ownership at every hop, preserves raw `..` until preceding links resolve, and checks directory identity before probing. Owner-configured command locations are deliberate path exceptions, but must still meet the native/official-package format rule. Selected checks and bounded `--version` probes discard case variants of inherited Biome/Node overrides, shell startup controls (`BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `BASHOPTS`, `PS4`, exported Bash functions), common Python/Ruby/Perl loader controls and native dynamic-loader overrides, then set `BIOME_BINARY` only for a verified native package. Other user and Biome settings remain available; this is known-loader hardening, not an OS sandbox. Both probes and checks receive a PATH excluding project-owned and `node_modules/.bin` directories, with the current Node interpreter directory first. Preserve other tools' policies, including Ruff's external trust restrictions. No tool is installed or migrated automatically.

Outcomes, persisted session status and finding summary details include `toolExecutions`: source, actual observed version, executable, project root, known config path and optional baseline drift. Known wrapper/interpreter/native paths are separate fields; an unknown layer is omitted. Full finding sidecars also contain this provenance. Older reports without these optional fields still recover normally. Regression coverage: `test/toolchain-config.test.ts`, `test/linter-biome-resolution.test.ts`, and report/pipeline tests. Reload Pi after updating an installed local checkout.

The built-in Ruff defaults also accept the separate owner registry `~/.pi/host-tools.json`:
`{"schemaVersion":1,"tools":{"ruff":{"sharedCommand":"/opt/homebrew/opt/ruff/bin/ruff","baselineVersion":"0.17.7"}}}`.
Keep the existing Biome `toolchain.json` unchanged. The companion file is bounded to64KiB/32 typed entries and requires a regular, non-symlink POSIX file owned by the current UID without group/other write access (use mode0600). A present registry on platforms without supported ownership verification fails explicitly; an absent registry preserves legacy behavior. Unsupported well-typed identifiers are inert metadata. Pyright CLI/server entries must be paired with equal baselines, even when this consumer only selects Ruff.

Only Ruff definitions inherited from the configuration loader's built-in defaults opt into shared selection. An explicit project definition, including an identical bare `ruff`, keeps its original command, environment and probe behavior. Untagged programmatic configurations/direct adapters also stay legacy. Default and custom routes remain separate during adapter grouping. With an absent registry or a valid registry without Ruff, the default is the original generic CLI route with no added version probe or identity claims. Invalid registry/configured paths fail the eligible default without fallback.

Managed Ruff must be an external native executable, including every raw path component and symlink hop; project-owned paths and `node_modules/.bin` are rejected. A supervised child `execve` probe verifies actual Ruff identity before checking, and its preparation time is deducted from the command budget. Both launches strip inherited `RUFF_*` and known loader controls and exclude project directories from PATH. Checks retain the original arguments/project configuration, including Ruff's own `required-version` errors; this differs from Safe's isolated check policy. Reports record actual executable/version/source and baseline drift. No installation or automatic upgrade occurs. `test/linter-ruff-resolution.test.ts` and `test/linter-ruff-origin.test.ts` cover compatibility/trust routes; the required CI job qualifies official `ruff==0.17.7` only in an isolated test environment and runs `scripts/ruff-native-smoke.mjs` against its actual native payload.

**cppcheck environmental suppressions**: The default C-family args (`.c/.cpp/.cc/.h/.hpp`) append `--suppress=missingIncludeSystem --suppress=checkersReport`. cppcheck runs without system include paths, so every `#include <...>` would otherwise report `missingIncludeSystem`, and `--enable=all` emits an informational `checkersReport` banner; both are environmental false positives that count as findings and latch the findings state (and the PR-review lint gate) on C-file edit turns.

> **Indent note**: This file uses 2-space indent (biome.json override).

### Markdownlint adapter (`src/linter/adapters/markdownlint.ts`)

Thin adapter wrapping the markdownlint engine (`src/linter/markdownlint.ts`). The engine module handles `.markdownlintignore` discovery/filtering (via `minimatch`), violation formatting, and the default config (`{ default: true, MD013: { line_length: 120 } }`). Dynamically imports `markdownlint/promise` at call time.

Markdownlint runs in-process and cannot interrupt an active library call; lifecycle ownership waits for settlement, and generation checks suppress stale results. CLI adapters additionally terminate owned child processes.

### Go adapter (`src/linter/adapters/go.ts`)

Composes two CLI adapters behind one `.go` API adapter. `gofmt -l` checks only the modified Go files and normalizes listed paths into actionable `GOFMT` findings. `go vet ./...` runs once per nearest `go.mod` root through project-root mode, providing semantic and static-analysis validation without executing the program. Either missing executable produces a `tool-error`; findings from one check are preserved alongside tool errors from the other.

### LSP adapter (`src/linter/adapters/lsp.ts`)

Runs LSP diagnostics using owned clients from `src/shared/lsp-service.ts`. Background checks never auto-install servers. The configured timeout covers startup/sync/diagnostics; cancellation and shutdown await actual process cleanup. Each synchronization gets a monotonically increasing document version, including after close/reopen. Only a matching current `publishDiagnostics.version` receipt after synchronization can establish coverage. Quiet-settled empty diagnostics can be clean; absent, stale, versionless or malformed publications are unverified tool errors. Fresh findings and partial successful coverage survive another document failure. Workspace cap omissions are explicit tool errors. Documents close after checks; stderr retains a bounded tail. POSIX cleanup covers the owned process group; Windows descendants remain unverified.

If `config.enabled` is false, returns `clean` with no checked files. Go LSP support resolves to `gopls`, but remains optional because the default Go adapter already runs `gofmt` and `go vet`.

## Config loading

`src/linter/config-loader.ts`:
- `loadLinterConfig(directory)` — reads strict JSON from `.pi/linter.config.json`, then `.opencode/linter.config.json`; uses defaults only when neither exists. Selected input must be regular/non-symlink, at most 256 KiB and pass typed field/range validation. Malformed/unreadable config fails explicitly without falling through; failure forces report-only with LSP disabled until correction. Each run uses one selected configuration snapshot. CLI `timeoutMs` applies per command/batch, so a full adapter run can span several such budgets. Selected-config checks do not claim atomic no-follow protection against concurrent path replacement on Windows. Configuration failures report no checked files and retain configuration-only pending paths across restore; after correction, only these entries can resolve on an explicit skip. Prior validator failures still require affirmative coverage. These files are parsed with `JSON.parse`, so comments and trailing commas are not accepted.
- `parseJsoncConfig(configData)` — strips `//` and `/* */` comments and trailing commas for markdownlint config only.
- `getLinterForFile(filePath, config)` — looks up linter definition by file extension.
- `loadMarkdownlintConfig(directory)` — loads `.markdownlint.jsonc`/`.json` and merges over `DEFAULT_MARKDOWNLINT_CONFIG`.
- `MAX_MODIFIED_FILES = 1000` — ready-chunk cap; overflow identities persist separately.

Config keys in `linters` are file extensions (e.g., `".ts"`).

## Report hygiene and sidecar

`src/linter/report-hygiene.ts` — the most complex reporting module. Key exports:
- `writeLinterReportSidecar(options)` — writes redacted sidecar via shared `writeReportSidecar` with `toolName: "post-turn-linter"`.
- `recoverLinterReportSidecar(options)` — tiered recovery.
- `buildSummaryFirstLintMessage(args)` — parses report, selects top findings, formats message with caps.

**Summary building constants** (`src/linter/report-hygiene.ts`):
- `DEFAULT_MAX_SUMMARY_FINDINGS = 20` — global cap on shown findings
- `DEFAULT_MAX_FINDINGS_PER_FILE = 3` — per-file cap
- `DEFAULT_SUMMARY_MAX_CHARS = 6000` — character cap on message

**Report parsing** (`parseLintReport`): detects `--- LinterName (N files) ---` section headers, parses `path:line:col: message` lines into `ParsedLintFinding`, flags `lowPriority: true` for MD013/line-length findings. Biome human output is normalized by the CLI adapter before summary parsing: formatter headers (`path format ━...`) become synthetic `path:line:1 format ...` diagnostics with short `fix:` hints when replacement lines are available, diagnostic headers (`path:line:col parse ━...`) receive their following `×/!/i` message, format-aborted pseudo-findings are suppressed when parse errors are present, and Biome diff-gutter lines are ignored even when they contain path-like strings. Finding selection prioritises non-low-priority findings.

See [Architecture](architecture.md) → Report sidecar for the generic sidecar system.

## Commands

Registered in `src/linter/orchestrator.ts` → `registerCommands`:

| Command | Behavior |
| --- | --- |
| `post-turn-linter-run` | Manually trigger lint. Accepts file paths, `--no-fix`, `--retry-overflow`, `--recover-overflow=JSONL` and optional `--epoch=ID`; see [recovery](linter-queue-recovery.md). `skipDedup: true`. |
| `post-turn-linter-fix` | Start a fix turn for latest findings. Accepts `--report-id=N`. |
| `post-turn-linter-report` | Recover sidecar: `metadata`/`preview`/`slice`/`full`. `--offset`, `--length`, `--ack-context-cost`. Full allowed without ack in sub-agent runtime. |
| `post-turn-linter-status` | Display internal state snapshot. |

## Auto-fix turn flow

When `reportMode === "auto-follow-up"`, `requestFixTurn` polls `ctx.isIdle()` via `setTimeout` and sends `buildFixInstruction()` as a user message. The fix instruction includes sidecar recovery hints that differ for sub-agent vs parent runtime.

The fix prompt instructs the agent to **continue the active task** after fixing linter findings (verified in `test/post-turn-linter-fix-prompt.test.ts`).

## Outcome types

Defined in `src/linter/types.ts`:

| Type | Values |
| --- | --- |
| `ValidationKind` | `"clean"` \| `"findings"` \| `"tool-error"` |
| `ValidationOutcome` | `{ kind, report, affectedFiles, signature, validationScope?, projectValidations?, checkedFiles?, cleanFiles?, toolErrorFiles?, hasToolErrors? }` — `cleanFiles` are affirmatively validated (authoritative); `toolErrorFiles`/`hasToolErrors` mark failed tool coverage that must survive composition |
| `ValidationScope` / `ProjectValidation` | Physical file/project scope and project-root/validator success identity |
| `ReportMode` | `"report-only"` \| `"auto-follow-up"` |
| `CombinedValidationOutcome` | Extends `ValidationOutcome` with `reportMode`, required `checkedFiles`, and `skippedFiles` |

Merging logic (`src/linter/outcome-merger.ts`): `findings > tool-error > clean`. If any findings exist, the merged kind is `findings`; tool-errors are appended to the findings report, and a validator that returns a non-clean kind with an empty report gets a synthetic `Validator returned <kind> without diagnostics.` line so failures are never silent.

The pipeline derives coverage after adapter execution. Status and findings summaries use `checkedFiles` for the checked count and report `skippedFiles` separately. Only `cleanFiles` (every covering validator succeeded) can clear unresolved file coverage.

The orchestrator additionally keeps an **unresolved map** across turns: files that were checked but not affirmatively clean (findings, tool errors, or failed LSP coverage) keep their per-file diagnostic blocks (`retainFileReport` in `src/linter/report-builder.ts`) and are re-presented on subsequent runs until they validate clean; a deleted file is dropped from the map, and its removal re-queues it if the deletion itself is a modification. Unresolved state is persisted in the `post-turn-linter-status` session entries and restored on `initialize`/`session_tree` (branch navigation re-initializes from the newly active branch; a `clean` status entry resets it). Status messages report `unresolvedFiles` with `{ file, kind, toolError, projects?, requiresFileCheck?, configurationOnly? }`. A `generation` counter cancels in-flight reporting, fix turns and deferred timers when the session re-initializes or shuts down.

Cross-run and restored unresolved diagnostics are scoped to the physical workspace tree (`ctx.cwd`) and related project-validator roots (ancestors or descendants of that tree). Explicitly checked external paths still report fresh failures in their checking run, but do not contaminate unrelated workspace runs. Foreign records remain in the original session history and, while the orchestrator remains initialized, its unresolved map; re-initialization does not import unrelated-workspace records. This neither revalidates nor resolves the foreign files.

`ctx.cwd` binds paths/config/runs; process cwd is a legacy fallback. Pre-run stats plus mutation generations requeue pending/concurrent Pi edits, even with equal stats. Out-of-band writes are caught by stat drift against the last verified bytes (`verifiedStats`); a write that preserves both `mtimeMs` and `size` is not content-monitored. Unrelated diagnostics cannot clean inputs. Project findings retain `projects: [{root,key}]` in `unresolvedFiles`; only that physical project/validator succeeding clears them. Those files are not individually counted as checked.

Submitted-file failures retain `requiresFileCheck` alongside project identities. A later project-only success cannot clear their file-local failures; fresh affirmative file coverage is also required. Persisted entries without the flag conservatively require a fresh file check.

A root-bound initialization promise survives held-cleanup retries. Pi awaits extension tool events; those callbacks resume after initialization finishes, preserving start/end path reconstruction and routing large events through normal bounded overflow handling. Superseded initialization intents and branch navigation cannot promote mutations into their successor; start paths carried through held cleanup belong only to their exact resumed intent.

Project identities remain sticky when configuration changes: restore the original validator/root configuration and validate that scope before retiring it. Changing validators alone does not resolve an older finding. A retained report can include the last diagnostic block after a file-only check; the original project validation refreshes it.

## Core shim (`src/linter/core.ts`)

A transitional re-export module for backward compatibility during refactoring. Re-exports symbols from `config-loader.ts`, `outcome-merger.ts`, `pipeline.ts`, `report-builder.ts`, and `markdownlint.ts`. Contains `@deprecated` functions (`runQueuedLintChecks`, `groupFilesByLinter`) — new code should import from the smaller modules directly.

## Change-entrypoints

| To change... | Start at | Watch out for |
| --- | --- | --- |
| Default linter assignments | `src/linter/config-loader.ts` → `DEFAULT_CONFIG` | Config keys are file extensions |
| Markdownlint config defaults | `src/linter/markdownlint.ts` → `DEFAULT_MARKDOWNLINT_CONFIG` | User config merges over defaults |
| Summary finding caps | `src/linter/report-hygiene.ts` → `DEFAULT_*` constants | These control context budget |
| CLI adapter execution modes | `src/linter/adapters/cli.ts` → `buildCliArgs` / `groupFilesByExecutionCwd` | Biome root-marker handling |
| Auto-fix prompt text | `src/linter/orchestrator.ts` → `buildFixInstruction` | Sub-agent vs parent runtime hints differ |
| Built-in ignored artifacts | `src/linter/pipeline.ts` → `isBuiltInIgnoredAgentArtifact` (`__test__` export) | Currently `agent/plans/*.md` |
| Modified-file detection | `src/linter/orchestrator.ts` → `detectModifiedFilesFromToolEvent` / `...FromToolResult` | Must handle all tool name variants |

## Invariants

1. Only one lint run at a time (`runInProgress` guard).
2. Cooldown enforced before turn-end runs; suppressed or leftover queued files are rescheduled and drained, never dropped.
3. The ready queue is capped at 1000; persistent overflow obligations prevent silent coverage loss.
4. Only affirmatively validated files (`cleanFiles`) clear unresolved coverage; files with failed tool coverage stay unresolved until a later successful check or deletion; skipped files never establish clean authority.
5. Signature dedup prevents re-reporting identical findings.
6. LSP adapter always runs after extension adapters and receives all filtered files; its failed coverage is retained even when another validator is clean.
7. Sidecar files written atomically with `mode: 0o600`; secrets always redacted.
8. Built-in ignored plan artifacts are excluded before queueing and are never linted.
9. A verdict is valid only for the bytes it was computed from: post-run stat baselines are re-checked at `turn_end`, and drift without a tool event re-queues the file rather than repeating the stale verdict.

## Common failure modes

- **Linter not found**: CLI linter binary missing → adapter returns `tool-error` (a non-zero exit without diagnostics is also converted to `tool-error`), which is merged into the findings report and leaves the affected files unresolved until a later successful check or deletion.
- **Go tool missing**: The default Go adapter requires both `gofmt` and `go` on `PATH`; a missing command is reported as a tool error rather than clean.
- **Go module not found**: `go vet ./...` runs from the modified file's directory when no parent `go.mod` exists, so the resulting module error is surfaced rather than silently skipped.
- **Unsupported extension**: Files not routed to an extension adapter or completed LSP check appear in `skippedFiles` and are excluded from the checked count.
- **Biome wrong cwd**: If Biome is not run from its config directory, it may fail or produce no results. The adapter groups files by execution cwd to handle this.
- **LSP unverified**: Missing server/current versioned publication, timeout, cancellation or workspace cap retains failed coverage. Servers omitting diagnostic versions cannot establish clean; LSP remains optional and disabled by default. `settleMs` is a quiet period after current evidence, not proof from elapsed time alone.
- **Duplicate commands**: If Pi loads both this package and old local extension files, commands appear twice. Disable old local extensions.
- **Sidecar full recovery blocked**: In parent runtime, `/post-turn-linter-report full` requires `--ack-context-cost`. Sub-agent runtime (detected via env vars or explicit `runtimeMode`) can recover full without ack.

## Safe-edit guidance

- **Adding a new CLI linter**: Add to `DEFAULT_CONFIG` in `config-loader.ts` with appropriate `rootMarker` and `mode`. Test via `test/linter-pipeline.test.ts` patterns (create real executable fake linter scripts).
- **Adding a new API linter**: Follow the markdownlint pattern — create an engine module with a `run<Name>(filePaths, config?)` function, then a thin adapter in `src/linter/adapters/`. The pipeline's `buildAdaptersFromConfig` dispatches based on `api` + `name`.
- **Changing summary caps**: Update constants in `report-hygiene.ts`. These directly affect how much context the agent receives — too large will bloat parent context.
- **Modifying modified-file detection**: Add the new tool name to `detectModifiedFilesFromToolEvent`. Check `result.details.modifiedFiles` contract in `detectModifiedFilesFromToolResult` if the tool reports modified files in results.

## Source map

| File | Purpose |
| --- | --- |
| `src/linter/index.ts` | Extension registration entry point |
| `src/linter/orchestrator.ts` | Central state machine: lifecycle, events, commands, state |
| `src/linter/pipeline.ts` | Adapter orchestration and execution |
| `src/shared/linux-process-group.ts` | Bounded Linux state observation; zombie-only groups have no executable members |
| `src/linter/owned-command.ts` | Bounded cancellable CLI ownership, settlement and quarantine |
| `src/linter/config-loader.ts`, `config-validation.ts` | Bounded strict-JSON linter config and separate Markdownlint JSONC parsing |
| `src/linter/overflow-ledger.ts`, `overflow-queue.ts`, `queue-storage.ts` | Root-bound persistent obligations, streamed recovery and private retirement |
| `src/linter/types.ts` | Core type definitions |
| `src/linter/core.ts` | Deprecated backward-compatibility re-export shim |
| `src/linter/markdownlint.ts` | Markdownlint engine (ignore handling, formatting, config) |
| `src/linter/outcome-merger.ts` | Validation outcome merging |
| `src/linter/report-builder.ts` | Issue parsing and code excerpts |
| `src/linter/report-hygiene.ts` | Summary building and sidecar persistence |
| `src/linter/adapters/types.ts` | `LinterAdapter` interface |
| `src/linter/adapters/cli.ts` | CLI linter adapter (Biome, Ruff, cppcheck, tflint, cargo) |
| `src/linter/adapters/biome-command.ts` | Scoped project Biome dependency and entrypoint resolution |
| `src/linter/adapters/go.ts` | Go adapter composing modified-file `gofmt` checks with module-scoped `go vet` |
| `src/linter/adapters/markdownlint.ts` | Markdownlint adapter wrapper |
| `src/linter/adapters/lsp.ts` | LSP diagnostics adapter |

The runner treats Linux zombie-only groups as terminated after direct-child close. It reads at most 4 KiB per `/proc/PID/stat`, with 16,384 directory entries and a 500 ms observation budget. Live, malformed, inaccessible or over-budget observations retain ownership. A controlled subreaper regression leaves a real zombie unreaped until the runner returns, then reaps every fixture child. Pipeline and lifecycle hooks propagate cancellation to this runner.

The overflow kernel (`overflow-ledger.ts`, `overflow-queue.ts`, `queue-storage.ts`) rejects empty epochs before storage. Snapshot read/next/ids/complete failures retain the current head; callers must mark and persist unknown coverage with `markFailed` before complete original-manifest recovery.
