# Exa Decisions

Add `decisions` to a search when you need a typed answer about **one named entity or fact** from top search highlights. Exa Decisions is powered by Jev from TypeSafe and adds no charge beyond the search type's price.

## When to use

- **Yes/no (`noul`):** "Does Mailgun sell mainly to businesses?"
- **Pick (`choice`):** "Is Mailgun operating, acquired, or shut down?"
- **Score (`score`):** "How well does Mailgun fit a developer-tools profile?"

Send **one subject per request**. Name the subject by its website in `decisionPrompt` so results about other entities with the same name do not skew the answer.

## When not to use

- A list of many entities, a table, or multi-hop research: use [Exa Agent](exa-agent.md).
- Docs for a library, framework, SDK, CLI, or cloud service: use [Context7](context7.md).
- Extraction from URLs you already know: use [Exa Contents](exa-contents.md).
- General pages or prose with no typed judgment: use [Exa Search](exa-search.md).

## MCP call and example

In Claude Code and OpenCode, call `web_search_advanced_exa` with `decisions`. With `decisions`, results carry highlights instead of page text unless `textMaxCharacters`, `enableHighlights`, or `enableSummary` is set.

Verified example (tested 2026-12-11 via `web_search_advanced_exa`):

```json
{
  "query": "Mailgun (https://www.mailgun.com) company",
  "numResults": 5,
  "decisions": {
    "decisionPrompt": "Answer about Mailgun, the company at https://www.mailgun.com. Ignore other companies with a similar name.",
    "questions": {
      "status": {
        "type": "choice",
        "instructions": "What is Mailgun's status today?",
        "criteria": {
          "operating": "Still operating as an independent company",
          "acquired": "Acquired by or merged into another company",
          "shut_down": "Shut down or stopped operating"
        }
      },
      "b2b": {
        "type": "noul",
        "instructions": "Does Mailgun sell mainly to businesses rather than to consumers?"
      }
    }
  }
}
```

That call returned `status`: `choice: "acquired"`, `probabilities.acquired: 1`, `confidence: 1`; and `b2b`: `noul: 0.995`.

REST `POST https://api.exa.ai/search` takes the exact same `decisions` object. It works with every search type (`auto`, `lite`, `deep`) and beside `outputSchema` in the same request.

## Question types

Answers come back under `decisions.answers.<name>`.

| `type` | Use it for | `criteria` | Answer fields |
| --- | --- | --- | --- |
| `noul` | Yes/no statement | Optional object with `true` and `false` keys explaining each case | `noul` (probability 0 to 1 that the statement is true) |
| `choice` | Pick one option | Object of 2 to 255 options (`key -> when it applies`) | `choice` (top option), `probabilities` per option, `confidence` |
| `score` | Rate on ordered levels | Array of 2 to 10 levels, lowest first | `score` (probability-weighted level from 0), `legend`, `probabilities` keyed by level index as string, `confidence` |

## Limits

- **Questions per request:** 1 to 100.
- **Question names:** 1 to 64 letters, digits, underscores, or hyphens.
- **One question** (name, instructions, and criteria): up to 5,000 characters.
- **All questions combined:** up to 15,000 characters.
- **`decisionPrompt`:** up to 5,000 characters.
- **`systemPrompt`:** has no effect on `decisions`.
- **Recency:** judged against the current UTC date.
- **HIPAA:** `decisions` cannot be paired with `compliance: "hipaa"`.

## How to act on the answer

Route on the top probability with a threshold. When results say little, probabilities spread out across options. An `unknown` option does not reliably catch weak evidence; a probability threshold does. A refusal (`{ "type": "refusal" }`) also routes to unsettled.

Use these bands:

| Probability | Band | Next step |
| --- | --- | --- |
| `0.80` and above | Decides | Act on the answer (`noul` true, or top `choice` / `score`) |
| `0.20` and below | Rejects | Reject (`noul` false, or option ruled out) |
| Between `0.20` and `0.80` | Unsure | Read the returned `results` or escalate to [Exa Agent](exa-agent.md), and state that it was unsure |

Report the number and its band in one line, and cite the returned result URLs.

## Sources

- Exa Decisions docs: https://exa.ai/docs/search/decisions.md
- Exa Changelog (2026-12-02): https://exa.ai/docs/changelog
