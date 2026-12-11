<!-- markdownlint-disable MD013 -->

# Linter overflow recovery

The ready queue holds at most 1,000 paths. A larger event creates private disk-backed obligations under `~/.pi/agent/linter-queue`, bound to an owner, context root and session generation. Each later mutation creates another epoch, even if the same path appeared earlier. Normal snapshots allow at most 10,000 original records and 4 MiB of serialized data; serialization overhead can reach the byte cap sooner. The ledger allows 10,000 epochs and 16 MiB. Capacity, integrity, access or retirement failures leave explicit incomplete coverage.

Successful chunks never clear an unverified remainder. Only affirmative validation or a confirmed `ENOENT` deletion completes an obligation; permission failures do not prove deletion. Failed attempts are held to avoid automatic retry loops. `/post-turn-linter-status` shows pending/ready counts, the original-path digest/count, private ledger reference and failure reason. Session branch restore accepts only matching-root, intact evidence. Older retired references may require manifest replay.

## Retry a failed validator

Repair the validator/configuration, then run:

```text
/post-turn-linter-run --retry-overflow --no-fix
```

This selects a bounded chunk including previously blocked paths. Further ready chunks drain normally. A retry is a new validation, not acknowledgement of old failures.

## Paths without a configured validator

An overflow obligation for an unsupported extension stays blocked when the pipeline reports it as skipped. This deliberately differs from an ordinary run's clean-with-skips summary: skipped paths have no validation proof and cannot discharge durable coverage. Configure a trusted CLI/API validator for that extension in the selected linter configuration, or enable an installed LSP server that provides current versioned publications, then use `/post-turn-linter-run --retry-overflow --no-fix`. Repeat the retry for blocked chunks; ready chunks drain normally. A confirmed file deletion also discharges its obligation.

For example, add your project's validator under `linters[".custom"]` with a valid CLI definition (`type`, `name`, `command` and `args`) before retrying `.custom` files. Changing configuration takes effect on the next run. Do not remove an adapter to clear a previous failure: it stays unverified until fresh validation or confirmed deletion. Manifest recovery repairs queue evidence and still requires validation; it cannot make an unsupported file clean. If no suitable validator exists and the file remains present, coverage stays incomplete.

## Recover incomplete private evidence

Repair private storage first. Supply a regular, stable JSONL manifest containing the **complete original ordered path records**, including duplicates, for every outstanding epoch. Each path is an absolute normalized path encoded as a JSON string. Separate epochs with `{"epoch":true}` on its own line; a one-epoch manifest needs no separator. Preserve event order and any queued-prefix records captured by the first overflowing event. Use the original session/tool records or intact private epoch snapshots; a fresh repository walk alone cannot reproduce this identity.

```jsonl
"/absolute/project/first.ts"
"/absolute/project/second.ts"
{"epoch":true}
"/absolute/project/first.ts"
```

```text
/post-turn-linter-run --recover-overflow=/absolute/recovery.jsonl --no-fix
```

The replay must match the stored epoch chain, ordered path digests and counts before replacing the barrier. It streams in 1,000-record chunks, with at most 10,000 chunks, 32 KiB per JSONL line and 4,096 characters per path. Cancellation, changed/nonregular manifests, missing epochs or digest mismatch refuse recovery and preserve incomplete coverage. A valid replay queues fresh validation; it does not mark paths clean.

If the ledger is intact and only one epoch needs recovery, `--epoch=ID` selects its private snapshot's `id`. Other epochs remain outstanding. If the original records cannot be reconstructed, coverage remains unverified; deleting files in private storage or acknowledging the warning cannot establish clean status. Keep session records and recovery files until validation finishes.

Private queue files use owner/root isolation, restrictive permissions, bounded no-follow reads and journaled retirement. This supports one logical coordinator per owner/root, not arbitrary concurrent processes sharing a session head. Superseded snapshots are retired only after a replacement head is durable; cleanup debt blocks further growth until storage is repaired.
