# SOURCE D: Knowledge vault (HIGH PRIORITY)

Personal knowledge base (Tier 1). Follow [scope first](../SKILL.md#scope-comes-first).
The retrofit section is for an explicit setup request, never for a lookup.

## Vault root

```bash
VAULT="$(kb root)"
```

`kb root` prints the local working copy of the knowledge vault: `$KNOWLEDGE_ROOT` if set,
else its default. `project-management` (lessons and promises) and its scribe job resolve the root the same way.
Never hard-code the path.

Use a current working copy. The parent handles any authorized `kb pull` once, before
delegating. A read-only lane never syncs. If freshness cannot be established within
scope, return the gap to the parent instead of pulling or reading a stale copy.
The R2 bucket is the source of truth; the local folder is a working copy. `kb pull` exits 0
on success, 2 when a file changed both locally and remotely (the conflict paths are shown;
the local file was NOT overwritten and nothing was overwritten remotely), and 1 on an error
(network, auth, or missing bucket). On exit 2 or 1, stop, show the output, and ask Alex
through the host decision tool (or report the failure) rather than searching a stale copy.
The fix for a conflict is a person merging the files, never forcing or retrying. This store
is read-only, so it never runs `kb push`, and this skill never starts a project-management write
job to change it.

**No local working copy.** On a host without the working copy (a cloud agent), do not
search a local path. The root may use AI Search only if authorized and if it can
enforce the same scope. Otherwise record the store as unavailable.

## Layout

The vault has two kinds of folders. People write the numbered zones. Agents write the
managed collections. The vault's own `AGENTS.md` is the contract: it lists the zones, the
filing rules, and the frontmatter `type` values. Read it before you write to the vault.

| Folder | Written by | What it holds | Search it for |
| --- | --- | --- | --- |
| `Bard/` | `project-management` (lessons) | One note per lesson or decision, titled as a full sentence. Topic hubs (`type: hub`), `Bard Index.md`, `Bard.base`, `.bard-state.json`. | Decisions, fixes, "why did we", "how did we". Search first. |
| `Scribe/Meetings/Transcripts/` | `project-management` (scribe) | One note per meeting: summary, decisions, actions, verbatim transcript. Filename `YYYY-MM-DD HHMM <title>.md`, local time. `Scribe/Glossary.md` holds term fixes. | "Who said", "when did we meet", "what was decided in <meeting>". |
| `Evidence/` | `project-management` (lessons) | Copies of authored deliverables: ADRs, RFCs, SOWs, tech briefs, decks, reports, templates, `Confidential/`. Mostly docx, pptx, xlsx, pdf. `README.md` indexes it and records what was left out. | The formal record: what was proposed, decided, or shipped on paper. |
| `Desk/` | `project-management` (promises) | `state.json` (intake cursors) and `promises.json` (open and closed promises). | Open promises and who waits on them. |
| `Hermes/` | Wolfie agent | Agent memory, research, tasks, decisions. | Only when the question names Wolfie or CareerOS. |
| `00 Inbox/` to `40 Writing/` | The owner | Captures, work notes, personal notes, knowledge, writing. | Context that no agent recorded. |
| `90 Archive/` | The owner, once | Frozen notes. | Old context. Treat it as stale and say so in the briefing. |

`rg` skips hidden folders by default, so `.claude/` and `.copilot/` (plugin and agent config)
stay out of results.

## Retrofit

To build the same setup on another machine:

1. **Tools.** Install `rg`, `uv`, and `pdftotext` (`brew install ripgrep uv poppler`), and
   the Xcode command line tools for `swiftc` (`xcode-select --install`).
   Install the `kb` CLI and run `kb pull` to fill the local working copy. The vault views
   use Bases and Properties; the community plugins Tasks, Iconize, Admonition, and Charts
   are in use but optional; nothing here depends on them.
2. **Vault root.** Set `KNOWLEDGE_ROOT` in your shell profile to move the working copy, or
   leave it unset to use the default `kb root` reports.
3. **Contract.** Put an `AGENTS.md` at the vault root. It names the zones, the managed
   folders that agents own (people never hand-edit them), the filing rules, and the
   required frontmatter `type`.
4. **Writers.** Run `/project-management lessons bootstrap` (or the project-management lessons job). It proposes a topic hub list for you to approve,
   then scaffolds `Bard/`, the hubs, and `Bard.base` (see
   `project-management/references/lessons-obsidian-setup.md`).
   Run the `project-management` scribe job to create `Scribe/`. `project-management` creates `Evidence/` the first time it copies a
   deliverable.
5. **Evidence boundary.** Copy authored work only. Never copy third-party personal data
   or live credentials into the vault: record that work as a `Bard` note instead.
   `Evidence/README.md` lists what was left out and why.
6. **Check.** Run D1 below with a word that you know is inside a `.docx` in `Evidence/`.
   If it returns nothing, the `--pre` flags or `uv` are missing.

## Office and PDF files

Plain `rg` cannot read docx, pptx, xlsx, or pdf. A docx is a zip file, so its text is
compressed and every search misses it. Always pass the `--pre` flags below.
`scripts/office2txt` turns each such file into text (markitdown through `uvx` for Office,
`pdftotext` for PDF) and caches the text in `~/.cache/archeologist/text`, keyed on the file
path and modification time. The first search after a file changes is slow (about 10
seconds for a few hundred files). Later searches take under a second.

A PDF made only of images has no text layer. When `pdftotext` returns almost nothing,
`office2txt` falls back to macOS Vision OCR (`scripts/ocr_pdf.swift`). The first time,
it compiles that file with `swiftc` into `~/.cache/archeologist/bin/ocr_pdf`. It is compiled
because the sandbox kills `swift <file>` scripts. Measured: 13 slides in 3.5 seconds.

## Search order

| Question | Search first | Then |
| --- | --- | --- |
| Decision, fix, lesson | `Bard/` | `Evidence/`, then the zones |
| Meeting, who said, when | `Scribe/Meetings/Transcripts/` | [Source G](microsoft-365.md) if permitted |
| Formal document, proposal, ADR | `Evidence/` | `Bard/` for the reasoning behind it |
| Other questions | Permitted vault paths | |

Search `Scribe/` before Microsoft 365: it is local, already cleaned, and covers calls that
Teams never transcribed.

## Strategy D1: Triage (find matching notes)
Set `TARGET` to an allowed file or a folder whose contents are in scope. For a
window, preselect dated notes. Keep `credentials/` and `secrets/` out even when
passing explicit paths. Never search `Hermes/` unless the question names it as above.

```bash
PRE=(--pre ~/.agents/skills/archeologist/scripts/office2txt --pre-glob '*.{docx,pptx,xlsx,pdf}')
SKIP=(-g '!**/credentials/**' -g '!**/secrets/**' -g '!**/Hermes/**')
rg -l -i "${PRE[@]}" "${SKIP[@]}" -F -- "${KEYWORD:?}" "${TARGET:?}"
```

For a permitted topic folder, set `TARGET` to that folder alone, for example `"$VAULT/Bard"`.

## Strategy D2: Context search (show surrounding lines)
```bash
rg -i -C3 "${PRE[@]}" "${SKIP[@]}" -F -- "${KEYWORD:?}" "${TARGET:?}" | head -80
```

## Strategy D3: Read one Office or PDF file in full
```bash
~/.agents/skills/archeologist/scripts/office2txt "<path-to-file>"
```

## Citation format
Cite as: `Vault: <relative-path-within-vault>` (e.g. `Vault: Bard/grafana-alerting.md`).
