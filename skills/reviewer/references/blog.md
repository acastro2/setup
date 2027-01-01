# Blog layer

Load `../../writing/references/alex-blogger.md` first. It owns the brand, audience, voice, the technical and mentor criteria, and the self-review checklist, including `voice_check.py --register blog`. This file adds only the review checks it does not have.

## Strategic fit

- **Technical posts:** Does it show something Alex built and shipped, or only opinion? Theory with no build is a Should-fix.
- **Mentor posts:** Use the mentor criteria in `alex-blogger.md`: recognition opening, real supplied story (anonymized), and concrete practice list. A build story or code example is not required.
- Would a platform or engineering leader at a Series C+ company finish it and want to talk to him?
- Does it give the reader something they can do: the build or concrete practices, why it mattered, how they can do it too?
- A post anyone could write is a Blocker.

## Technical credibility

- **Technical posts:** Code must be correct and would pass Alex's own code review. Wrong code is a Blocker. Trade-offs say why X over Y; production gotchas and lessons are the value, keep them. No claim without evidence or reasoning: a staff engineer reading it must find nothing to dismiss.
- **Mentor posts:** Use the mentor criteria and shared self-review checklist in `alex-blogger.md`. Stories and advice must come from Alex's real supplied experience; never invent a story.

## Discoverability

- **Technical posts:** Title names the specific technology and the specific outcome, in standard wording, not a catchy hook.
- **Mentor posts:** Never apply the technology-title rule; use a specific, searchable title in standard wording, not a catchy hook.
- H2s let a skimmer get the structure.

## Sanitization: any hit is a Blocker

Applies to technical and mentor posts alike, including anonymized stories.

- Employer names (any current or former employer)
- Team, colleague, customer, or partner names
- Internal tool names, URLs, channels, tickets
- Revenue or user counts (percentages are fine)
- Proprietary business logic
