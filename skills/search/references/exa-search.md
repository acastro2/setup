# Exa Search

- [MCP usage](#in-claude-code-and-opencode-use-the-mcp) · [Quick Start (cURL)](#quick-start-curl-no-mcp) · [Endpoint](#endpoint)
- [Parameters](#parameters) · [Core request parameters](#core-request-parameters) · [Content parameters](#content-parameters-nested-under-contents)
- [Search Types](#search-types) · [Structured Output](#structured-output)
- [Streaming](#streaming) · [Response Fields](#response-fields)
- [Critical Pitfalls](#critical-pitfalls)

**The `curl` blocks below are for a host without the Exa MCP**, and for what each API field means. There, set up the key first: see **Exa authentication** in `../SKILL.md`.

> **MCP hosts (Claude Code / OpenCode):** Most of this file (everything after **In Claude Code and OpenCode: use the MCP**) is raw REST `curl` and `/search` field reference for non-MCP hosts. For routine `web_search_exa` calls on an MCP host, skip this file.

Use `POST https://api.exa.ai/search` for semantic web retrieval, ranked results, and optional result-level extraction in one raw HTTP call. Start with `type: "auto"` for general retrieval, and add filters or deeper search types when needed. Route long, multi-step research to [Exa Agent](exa-agent.md). Route known-URL extraction to [Exa Contents](exa-contents.md).

## In Claude Code and OpenCode: use the MCP

Call the Exa MCP tools (the name prefix varies by host). Do not run `curl` there: the Claude Code sandbox blocks `api.exa.ai`.

| Need | MCP tool and parameters |
| --- | --- |
| A plain search | `web_search_exa`: `query` (describe the ideal page), `objective` (which pages should rank first and which facts to pull), `numResults` |
| Filters | `web_search_advanced_exa`: `category` (use the six known categories: `company`, `people`, `news`, `publication`, `financial report`, `personal site`; avoid deprecated `pdf` and `github`), `includeDomains`, `excludeDomains`, `startPublishedDate`, `endPublishedDate`, `userLocation`, `moderation`, `additionalQueries`, `numResults` (do not use deprecated `includeText`, `excludeText`, `startCrawlDate`, `endCrawlDate`) |
| Content in the results | `web_search_advanced_exa`: `enableHighlights` with `highlightsMaxCharacters` and `highlightsQuery`, `textMaxCharacters`, `contextMaxCharacters`, `enableSummary` with `summaryQuery`, `subpages`, `subpageTarget` (do not use deprecated `highlightsNumSentences`, `highlightsPerUrl`) |
| Freshness | `web_search_advanced_exa`: `maxAgeHours` (`0` always fetches fresh content), `livecrawlTimeout` |
| Speed / `type` | `web_search_advanced_exa`: `type` (`auto` default, supports every parameter; `lite` cheap cached content supporting only `query`, `numResults`, `category`, `includeDomains`, `excludeDomains`, `startPublishedDate`, `endPublishedDate`, `userLocation`, `moderation`, `decisions`, `textMaxCharacters`, and highlights params; `fast` and `instant` are legacy, use `lite`). No `deep` in MCP |
| Typed decisions | `web_search_advanced_exa`: `decisions`. See [Exa Decisions](exa-decisions.md). With `decisions`, results carry highlights instead of page text unless `textMaxCharacters`, `enableHighlights`, or `enableSummary` is set |

The MCP search tools have no `deep` type and no `outputSchema`; `agent_run` takes `outputSchema`. For one answer built from several sources, or for structured output, use [Exa Agent](exa-agent.md) at `low` effort.

### X (Twitter) posts

X moves fastest on AI news: launches, model releases, and first reactions land there hours before a blog post. Exa returns X posts, but not through x.com (tested 2026-12-11):

- Do not use `category: "tweet"`: Exa deprecated it (changelog 2026-07-23), and the MCP schema rejects it.
- Do not use `includeDomains: ["x.com", "twitter.com"]`: it returned 0 results.
- Do say it in the query: "X post (tweet) about <topic>". Results come through X mirrors (nitter instances, teapawt.org), with the author, the date, and often the replies.
- For "this week", use `web_search_advanced_exa` with `startPublishedDate`. The date filter works on these mirror results.

Example (returned 6 AI launch posts from the last 3 days):

```json
{
  "query": "X post (tweet) about a new AI coding agent or model release",
  "startPublishedDate": "2026-12-08",
  "numResults": 6,
  "enableHighlights": true,
  "highlightsMaxCharacters": 200
}
```

Cite the original post, not the mirror: rebuild it as `https://x.com/<handle>/status/<id>` from the mirror path. A post from the company's own account is a primary source for "they announced X". A benchmark number or a third-party claim in a post is a lead: confirm it at the source before you repeat it.

## Quick Start (cURL, no MCP)

### Basic search

```bash
curl -sS -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "latest developments in LLMs",
    "type": "auto",
    "numResults": 10
  }'
```

### Search with highlights

```bash
curl -sS -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "latest developments in LLMs",
    "type": "auto",
    "numResults": 5,
    "contents": {
      "highlights": true
    }
  }'
```

### With filters and freshness

```bash
curl -sS -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "AI regulation policy updates",
    "type": "auto",
    "category": "news",
    "numResults": 10,
    "includeDomains": ["reuters.com", "bbc.com"],
    "startPublishedDate": "2025-01-01",
    "contents": {
      "text": {
        "maxCharacters": 2000
      },
      "maxAgeHours": 24,
      "livecrawlTimeout": 12000
    }
  }'
```

### Deep search

```bash
curl -sS -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "map the major technical and commercial tradeoffs in sodium-ion batteries for grid storage",
    "type": "deep",
    "numResults": 8
  }'
```

## Endpoint

```text
POST https://api.exa.ai/search
```

Authentication: `x-api-key: <API_KEY>` header. Exa also accepts `Authorization: Bearer <API_KEY>`, but prefer `x-api-key` in cURL examples for consistency.

Use this endpoint when the agent needs search results. If the agent already has URLs and only needs extraction, use `POST /contents` instead.

## Parameters

### Core request parameters

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `query` | string | Yes | - | Natural-language search query. Long, semantically rich descriptions work well. |
| `type` | string | No | `auto` | Search method: `auto`, `lite`, `deep-lite`, or `deep`. `fast`, `instant` and `deep-reasoning` are legacy: use `lite` for the first two and `deep` for the last. |
| `numResults` | integer | No | `10` | Number of results to return. Use small values for agent loops; maximum is 100. |
| `category` | string | No | - | Known categories: `company`, `publication`, `news`, `personal site`, `financial report`, or `people`. Other strings are only category hints. |
| `includeDomains` | string[] | No | - | Only return results from these domains, paths, or wildcard patterns. Max 1200. |
| `excludeDomains` | string[] | No | - | Exclude these domains, paths, or wildcard patterns. Max 1200. |
| `startPublishedDate` | string | No | - | ISO 8601 lower bound for result publication date. |
| `endPublishedDate` | string | No | - | ISO 8601 upper bound for result publication date. |
| `userLocation` | string | No | - | Two-letter ISO country code such as `US` or `GB`. |
| `moderation` | boolean | No | `false` | Filter unsafe content from results. |
| `additionalQueries` | string[] | No | - | Extra query variants for deep-search variants. Use alongside the main `query`. |
| `systemPrompt` | string | No | - | Instructions for synthesized output and deep-search planning, such as source preferences. |
| `outputSchema` | object | No | - | JSON Schema controlling `output.content`. Adds synthesized output and grounding. |
| `decisions` | object | No | - | Typed yes/no, choice, or score questions answered from the search results. See [Exa Decisions](exa-decisions.md). |
| `stream` | boolean | No | `false` | If `true`, returns SSE instead of a single JSON response. |
| `compliance` | string | No | - | Enterprise-only compliance mode, such as `hipaa`, when enabled for the account. |

### Deprecated filter fields

These fields exist in both the REST OpenAPI and MCP schemas, but are deprecated:

- `startCrawlDate` and `endCrawlDate` are deprecated and ignored (setting them adds an `IGNORED_FIELD` warning).
- `includeText` and `excludeText` are deprecated and use approximate word-level matching. Put text constraints in `query`, or request page text and filter the returned results locally for exact matches.

### Content parameters nested under `contents`

On `/search`, `text`, `highlights`, and `summary` must be nested under `contents`.

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `contents.text` | boolean or object | No | - | Return full page text as markdown. Object form supports `maxCharacters`, `includeHtmlTags`, `verbosity`, `includeSections`, and `excludeSections`. |
| `contents.highlights` | boolean or object | No | - | Return query-relevant excerpts. Prefer `true` for agent workflows unless a fixed character budget is required. |
| `contents.summary` | boolean or object | No | - | Return per-result LLM summaries. Use sparingly because each result adds synthesis work. |
| `contents.maxAgeHours` | integer | No | - | Freshness control. `0` always live crawls; `-1` uses cache only; omit for default cache-first behavior with crawl fallback. |
| `contents.livecrawlTimeout` | integer | No | `10000` | Timeout for live crawling in milliseconds. Use `10000` to `15000` for most freshness-sensitive calls. |
| `contents.subpages` | integer | No | `0` | Number of linked subpages to crawl per result. |
| `contents.subpageTarget` | string or string[] | No | - | Terms used to prioritize which subpages matter, such as `["api", "pricing"]`. |
| `contents.extras.links` | integer | No | `0` | Number of links to extract from each result page. |
| `contents.extras.imageLinks` | integer | No | `0` | Number of image URLs to extract from each result page. |

### Text object options

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `maxCharacters` | integer | - | Character limit for returned text. Use this instead of `tokensNum`. |
| `includeHtmlTags` | boolean | `false` | Preserve HTML tags in output. |
| `verbosity` | string | `compact` | `compact`, `standard`, or `full`. Pair fresh section-aware extraction with `contents.maxAgeHours: 0`. |
| `includeSections` | string[] | - | Only include selected sections: `header`, `navigation`, `banner`, `body`, `sidebar`, `footer`, `metadata`. |
| `excludeSections` | string[] | - | Exclude selected sections from the same section list. |

### Highlights object options

Prefer `contents.highlights: true` for the highest-quality default. Only use object form when the agent needs a custom focus or budget.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | string | - | Custom query guiding which excerpts are returned. |
| `maxCharacters` | integer | - | Cap highlight characters per URL. Omit unless the caller has a strict budget. |

### Summary object options

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | string | - | Custom query for the summary. |
| `schema` | object | - | JSON Schema for structured per-result summaries. |

## Search Types

Search `type` controls the retrieval and synthesis mode. Pick the mode for the workflow, not just the output format. Use `auto` or a deep variant for `outputSchema`, not `lite`. Use deeper modes when the search process itself needs more planning, synthesis, or reasoning.

| Type | Best for | Tradeoff |
| --- | --- | --- |
| `auto` | General default search and most new integrations | Balances speed and quality without requiring the caller to tune retrieval strategy. |
| `lite` | Low-latency, low-cost chat, voice, autocomplete, and agent loops | Cached retrieval with a reduced parameter set. It does not fetch pages at query time. |
| `deep-lite` | Lightweight research or synthesis | Adds more planning and synthesis than `auto` while staying lighter than full `deep`. |
| `deep` | Multi-step research, comparisons, and synthesis-heavy retrieval | Higher latency; better when the query needs exploration across several sources. |

With `type: "lite"`, supported parameters are `query` (a single string), `objective`, `userIdentifier`, `metadata`, `category`, `numResults`, `contents.highlights`, `contents.text`, `contents.snapshotAsOf`, `userLocation`, `includeDomains`, `excludeDomains`, `startPublishedDate`, `endPublishedDate`, `moderation`, `compliance`, and `decisions`. Other documented search parameters are rejected, including `outputSchema`, `systemPrompt`, `stream`, and freshness options such as `contents.maxAgeHours`. When the call needs a live fetch, use `auto`.

Use `auto` unless latency or reasoning depth is the primary constraint. Use `lite` for time-sensitive or cost-sensitive calls. Use `deep` or `deep-lite` when the query needs multi-step source discovery, comparison, or synthesis. For long-running research, use [Exa Agent](exa-agent.md).

### Mode-only examples

```json
{
  "query": "recent product launches from major AI chip companies",
  "type": "lite",
  "numResults": 5
}
```

```json
{
  "query": "compare competing explanations for the recent rise in grid-scale battery deployments",
  "type": "deep",
  "numResults": 8
}
```

## Structured Output

Use `systemPrompt` for behavior and `outputSchema` for shape.

```bash
curl -sS -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "compare the latest frontier AI model releases",
    "type": "deep",
    "systemPrompt": "Prefer official sources and avoid duplicate results.",
    "outputSchema": {
      "type": "object",
      "properties": {
        "models": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "name": { "type": "string" },
              "notable_claims": {
                "type": "array",
                "items": { "type": "string" }
              }
            },
            "required": ["name", "notable_claims"]
          }
        }
      },
      "required": ["models"]
    },
    "contents": {
      "highlights": true
    }
  }'
```

Keep schemas compact and bounded. Do not add citation fields to the schema; grounding is returned separately in `output.grounding`.

## Streaming

Streaming applies to synthesized output, so include `outputSchema` along with `-N`, `Accept: text/event-stream`, and `stream: true`. Without `outputSchema`, the endpoint returns the normal JSON search response even when `stream` is `true`.

```bash
curl -sS -N -X POST "https://api.exa.ai/search" \
  -H "Content-Type: application/json" \
  -H "Accept: text/event-stream" \
  -H "x-api-key: $EXA_API_KEY" \
  -d '{
    "query": "recent grid-scale battery deployments",
    "type": "deep",
    "stream": true,
    "outputSchema": {
      "type": "object",
      "properties": {
        "summary": { "type": "string" }
      },
      "required": ["summary"]
    },
    "contents": {
      "highlights": true
    }
  }'
```

Treat streaming as SSE rather than JSON. Each `data:` frame is a `SearchStreamChunk` JSON object discriminated by `type`: `text-delta` (partial text in `delta`), `grounding`, `results`, `stream-reset`, `done` (final `output`, `decisions`, `searchTime`, `costDollars`), or `error` (`error.message`). The stream ends with `data: [DONE]`.

## Response Fields

| Field | Type | Description |
| --- | --- | --- |
| `requestId` | string | Unique request identifier. |
| `results` | array | Ranked result objects. |
| `results[].title` | string | Page title. |
| `results[].url` | string | Page URL. |
| `results[].publishedDate` | string or null | Estimated publication date when available. |
| `results[].author` | string or null | Author when available. |
| `results[].text` | string | Returned when `contents.text` is requested. |
| `results[].highlights` | string[] | Returned when `contents.highlights` is requested. |
| `results[].summary` | string | Returned when `contents.summary` is requested. |
| `results[].subpages` | array | Nested result objects from subpage crawling. |
| `results[].extras.links` | string[] | Extracted links when requested. |
| `output.content` | string or object | Synthesized output when `outputSchema` is provided. |
| `output.grounding` | array | Citations and confidence labels for synthesized fields. |
| `warnings` | string[] | Request fields that had no effect, and what to send instead. |
| `notices` | string[] | How results were produced, such as running without an unmatched `site:` operator. |
| `costDollars.total` | number | Total request cost when returned. |
| `searchTime` | number | Search latency when returned. |

## Critical Pitfalls

- Keep `text`, `highlights`, and `summary` inside `contents` on `/search`.
- Do not send top-level `text`, `highlights`, or `summary`; that shape belongs to `/contents`.
- Do not send `tokensNum`; use `contents.text.maxCharacters` to cap extracted text.
- Do not use `useAutoprompt`, `numSentences`, or `highlightsPerUrl` in new requests.
- Use `contents.maxAgeHours` instead of `livecrawl`.
- Use known categories only: `company`, `publication`, `news`, `personal site`, `financial report`, and `people`. Other strings are only category hints.
- Exa indexes podcasts (3.2M episodes with transcripts) and places (211M) at no extra cost: ask for podcast or place content in `query`; no special category is needed.
- Avoid invalid category/filter combinations: they return `400`. `company` and `people` do not support `startPublishedDate` or `endPublishedDate`. `people` also does not support `excludeDomains`; `company` does.
- Search has no offset or cursor. `numResults` returns up to 100 results. For more, run narrower requests (more specific queries, publication-date windows or `includeDomains` lists) and merge by `url`. Date windows drop pages with no publication date and domain lists drop every other site, so keep one request without those filters in the merge.
- A bare company name can match several companies. Resolve it by searching the name together with what the company does, and keep the homepage URL of the match. Before attaching a result to the company, check that its highlights or text name the company, by legal or brand name, in a context that matches what the company does.
- Pick one of `contents.highlights`, `contents.text`, or `contents.summary` by default. Stack modes only when the caller truly needs multiple views of each page.
- Expect SSE only when `stream: true` is paired with `outputSchema`; otherwise `/search` returns its normal JSON response.
