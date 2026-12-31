# Knowledge base sync (kb)

`kb` keeps a local knowledge vault and an R2 bucket in sync and refuses to overwrite changes it did not see.

Updated: 2026-12-21

```mermaid
flowchart LR
  IM[Six vault folders] -->|kb import| LR[Local root]
  LR -->|kb push| R2[(R2 bucket)]
  R2 -->|kb pull| LR
  LR --- ST[(state.json)]
  R2 --- ST
```

## Code

- CLI entry: `kb/bin/kb`
- Commands and flags: `kb/src/cli.ts`
- Config and auth: `kb/src/config.ts`
- Import: `kb/src/import.ts`
- Local walk and secret checks: `kb/src/files.ts`
- R2 REST client: `kb/src/r2.ts`
- State file: `kb/src/state.ts`
- Conflict rules: `kb/src/decide.ts` (`decide()`)
- Push, pull, status: `kb/src/sync.ts`
- Module guide: `kb/README.md`

## Config

| Setting | Flag | Env | Default |
| --- | --- | --- | --- |
| Root | `--root` | `KB_ROOT`, then `KNOWLEDGE_ROOT` | `~/Knowledge` |
| Bucket | `--bucket` | `KB_BUCKET` | `knowledge` |
| State file | `--state` | `KB_STATE` | `~/.local/state/kb/state.json` |

The state JSON schema is `{"version":1,"bucket":"<bucket>","files":{"<relpath>":{"etag":"...","md5":"...","size":123}}}`. Local md5 is the content MD5 hex. Remote etag is the etag R2 returns. A single PUT gives an etag equal to the md5 in normal cases, but the code always records the returned etag.

## Auth

- Token: `CLOUDFLARE_API_TOKEN`, else `oauth_token` from `cf` CLI OAuth JSON (`~/Library/Preferences/cloudflare/config/default.json` on macOS, else `$XDG_CONFIG_HOME/cloudflare/config/default.json` when `XDG_CONFIG_HOME` is set or `~/.config/cloudflare/config/default.json` on Linux), else deprecated Wrangler `default.toml` (`~/Library/Preferences/.wrangler/config/default.toml` on macOS, else `$XDG_CONFIG_HOME/.wrangler/config/default.toml` or `~/.config/.wrangler/config/default.toml` on Linux).
- Account id: `CLOUDFLARE_ACCOUNT_ID`, else `KB_ACCOUNT_ID`, else `account_id` from `~/.config/kb/config.json`.
- Base URL: `https://api.cloudflare.com/client/v4/accounts/<account>/r2/buckets/<bucket>/objects`.
- List uses `?per_page=1000` and follows `result_info.cursor` until the response has no cursor or `is_truncated` is false. GET, PUT, and DELETE use the percent-encoded key.
- Retries: `listObjects`, `getObject`, and `putObject` in `kb/src/r2.ts` retry HTTP 429, 500, 502, 503, and 504 up to 4 times with exponential backoff (`500 * 2 ** attempt` ms). Non-retryable 4xx responses throw immediately.
- Never commit a token or account id.
- The Cloudflare REST objects endpoint documents no custom metadata. `kb` does not set custom metadata and does not fake it.
- A key whose URL path contains `..` cannot be written through the Cloudflare REST API or `cf`: the API answers HTTP 403 with a Cloudflare challenge page. Three vault files had `..` in the name and were renamed in the working copy before the first push: `Evidence/.../ir-current-process/Runbooks.._.pdf` to `Runbooks.pdf`, the matching `Runbooks.._.md` to `Runbooks.md` (catalog link updated), and `Scribe/Meetings/Transcripts/2026-09-15 1330 Architecture 1 on 1 ..md` to `... 1 on 1.md`. Never import the old names back from the source vault.

## Commands

- `kb root`: print the local root.
- `kb import --from <dir>`: copy only `Bard`, `Scribe`, `Evidence`, `Reports`, `40 Writing/Voice`, and `40 Writing/Forge Drafts` from `<dir>` into the root. Create folders. Skip files already in the root, never overwrite. Skip `.obsidian` and `.git` folders. Print per-folder counts, total, and a `skipped secrets:` list. Never modify the source.
- `kb push [--dry-run] [--json]`: list remote, compare each local file with state and remote, upload safe changes, and record the returned etag, md5, and size. Never delete remote keys.
- `kb pull [--dry-run] [--json]`: list remote, compare each remote file with local and state, download safe changes through a temp file and rename, and update state. Never delete local keys.
- `kb status [--json]`: local only, no network. Print root, bucket, state file, last-synced count, and files changed locally versus state.
- Exit 0 means no conflicts and no errors. Exit 2 means conflicts were reported. Exit 1 means a usage, auth, or network error. `--dry-run` writes nothing, including no state file. `--json` prints a machine-readable summary.

## Conflict rules

All conflict classification lives in `decide(direction, facts)` in `kb/src/decide.ts`. A `CONFLICT` line names the path, the local md5, and the remote etag.

Push rules for each local file:

1. Remote etag differs from state etag: adopt if remote etag equals local md5, else `CONFLICT` and do not upload.
2. No state entry and remote key exists: adopt if etags equal, else `CONFLICT` and do not upload.
3. Otherwise upload when there is no state entry or local md5 differs from state md5. Record the returned etag, md5, and size.
4. Remote keys with a state entry and no local file: print `deleted locally, left remote` and never delete remote.

Pull rules for each remote key:

1. Secret-like remote key: report `REFUSED`.
2. No local file: get the object, write through a temp file and rename, and update state.
3. Local file with state: if local md5 equals state md5 and remote etag differs from state etag, download and replace. If local md5 and remote etag both differ from state, `CONFLICT` and leave local.
4. Local file without state: adopt when etags equal, else `CONFLICT` and leave local.
5. Local files with no remote key: report and leave local.

Push saves state after every 25 successful uploads and again at the end. Pull saves state after every 25 successful downloads and again at the end. Neither writes state on `--dry-run`. A failed PUT throws before its etag is recorded. A later run adopts files already transferred before the error.

## Secret paths

Never open, copy, upload, download, or print content for these paths:

- Basename ends in `.pem`, case-insensitive.
- Path starts with `10 Work/credentials/`.
- Any path segment is `.obsidian` or `.git`.

`import` collects `.pem` and `10 Work/credentials/` paths under `skipped secrets:` and skips `.obsidian` and `.git` folders. `push` and `pull` skip and report secret-like local and remote keys. `pull` refuses secret-like remote keys and never writes them. `import` does not modify the source. `pull` rejects remote keys with `..` segments or a leading `/`.

## Migration steps

1. Choose the root, bucket, and auth. Use `knowledge-scratch` for all tests. Never write the production bucket `knowledge` during probes.
2. `KB_ROOT=<root> bun kb/bin/kb import --from "/Users/acastro/Library/CloudStorage/OneDrive-Personal/Obsidian/alexandre"`
3. `KB_ROOT=<root> KB_BUCKET=knowledge-scratch bun kb/bin/kb push --dry-run`
4. `KB_ROOT=<root> KB_BUCKET=knowledge-scratch bun kb/bin/kb push`
5. Pull into an empty root with a fresh state file and compare with `diff -r`.
6. When the plan is clean, repeat with the default bucket `knowledge`.
7. Delete scratch objects after tests with `cf r2 objects delete <key> --bucket-name knowledge-scratch --force`.

## How to check

Run from the repo root:

```sh
cd kb
KB_ROOT=/tmp/x bun bin/kb root
bun bin/kb --help
bun src/cli.ts status --json
```

For a sync check, use a temp root and temp state with `KB_BUCKET=knowledge-scratch`. Push a 3 file root plus a `.pem`, list the bucket, pull into an empty root, and run `diff -r`. Then change a file in two synced roots, push, and check `CONFLICT` with exit code 2 and unchanged remote body. Pull from the first state and check `CONFLICT` with exit code 2 and unchanged local body. Check `--dry-run` leaves files, remote, and state unchanged. Delete every scratch key when done.

## Known limits

- Requests are serial. A full vault push or pull takes minutes.
- Remote deletes are not propagated. Push never deletes remote keys. Pull never deletes local keys.
- AI Search is not built yet.
- R2 custom metadata is not set because the REST objects endpoint does not document it.
- On macOS, OneDrive cloud-only placeholder files return `EDEADLK` to POSIX reads. `import` reports them under `unreadable:` and exits 1 after copying the rest. Materialize them with OneDrive and run import again.
