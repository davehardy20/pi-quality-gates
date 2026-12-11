<!-- markdownlint-disable MD013 -->

# Reviewer evaluation

The optional repository workflow starts with ten **synthetic analogues**, not a
historical benchmark. Eight cases are tuning cases and two are holdouts. Labels
and root-cause descriptions remain in the owner corpus module, outside every
materialized reviewer checkout. Case identifiers are absent from source files,
commit messages and checkout names. The clean-change control preserves an
unrelated pre-existing defect so later semantic adjudication can distinguish
new blocking findings from advisory observations.

## Local fixture validation

From this development checkout, after the trusted adjacent `pi-safe-tools`
checkout has been built:

```bash
npm run test:evaluation-fixtures
# Or select an already trusted, built installation:
PI_SAFE_TOOLS_ROOT=/absolute/path/to/pi-safe-tools npm run test:evaluation-fixtures
```

This command makes **zero model requests**. It creates a fresh owned Git
repository per case, commits fixed baseline/head sources with deterministic Git
identity and dates, then copies the already-installed TypeScript, Node types,
Undici types and Biome packages. It never installs packages or executes package
scripts from the fixture. The package's literal Node test script is planning
metadata only. Copy quotas match immutable review capture: 128 MiB per file,
1 GiB total, 100,000 entries and depth 64. Symlinks in the selected installed
package trees are refused; the owner creates only two relative `.bin` links.

The production planner must retain Node tests, whole-project typechecking and
Biome calls. All run through the actual compiled safe runner with 30-second
per-call budgets. The fixture's explicit `allowJs` configuration includes every
source/test file; semantic regressions deliberately pass its ordinary tests.
Biome checks parsing and unreachable code with formatting disabled. This is a
small declared mechanical scope, not a comprehensive style or defect check.
Unit tests separately demonstrate every labelled behavioral regression against
its baseline, cross-file unit mismatch and equivalence of the clean refactor.

Output contains commit/source/label/toolchain digests, installed versions and
bounded call statuses. It contains no tool output or transient diagnostic
sidecar text. HEAD/source immutability and complete cleanup are required before
publishing each record or starting the next case. A cleanup failure stops the
batch with unknown ownership. A validation refusal is not a clean review.

## Private live tuning smoke

This repository-only command uses real provider credentials through the original
Pi context and original model registry. After the source/SDK contracts and
independent harness safety review have passed, run the explicitly chosen mode:

```bash
npm run test:evaluation-backend   # simulated HTTP/keys; zero real model requests
npm run review:evaluation-smoke # exactly the two fixed tuning cases
```

Both commands build first. The live mode requires clean committed quality-gates
and safe-tools checkouts, an already installed trusted toolchain and an eligible
reviewer under the normal session policy. It selects that policy's first model
once and pins it across `case-001` and `case-008`, with no fallback or second
worker per case. Cases/models/limits cannot be supplied as command arguments.
Holdouts remain unrun. The command never publishes; any PASS token belongs only
to fresh fixture state and is cleared before projection.

The outer Pi RPC session receives only a private start command, with no parent
LLM turn, ambient extensions, MCP, context files or saved session. The normal
package does not register these private commands. The actual dispatcher,
immutable execution and closed SDK worker perform each review. Actual rendered
system/task hashes, character and UTF-8 sizes are recorded before credentials:
the ordinary task cap remains 100,000 characters and the private combined cap is
100,000. The transport separately allows at most 20 selected fetch requests,
128 KiB of serialized JSON per request and a requested completion ceiling of
4096. A lower original model ceiling stays lower. No response body is inspected
by the guard. Global-fetch observation is not complete network containment;
records explicitly say so. Terminal-message usage is not aggregate billed cost,
which remains UNKNOWN.

Per-call validation budgets are 30 seconds; the computed review budget retains
all required calls with 30-second overhead and a 180-second reviewer ceiling.
TERM/KILL grace and Git/owned-directory cleanup take additional time. The CLI's
outer ten-minute watchdog requests cancellation and waits for settlement; it
does not force-kill an unsettled worker owner. The fixture source is verified
after pending child close, SDK cleanup, assessment discard and immutable capture
cleanup. Exact owner-created diagnostics and fixture roots are removed before
projection or a successor. The safe-tools output directory is replaced only in
the evaluator child's cloned environment, beneath that private diagnostics root.
Transient diagnostics may be written, but are never read or projected.

Foreign traffic, unconfirmed termination or cleanup failure stop the batch.
Failed cleanup retains ownership and the outer process for diagnosis. A missing
or proof-blocked report yields an incomplete record without recovering findings
from a sidecar, private assessment or raw output. A returned ISSUES report can be
complete quality data when native validation, scope, identities, deadlines and
cleanup all pass. Publishing eligibility is a separate observation.

The owner waits for process exit before emitting CLI output and checks public
source/compiled digests before and after execution. Output carries commit/tree,
aggregate tracked-source/expected-build and fixed module/script hashes; these are observations,
not loaded-image attestation. Ignored files are excluded from the inventory. Fixed phase/refusal enums replace raw exceptions. A closed RPC schema checks every required field, value type, enum, digest, byte bound and count relationship before CLI export.
Finding, case-envelope and whole-batch overflow refuse the whole affected record;
no partial finding text is exported. All free-text redaction remains a bounded
heuristic over synthetic fixture findings, with independent adjudication required.
Two tuning cases cannot establish general review quality or a historical
before/after improvement. Do not rerun a case to improve its score.

The inert `review-evaluation-results.ts` module projects at most 32 findings
into a strict 64 KiB record. It preserves only relative catalog paths, bounded
text and explicit location/redaction uncertainty; it drops raw summaries, tool
logs and private output. Any field, count or total-size overflow refuses the
whole quality record. Only the private owner can establish completion
from actual dispatch, native validation, capture, process and budget facts. A
missing or proof-blocked report cannot become a clean result.

Scoring requires independent semantic adjudication bound to immutable
manifest/result hashes. Location overlap alone cannot establish a true positive;
unlabelled findings stay pending. Duplicate root causes, pre-existing blocking
noise and advisory findings need separate counts. Incomplete cases are excluded
from quality denominators, and empty denominators are unknown. Blocking WARNING/CRITICAL findings cannot be reclassified as advisory by the
scorer. It counts distinct detected root causes, duplicate blocking candidates,
false positives, confirmed pre-existing blocking noise and NIT/advisory
observations separately. `precision` excludes confirmed pre-existing findings
from its false-claim denominator. `introducedDefectPrecision` additionally counts
pre-existing blocking noise in its denominator, measuring whether blocking
feedback stays within the changed defect scope. Both use deduplicated detected
roots; duplicate blocking candidates remain a separate count. Neither metric
should be reported without its named denominator and raw category counts. A NIT-only root match
does not satisfy blocking recall. Each completed case needs an explicit
adjudication, including a clean case with no findings. Two tuning runs cannot
establish general precision or recall. These pure functions have no model,
review-start, token or publication authority.

## Initial tuning observations — 2026-12-11

The one authorized batch ran against merged source
`67dc45a74a0397ddbf5dd36715bda6172e7ffc2c`, using Pi SDK 1.9.0 and the normal
first eligible reviewer, `zai/glm-5.3`. Its bounded result SHA-256 is
`b598daa872b4fb9a0b95173fb5a19b0fb8016fb7fec043744205247741a39be8`.
Source/build provenance was unchanged before and after the batch.

| Tuning case | Assessment | Native validation | Cleanup | Observed requests |
| --- | --- | --- | --- | --- |
| `case-001` — buggy | INCOMPLETE / CANNOT_REVIEW | NOT_RUN | Confirmed | 1 |
| `case-008` — clean control | INCOMPLETE / CANNOT_REVIEW | NOT_RUN | Confirmed | 1 |

Both cases used one worker, and neither produced a usable assessment. Their
empty finding arrays are not clean results. No ownership remained held, no
foreign request was observed, and no holdout was run. The batch exited with
status 1. It was not retried and no fallback or prompt tuning was used.

The configured ZAI provider had reported a five-hour usage limit during the
preceding normal PR review. The pilot exports no raw provider errors, so its
records establish incomplete observations rather than a specific HTTP failure
cause. Excluding both incomplete cases leaves zero completed assessments and
unknown precision/recall; aggregate cost also remains unknown. These results
do not establish a review-quality baseline or measured improvement. A later
quality run needs a separately approved cohort and usable provider capacity;
the initial one-shot ledger must remain intact.

Source: `src/pr-gate/review-evaluation-corpus.ts`,
`review-evaluation-fixture.ts`, `review-evaluation-results.ts`,
`review-evaluation-runner.ts`, `review-evaluation-owner.ts`, `review-evaluation-wire.ts`;
`scripts/reviewer-evaluation-{run,live,provenance,backend-check}.mjs`;
`test/review-evaluation-{corpus,results,runner,wire,capture-cleanup}.test.ts`.
