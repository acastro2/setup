# Storytelling and Adoption Deck Rules

Use these rules for engineering, product, adoption, demo, and leadership decks where the goal is to make people understand a tool and try it — not to dump an architecture tour. These rules are theme-agnostic: they apply whether the deck uses Ops Console, a custom visual style, or PowerPoint.

## 1. Specific beats "anything"

- **Never pitch "it can do anything."** Open-ended platforms feel like homework. People nod politely and close the tab.
- **Pick 1 or 2 discrete use cases.** Each one must be small enough to try in 5 to 30 minutes this week.
- **Show a real-world analogy first.** A familiar life contrast (for example: *"Let us know if there is anything we can do to help"* vs. *"I'm bringing dinner M/W/F at 6:00 PM"*) explains why specificity matters in 10 seconds.
- **Keep the analogy pure.** Give the real-world setup in the subtitle, keep both comparison cards inside the life story, and bridge to your product in one separate bottom callout. Never mix software bullets into a life-analogy card.

## 2. Start from the pain, not the platform

- **Lead every use case with the everyday headache.** Put the 1-line problem statement right under the slide title so the reader feels the pain before seeing the solution name.
- **Follow with a 1-line mental model:** *"Think of it like X"* (for example, *"Dropbox for your AI"* or *"A teammate who watches Jira 24/7"*).
- **Cut internal plumbing and schema jargon.** Never put internal event names, backend table names, target counts, or infrastructure labels (`jira_webhook`, `datadog_alert`, `EKS audit logs`, `25 MCP targets`, `One MCP endpoint`) on an audience-facing slide. Translate every one into what the user sees (*"New Jira ticket"*, *"Works in Cursor & Claude today"*, *"Prod audit logs + Datadog"*).

## 3. Show 1-2-3 steps and how you know it works

- **Walk through each use case in 3 concrete steps.** One card per step, 2 lines of plain-English copy, plus a concrete real-world example inside the card (an actual URL pattern, a 3-line playbook, or a sample bot comment).
- **End every walkthrough with a single "How you know it works" bar.** Name the observable proof: what changes in Slack, Jira, or the next AI chat.
- **Keep setup sounding as easy as it is.** If the flow feels like a chat conversation, frame Step 3 around *"Test in chat -> Turn on"* instead of heavy release-gate jargon.

## 4. Spark ideas, prove traction honestly, close with one pick

- **Follow the main use cases with 2 or 3 small "What about this?" side ideas.** Once one concrete example clicks, people start connecting dots on their own.
- **Show live production usage if adoption is real.** Put headline numbers up front (active users, calls, requests, rolling 1h/6h/24h/7d windows) tied to primary sources with an "as of" date.
- **Never cherry-pick rankings.** If you show a "Top tools" chart, include every top row truthfully. If you only want to highlight the two featured use cases, label the card honestly (for example, *"Today's two use cases in prod"*), never *"Top tools"*.
- **Close with a pick-one call to action.** Give two clear doors (a 5-minute solo try and a 30-minute co-op pairing option) and one URL.

## 5. Keep slides tight, balanced, and verified

- **No empty voids inside stretched cards.** If a 3-column card has 3 lines at the top and a 1-line box at the bottom, add a concrete example block in the middle or tighten card height so the slide looks finished on a projector.
- **Verify every glyph in custom fonts.** Display and pixel fonts often lack unicode symbols (`★`, `✓`, `✕`, `▶`) and fall back to tiny broken dots. Use ASCII glyphs the font actually contains (`+`, `[OK]`, `[X]`, `>`) or inline SVGs.
- **Run a blunt review against the original brief.** Re-read the sponsor's message word for word (or run `@reviewer`) before shipping, and inspect every rendered slide PNG — never just a sample of slides.
