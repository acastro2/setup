---
name: diagrams
description: "Draw and validate diagrams that show structure in chat, repo docs, PRs, and artifacts. Picks the structure (architecture, dependency, before/after, state, sequence, ERD, flow, decision), grounds every real repo claim in evidence, and accepts supplied facts or a hypothetical proposal. Checks labels, facts, and rendering per destination. Use for any architecture, flow, sequence, state, dependency, ERD, or before/after diagram request. OpenCode chat uses Mermaid, Claude chat uses ASCII, docs cap at about 10 nodes, PRs at about 25; use archify only for a requested or eligible interactive artifact. Hands off shared words to writing, styling, charts, and illustrations to visual-design, and code to coding."
---

# Diagrams

A diagram shows structure: the parts, the links, and what changed. This skill owns structure and validation. It does not own wording or visual styling.

## Route the request

Use the format Alex asks for. The defaults below apply when the request names none.

| Destination | Draw | Render and check |
| --- | --- | --- |
| OpenCode chat | plain `mermaid` fenced block, with short prose | the TUI renders its ASCII view |
| Claude chat | plain ASCII diagram in a code block, with short prose | Mermaid does not render in Claude chat |
| Repo doc or README | `mermaid` block, at most about 10 nodes | render the block in the doc preview |
| PR description | `mermaid` block, at most about 25 nodes | browser post-render check in [the PR diagram guide](references/pr-description-diagrams.md) |
| Requested or eligible interactive artifact | the installed steered `archify` skill | when Alex asks, or the diagram is eligible |

Docs follow [the docs standards](../writing/references/docs.md). Mermaid syntax rules, PR patterns, the rollout palette, and the browser check are in [the PR diagram guide](references/pr-description-diagrams.md).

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

- Draw from code, config, spec, ticket, ADR, or facts Alex supplies. For a hypothetical design or proposal, draw the supplied facts and label the diagram as a proposal, never as the observed implementation.
- Ground every real repo claim in a source: a file path with line, a command output, or a test. Use the real name of a real file, module, service, state, or person.
- Name every edge by its real interaction: the function, payload, or refusal, not "uses" or "relates". Never invent a node or edge the source does not support; remove it, ask, or mark it "not verified" in the prose.
- A before diagram puts the problem on the nodes and edges, with a measured fact or count.
- An after diagram groups the new module in a subgraph, leaves callers outside, and labels the one interface they cross.

## Labels

- Keep each label short and plain, in ASD-STE100. One idea per label.
- Say the fact: a state, owner, count, or action. A label that could fit any diagram is wrong.
- Quote a label that has punctuation, a slash, a colon, or parentheses. Break a long label with `<br/>` inside the quotes.
- Put the state emoji first when color also encodes the state, so it reads without color.
- Keep a tracked step label to about 20 characters per line and two lines at most. Shorten a label that clips; do not excuse it.

## Validate before you send

1. **Facts.** Match every node, edge, count, and name to its source. Re-read the file or re-run the command. Fix or remove anything you did not verify in this session. For a proposal, check it against the supplied facts and keep its label.
2. **Legibility.** Count the nodes against the destination cap: about 10 for a doc, about 25 for a PR, one screen for chat. Split a bigger diagram. Read every label for clipping, plain words, and contrast in light and dark themes.
3. **Rendering.** Check the result per destination: read the chat ASCII or Mermaid as it appears; render a doc block and confirm it shows no syntax error; for a PR, run the browser post-render check in [the PR diagram guide](references/pr-description-diagrams.md), confirm the frame count equals the Mermaid block count and `bad` is 0, and screenshot any styled or wide diagram. Fix the block and check again.

## Archify

Use the installed steered `archify` skill when Alex asks for the interactive or standalone HTML artifact, or the diagram is eligible: cross-system or multi-phase work with several hard-to-reverse decisions, UI wireframes or screenshots, a dense annotated file map, or an explorable complex diagram. Do not use `archify` for ordinary chat diagrams. If borderline, show the Mermaid or ASCII diagram first and ask. Use that installed skill as it is; build no new renderer.

## Hand off once, then stop

Load only the other applicable skill the request also needs, once.

| The request also needs | Hand off once to |
| --- | --- |
| Shared words: a doc, PR body, message, deck, or ticket | the `writing` skill. Load it only for shared text, never for private replies or notes to Alex |
| Styling, colors, charts, illustrations, or UI polish | the `visual-design` skill, product surfaces first; keep product identity and do not restyle |
| Implementation: code, config, a script, or a fix | the `coding` skill |

When `writing`, `coding`, `visual-design`, or doc work sends a diagram request here, return the diagram to it and do not reload it. Never loop: do not load this skill again in the chain. A plain chat diagram stays light: it needs only Mermaid in OpenCode or ASCII in Claude, with no document, artifact, or styling load unless Alex asks. Do not route backend design without a diagram request. A clear diagram request goes straight through: pick the structure from the content, so do not ask Alex to choose a skill or format.

## Keep the boundary

`writing` never grants permission to publish. Do not write unasked files, publish anything, or generate images unless Alex asks. A diagram in chat or a doc is not permission to create an HTML file, post it, or export a PNG. Use Markdown Mermaid, Markdown ASCII, or the installed `archify` skill; build no new renderer.
