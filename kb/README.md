# kb

`kb` syncs the local knowledge vault with a Cloudflare R2 bucket and never overwrites a newer copy.

Updated: 2026-12-21

```mermaid
flowchart LR
  V[Vault source] -->|kb import| R[Local root]
  R -->|kb push| B[(R2 bucket)]
  B -->|kb pull| R
  R <-->|md5 and etag check| S[(state.json)]
```

## Layout

| Path | Role |
| --- | --- |
| `kb/bin/kb` | `#!/usr/bin/env bun` entry. Runs `src/cli.ts`. Works through a symlink. |
| `kb/src/cli.ts` | Argument parsing and command dispatch. |
| `kb/src/config.ts` | Root, bucket, state path, token and account id. |
| `kb/src/import.ts` | Copy the six vault folders and report secret files. |
| `kb/src/files.ts` | Local walk and secret path checks. |
| `kb/src/r2.ts` | REST calls: list, get, put. |
| `kb/src/state.ts` | Load and save `{version:1, bucket, files:{relpath:{etag, md5, size}}}`. |
| `kb/src/decide.ts` | One pure function for all conflict decisions. |
| `kb/src/sync.ts` | `push`, `pull` and `status`. |

## Config

| Setting | Flag | Env | Default |
| --- | --- | --- | --- |
| Local root | `--root` | `KB_ROOT`, then `KNOWLEDGE_ROOT` | `~/Knowledge` |
| Bucket | `--bucket` | `KB_BUCKET` | `knowledge` |
| State file | `--state` | `KB_STATE` | `~/.local/state/kb/state.json` |

`kb root` prints the local root. `CLOUDFLARE_API_TOKEN` overrides the token. `CLOUDFLARE_ACCOUNT_ID` or `KB_ACCOUNT_ID` sets the account id. If unset, `kb` reads `oauth_token` from `cf` CLI's OAuth JSON (`~/Library/Preferences/cloudflare/config/default.json` on macOS, or `$XDG_CONFIG_HOME/cloudflare/config/default.json` / `~/.config/cloudflare/config/default.json` on Linux), falling back to deprecated Wrangler `default.toml` (`~/Library/Preferences/.wrangler/config/default.toml` or `$XDG_CONFIG_HOME/.wrangler/config/default.toml` / `~/.config/.wrangler/config/default.toml`), then `account_id` from `~/.config/kb/config.json`. Never commit a token or account id. The REST API uses `https://api.cloudflare.com/client/v4/accounts/<account>/r2/buckets/<bucket>/objects`. `listObjects`, `getObject`, and `putObject` in `kb/src/r2.ts` retry HTTP 429, 500, 502, 503, and 504 up to 4 times with exponential backoff (`500 * 2 ** attempt` ms); non-retryable 4xx errors throw immediately. The REST API does not document custom metadata for this endpoint, so `kb` sets none.

## Commands

- `kb root` prints the local root.
- `kb import --from <dir>` copies `Bard`, `Scribe`, `Evidence`, `Reports`, `40 Writing/Voice`, and `40 Writing/Forge Drafts` into the root. It creates folders and skips files that already exist. It skips `.obsidian` and `.git` folders. It prints per-folder counts, total, and a `skipped secrets:` list. It never modifies the source.
- `kb push [--dry-run] [--json]` uploads local changes. It never deletes remote keys.
- `kb pull [--dry-run] [--json]` downloads remote changes. It never deletes local keys.
- `kb status [--json]` reads local files and the state file only. It reports root, bucket, state file, last-synced count, and files changed locally versus state. It uses no network.

Exit codes are 0 for no conflicts and no errors, 2 when conflicts are reported, and 1 for usage, auth, or network errors. `--dry-run` prints actions and writes nothing, including no state. `--json` prints one JSON summary.

## Conflict rules

The pure function `decide()` in `kb/src/decide.ts` holds every rule. Local md5 is the content MD5 hex. Remote etag is the etag R2 returns. Push trusts the returned etag.

| Operation | Condition | Action |
| --- | --- | --- |
| push | remote etag differs from state etag, and remote etag equals local md5 | Adopt remote etag in state |
| push | remote etag differs from state etag, and remote etag differs from local md5 | `CONFLICT`, do not upload |
| push | no state entry, remote key exists, etags equal | Adopt |
| push | no state entry, remote key exists, etags differ | `CONFLICT`, do not upload |
| push | no state entry, or local md5 differs from state md5 | Upload, record returned etag, md5, and size |
| push | remote key has a state entry and no local file | Report `deleted locally, left remote` |
| pull | no local file | Download through temp file and rename, then update state |
| pull | local md5 equals state md5, remote etag differs from state etag | Download and replace |
| pull | local md5 and remote etag both differ from state | `CONFLICT`, leave local |
| pull | no state, etags equal | Adopt |
| pull | no state, etags differ | `CONFLICT`, leave local |
| pull | local file has no remote key | Report, leave local |

`CONFLICT` lines show the path, the local md5, and the remote etag. Push saves state after every 25 successful uploads and at the end. Pull saves state after every 25 successful downloads and at the end. Neither writes state on `--dry-run`. A failed PUT never records its etag.

## Secret paths

- Any file whose basename ends in `.pem`, in any case.
- Any path under `10 Work/credentials/`.
- Any key with a path segment `.obsidian` or `.git`.

`import` never opens, copies, or prints the content of `.pem` files or files under `10 Work/credentials/`. It prints their paths under `skipped secrets:`. `push` and `pull` skip and report secret-like local and remote keys. `pull` reports remote secret-like keys as `REFUSED`.

## Migration steps

1. Set the root, bucket, and auth. Use `knowledge-scratch` for any test until you are ready for `knowledge`. Never target `knowledge` for probes.
2. Run `kb import --from "/Users/acastro/Library/CloudStorage/OneDrive-Personal/Obsidian/alexandre"` and check the counts and `skipped secrets:` list.
3. Run `kb push --dry-run` and read the plan.
4. Run `kb push`. The default bucket is `knowledge`. Use `--bucket knowledge-scratch` first if you want a test run.
5. On a second machine or empty root, run `kb pull` with the same bucket and a fresh state file.
6. Check `kb status`.

## How to check

```sh
cd kb
KB_ROOT=/tmp/x bun bin/kb root
bun bin/kb --help
bun src/cli.ts status --json
```

For a two-root test against the scratch bucket, push a small root, pull into an empty root, and run `diff -r`. Change one file in two roots and confirm `CONFLICT` and exit code 2. Delete scratch objects when done.

## Known limits

- Requests are serial. A large vault takes minutes.
- Remote deletes are not propagated. `push` reports `deleted locally, left remote` and never deletes remote keys. `pull` reports missing remote keys and never deletes local keys.
- AI Search is not built yet.
- R2 custom metadata is not set because the REST objects endpoint does not document it.
- `import` fails with an `unreadable:` list when a cloud placeholder cannot be read, such as a dataless OneDrive file with no local content.
- A key containing `..` gets a Cloudflare 403 challenge from the REST API and `cf`. Rename such files before push; never re-import the old names.
- Push and pull save state every 25 uploads or downloads and at the end; after a failure, rerun the command and matching files are adopted by etag.
