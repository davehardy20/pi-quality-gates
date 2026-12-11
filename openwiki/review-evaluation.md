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

## Live quality evaluation

Live execution and scoring are not activated by the fixture command. The
remaining harness must compose the actual dispatcher, immutable execution,
closed SDK worker and its private fixed-budget evaluation transport. Source,
contract and independent safety review must precede exactly one buggy and one
clean **tuning** case (`case-001`, `case-008`). Holdouts must remain unrun by the
model during initial tuning. A local validation pass is not review-quality
measurement, provider compatibility evidence or a PASS token.

Later scoring requires independent semantic adjudication bound to immutable
manifest/result hashes. Location overlap alone cannot establish a true positive;
unlabelled findings stay pending. Duplicate root causes, pre-existing blocking
noise and advisory findings need separate counts. Incomplete cases are excluded
from quality denominators, and empty denominators are unknown. Two tuning runs
cannot establish general precision or recall.

Source: `src/pr-gate/review-evaluation-corpus.ts`,
`src/pr-gate/review-evaluation-fixture.ts`,
`scripts/reviewer-evaluation-run.mjs`,
`test/review-evaluation-corpus.test.ts`.
