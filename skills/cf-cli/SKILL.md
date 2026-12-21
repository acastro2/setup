---
name: cf-cli
description: Use the cf CLI (GA 1.2.0), Cloudflare's unified CLI (`npm i -g cf`, `npx cf`) that owns Workers deploy/dev/secrets/migrate as well as R2, DNS, Containers, and account API operations. Covers the agent discovery protocol (`cf cli search`, `<cmd> --help`, `cf schema`), token and OAuth-profile auth (`cf auth login --no-browser --no-use-keyring`, `~/.config/cloudflare/config/default.json`), JSON-by-default output, `--dry-run` on mutations, and known plan gates. Use for Cloudflare Workers or account operations from the shell, inspecting raw Cloudflare API schemas, or setting up cf auth on this machine.
---

# cf CLI

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

`cf` (GA 1.2.0) is the unified Cloudflare CLI: one consistent command surface over Workers (`cf deploy`, `cf dev`, `cf build`, `cf migrate`, `cf workers secrets`) and Cloudflare's ~3,000 account and zone API operations (R2, DNS, tokens, Containers, AI Gateway, and so on), built for agents as much as humans.

Wrangler is deprecated for direct CLI use; migrate Wrangler projects with `cf migrate`. Note that `cf dev`, `cf build`, and `cf deploy` delegate local bundling/dev-server execution to a devDependency declared in the Worker's `package.json`: `@cloudflare/vite-plugin@^2.0.0` + `vite` (recommended) or `wrangler >= 4.163.0` (legacy fallback).

## Discovery protocol

Every `cf` run prints a "STOP: AGENT COMMAND DISCOVERY" banner. It is guidance, not an error. Follow it:

1. Search by intent, never guess names:

   ```
   cf cli search "deploy a container application"
   ```

   Returns exactly five JSON matches with `command` and `summary`. Refine the wording rather than repeating a similar search.

2. Read the chosen command's flags:

   ```
   cf containers applications create --help
   ```

3. Inspect the exact API request it makes, replacing the leading `cf` with `cf schema`:

   ```
   cf schema containers applications list
   ```

   Returns `operationId`, `httpMethod`, `path`, `pathParams`, `queryParams`, `requestBodyFields`.

Do not chain nested `--help` calls to explore the tree, and keep search queries anonymous: describe the action and resource type only. Never put names, emails, domains, account or resource IDs, or tokens in a `cf cli search` query.

## Conventions (enforced by Cloudflare)

- `get`, never `info`.
- `--force`, never `--skip-confirmations`.
- JSON is the default output. There is no `--json` flag; passing it makes the command print its help instead of running.
- `--dry-run` on mutating commands validates and shows the change without applying it. Use it before any create, edit, or delete.
- Global flags: `-q/--quiet`, `-z/--zone` (ID or domain, overrides `CLOUDFLARE_ZONE_ID`), `--profile`, `-m/--mode`, `--local`, `--persist-to`.
- Bare command groups print their subcommands as help. `cf workers scripts` has only `search`, so read the group output before assuming a `list` exists.

## Authentication

Two paths:

**API token via environment (preferred for scripts and agents).** `cf` reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. If `~/.config/hookme/account.env` exists it keeps them as `TF_VAR_*`, so map them with this skill's own script; if it does not, export the two names yourself:

```
. scripts/cf-env.sh
cf auth whoami
```

`scripts/cf-env.sh` reads `~/.config/hookme/account.env` (override with `CF_ENV_FILE`) and exports only those two names. Without a token, `cf` falls back to its OAuth profile, which may point at a different Cloudflare account.

**OAuth profiles (interactive, directory-bound).** `cf auth login`, `cf auth create <name>`, `cf auth activate <name> [dir]`, `cf auth list`, `cf auth whoami`, `cf auth logout`. On headless Linux or when scripts need to read the token file directly without an OS keychain prompt, run:

```
cf auth login --no-browser --no-use-keyring
```

This writes the OAuth JSON (including `oauth_token`) to `~/.config/cloudflare/config/default.json` (or `$XDG_CONFIG_HOME/cloudflare/config/default.json` on Linux, and `~/Library/Preferences/cloudflare/config/default.json` on macOS). The OAuth login is a different Cloudflare account from the company token, so do not use it to reach the company account.

A `401` whose hint says "Try running: cf auth login" is usually not an auth problem. Read the API error body first: it often names a plan or permission gate.

## Gotchas

- Plan gates surface as API errors, not clean messages. Example: Containers returns `401 Unauthorized: You do not have access to Cloudflare Containers. Deploying containers requires the Workers Paid plan.`
- `cf dev`, `cf build`, and `cf deploy` require either `@cloudflare/vite-plugin@^2.0.0` + `vite` or `wrangler >= 4.163.0` installed in the Worker's `package.json`; `cf` alone does not bundle Workers.
- `cf cli telemetry` configures anonymous usage telemetry.
- Local Explorer mirrors local simulated resources (KV, R2, D1, Durable Objects, Workflows) at `/cdn-cgi/explorer/api` while running `cf dev` or the Vite plugin; `--local` with `--persist-to` points `cf` at that local simulation instead of the API.

## Worked examples

```
# Find the command for a task
cf cli search "set a secret for a worker"

# Learn its flags, then the exact API request
cf workers secrets update --help
cf schema workers secrets update

# Read-only check that auth and account are right
cf auth whoami

# Migrate a Wrangler project and dry-run deploy
cf migrate --dry-run
cf deploy --dry-run

# Preview a mutation before applying it
cf <group> <resource> create --dry-run ...
```
