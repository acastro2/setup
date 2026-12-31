# Desk workflows in project management

Use `/project-management` for the workflows below. This design records the earlier
`/desk` names. Use the same arguments with `/project-management` and the paths in
`skills/project-management/SKILL.md`. The `Desk/` vault folder and `desk.py` do not change.

`desk` tracks Alex's promises (both his own and Waiting on delegations), prepares 1:1 and meeting briefs, runs project upkeep, and distills lessons.
One skill keeps private promises, meeting prep, and org-visible writes in separate references so each run loads only what it needs.

Status: phases 1 to 4 built 2026-12-04; leader flow (Waiting on, `/desk prep`, `vault://` links, `m365`-first intake) added 2026-12-12. Owner: Alex.

## Why

Alex's role spans engineering execution and technical leadership, and his outcomes are three: lessons he keeps, promises and delegations he must not drop, and project upkeep.
Earlier skills split these outcomes across 30,000 lines and a `Todo.md` board with 70 stale items and no reminder.
`desk` keeps promises short, evidence-closed, and visible in Slack, and adds read-only meeting prep from the same store.

## Decisions

| # | Date | Decision |
| --- | --- | --- |
| D1 | 2026-12-04 | One skill, a short router (`desk/SKILL.md`), and per-job references loaded only when that job runs |
| D2 | 2026-12-12 | Prefer read-only `m365 --json` CLI for mail, Teams chats, and calendar when signed in (`m365 --json doctor`); fall back to one `ask-claude` call when `m365` is unavailable. Keep `ask-claude` for Teams meeting transcripts |
| D3 | 2026-12-04 | A TODO is a promise only: who, what, a source link, and a due date when stated; closed on evidence |
| D4 | 2026-12-04 | TODOs live in Slack: one canvas rewritten in place, plus at most one DM a day for due promises. No bot app |
| D5 | 2026-12-04 | Agents read lessons by searching `Bard/` notes on demand (`archeologist`), not from an always-loaded file |
| D6 | 2026-12-04 | Messages must not pile up: one canvas rewritten in place and at most one due DM a day |
| D7 | 2026-12-12 | Promises carry `direction` (`mine` or `waiting`, default `mine`; legacy records without `direction` read as `mine`). Waiting-on items render in `# Waiting on`, never consume a `Now` slot, and go stale after 3 working days (Mon to Fri) or when overdue (`desk.py stale`) |
| D8 | 2026-12-12 | `source_url` accepts `http://`, `https://`, `vault://`, and `obsidian://` so scribe notes link directly (`vault://Scribe/Meetings/Transcripts/<filename>`) |
| D9 | 2026-12-12 | `/desk prep` (`desk/references/prep.md`) builds a read-only 1-screen brief for an upcoming 1:1 or meeting from calendar, `mine`/`waiting`/`stale` promises, recent scribe notes, and relevant PRs or Jira items |

## Shape

```mermaid
flowchart TB
  subgraph IN[intake, one cursor per source]
    SL[Slack] & M[Teams + mail + cal via m365 / ask-claude] & J[Jira] & G[GitHub] & SC[scribe notes vault://] & H[harness shipped] & TX[transcripts via ask-claude]
  end
  IN --> R{desk router}
  R --> T[TODO: Now, Later, Waiting on canvas + due DM]
  R --> PR[Prep: read-only 1:1 and meeting brief]
  R --> P[PM: Jira, wiki, weekly email, newsletter]
  R --> L[Lessons: Obsidian Bard notes]
```

## Invariants and verification

Implementation: `desk/scripts/desk.py`. Tests: `desk/tests/test_desk.py`.

| Invariant | Enforced in |
| --- | --- |
| Cursors never move back | `set_cursor()` in `desk/scripts/desk.py` |
| One promise per `source_url`; allowed schemes are `http://`, `https://`, `vault://`, `obsidian://` | `add()` in `desk/scripts/desk.py` |
| `direction` is `mine` or `waiting`; missing key defaults to `mine` | `add()`, `_direction()` in `desk/scripts/desk.py` |
| `Now` holds at most 7 `mine` items; `waiting` items never enter `Now` or `Later` | `split()` in `desk/scripts/desk.py` |
| `waiting` items go stale after 3 working days (Mon to Fri) or when overdue; canvas marks `**overdue**` or `**stale**` | `stale_waiting()`, `canvas()` in `desk/scripts/desk.py` |
| Due promises are DMed at most once per day | `due_now()` in `desk/scripts/desk.py` |

Verify code and skill graph:

```bash
~/.local/share/mise/installs/python/latest/bin/pytest desk/tests/test_desk.py -q
python3 scripts/validate_skill_graph.py
```

Both commands must exit 0.

## Phases

1. **Intake and TODO** (built 2026-12-04): `desk/SKILL.md`, `desk/references/intake.md`, `desk/references/todo.md`, `desk/scripts/desk.py`.
2. **Project management** (built 2026-12-04): moved `projects-curator` and `weekly-report` into `desk/references/pm-*.md`, reading harness `shipped` first.
3. **Lessons** (built 2026-12-04): moved `bard` distill into `desk/references/lessons.md`; updated `archeologist` to point at `desk` for `Bard/` notes.
4. **Retire** (built 2026-12-04): retired `gather`, `bard`, `weekly-report`, and `projects-curator`.
5. **Leader flow** (built 2026-12-12): added `direction` (`mine`/`waiting`), `vault://` and `obsidian://` source URLs, `# Waiting on` canvas section and 3-working-day `stale` check, `/desk prep` (`desk/references/prep.md`), and `m365`-first intake.

## What not to do

- Never edit `<vault>/Desk/state.json` or `<vault>/Desk/promises.json` by hand; always use `desk/scripts/desk.py` so cursors, dedupe, and caps hold.
- Never copy `<vault>/Desk/` into a git repo; it holds private promises and links.
- Never use `m365` for Teams meeting transcripts; `OnlineMeetingTranscript.Read.All` is not granted to `m365`, so transcripts stay on `ask-claude`.

## Open risks

- Slack sends as Alex; a self-DM may not ping his phone. Test pending (rate-limited 2026-12-04).
- When `m365` is unavailable on a host without a cached token, intake falls back to `ask-claude`, which costs one Claude call and returns only what Claude returns.
