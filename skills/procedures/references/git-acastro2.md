# Git as acastro2 guide

Use these commands to work on repositories owned by Alex's second GitHub account, acastro2, without changing the active gh account. HTTPS remotes only.

## Pull

Runs Alex's `gpr` alias (`git pull --rebase`) authenticated as acastro2 and leaves the active gh account alone.

```bash
~/.agents/skills/procedures/scripts/git-pull-acastro2
```

Extra arguments go to `git pull` after `--rebase`, so a later flag wins: `...scripts/git-pull-acastro2 --autostash`. The TypeScript twin is `scripts/git-pull-acastro2.ts`.

### Why it works

The global git credential helper for github.com is `gh auth git-credential`, and gh reads `GH_TOKEN` before the active account. The script gets acastro2's token with `gh auth token --user acastro2` and sets it for one command only. This is the same trick as `git-push-acastro2` in `bootstrap/home/dot_zshrc`, with a pull instead of a push.

That one-command scope is the point. `gh auth switch` would change every other shell and agent session, and an interrupted switch or restore leaves the machine on the wrong account.

### Pull limits

- HTTPS remotes only. With an SSH origin, `GH_TOKEN` is ignored and the machine key picks the account; the script prints that warning and runs the pull anyway.
- The token comes from the gh keyring. When it is missing the script stops with `not logged in as acastro2`; the fix is `gh auth login` and add acastro2.
- A pull pulls the tracked branch. To pull another repo, run it inside that working tree.

## Push in interactive zsh

`git-push-acastro2` is the zsh function in `bootstrap/home/dot_zshrc`, not a script. In interactive zsh, `whence -w git-push-acastro2` must report a function.

Before pushing:

1. Check the actual destination. For `origin`, `git remote get-url --push origin` must start with `https://github.com/`. Stop if it does not match the requested repo. An SSH remote ignores `GH_TOKEN`.
2. Check the account as shown below. Never print or log a token.
3. Only push the authorized branch. For example, `git-push-acastro2 origin HEAD` pushes the current branch. From a noninteractive shell, use `zsh -ic 'git-push-acastro2 origin HEAD'` for that same operation. Keep all normal approval gates.

The function gets the token from the gh keyring, passes `GH_TOKEN` to one `git push` call, sets the credential helper per call, and never switches the active gh account. A missing token stops with `not logged in as acastro2`; run `gh auth login` and add acastro2. It performs no action beyond the push arguments you pass.

## Check who is acting

`GH_TOKEN=$(gh auth token --user acastro2) gh api user --jq .login` answers `acastro2`.
