---
name: diagrams
description: "Draw and validate diagrams that show structure in chat, repo docs, PRs, and artifacts. Picks the structure (architecture, dependency, before/after, state, sequence, ERD, flow, decision), requires evidence for every node and edge, and checks labels, facts, and rendering per destination. Use for any architecture, flow, sequence, state, dependency, ERD, or before/after diagram request. OpenCode chat uses Mermaid, Claude chat uses ASCII, docs cap at about 10 nodes, PRs at about 25; use archify only for a requested or eligible interactive artifact. Hands off shared words to writing, styling, charts, and illustrations to visual-design, and code to coding."
---

# Diagrams

A diagram shows structure: the parts, the links, and what changed. This skill owns structure and validation. It does not own wording or visual styling.

## Route the request

| Destination | Draw | Render and check |
| --- | --- | --- |
| OpenCode chat | plain `mermaid` fenced block, with short prose | the TUI renders its ASCII view |
| Claude chat | plain ASCII diagram in a code block, with short prose | Mermaid does not render in Claude chat |
| Repo doc or README | `mermaid` block, at most about 10 nodes | render the block in the doc preview |
| PR description | `mermaid` block, at most about 25 nodes | browser post-render check in [the PR diagram guide](references/pr-description-diagrams.md) |
| Requested or eligible interactive artifact | the installed steered `archify` skill | when Alex asks, or the diagram is eligible |

For a repo doc, follow [the docs standards](../writing/references/docs.md), and use the Mermaid syntax rules in [the PR diagram guide](references/pr-description-diagrams.md). For PR syntax, patterns, the rollout palette, and the browser check, read [the PR diagram guide](references/pr-description-diagrams.md).

## Pick the structure

| Show | Use | Rule |
| --- | --- | --- |
| System or module architecture | `flowchart` with one `subgraph` per area | arrows show the call direction |
| Dependency or import graph | `flowchart LR` | label each edge with the real relation, such as `imports` |
| Before and after | two `flowchart`s, or one block with `BEFORE` and `AFTER` subgraphs | put the pain on the before diagram and the seam on the after diagram |
| Lifecycle or state | `stateDiagram-v2` | include failure transitions |
| Ordered calls, a race, or a failure path | `sequenceDiagram` | use `alt` and `else` for branches, and `Note` for the bad end state |
| Data model | `erDiagram` | show keys and cardinality |
| Decision or gate | `flowchart` with `{question?}` nodes | label the pass and fail edges |
| Data flow or pipeline | `flowchart LR` | show source, transform, and sink in order |

Use one idea per diagram. Split a diagram that needs a paragraph to explain it.

## Evidence for every node and edge

- Read the code, config, spec, ticket, or ADR before you draw.
- Every node is a real file, module, service, state, or person. Use its real name.
- Every edge is a real call, import, data flow, or transition. Name its source: a file path with line, a command output, or a test.
- Label an edge with the real interaction, such as the function, payload, or refusal, not "uses" or "relates".
- A before diagram puts the problem on the nodes and edges, with a fact or count you measured.
- An after diagram groups the new module in a subgraph, leaves callers outside, and labels the one interface they cross.
- Remove a node or edge you cannot verify, or mark it "not verified" in the prose. Never draw from memory or from the request alone.

## Labels

- Keep each label short and plain, in ASD-STE100. One idea per label.
- Say the fact: a state, owner, count, or action. A label that could fit any diagram is wrong.
- Quote a label that has punctuation, a slash, a colon, or parentheses. Break a long label with `<br/>` inside the quotes.
- Put the state emoji first when color also encodes the state, so it reads without color.
- Keep a tracked step label to about 20 characters per line and two lines at most. Shorten a label that clips; do not excuse it.

## Validate before you send

1. **Facts.** Match every node, edge, count, and name to its source. Re-read the file or re-run the command. Fix or remove anything you did not verify in this session.
2. **Legibility.** Count the nodes against the destination cap: about 10 for a doc, about 25 for a PR, one screen for chat. Split a bigger diagram. Read every label for clipping, plain words, and contrast in light and dark themes.
3. **Rendering.** Check the result per destination: read the chat ASCII or Mermaid as it appears; for a PR, run the browser post-render check in [the PR diagram guide](references/pr-description-diagrams.md) and confirm the frame count equals the Mermaid block count and `bad` is 0, then screenshot any styled or wide diagram and look at it; for a doc, render the block and confirm it shows no syntax error. Fix the block and check again.

## Archify

Use the installed steered `archify` skill only when Alex asks for the interactive or standalone HTML artifact, or when the diagram is eligible: cross-system or multi-phase work with several hard-to-reverse decisions, UI wireframes or screenshots, a dense annotated file map, or an explorable complex diagram. Do not use `archify` for ordinary chat diagrams. If borderline, show the Mermaid or ASCII diagram first and ask. Use that installed skill as it is; do not build another renderer.

## Hand off once, then stop

| The request also needs | Hand off once to |
| --- | --- |
| Shared words: a doc, PR body, message, deck, or ticket | the `writing` skill. Never load it for private replies or notes to Alex |
| Styling, colors, charts, illustrations, or UI polish | the `visual-design` skill, product surfaces first |
| Implementation: code, config, a script, or a fix | the `coding` skill |

A clear diagram request goes straight through: pick the structure from the content, so do not ask Alex to choose a skill or format. Do not load this skill again in the chain.

## Keep the boundary

Do not write unasked files, publish anything, or generate images unless Alex asks. A diagram in chat or a doc is not permission to create an HTML file, post it, or export a PNG. Use Markdown Mermaid, Markdown ASCII, or the installed `archify` skill; build no new renderer.
