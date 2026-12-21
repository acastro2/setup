# Work Profile Rules Addendum

Applied on work hosts only (`bin/setup-apply --profile work`). Skipped on home hosts.

## Secrets
- Never commit API keys, tokens, passwords, or cookies to `acastro2/setup`.
- Render local secrets with `den apply` into `.secrets/<KEY>` and reference them by file path (`{file:~/.config/opencode/.secrets/<KEY>}`).

## Sync and applies
- Sync only with `bin/setup-sync` (`--ff-only`, no stash, no rebase).
- Keep `harness_apply` separate from `den apply`.
