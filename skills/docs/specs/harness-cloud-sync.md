# Harness cloud history sync

Updated: 2026-12-18

Every machine keeps its local ledger. A background job pushes append-only journal rows and current state snapshots to one Cloudflare Durable Object. Sync never blocks a harness tool call or decision because the local ledger stays the source of truth.

## Architecture

```mermaid
flowchart LR
  subgraph M[Each machine]
    L[(ledger.db)] -->|triggers copy rows| O[(sync_outbox)]
    J[harness serve sync job<br/>or harness sync] -->|Bearer machine token| W
    O --> J
  end
  W[Worker harness-sync<br/>token hash -> machine_id] --> D[(Durable Object<br/>ledger_id)]
  D --> JN[(journal hot rows)]
  D --> ST[(state_rows)]
  D --> JB[(journal_batches manifests)]
  D --> SR[(streams cursors)]
  JN -->|maybeArchive oldest rows| R[(R2 dated JSONL)]
  R -->|rehydrate legacy manifests| JN
  D -->|maybeArchive| JB
  C[harness history / sync export] -->|read token| W
  W -->|hot query + cold objects| D
  D -->|cold read| R
```

- Local code: `harness/src/sync/protocol.ts`, `harness/src/sync/config.ts`, `harness/src/sync/client.ts`, `harness/src/sync/history.ts`, `harness/src/sync/export.ts`, migration `harness/src/ledger/migrations/020_sync.sql`, CLI `harness/src/cli.ts`, job in `harness/src/jobs/jobs.ts`.
- Cloud code: `harness/cloud/src/index.ts`, `harness/cloud/src/ledger-do.ts`, `harness/cloud/src/archive.ts`, `harness/cloud/src/auth.ts`, `harness/cloud/cloudflare.config.ts`.
- Tests and local probe: `harness/tests/sync.test.ts`, `harness/cloud/scripts/probe.ts`.

## Local outbox

- Migration `020_sync.sql` adds `sync_state` and `sync_outbox`.
- A trigger copies every new journal row into `sync_outbox` in the same transaction. `prune` may delete local journal rows after 14 days; the outbox copy stays until the Worker acknowledges it.
- Triggers on `sessions`, `rules`, `requests`, `applies`, `workstreams`, `workstream_steps`, `workers`, `bundles`, and `worktrees` record one pending op per row key. A later change replaces the pending op for that key.
- The migration backfills existing retained rows once. Rows already pruned before the migration cannot be recovered.
- `sync_state` stores `stream_id`, `last_outbox_seq`, `last_success_at`, and `last_error`. The bearer token lives only in `~/.config/harness/sync.json` with mode `0600` or `HARNESS_SYNC_CONFIG`.

## Wire protocol

`POST /v1/ledgers/<ledger>/ingest` with `Authorization: Bearer <machine-token>` takes:

```json
{
  "stream_id": "uuid",
  "journal": [{"outbox_seq": 1, "seq": 1, "prev_hash": "...", "row_hash": "...", "event": "prompt"}],
  "state": [{"outbox_seq": 2, "table": "sessions", "key": "s1", "op": "upsert", "row": {"id": "s1"}}]
}
```

- Ingest writes new journal rows into the DO `journal` table and advances the stream cursor in one transaction. Ingest writes nothing to R2.
- A retried batch returns `journal_duplicates` and writes nothing. A row at or below the stream cursor counts as a duplicate even after it was archived out of the DO.
- A seq gap, a non-increasing seq, or a `prev_hash` mismatch returns HTTP `409` and writes nothing.
- State rows are stored as JSON in `state_rows` with an `op_seq` guard and a delete tombstone; older ops cannot overwrite newer ones.
- `GET /v1/ledgers/<ledger>/status` requires a read token and returns streams, journal row count, live state row count, archive counters, and `legacy_batches_pending`.
- `GET /v1/ledgers/<ledger>/history?limit=50&machine_id=&event=&before=` requires a read token and returns recent journal rows newest first (`limit` 1 to 200).
- `GET /v1/ledgers/<ledger>/export?kind=journal|state&...` requires a read token. Journal export takes `machine_id`, `stream_id`, `after_seq`, and `limit` 1 to 1000, and returns full rows ascending by `local_seq` with `seq > after_seq` plus `next_after_seq`. Without `machine_id` and `stream_id`, journal export returns the list of streams. State export takes an opaque `after` cursor and `limit` 1 to 1000, and returns `state_rows` fields plus `next_after`.
- The Worker checks the bearer token against SHA-256 hashes in `SYNC_TOKENS` (JSON object `{ "<sha256>": "<machine_id>" }`) and read hashes in `READ_TOKENS` (JSON array or object keys). Tokens never leave the machine except in the Authorization header. The server uses the token's `machine_id` and ignores a claimed id.
- `validateBatch()` rejects unknown tables, bad hashes, oversized strings, or wrong row shapes. `tokens`, `page_auth`, `processes`, `watches`, `jobs`, and `snapshots` never sync.
- The Worker rejects a request body over `SYNC_MAX_BODY_BYTES` (6 MB) with HTTP `413` `batch too large`.
- The DO keeps `machine_id` in every key, so two machines never share rows.
- Each machine has its own hash chain per stream. The DO rejects a gap or fork with HTTP `409`, and the client leaves the outbox rows pending for retry.
- Batches contain at most 500 outbox rows and aim for about 900 KB (`SYNC_MAX_LOCAL_BYTES`). A single larger row goes alone when its serialized JSON is within `SYNC_MAX_BODY_BYTES - 4096` (5,995,904 bytes), for example a 3.5 MB review row. Any row above that hard limit makes `buildBatch()` throw with the outbox seq and byte size before any HTTP call or outbox delete. The final serialized batch must be at most `SYNC_MAX_BODY_BYTES` (6 MB). A push retries on network errors and 5xx without dropping rows. A successful ack deletes outbox rows up to `ack_seq`.
- Journal writes cap non-verbatim `prompt_text` and `reason` at 200,000 UTF-8 bytes (marker `\n…[truncated]` included). Non-verbatim `data_json` over 200,000 UTF-8 bytes is stored as valid JSON `{"truncated":true,"bytes":N,"sha256":"…","preview":"…"}` with about 10,000 bytes of preview. Verbatim rows (`verbatim: true` or `grant.offer`) are not truncated; a row whose sync wire size exceeds 5,500,000 bytes throws before any insert, so a failed append writes no journal or outbox rows.

## Journal storage

Journal rows are hot in the DO `journal` table and cold in R2 bucket `harness-sync-archive`.

- `maybeArchive` runs after each ingest. When the hot `journal` table passes `ARCHIVE_MAX_ROWS` (default `500000`), it moves the oldest rows to R2.
- The bucket has an R2 lock rule `journal-archive` on prefix `journal/` with indefinite retention (added 2026-12-18). Archived objects cannot be deleted or overwritten; new keys still write.
- Archive keys are dated per machine, stream, and UTC day: `journal/<machine_id>/<stream_id>/<YYYY>/<MM>/<DD>/<first_seq>-<last_seq>.jsonl`. The object is JSONL with rows in `local_seq` order.
- Archiving never rewrites an existing key. It calls `head` first and skips the put when the key exists.
- The DO deletes hot rows only after every put succeeds. Manifest rows in `journal_batches` are inserted in the same transaction as the deletes.
- Legacy manifests have the old key shape `journal/<stream_id>/<a>-<b>.jsonl` (3 path segments). On each ingest, the DO rehydrates at most 20 legacy manifests. It reads the object, runs `INSERT OR IGNORE` into `journal`, and deletes the manifest in the same transaction. It deletes the R2 object only after that commit. A missing object keeps the manifest row and records `meta.archive_error`. Rehydrate runs before `maybeArchive`.
- `meta.archived_rows`, `meta.last_archive_key`, and `meta.archive_error` are shown by `status`.

## Read history and export

`harness history` reads remote history with a separate read token. It gets the endpoint and ledger from `sync.json`, and reads the token from `HARNESS_READ_TOKEN` or `~/.config/harness/read-token` (`0600`). It supports `--limit N` (1 to 200, default 50), `--machine ID`, `--event NAME`, `--before MS`, and `--json`. Code: `harness/src/sync/history.ts`, Worker route `history`, DO method `history()`.

- Hot rows come from one indexed SQL query.
- Cold R2 objects are read only when the hot query returned fewer than `limit` rows, or a manifest has `last_time` newer than the oldest hot row returned.
- A request reads at most 20 cold objects, newest manifest first. Rows come from `selectNewest`.
- Results are newest first by `(time, local_seq)` and sliced to `limit`. If the 20-object cap stopped the scan before `limit` rows arrived, `next_before` is the `first_time` of the last object scanned so the caller can continue.

`harness sync export --out FILE` writes one JSONL file with `{"kind":"journal",...}` and `{"kind":"state",...}` lines. It pages every stream and all state, runs `checkChain` across pages per stream, and throws on a gap or fork. It prints `export: N journal, M state, S stream(s), chain ok`. Code: `harness/src/sync/export.ts`, CLI `harness sync export`.

## Operations

Deploy the Worker once from `harness/cloud` with `cf deploy`. Set secrets with `cf workers secrets update SYNC_TOKENS --worker harness-sync` and `cf workers secrets update READ_TOKENS --worker harness-sync`. Create the archive bucket with `cf r2 buckets create --name harness-sync-archive`. Machines never need a Cloudflare login.

Set up one machine:

```bash
printf '%s' "$MACHINE_TOKEN" | harness/bin/harness sync setup --endpoint https://harness-sync.alexandre-castro.workers.dev --machine MacBookPro
```

Run and check:

```bash
harness/bin/harness sync
harness/bin/harness sync status
harness/bin/harness history --limit 20
harness/bin/harness sync export --out harness-export.jsonl
```

The `sync` job runs every minute through `harness serve` and skips when no config exists. It runs asynchronously; a failed push records `last_error` and does not block other jobs.

## Retention and limits

Workers Paid plan limits: Durable Object SQLite includes 50M rows written per month and 5 GB-month storage. R2 includes 10 GB storage, 1M Class A operations per month, and 10M Class B operations per month. Hot journal rows stay in the DO under `ARCHIVE_MAX_ROWS`; older rows move to dated R2 objects once. The DO is named by `ledger_id` (`default` now), so a per-year or per-machine ledger later does not change the client protocol.

Sync size limits: Worker ingest body limit 6 MB (`SYNC_MAX_BODY_BYTES`, under the DO SQLite 8 MB row limit); per-row client hard limit 5,995,904 bytes (`SYNC_MAX_BODY_BYTES - 4096`); soft batch target 900 KB or 500 rows; journal row write caps 200,000 UTF-8 bytes for non-verbatim text and `data_json` fields; verbatim row limit 5,500,000 bytes.

## Verification

```bash
cd harness && bun test tests/sync.test.ts
cd harness && bun cloud/scripts/probe.ts
cd harness/cloud && cf deploy --dry-run
```

The probe starts `cf dev` twice against one temp persist dir. Phase A seeds legacy R2 objects with the `origin/main` Worker. Phase B runs this worktree's Worker and checks rehydrate, history, retry duplicates, gap 409, archive, and export with real HTTP calls.
