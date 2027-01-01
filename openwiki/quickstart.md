<!-- markdownlint-disable MD013 -->

# pi-quality-gates — Quickstart

`@davehardy20/pi-quality-gates` is a Pi extension package that adds two quality gates to an agent workflow:

1. **Post-Turn Linter** — automatically lints files modified during each agent turn.
2. **PR Gate** — blocks `git_safe push` / `gh_safe pr_create` until current HEAD has a PASS review token. A review can be requested via the `/pr-review` command (human) or the agent-callable `pr_review` custom tool; both share one coordinator.

## What it does

```text
Post-turn (per turn):
  Agent modifies files → turn_end fires
    → Post-turn-linter runs (mechanical checks)
      → findings → auto-fix turn → linter re-runs (loop)
      → clean   → done

PR gate (per publish):
  Agent calls gh_safe push / pr_create
    → tool_call hook vetoes (no PASS token) with a steer
    → agent runs /pr-review
      → review runs via the configured reviewer bridge (host default)
      → on PASS, token stamped; agent retries the push; hook allows
      → on ISSUES, agent fixes → lint-clean → re-review
      → on CRITICAL security, escalate for human ack
```

## Install

```bash
# From a local checkout during development
pi install /Users/dave/tools/pi-quality-gates

# From git
pi install git:github.com/davehardy20/pi-quality-gates

# For one run only
pi -e /Users/dave/tools/pi-quality-gates
```

## Slash commands

| Command | Subsystem | Description |
| --- | --- | --- |
| `/post-turn-linter-run [files...]` | Linter | Run linter now (optional file paths; `--no-fix` flag) |
| `/post-turn-linter-fix` | Linter | Start a fix turn for latest findings (`--report-id=N`) |
| `/post-turn-linter-report [mode]` | Linter | Recover sidecar report: `metadata`/`preview`/`slice`/`full` |
| `/post-turn-linter-status` | Linter | Show current linter state |
| `/pr-review [baseRef] [--cwd <repo>]` | PR Gate | Run a PR review for the current HEAD |
| `/pr-review-brief <JSON\|clear>` | PR Gate | Prepare or clear task context for the current branch; never starts review |
| `/pr-review-status [--cwd <repo>]` | PR Gate | Show active run, elapsed time and last terminal outcome |
| `/pr-review-cancel [runId] [--cwd <repo>]` | PR Gate | Request cancellation; another review can start after cleanup |
| `/pr-gate-status` | PR Gate | Show push gate state (enabled, gated actions, tokens) |
| `/pr-gate-toggle [on\|off]` | PR Gate | Enable or disable the push gate |
| `/quality-gates-status` | Both | Show package identity and debug info |

> In addition to slash commands, the package registers an **agent-callable `pr_review` custom tool** (LLM-callable) that requests the same review as `/pr-review` over the shared coordinator (configured reviewer bridge). It is asynchronous (kickoff + background completion) and never publishes. See [PR Gate](pr-gate.md) and the [Agent-Driven Review Workflow](agent-review-workflow.md).
>
> Source: command registration in `src/index.ts`, `src/linter/orchestrator.ts` (`registerCommands`), and `src/pr-gate/index.ts`.

## Configuration

### Linter config

Create `.pi/linter.config.json` or `.opencode/linter.config.json` in your project root. These files are strict JSON, so comments and trailing commas are not accepted.

```json
{
  "cooldownMs": 15000,
  "reportMode": "auto-follow-up",
  "runtimeMode": "auto",
  "lsp": {
    "enabled": false,
    "settleMs": 500,
    "minSeverity": "warning"
  }
}
```

Key fields (source: `src/linter/types.ts`, `src/linter/config-loader.ts`):

| Field | Default | Purpose |
| --- | --- | --- |
| `cooldownMs` | 15000 | Minimum ms between turn-end lint runs |
| `reportMode` | `"auto-follow-up"` | `"report-only"` or `"auto-follow-up"` (auto-triggers fix turn) |
| `runtimeMode` | `"auto"` | `"auto"`/`"parent"`/`"sub-agent"` — controls sidecar full-recovery behaviour |
| `lsp.enabled` | `false` | Enable LSP diagnostics |
| `lsp.settleMs` | 500 | Quiet period after current versioned diagnostics (0–30,000 ms) |
| `lsp.timeoutMs` | 15000 | Startup/sync/diagnostic deadline (1–600,000 ms); cleanup remains owned |
| `lsp.maxFilesPerWorkspace` | 100 | Checked chunk cap (1–1,000); omissions remain unverified |
| `lsp.minSeverity` | `"warning"` | Minimum severity to report (1=error…4=hint) |
| `linters` | see DEFAULT_CONFIG | Map of file extension → linter definition |

If no config file exists, `DEFAULT_CONFIG` from `src/linter/config-loader.ts` is used. The selected file is strict JSON, regular/non-symlink and at most 256 KiB. Invalid fields, enums, string booleans and out-of-range values produce an explicit error with report-only behavior and LSP disabled; correction is checked on the next run. `cooldownMs` accepts integers 0–3,600,000, CLI `timeoutMs` 1–600,000, and at most 256 extension/linter definitions are accepted. API linters are limited to supported Markdownlint/Go definitions. Markdownlint JSONC remains a separate format.

Default linter assignments: `.md` → markdownlint, `.ts/.tsx/.js/.jsx/.mjs/.cjs` → Biome, `.py/.pyi` → Ruff, `.go` → `gofmt -l` plus module-scoped `go vet ./...`, `.c/.cpp/.cc/.h/.hpp` → cppcheck (with `--suppress=missingIncludeSystem --suppress=checkersReport` — cppcheck runs without system include paths, so unsuppressed `#include <...>` lines are false positives that would latch the lint findings state), `.tf/.tfvars` → tflint, `.rs` → cargo clippy. Files without an extension adapter or completed LSP check are reported as skipped rather than counted as checked.

Biome host selection also supports the optional owner-only `~/.pi/toolchain.json`: `{"schemaVersion":1,"biome":{"sharedCommand":"/opt/homebrew/opt/biome/bin/biome","baselineVersion":"2.6.11"}}`. A declared project dependency takes priority over `sharedCommand`; optional `overrideCommand` deliberately takes priority over both. Invalid selections fail explicitly. Persisted reports include observed tool identities. See [Biome selection](linter.md#pipeline-and-adapter-model) for the contract and trust boundaries.

### PR gate config

No separate config file. The PR gate uses built-in defaults defined in `src/pr-gate/pr-review-config.ts` and `src/pr-gate/index.ts`. The gate is **enabled by default** and gates `push` and `pr_create` actions.

The reviewer bridge defaults to **host**: a headless child Pi runs read-only validation against a **captured, detached copy of the reviewed commit** (an owned temporary checkout with copied `node_modules`; the live worktree is not validation evidence). Setting `PI_PR_REVIEW_BRIDGE=orchestrator` routes the review through a host-side orchestrate `verifier`/`pr-review` child instead; neither bridge runs in a container today.

PR reviewer config (`src/pr-gate/pr-review-config.ts`): model, `timeoutMs: 45 * 60_000` (45 minutes), `maxDiffLines: 4000`, `maxChangedLines: 5000`, and a read-only legacy/injected tool policy. The reviewer model is selected at review time from the ordered `profiles.reviewer` profile in `~/.pi/agent/model-fallbacks.json` (legacy `worker` profile supported), excluding the active session model and assistant models recorded in the session branch — no eligible model means CANNOT_REVIEW. The orchestrator bridge's verifier child prefers custom safe Git/validation tools, falls back to built-in read-only Git only, and records unavailable safe runners as NOT_RUN — package scripts never run on the host.

### LSP server config

Optional background LSP validation uses installed servers only. Current versioned diagnostic publications are required; missing or versionless evidence remains unverified. LSP server mappings live in `~/.pi/lsp-config.yaml`. See `src/shared/lsp-server-resolver.ts` for built-in server definitions and override format.

Canonical bare `pyright-langserver`/`typescript-language-server` commands consume optional owner entries in `~/.pi/host-tools.json`, before PATH checks or installation. Official package/bin/physical-entry validation uses trusted Node and a scrubbed environment; Pyright entries must share a physical package. Invalid managed selections fail without fallback/install. Disabled, custom and absolute commands retain authority; missing registry/entries remain legacy. Runtime getters and persisted `toolExecutions` distinguish `packageVersion`/`versionEvidence: "package-manifest"` from optional bounded `serverInfoVersion`. Reload to replace cached clients after path changes. This does not change required current-version diagnostic coverage.

## Build and test

Node **>=22.19.0** is required (`package.json` engines).

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # biome check src test — lint/format gate
npm run test        # vitest run
npm run build       # tsc -p tsconfig.build.json → dist/
npm run audit       # npm audit --audit-level=high — enforced in CI
```

Formatting/linting is via Biome (config in `/biome.json`); the `npm run lint` script runs `biome check src test`, checking the whole `src`/`test` trees — the same scope CI checks. PR-review Biome validation is not this gate: review proposes `run_biome` over the existing changed supported JS/TS/JSON/JSONC files, scoped by the repository's own Biome `files.includes` (see [Biome scope in PR-review validation](review-biome-scope.md)). Required typechecking stays whole-project per discovered `tsconfig.json`.

## Documentation map

- [Architecture](architecture.md) — Extension model, module dependency graph, shared modules, how the two subsystems interact.
- [Overflow recovery](linter-queue-recovery.md) — bounded queues, blocked chunks and complete original-manifest replay.
- [Post-Turn Linter](linter.md) — Lifecycle, pipeline/adapter model, orchestrator state machine, report hygiene, LSP integration, change-entrypoints, invariants, safe-edit guidance.
- [PR Gate](pr-gate.md) — PASS token flow, gate decision logic, push gate hook, child Pi reviewer dispatch, auto-review trigger, test execution plan, change-entrypoints, invariants, safe-edit guidance.
- [Agent-Driven Review Workflow](agent-review-workflow.md) — How the agent calls `pr_review`, kickoff states, the end-to-end loop, and the retained safety boundaries (actor separation, fail-closed gate, exact-HEAD PASS, reviewer tool policy).
- [Testing](testing.md) — Test patterns, conventions, commands, and source maps.
- [Reviewer Evaluation](review-evaluation.md) — Synthetic corpus, optional bounded tuning pilot, independent adjudication and measurement limits.

## Key facts for agents

- **Entry point**: `src/index.ts` exports `qualityGatesExtension` (default), which registers both subsystems via `pi.registerCommand` and `pi.on`.
- **Two subsystems**: `src/linter/` (post-turn linter) and `src/pr-gate/` (PR review gate), sharing infrastructure in `src/shared/`.
- **TypeScript**: strict mode, ES2022, NodeNext module resolution. Import paths use `.js` extensions in source (NodeNext convention).
- **No `vi.mock()` anywhere** — all test mocking is via dependency injection through factory functions with injected deps objects.
- **Biome formatter**: tab indent by default; 8 specific files use 2-space indent (see `/biome.json` overrides).
- **In-memory PASS tokens**: the PR gate's token store is not persisted. Session reload clears all tokens, requiring re-review.
