# Repeat procedure guide

This guide explains when to record a verified reusable how-to and how the private `repeat.ts` state works.

## When to record

Root sessions only, once per independent task. After even the first verified lookup of reusable how-to steps that are not already documented, load `procedures` and record the lookup. This includes a domain skill that covers the topic but lacks those steps. Do not record repeated searches, retries, or handoffs of one task, ordinary facts, sensitive or private or one-off steps, or procedures already saved.

Use a stable, generic verb-object slug: two to four short lowercase words joined by hyphens, such as `reset-print-queue`. Reuse an existing slug before making a new one:

```bash
bun ~/.agents/skills/procedures/scripts/repeat.ts list
```

Record only after the steps are verified:

```bash
bun ~/.agents/skills/procedures/scripts/repeat.ts record reset-print-queue
```

`record` prints one word:

- `first`: this chat is first to record the slug.
- `seen`: same chat already recorded it, or the one suggestion was already used.
- `suggest`: a different independent chat recorded a known slug for the first time. Suggest once.

On `suggest`, ask Alex once through the host decision tool (`question` in OpenCode, `AskUserQuestion` in Claude). Recommend updating the owning domain skill when one clearly owns the topic, else add the steps to `procedures`. Never write or modify a skill or procedure without approval, and do not create a new skill for one procedure.

## CLI rules and state

`repeat.ts` is an offline Bun CLI with two commands: `list` and `record <slug>`. It rejects other arguments and any slug that is not two to four lowercase words of 2 to 12 letters joined by hyphens, up to 40 characters total, with exit code 2 and no state write.

State lives at `${XDG_STATE_HOME:-$HOME/.local/state}/procedures`; it never writes in the repository. `XDG_STATE_HOME`, when set, must be an absolute path. The procedures directory is created or kept mode `0700`. Each validated slug has an immutable `<slug>.first` file holding only a SHA-256 one-way fingerprint of the first chat ID, and at most one empty `<slug>.suggested` marker. No raw session IDs, prompts, credentials, URLs, or commands are stored.

Writers use no lock. A complete private temp file is published with `linkSync` so the first digest cannot be overwritten, and the suggestion marker is created exclusively with `wx`. A kill during a write leaves no lock that blocks later labels. Symlinked or non-directory state paths, wrong-owner directories, symlinked or non-file entries, and malformed first digests are rejected without following them. A legacy `state.json` is ignored; no migration is needed. `list` prints only slugs with a valid first digest.

`record` reads `OPENCODE_SESSION_ID` first, then `CLAUDE_CODE_SESSION_ID`. With neither set, it prints `seen` and writes no state. A different chat triggers `suggest` once; later chats and the original chat print `seen`.

## Verify it

From the repo root:

```bash
export XDG_STATE_HOME=$(mktemp -d)
p=skills/procedures/scripts/repeat.ts
for s in a a b c; do OPENCODE_SESSION_ID=$s bun "$p" record reset-print-queue; done
bun "$p" list
```

Expect `first`, `seen`, `suggest`, `seen`, then `reset-print-queue`. Check that invalid slugs (`Bad-Slug`, `oneword`, `../escape`), relative `XDG_STATE_HOME`, and a malformed or symlinked state entry exit nonzero. Check that the state directory is mode `0700`, its files are `0600`, and no raw session ID appears in them.
