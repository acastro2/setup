---
name: writing
description: "Alex's writing rules for text he will share with others: a Slack or Teams DM, email, post, team update, shared summary, editable document, proposal, report, policy, guide, deck, ticket, PR description or comment, or blog post. Selects the voice and workflow, then checks the draft. Not for private replies to Alex, private summaries, notes or status, code, or terminal reports."
---

# Writing

Use this skill for text Alex will share with other people: even a one-line Slack or Teams DM, email, channel post, doc, deck, ticket, PR description, or blog post. Use it before you draft, edit, review, or post that text.

## Shared text only

| Task | Use this skill? |
| --- | --- |
| Any message, email, doc, deck, ticket, PR, or blog post Alex will send to, post for, or show other people | Yes, even one line |
| A mixed task with a private part and a shared part | Yes, only for the shared part |
| A Slack or Teams status update, PR comment, or summary other people will read | Yes |
| A private reply to Alex, private summary of incoming messages, private notes, private status or comments, code, or a private terminal report | No |

Audience decides, not the word status or comment: a private one to Alex is out, a shared one other people will read is in.

This skill rules how shared text sounds. It never grants permission to send, post, upload, publish, or share. Creating a draft or a deck is not permission to send, upload, or share it. Ask Alex before any send, upload, or share unless the task already explicitly authorizes that exact action; when it does, act without asking again.

## Route automatically

Pick the purpose from the task. Never ask Alex to choose a register, format, or file.

1. Read [the voice core](references/voice.md) first.
2. Read only the reference the task needs:

| Task | Read |
| --- | --- |
| Slack or Teams DM, group or meeting chat, channel reply | [chat register](references/registers/chat.md) |
| Email, or a top-level Slack or Teams channel post | [comms register](references/registers/comms.md) |
| Exec brief, board artifact, leadership decision | [exec register](references/registers/exec.md); forwardable email also uses comms forwarding safety |
| Shared document, proposal, report, policy, guide, runbook, onboarding, ADR | [docs register](references/registers/docs.md); repo docs also [docs standards](references/docs.md) |
| Talk script, workshop, video narration | [spoken register](references/registers/spoken.md) |
| Blog post or blog review | [blog rules](references/alex-blogger.md); pick the technical or mentoring mode from the topic and audience. A normal blog task does not need the Forge |
| Forge draft, continue, revise, list, or read a staged post | [Forge CLI](references/forge.md), only when Alex asks for the Forge or for a staged post. A private read-only draft listing or status may read `forge.md` directly without loading this skill or drafting |
| PR description | [PR standards](references/pr-description.md), then its template and diagrams when it says so |
| Deck copy only | [deck storytelling](references/deck-storytelling.md) or [exec deck](references/deck-exec.md) |
| Actual deck: build, upload, export, or share | [slides workflow](references/slides.md), plus the deck copy reference above |
| Ticket copy only | [ticket template](references/ticket-template.md) |
| Actual ticket create or update | [ticket workflow](references/ticket-writer.md) and its [Jira adapter](references/jira.md) |

- **Slack vs Teams.** Slack renders Markdown links, bold, bullets, and inline code. Teams compose ignores pasted Markdown; for a Teams message longer than a few lines, use the HTML fragment in [Teams delivery](references/teams-delivery.md). Never use the Teams HTML path for Slack.
- **DM vs post.** Slack and Teams DMs, group chats, meeting chats, and channel replies use the chat register. A top-level Slack or Teams channel post, and email, use comms.
- **Draft vs actual.** A copy-only request gets the text and the voice check only. Never upload, send, post, publish, or change a tracker item unless Alex asked for the actual deck or ticket action.
- **Forge is opt-in.** Do not start the Forge or call its CLI for a normal blog task. Use it only when Alex asks, or for a staged post. Publishing stays Alex's click in the workbench; the CLI has no publish, merge, close, pull, or import flag. Never echo `FORGE_API_TOKEN`, and keep review links out of shared channels.
- **Load only the missing skill, once.** This skill owns shared words, including UI labels and microcopy. Load the [visual-design skill](../visual-design/SKILL.md) when a shared piece needs a look (UI, deck build, styled doc, chart, illustration); load [diagrams](../diagrams/SKILL.md) for a doc or flow that needs a relationship diagram; load [coding](../coding/SKILL.md) when the work changes code. If one of them sent the work here, do not load it back, and never loop. Plain writing alone, private replies, notes, and backend design stay out.
- **Documents.** Draft text in chat when Alex wants copy. For an editable document, follow the host's Docs or Pages connector instructions if available, including its required first step. If unavailable, say so and provide the draft without claiming a document was created. For a named format or destination, use the matching tool (`docx`, `pdf`, `google-workspace`) for the file. Creating a document does not authorize sharing it.
- Read [the fingerprint](references/voice-fingerprint.md) only when calibrating or arguing about voice.

**Broad evidence for shared text.** A request to cover many distinct sources or sections for shared text (for example, facts for a long guide) uses the shared [read-only swarm protocol](../prompting/references/swarm.md): split lanes by document section, source, or audience, then one `smart` synthesis. It covers shared text only, never private replies or notes. Keep one voice, one draft, and a final `voice_check.py` pass; lanes gather evidence and do not draft. A narrow request (one message, email, or page) stays direct.

## Before you hand over shared text

Run `python3 scripts/voice_check.py <draft-file> --register <name>` from the `writing` skill directory (a file path, not pasted text) and fix every BLOCKER. Use docs for a doc, PR, or ticket, or the register the task needs. If the script is missing, run the voice core's "Is it Alex?" test instead. Cut words on every length warning. Do not narrate each score.
