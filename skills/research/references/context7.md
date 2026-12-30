# Context7: library docs

Retrieve current documentation and code examples for any library with Context7.

Use the Context7 MCP tools first when the host has them: `resolve-library-id` for the library and query, then `query-docs` with the returned ID and the query. Use the CLI below where the MCP tools are not available or fail.

Run the CLI with `npx --yes ctx7@latest` so setup always uses the latest CLI without a global install. Keep `--yes`: when a new version is out, npx stops to ask "Ok to proceed?" before it installs it, an agent shell cannot answer, and the command hangs. Installing the new version is expected and fine:

```bash
npx --yes ctx7@latest library <name> "<query>"
npx --yes ctx7@latest docs <libraryId> "<query>"
```

Optionally install globally if you prefer a bare `ctx7` command:

```bash
npm install -g ctx7@latest
```

## Workflow

Two-step process: resolve the library name to an ID, then query docs with that ID. The MCP
tools and the CLI use the same two steps.

```bash
# Step 1: Resolve library ID
npx --yes ctx7@latest library <name> "<query>"

# Step 2: Query documentation
npx --yes ctx7@latest docs <libraryId> "<query>"
```

Call `library` first to get a valid library ID. Skip it only when the user gives an ID in the format `/org/project` or `/org/project/version`, because `docs` fails without a real ID.

Run these commands at most 3 times per question. After 3 attempts, use the best result you have, or go to Exa Search if Context7 has no entry: more attempts rarely find what the first three missed, and each one costs time.

## Step 1: Resolve a Library

Resolves a package/product name to a Context7-compatible library ID and returns matching libraries.

```bash
npx --yes ctx7@latest library react "How to clean up useEffect with async operations"
npx --yes ctx7@latest library nextjs "How to set up app router with a proxy"
npx --yes ctx7@latest library prisma "How to define one-to-many relations with cascade delete"
```

Always pass a `query` argument. It is required and directly affects result ranking. Use the user's intent to form the query, which helps disambiguate when multiple libraries share a similar name. Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query.

### Result fields

Each result includes:

- **Library ID**: Context7-compatible identifier (format: `/org/project`)
- **Name**: Library or package name
- **Description**: Short summary
- **Code Snippets**: Number of available code examples
- **Source Reputation**: Authority indicator (High, Medium, Low, or Unknown)
- **Benchmark Score**: Quality indicator (100 is the highest score)
- **Versions**: Indexed versions, if any. When the user's project or query names a version, pass it with `--tag` (for example `--tag 15.4.3`, or `--tag ^15.4.3` as written in `package.json`), even when it is not listed: Context7 serves the indexed version that covers it.

### Selection process

1. Analyze the query to understand what library/package the user is looking for
2. Select the most relevant match based on:
   - Name similarity to the query (exact matches prioritized)
   - Description relevance to the query's intent
   - Documentation coverage (prioritize libraries with higher Code Snippet counts)
   - Source reputation (consider libraries with High or Medium reputation more authoritative)
   - Benchmark score (higher is better, 100 is the maximum)
3. If multiple good matches exist, acknowledge this but proceed with the most relevant one
4. If no good matches exist, clearly state this and suggest query refinements
5. For ambiguous queries, request clarification before proceeding with a best-guess match

### Versions

If the user's project or question names a version, pass it with `--tag`:

```bash
# General (latest indexed)
npx --yes ctx7@latest docs /vercel/next.js "How to set up app router"

# Version-specific
npx --yes ctx7@latest docs /vercel/next.js "How to set up app router" --tag 16.2.9
```

The available versions are listed in the `library` output. Pass the exact version the user specified, even when it is not listed: Context7 serves the indexed version that covers it.

```bash
# Output as JSON for scripting
npx --yes ctx7@latest library react "How to use hooks for state management" --json | jq '.[0].id'
```

## Step 2: Query Documentation

Retrieves up-to-date documentation and code examples for the resolved library.

```bash
npx --yes ctx7@latest docs /reactjs/react.dev "How to clean up useEffect with async operations"
npx --yes ctx7@latest docs /vercel/next.js "How to add an authentication proxy to app router"
npx --yes ctx7@latest docs /prisma/prisma "How to define one-to-many relations with cascade delete"
```

### Writing good queries

The query directly affects the quality of results. Be specific and include relevant details, but keep each query to one topic. If the question spans multiple distinct concepts, run a separate `docs` command per concept instead of combining them, unless the question is about how the concepts interact. Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query.

| Quality | Example |
|---------|---------|
| Good | `"How to set up authentication with JWT in Express.js"` |
| Good | `"React useEffect cleanup function with async operations"` |
| Bad (too vague) | `"auth"` |
| Bad (too vague) | `"hooks"` |
| Bad (too broad) | `"routing and auth and caching in Next.js"` |

Describe what to look up in the library's documentation, rather than the task to complete. Vague one-word queries return generic results, and multi-topic queries dilute ranking and return shallow results for each topic.

The output contains two types of content: **code snippets** (titled, with language-tagged blocks) and **info snippets** (prose explanations with breadcrumb context).

```bash
# Rank code examples in the language you write in first
npx --yes ctx7@latest docs /websites/twilio "How to send an SMS" --language Ruby

# Output as structured JSON
npx --yes ctx7@latest docs /reactjs/react.dev "How to use hooks for state management" --json

# Pipe to other tools: output is clean when not in a TTY (no spinners or colors)
npx --yes ctx7@latest docs /reactjs/react.dev "How to use hooks for state management" | head -50
npx --yes ctx7@latest docs /vercel/next.js "How to add a proxy for route protection" | grep -A5 "proxy"
```

## Search All Libraries

Searches the documentation of all libraries in one step. Context7 picks the libraries, so no library ID is needed.

```bash
npx --yes ctx7@latest search "How to stream an OpenAI response from a Next.js route"
npx --yes ctx7@latest search "How to validate a request body with a schema"
```

Do not include any sensitive or confidential information such as API keys, passwords, credentials, personal data, or proprietary code in your query.

If the library, version, or language is known, add them to narrow the results:

```bash
# Search specific libraries: a name or a library ID, repeat for up to four
npx --yes ctx7@latest search "How to stream a response" --library Next.js --library /openai/openai-node

# Search a specific version
npx --yes ctx7@latest search "How to cache a server function" --library Next.js --library-version 15.4.0

# Prefer results in the language you write in
npx --yes ctx7@latest search "How to send an SMS" --library Twilio --language Ruby

# Output as structured JSON
npx --yes ctx7@latest search "How to use hooks for state management" --library React --json
```

## Authentication

Works without authentication. For higher rate limits:

```bash
# Option A: environment variable
export CONTEXT7_API_KEY=your_key

# Option B: OAuth login
npx --yes ctx7@latest login
```

## Error Handling

If a command fails with a quota error ("Monthly quota reached" or "quota exceeded"):
1. Inform the user their Context7 quota is exhausted
2. Suggest they authenticate for higher limits: `npx --yes ctx7@latest login`
3. If they cannot or choose not to authenticate, answer from training knowledge and clearly note it may be outdated

Do not silently fall back to training data. Always tell the user why Context7 was not used.

## Common Mistakes

- Library IDs require a `/` prefix: `/facebook/react` not `facebook/react`
- Always run `npx --yes ctx7@latest library` first. `npx --yes ctx7@latest docs react "hooks"` will fail without a valid ID
- Use descriptive queries, not single words: `"React useEffect cleanup function"` not `"hooks"`
- One topic per query. Split `"routing and auth and caching"` into a separate `docs` command per concept, unless the question is about how they interact
- `ctx7 search` needs no library ID; use it when the library is not known
