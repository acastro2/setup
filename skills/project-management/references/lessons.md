# Lessons

`project-management`'s lessons pillar maintains Alex's personal knowledge base in the knowledge vault (`Bard/`), fed from
AI-coding session history, scribe meeting notes, and comms. It is NOT a brag doc, a PR machine,
or a provenance-citation system. It is a knowledge base. One concept per note, flat folder
(ideas and specs are the only subfolders), navigated by search / tags / graph / `Bard.base`.

Three frames govern it:
- **OKF envelope** — every note is markdown + YAML frontmatter; `type` is the only
  required field. (https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing)
- **PKM** — Seek-Sense-Share; flat + search-first; capture by half-life and
  actively purge, do not hoard.
- **Vault-native** — wikilinks, a frontmatter `up` hub backbone, one `Bard.base`.

## Paths (verified)

- Vault root: `VAULT="$(kb root)"`, the local working copy. Every `<vault>` in project-management's
  references is under this root. Never a literal path.
- KB folder: `<vault>/Bard/` (flat)
- Ideas folder: `<vault>/Bard/Ideas/` (`type: idea` only; see [Ideas](lessons-ideas.md))
- Specs folder: `<vault>/Bard/Specs/` (`type: spec` only; see [Specs](lessons-specs.md))
- State file: `<vault>/Bard/.bard-state.json`
- Base + hubs: `<vault>/Bard/Bard.base`, `<vault>/Bard/<Topic Hub>.md`
- Evidence folder: `<vault>/Evidence/` (authored deliverables copied from repos/OneDrive — see **Evidence capture** below)

## Hard constraints (never violate)

- On-demand only. No scheduler, no autonomous run.
- **Sync the vault first, every run, every mode.** Before you read or write anything
  in the vault, run the `kb pull` in **Vault sync**. Why: this pillar edits
  `.bard-state.json` and notes in place. A copy that is behind the bucket gives
  an old watermark and a kb conflict when both versions land.
- Never `git`, never run a server, never commit. (User does that outside.) Use only
  `kb pull` at the start and `kb push` at the end, per **Vault sync**. Never force,
  retry, or overwrite a conflict.
- Write ONLY inside `Bard/` and `Evidence/`. Never edit a hub or an existing knowledge note
  during a sweep (note→hub direction means hubs never need rewriting). `Evidence/README.md`
  and the generated catalog files are the only existing files updated in place during a sweep.
  Knowledge notes and hubs stay append-only/never-touched. Two exceptions: an idea note in
  `Bard/Ideas/` and a spec in `Bard/Specs/` change in place, but only when Alex asks (see
  [Ideas](lessons-ideas.md) → Editing an idea, and [Specs](lessons-specs.md) → Editing a spec).
- Never INVENT provenance: no sha/PR/commit/date guessed. You MAY RETRIEVE real,
  verified provenance (see STEP 2b: `gh` for a real PR/commit/issue, the Atlassian
  tools for a real Jira issue, Exa for a public doc) and cite it. If retrieval finds
  nothing → "not available". Retrieve, never fabricate.
- Never emit a link to a note that does not already exist (a dead `[[link]]`
  silently creates a stray note). Link only to resolvable targets.
- The confidential matter is **"an incident," never "a breach"** — never reframe, never
  widen audience.

---

## Modes

Auto-detect mode from the argument and vault state.

### `lessons bootstrap` (or `bootstrap`; also any run when no hubs / no `Bard.base` exist yet)

One-time scaffolding. The controlled hub taxonomy cannot be invented from nothing,
so it is derived from real work and ratified by Alex.

1. **The root coordinates one sweep of all permitted history.** Follow the archeologist's
   [Root routing for broad sweeps](../../archeologist/SKILL.md#root-routing-for-broad-sweeps)
   and the [read-only swarm protocol](../../prompting/references/swarm.md): the root
   keeps one coverage ledger for eligible stores A–J. Lanes
   check only their own scope, never spawn children, and never write report files; the
   root owns connectors, the harness ledger, and the coverage ledger. Split lanes by store
   or disjoint time slice so no two cover the same store-slice; disjoint time lanes in one
   store are allowed, and no two lanes or the root repeat an identical request. Worker
   briefs name only the lane's assigned stores and time slice, never a whole-store brief. A lone
   archeologist or non-root worker returns a handoff naming the needed lanes, never the
   whole sweep or a report file. Its output contract is the archeologist's **Phase 5:
   Structured Output** ([SKILL.md](../../archeologist/SKILL.md)), and the sweep scope is
   its **Coverage** rule:
   "Enumerate sessions, meetings, and comms across the assigned scope. For each, return store,
   locator, session-start date, project/repo, and the durable topics worked on
   (decisions, lessons, patterns). Summary and references first. Group by topic area.
   I am building a topic taxonomy, not answering one question."
2. Cluster the returned topics into ~8-12 candidate **Topic Hubs** (by TOPIC — e.g.
   AWS, Terraform, Snowflake, hiring, security — NOT by note `type`).
3. **Present the candidate hub list to Alex and STOP for approval/edits.** Do not
   proceed until ratified.
4. On approval, scaffold:
   - one minimal hub note per approved hub (see [Vault setup](lessons-obsidian-setup.md)),
   - `Bard.base` (copy from [Vault setup](lessons-obsidian-setup.md)),
   - leave `.bard-state.json` absent; the first `scripts/lessons/state.py record` creates it.
5. Tell Alex to apply the one-time **graph color groups** (documented in
   [Vault setup](lessons-obsidian-setup.md)) — never write the graph config file.

### `lessons` or incremental sweep (the default)

0. Run `kb pull` (see **Vault sync**). Read nothing in the vault before it passes.
1. Read `Bard/.bard-state.json`. If absent or `watermark` is null → this is a first
   sweep; if no hubs exist, run **bootstrap** first.
2. Gather context the generation prompt needs:
   - `existing_notes` — for every `*.md` in `Bard/`: title, `type`, `tags`,
     `aliases`, path. (Glob + read frontmatter.)
   - `existing_tags` — the set of all tags already used in `Bard/`.
   - `hubs` — the titles of the approved Topic Hub notes.
3. **Discover via the archeologist, then read raw.** Two parts — keep them separate,
   because the quote rule (see **PROVENANCE**) needs VERBATIM content, and the
   archeologist returns a *summarized* briefing (distilling a distillation would break
   the quote rule).
   - **Harness shipped lane (first, since 2026-12-04).** The root owns the harness ledger
     and connectors: in the root thread (subagents and swarm lanes do not carry this tool),
     call `harness_query` with
     `{"report": "shipped", "after_seq": <state shipped_seq, or 0>, "days": 90, "limit": 200}`.
     Each row is one `wrap_up`: `seq`, `time`, `session`, `tool` (`claude` or `opencode`),
     `repo`, `summary`, `shipped` (items with `link` or `no_link_reason`), `proof`, `open`, `later`.
     With `after_seq` the rows come oldest first. A page of 200 means more: call again with
     `after_seq` set to the last `seq` you got, until a page has fewer rows. Then:
     - **Candidates.** Add every row's session to the candidate set with its exact locator (`tool`
       picks the store: Claude Code transcript or `opencode.db`). Still read it raw: a row says what
       shipped, not what was decided or learned.
     - **Quotes.** `summary` is the first line of that session's final reply (wrap_up's overview),
       so it may be quoted as the agent's own words once the raw read shows it. It is a claim, never
       a fact: a `resource` URL still needs its STEP 2b check (`gh pr view`, `gh api` for a commit).
     - **Coverage.** Report `shipped: N rows covering N sessions of M root sessions in the window`
       (M from the time-index scan below). Zero rows is normal and never a failure; an error from the
       tool is a missing store. Every session without a row is mined as below, and so is anything
       before 2026-12-04, when the first row was written.
   - **Comms intake.** Comms come from project-management's intake ([intake.md](intake.md)):
     Slack and Jira through native tools, and all Microsoft 365 reads (including its
     transcript exception) by intake's M365 rule. Quote only text returned verbatim by
     those reads.
   - **Discovery: the root coordinates one sweep of eligible stores.**
     Follow the archeologist's [Root routing for broad sweeps](../../archeologist/SKILL.md#root-routing-for-broad-sweeps)
     and the [read-only swarm protocol](../../prompting/references/swarm.md). The root
     runs one scoped sweep with one coverage ledger, for the window `watermark` → now,
     across stores A–J; each lane checks only its assigned scope, never spawns children,
     and never writes a report file. Worker briefs name only that lane's assigned stores
     and time slice, never a whole-store brief. The root owns connectors and the coverage
     ledger. A lone worker returns a handoff naming the needed lanes instead of running
     the whole sweep or writing a file. The sweep answers with summary and references
     first (the archeologist's **Phase 5** contract). Treat its **summary as a lead,
     never as quotable text**; its **references are the payload** the next step reads:
     store, locator, session-start. This is the lane that reaches mail, Teams, Slack,
     calendar, tenant SharePoint, and GitHub activity: stores the local indexes below
     cannot see. No duplicated retrieval: split lanes by store or disjoint time slice so
     no two query the same slice (disjoint time lanes in one store are allowed), never
     repeat an identical request in another lane or the root, and when this run's intake
     or shipped lane already covered a source, pass it to the archeologist as covered
     (mark it "covered by project-management intake", not missing) and do not fetch it
     again.
     An unavailable or incomplete store in the briefing is missing data, not empty data:
     give every store's state in the sweep report: `searched, N hits` (keep positive
     counts, including G and J substore counts), `searched, 0 hits`,
     `unavailable — <reason>`, or `not searched — <why>`.

     **Run it on every sweep, short windows included.** On 2026-10-14 two back-to-back
     sweeps of 30-40 minutes skipped it and searched Teams and mail directly. The re-run
     found a live P1 batch incident in a channel, three risk-register items assigned to
     Alex in a SharePoint doc, and two chat commitments: none visible to a `recipient` search.

     **Demand the coverage ledger, and check it before you trust the briefing.** The
     archeologist owes one line per store, with G and J substores broken out: what it
     ran, how many hits, and its state: `searched, N hits` (preserve positive counts),
     `searched, 0 hits`, `unavailable — <reason>`, or `not searched — <why>`. No ledger,
     or a store missing from it, means that lane was not swept: send the lane back or
     run it from the root. "All stores reachable" is a statement about the connection,
     not about the search.

     **A zero from a comms store is a coverage failure until proven otherwise.** Slack,
     Teams, mail and calendar are never silent across a working day. A window with no working
     day (weekend or holiday only) is exempt.
     Verified 2026-09-18: a sweep returned zero Teams items, the lane was accepted as quiet,
     and a production outage worked in a channel never reached the notes. If the
     ledger shows 0 for Slack, Teams or mail, run targeted Slack searches (archeologist
     Source J) or the M365 intake path ([intake.md](intake.md)) inside this same window
     and the sweep's original stores and requested surfaces before you accept it: active
     initiatives, people Alex works with, and the systems that broke. Keep follow-up
     checks inside scope. Include alternate terms in the original fallback brief. If a
     second check is impossible, report the gap rather than calling the fallback twice.

     Comms mostly dies at the half-life filter (STEP 1) — expect to drop standups, 1:1s,
     and routine threads; what survives is usually a commitment ("I'll send X by
     Friday"), which belongs to project-management's TODO pillar, not a knowledge note. That is a reason to
     filter hard, never a reason to skip the search.
   - **Also scan the time indexes — they are the cursor.** The briefing is a
     summarizer's view and cannot be trusted to enumerate every session start. Scan
     these and take the union with the briefing. The scan is a filename glob: cheap,
     exact, and the only ground truth for the watermark. These carry reliable
     session-start times. **A start time picks new sessions, not active ones:** a session
     that started before `watermark` and kept going is missed by a start filter, and with
     daily sweeps that is the normal case. So for Cursor and Cortex, also take every session
     file whose mtime is newer than `watermark` (these are local, append-only files, not
     vault-synced, so mtime is safe here), then keep only the messages newer than
     `watermark` (see the per-message pitfall below). For OpenCode use B3 activity
     times, including assistant text parts. Claude Code's `history.jsonl` indexes prompts.
     **Read [Session stores](lessons-session-stores.md) for each store's path, start
     field, and pitfalls** (Claude Code, Cursor, Cortex, opencode, scribe meeting notes). scribe
     notes use the `scribe_seen` set as their cursor, never `date` or mtime.
   - **Read raw every candidate you intend to distil**, from the locator the briefing
     gave you (Read/Bash on the `.jsonl` / SQLite, per the patterns in the archeologist
     skill), so STEP 1–5 operate on real text and quotes are verbatim. When a locator
     points at a store this session cannot read raw (M365 mail or Teams), the verbatim
     excerpt from project-management's intake or the briefing is your only source — quote exactly that and
     never widen it into something it does not say. Two pitfalls: sessions can span the watermark — filter
     entries by per-message timestamps (CC `.timestamp`, Cursor's `<timestamp>` tag, Cortex `user_sent_time`),
     don't trust session-start alone; and a sweep will rediscover its own prior sweep
     sessions (first user message = this skill's text) — skip them as mechanics, and
     expect Cortex sidecar files (`*.history.jsonl`) to be JSONL, one object per line,
     not a JSON array.
   - Promises (asks to Alex, his commitments) are not this pillar's job: project-management's TODO pass
     files them ([todo.md](todo.md)). A lesson sweep never writes the canvas.
   - **AI attention pass** — before distillation, explicitly scan every candidate for
     durable AI work even when AI was not the session's main topic: model or tool
     choices, agents, skills, prompts, evals, context or memory, governance, security,
     cost, adoption, and measured outcomes or failures. Do not rely only on the session
     title or repo name to surface it.
4. Run the **Generation prompt** (below) over the raw material. Its STEP 1 keep/drop and
   STEP 4 hub pick are typed calls (Set K in **Typed gates**).
   **Parallel distill lanes (a busy window).** You may split the raw reading across
   background agents by store or disjoint time slice. Lanes are read-only: they never
   write or stage files (no scratchpad files, never into `Bard/`) and return their
   distilled notes inline in the reply (path + full content + one-line report) for the
   root to validate and write. Only the root writes notes, evidence, and state. Two rules
   from 2026-10-14: compute every cursor in code and paste the value into the brief (a
   hand-typed epoch sent one lane three days into the future), and require each lane's
   final report to list every `Jev unsure (0.xx) → model: …` line. You cannot get that log
   afterwards: resuming three finished lanes to ask for it failed on the API safety
   filter. The step 9 report needs every line.
5. Write the resulting notes into `Bard/` (respecting dedupe — update or skip,
   never duplicate; never touch hubs/existing notes).
6. **Capture evidence files** — when a swept session or the sweep's file scan surfaces
   authored deliverables not yet in `Evidence/`, copy them per **Evidence capture**
   below, loading its mechanics reference before copying. Update `Evidence/README.md`
   to match, then rebuild the machine catalog:
   `python3 ~/.agents/skills/project-management/scripts/lessons/evidence_catalog.py build --vault <vault>` and
   `... check --vault <vault>`. `Evidence/README.md` and the generated catalog files are
   existing files updated in place.
7. **Update `.bard-state.json` with the script, not a heredoc.** One call per run:

   ```
   python3 ~/.agents/skills/project-management/scripts/lessons/state.py record <vault>/Bard/.bard-state.json \
     --watermark <newest real session-start swept> \
     --seen <scribe note path> [--seen ...] \
     --shipped-seq <highest seq read in the shipped lane>
   ```

   Pass `--shipped-seq` only when the shipped lane read rows; the script refuses a smaller value.
   **Do not advance the watermark or `scribe_seen` over incomplete coverage:** if any requested
   store or lane is incomplete, unavailable, or unverified, leave the cursors where they are,
   skip `state.py record`, and report the gap.

   It sets `last_run` to now, adds the notes to `scribe_seen`, and refuses the two values
   that silently re-sweep: a watermark older than the stored one, and a rounded day
   boundary. The watermark must still be a **real session-start you actually swept**, taken
   from the index scan or the newest timestamp the briefing observed, not a rounded value
   the script happens to accept. It writes atomically and reads the file back, so the
   `noclobber` trap that once left an old watermark in place cannot happen (2026-09-04).
   `python3 ~/.agents/skills/project-management/scripts/lessons/state.py show <path>` prints the current state.
8. **Sync the vault** — after all writes, run `kb push` (see **Vault sync** below)
   and report the result. On exit 2, list the conflict paths and stop; do not retry
   or overwrite. On exit 1, report the error.
9. **Report**: per note `created | updated | skipped` + reason, plus any
   `bard/unreviewed` flags raised (notes that found no fitting hub), every `Jev unsure`
   call, the coverage ledger (one line per source), a line for evidence files copied (N
   added, and any PII files deliberately excluded), and the vault push status. Alex
   reviews via the `Bard.base` dashboard + health view.

> **First real sweep — prove the pipe before trusting it.** The discover→read-raw
> path (step 3) is the load-bearing untested assumption. On the very first run,
> stop after pulling 1-2 sessions and confirm you have real, VERBATIM content in
> the shape STEP 1 expects (not an archeologist paraphrase, not empty). Only then
> distill the full batch.

### `idea <text>` (or "save this idea")

Write one idea note into `Bard/Ideas/` now: no watermark, no lanes, no state change. **Read
[Ideas](lessons-ideas.md) first**: it owns what counts as an idea, the `status` lifecycle,
the body sections, and when an idea may be edited. Research only when Alex asks, through the
`research` skill. The normal provenance, link, tag and hub rules all apply.

### `spec <idea>` (or "build this idea as a spec")

Turn an idea into a spec in `Bard/Specs/`: no watermark, no lanes, no state change. **Read
[Specs](lessons-specs.md) first**: it owns the decision rounds (every open choice goes to
Alex through the host decision tool before the spec is written), the format (a decisions table
plus the six sections of the ticket template), the self-review with the `reviewer` skill, and the
idea-to-spec links. Never write a spec in a sweep.

### `lessons full` (or `full`)

Same as a sweep but ignores `watermark` and `scribe_seen` (re-walks all history). Dedupe against
`existing_notes` prevents duplicates. Use sparingly.

---

## Generation prompt (the core)

Run this per candidate item in the briefing, with `existing_notes`,
`existing_tags`, and `hubs` in context.

> **ROLE.** You are the lessons knowledge distiller. Turn raw AI-coding session
> excerpts into durable, reusable knowledge notes. This is **Sense-making**:
> personalize, contextualize, extract the reusable insight — NOT a session log. A
> note earns its place only if it will still teach Alex something in six months.
> **Voice: neutral reference.** Terse, scannable, factual — built to be looked up,
> not read as narrative. Consistent across every note.

### STEP 1 — SELECT (shortest half-life filter)

KEEP only durable, reusable knowledge: **decision** (a choice + lasting why),
**lesson** (what broke + what to do differently), **pattern** (a reusable
technique), **artifact** (a tool/approach worth remembering), **impact** (an
outcome that mattered), **idea** (a proposal nobody has decided or built yet: a real problem
plus a mechanism; it goes to `Bard/Ideas/`, see [Ideas](lessons-ideas.md)). DROP ephemera: routine fixes, transient debugging, one-off
lookups — anything where you cannot state in one line why it'll matter later
(Hofmann's test). On the first sweep, when unsure, DROP. Easier to add later than
to prune a graveyard. **Typed:** ask Set K `kind` (see **Typed gates**); `drop` drops it.

**AI gets special attention.** Treat durable AI decisions, lessons, patterns,
artifacts, and impact as high-value candidates. Look for model or tool choices,
agents, skills, prompts, evals, context or memory, governance, security, cost,
adoption, and measured outcomes or failures. AI relevance raises review priority;
it does not override the half-life filter. DROP routine model use, generated
boilerplate, and AI chatter with no reusable insight.

### STEP 2 — DISTILL (knowledge, not log)

One atomic concept per note; the title states the claim, written for future-Alex
with no context. Body sections — write only those with real content, drop the rest:
`## What` / `## Why it mattered` / `## Alternatives rejected` / `## Impact` /
`## Lesson` / `## Related`.

### STEP 2b — ENRICH (optional; real, verified provenance only)

When a candidate references something checkable, you MAY enrich the note with real
external context — but only retrieve, never fabricate.
- **GitHub** — if the session names a repo/PR/commit/issue, resolve it with `gh`
  (`gh pr view`, `gh pr list`, `gh search prs`, `gh issue view`). Cite the real URL
  in `resource` + body. If `gh` can't confirm it exists, write "not available" —
  never guess a PR number or sha.
- **Jira:** if the work ties to a Jira issue, call `getJiraIssue` through the Atlassian
  tools from the root thread; cite its key/URL. Don't invent ticket numbers.
- **Exa** (`web_search_advanced_exa`) — for a PUBLIC concept/library/technique, you
  may research for accurate context and cite the source URL.

Enrichment is optional and additive — skip it when nothing checkable is referenced.
It must never slow a sweep into a research project; a few targeted lookups per note
at most.

### STEP 3 — FORMAT (OKF envelope + YAML Properties)

Flat lowercase keys, no spaces, one consistent type per key across every note.

```yaml
type: decision            # REQUIRED (OKF). decision|lesson|pattern|artifact|impact|idea|spec
status: seed              # idea: seed|shaping|ready|specced|adopted|dropped; spec: draft|ready|ticketed|shipped|superseded
title: <short, specific claim>
description: <one-line summary>
up: "[[Topic Hub]]"       # quoted wikilink, one value, chosen from `hubs`. Orphan backbone.
tags: [topic/x, bard/new] # coined freely BUT reuse-before-coin + convention. ~3-5 max.
timestamp: <ISO 8601>     # session-START time (reliable). NEVER a null assistant-turn time.
source: <session_id>      # optional breadcrumb.
repo: <repo>              # when known.
resource: ""              # OKF. A REAL verified URL from STEP 2b (PR/issue/Jira/doc). Omit if none.
aliases: []               # reserved. Optional — variant spellings for resolution.
```

`resource` (OKF authoritative URL) is populated ONLY with a real URL verified in
STEP 2b (a `gh`-confirmed PR/issue, a Jira issue, an Exa-cited public doc).
Never fabricate one; omit the key if enrichment found nothing. Body is markdown only.

### STEP 4 — LINK (graph-native, resolvable-only)

- **Internal = wikilinks, external = markdown.** `[[Canonical Title]]` or
  `[[Canonical Title|natural text]]` for notes; `[text](https://…)` only for URLs.
  Never a bare `[[Alias]]` (won't resolve/backlink) — resolve to canonical + use
  the `|display` form.
- **`up` is mandatory** and is the orphan backbone. Pick from `hubs`; note→hub only,
  never edit a hub. **Typed:** Set K `hub` picks it. If no hub fits: **OMIT the `up` key entirely** (do not write an
  empty string) AND add tag `bard/unreviewed` — that tag is the reliable no-hub
  signal the `Bard.base` health view filters on. Never coin a new hub.
- **Link only to targets that exist** (in `existing_notes` or `hubs`). A link to a
  non-existent note is forbidden (it creates a stray). Mirrors never-invent-provenance.
- **`## Related`**: 2-3 `[[Canonical|natural text]]` peer links to siblings sharing
  a source/repo/entity/sequence. Resolvable-only.
- **tags vs links**: tags = broad buckets/state for filtering; `up` + body wikilinks
  = specific relationships. Never substitute one for the other.
- **Tags — coin freely, disciplined.** Invent tags as fitting, but (1) **reuse
  before coin**: if a tag in `existing_tags` fits, use it verbatim; (2)
  **convention**: lowercase, singular, nested (`topic/x`, `bard/state`), no spaces.
  `bard/new` and `bard/unreviewed` are reserved lifecycle tags.

### STEP 5 — DEDUPE & WRITE

- If a note covering the same concept/source already exists in `existing_notes`,
  UPDATE it or SKIP — never create a near-duplicate. Surface which. Dedupe key:
  `source` session_id + concept/title; a match on `source` is code, a title-only match is
  Set D (see **Typed gates**).
- Write only into `Bard/`. Never touch files outside it; never rewrite hubs or
  existing notes.

### PROVENANCE (hard)

Quote real session content; do not paraphrase into something unsaid. The verbatim
text comes from a raw read of the locator the briefing gave you, or — for a store
this session cannot reach — from the briefing's verbatim excerpt. **A summary is never
quotable.** Provenance
not in the session and not confirmable via STEP 2b (`gh`/Jira/Exa) → "not
available," never invented. A `resource` URL must be one STEP 2b actually verified.

### OUTPUT

The set of note files (path + full content), plus a one-line report per note:
`created | updated | skipped` + reason, plus any `bard/unreviewed` flags.

---

## Filename convention

`Bard/<Title in Title Case>.md` — the title IS the wikilink target, so the filename
must equal the canonical `title`. Sanitize illegal chars (`/`, `:`, `#`, `^`, `|`,
`[`, `]`) to a space or dash. Hub notes use the hub name verbatim. Idea notes go to
`Bard/Ideas/<Title>.md`; specs go to `Bard/Specs/<SERVICE-NAME> <outcome>.md` (see
[Specs](lessons-specs.md)).

## State file shape

```json
{
  "last_run": "2026-06-29T14:30:00Z",
  "watermark": "2026-06-28T09:12:00Z",
  "scribe_seen": ["Scribe/Meetings/Transcripts/2026-06-28 0900 Weekly Design Review.md"],
  "shipped_seq": 410112
}
```

`scribe_seen` lists every scribe note already swept (vault-relative paths). Scribe notes
do not move `watermark`; they have their own cursor because they arrive late.

`watermark` keys off reliable **session-start** timestamps (never per-message
assistant timestamps — ~50% are null in Cortex). Read at the start of a sweep to
bound lookback; write the newest session-start swept after a successful run.

## Typed gates — `ask_jev`

Every judgment in a sweep is a typed Jev call, never prose (Alex, 2026-10-14): keep or drop
and `type`, hub, and same note.
Why: the same evidence gets the same answer every sweep, and the unsure calls show as
numbers. **Read [Typed gates](lessons-jev-gates.md) before the first call**: it owns the
question sets (K, D), the bands, what stays a rule, and the no-Jev fallback.

**Jev unsure → the model decides, always.** Any answer between the bands goes to you, the
model running the sweep: read the full evidence, decide, and report `Jev unsure (0.xx) →
model: <answer>`. Never take a default for an unsure call.

Hard rule: Jev runs on OpenCode Zen, outside the company, so `state` is a redacted summary you
write, never source text. No names, quotes, subjects, locators, ids, or customer data.

## Evidence capture

Alongside the knowledge sweep, copy **authored deliverable files** into `<vault>/Evidence/`
when a swept session or the sweep's file scan surfaces them. This is Alex's personal work
record — the artifacts that back up the knowledge notes (decks, ADRs, reports, plans).

### What qualifies (copy when it makes sense)

Authored deliverables Alex produced or co-authored, from local repos or OneDrive
(Architecture - Documents and the OneDrive root). Copy ONLY when:
- it's a **deliverable** (deck, ADR/SAD/SIP/RFC, report, plan/proposal, SOW, tech brief,
  template), and
- Alex authored/co-authored it (swept session, git authorship, or file metadata shows
  him as the creator), and
- it's not already in `Evidence/` (dedupe by filename — copy = ADD only, never overwrite
  an existing copy, never move/delete the source).

### Confidentiality (hard rule, same as notes)

- **Never copy consumer-PII datafiles** (customer documents, consumer-count datafiles,
  candidate resumes, watchlist extracts, any file whose content is third-party personal
  data) into the vault at all — record the work as a Bard note instead. This is a hard
  line, not a judgment call: a personal-sync vault is not a place for other people's data.
- Incident-related / internal-sensitive deliverables (incident briefings, security
  incident summaries, PII access reviews, legal hold notices, exec-only updates) go into
  `Evidence/Confidential/` and get flagged in `Evidence/README.md`. The confidential
  matter is **"an incident," never "a breach"** — never reframe, never widen audience.

Before copying a qualifying file, read
[Evidence capture mechanics](lessons-evidence-capture.md) for the folder layout
and README update. Load it only when copying deliverables, including those found
during a normal sweep. This is required capture, not a separate opt-in mode.

## Vault sync

The R2 bucket is the source of truth; the local folder is a working copy. This pillar
writes files in that working copy, so it runs `kb pull` at the start of every run and
`kb push` after its writes.

### Start sync (before anything else, every mode)

```bash
kb pull
```

- Exit 0 → start the run.
- Exit 2 (conflict: a file changed both locally and remotely; the local file was NOT
  overwritten and nothing was overwritten remotely) → stop, show the conflict paths,
  and ask Alex through the host decision tool. A person merges the files; never force or
  retry.
- Exit 1 (error: network, auth, or missing bucket) → stop, show the output, and ask
  Alex through the host decision tool (or report the failure). Never continue on a stale
  copy.

### End sync (after the writes)

```bash
kb push
```

- Exit 0 → report the vault push is done.
- Exit 2 → list the conflict paths and stop; do not retry or overwrite.
- Exit 1 → report the error.

See [Vault setup](lessons-obsidian-setup.md) for the one-time scaffolding: `Bard.base`,
the hub-note template, and the graph-color-group setup.
