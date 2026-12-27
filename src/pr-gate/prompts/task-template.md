# PR Review — Task

## Review Task Context

{{TASK}}

## Changed Files

{{FILES}}

## Diff

{{DIFF}}

## Test Execution Plan

{{TEST_PLAN}}

{{EXTRA_INSTRUCTIONS}}

---

## Instructions

1. Read the complete changed human-authored code and relevant surrounding
   code in the filtered scope. Preserve unknown brief criteria and constraints.
2. Follow the generated Test Execution Plan using its JSON tool arguments,
   including explicit `timeoutMs`. Keep per-file test calls separate, preserve
   Node loaders, retain whole-project typecheck, and lint only listed paths.
   Run additional relevant tests when changed behavior needs unchanged coverage.
3. Trace changed behavior across callers, consumers, configuration, state,
   errors, cancellation and lifecycle. Use relevant risk lenses from the system
   prompt, with additional depth where impact warrants it.
4. Discover candidate defects, then challenge each against guards and
   counterevidence. Establish trigger, reachable path, impact, introduction or
   worsening, and verification. Cite the file, line and code; deduplicate root causes.
5. Calibrate severity by impact, separate from evidence confidence. Keep
   style/unrelated pre-existing issues advisory unless an explicit requirement
   or material worsening makes them relevant. Every WARNING/CRITICAL blocks.
6. Emit the `## Review Report` block and stop.

### Important

- You are **read-only**. Do not use `write`, `edit`, `hashline_edit`, `bash`,
  `git_safe`, `gh_safe`, or any mutating Seeds/Mulch tools.
- Do not use `container_safe`; this reviewer runs host-side with no container.
- Use only the safe validation runners (`run_biome`, `run_vitest`,
  `run_typecheck`, `run_pytest`, `run_cargo_test`, `run_node_test`, `run_ruff`) to
  execute the required validation. Python Ruff lint is separate from pytest.
- Include bounded test results in `### Test execution`; cite any sidecar ref
  instead of pasting raw logs. Incomplete or unavailable required validation
  stays `NOT_RUN`; executed failures stay `FAIL`. A passing subset cannot
  turn an incomplete required check into `PASS`. Use `NOT_APPLICABLE` only
  for a generated zero-call plan when no executable validation applies, and
  explain why; it is not evidence of executed tests.
- Focus on the **supplied, filtered diff**. Normally it compares a base commit
  with HEAD. For an initial-commit review it contains the entire initial
  snapshot as additions; no parent commit exists. Do not replace that scope
  with an empty HEAD-to-HEAD comparison.
- If you cannot read a file or run a test, note it under
  "What could not be verified" with the reason.
