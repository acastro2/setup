# Executive and Impact Deck Rules

Follow these 14 rules when building an executive, CTO, or quarterly impact deck. Each rule keeps a real mistake from repeating.

## Audience and truth

1. **Verify the audience and their exact title from M365 or the directory before writing.** Follow the [M365 intake rule](../../project-management/references/intake.md#m365-intake-m365-cli-first-ask-claude-fallback) for all Microsoft 365 reads.
   - *Why:* An early draft named the sponsor as the CTO; the directory showed the CTO was the sponsor's manager.
2. **Back every number with a source, refresh it on the day you share, and show the "as of" date.**
   - *Why:* Live metrics shifted mid-session (69 to 104 users, 930 to 952 commits, 12.7k to 13.9k MCP calls), so old numbers fail scrutiny.
3. **Lead with the floor when estimates look high; compare people and calendar time, never dollars against salaries.**
   - *Why:* Typical estimates looked inflated until paired with the lean senior floor, and calendar months follow the dependency path rather than dividing weeks by headcount.
4. **Use strict attribution: count only spend that ties to a row, show the untied remainder, and avoid pro-rata spreads or catch-all buckets.**
   - *Why:* A catch-all rule inflated one row about 6x; strict rules left over half the spend honestly untied, and that was the defensible number.
5. **Count from primary sources, not summaries.**
   - *Why:* A summary file listed 10 decisions instead of 318 ADRs in git repos, and the app registry listed 7 prod owners instead of 15 engineers committing in git.
6. **For non-code work, check permitted M365, Slack, Obsidian and Jira sources before making claims. Drop hiring, rejected proposals and sensitive incidents unless asked.**
   - *Why:* Mail and chat held agreed year-end goals and approved budgets that local notes missed, while hiring and security incidents did not belong on an achievement slide.

## Voice, asks, and next steps

7. **Use the sponsor's words verbatim for their asks and vision; rephrase only when asked, then use "**Title:** detail" style.**
   - *Why:* Rewriting the sponsor's vision notes early added claims they never made, so verbatim came first and "**Title:** detail" came only when asked to sharpen it.
8. **Never invent next steps, owners, or dates; leave them blank or mark them as yellow `[PLACEHOLDERS]` for the author.**
   - *Why:* Guessed dates and draft action rows had to be wiped so the next-steps slide could be filled live with the sponsor.

## Slide copy, charts, and scenes

9. **Keep copy tight: state the claim with the number in the title (on next-steps, goals and ask slides, name the decision the reader must make instead), put 1 big number per panel, limit bullets to 3 or 4 short lines, bold the number in a sentence, and cut every paragraph.**
   - *Why:* Early slides read like prose walls and buried key figures until every column led with one bold stat and short lines.
10. **Format bar and list rows as "**Title:** detail", sort categories in the order the owner gives, and keep category colors fixed.**
    - *Why:* Reordering the 13 capabilities from AI to Operations matched the mental model without changing any row color or number.
11. **Limit isometric scenes to one per slide inside the box it explains, drop floating labels on hero scenes, and keep tiles big enough for glyphs (16 px minimum).**
    - *Why:* Hero callouts cluttered the cover, wide multi-box scenes hid which stat they backed, and glyphs smaller than 16 px filled in as black blobs.
12. **Place warnings small inside the box they qualify, not as a separate banner.**
    - *Why:* A spend warning belonged inside the cost stat box as context, not as a banner on the next-steps slide.

## Layout check and sharing

13. **Check layout before shipping: every slide ends above the footer (1022 px on a 1080 px canvas), with balanced headlines and no lone word on a line.**
    - *Why:* Adding a 13th row pushed the data slide past 1022 px and left single-word orphan headings until bar height and `text-wrap: balance` fixed both.
14. **Check artifact permissions before sending a link, and grant named viewers explicitly.**
    - *Why:* The sponsor could not open the first Builder Hub link because new artifacts default to `private` with zero grants.
