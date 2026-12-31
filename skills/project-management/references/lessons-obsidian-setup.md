# Lessons — one-time vault setup assets

Scaffolding written once during `/project-management lessons bootstrap`. The pillar does not rewrite these
setup assets after bootstrap.

> Verified against the live vault: `bases: true`, `properties: true`, `sync: true`,
> wikilinks default, no Dataview (Bases only). Community plugins in use since then: Tasks,
> Iconize, Admonition, Charts (checked 2026-10-28); this pillar depends on none of them.

## Contents

- 1. `Bard.base`
- 2. Topic Hub note template
- 3. Graph color groups

---

## 1. `Bard.base`

Write to `<vault>/Bard/Bard.base`. Bases is a core plugin; any teammate opens it
with zero setup. Two views: the dashboard, and the health view that auto-detects
orphans / unreviewed notes.

```yaml
filters:
  and:
    - 'file.inFolder("Bard")'
    - 'file.ext == "md"'
    - 'type != "hub"'
    - 'type != "board"'
views:
  - type: table
    name: Dashboard
    groupBy:
      property: type
      direction: ASC
    order:
      - file.name
      - type
      - up
      - timestamp
  - type: table
    name: Ideas
    filters:
      and:
        - 'type == "idea"'
    groupBy:
      property: status
      direction: ASC
    order:
      - file.name
      - status
      - up
      - timestamp
  - type: table
    name: Specs
    filters:
      and:
        - 'type == "spec"'
    groupBy:
      property: status
      direction: ASC
    order:
      - file.name
      - status
      - up
      - timestamp
  - type: table
    name: Health (unreviewed / orphans)
    filters:
      and:
        - 'file.hasTag("bard/unreviewed")'
    order:
      - file.name
      - type
      - tags
```

> Syntax verified against the Bases syntax documentation (2026-06):
> - Folder filter is the function `file.inFolder("Bard")`, not `file.folder ==`.
> - Grouping is `groupBy: {property, direction}` (an object), not `group_by:` (string).
> - There is no separate row-`sort:` key in the documented schema — `order` lists
>   columns; sort rows in-GUI by clicking a column header.
> - **Hubs (`type: hub`) and legacy board notes inside `Bard/` are excluded base-wide** so
>   they don't false-positive as orphans (neither carries an `up`).
> - **The orphan signal is the `bard/unreviewed` tag**, tested with the documented
>   `file.hasTag("bard/unreviewed")`. A no-hub note OMITS `up` and is always tagged
>   `bard/unreviewed`, so the tag arm catches it (empty/null `up` testing isn't in
>   the docs, so we don't rely on it).
>
> Still confirm the views render in-app — the Bases parser is the final judge.

---

## 2. Topic Hub note template

One per approved hub. Filename = hub name verbatim (e.g. `Bard/AWS.md`). Hubs are
entry points, not essays — keep them minimal. Members appear automatically:

- in the hub's **Backlinks pane** (every note with `up: "[[AWS]]"` shows there,
  zero config), and
- in `Bard.base` Dashboard (grouped by type).

```markdown
---
type: hub
title: AWS
description: Hub — AWS work, decisions, and lessons.
tags: [hub]
---

# AWS

Entry point for AWS knowledge. Notes filed here set `up: "[[AWS]]"`; they appear in
the **Backlinks** pane (right sidebar) and in **Bard.base**.

%% Optional: embed a live members list (uncomment if desired).
```base
filters:
  and:
    - file.folder == "Bard"
    - up == "[[AWS]]"
views:
  - type: table
    name: Notes
    order: [file.name, type, timestamp]
```
%%
```

Note: a hub itself has no `up` (it is the top of its spoke), which is why the
`Bard.base` filter excludes `type == "hub"` base-wide — otherwise every hub would
read as a false orphan.

---

## 3. Graph color groups (one-time, manual)

Never edit the graph config file yourself. Apply once via **Graph view → settings
(gear) → Groups**. Order matters (first match wins) — put the unreviewed group at
the TOP so un-integrated notes light up:

| Order | Query | Color | Purpose |
|-------|-------|-------|---------|
| 1 (top) | `tag:#bard/unreviewed` | bright red/orange | notes with no fitting hub — triage or drop |
| 2 | `tag:#bard/new` | yellow | freshly captured, not yet reviewed |
| 3+ | `tag:#topic/aws`, `tag:#topic/terraform`, … | per topic | cluster by subject |

`showTags` is already `false` in `graph.json` (good — keeps tag nodes out of the
graph). Treat the global graph as a **health check** (spot orphans / clusters),
not navigation; navigation is search + `Bard.base` + backlinks.

Equivalent `colorGroups` block if editing `graph.json` by hand (Alex's call):

```json
"colorGroups": [
  { "query": "tag:#bard/unreviewed", "color": { "a": 1, "rgb": 15695415 } },
  { "query": "tag:#bard/new",        "color": { "a": 1, "rgb": 15779635 } }
]
```
