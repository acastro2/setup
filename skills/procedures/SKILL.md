---
name: procedures
description: "Git pull, gpr or push as acastro2 (git-pull-acastro2, git-push-acastro2, 403 or repository not found on that account), AWS SSO login or renewal from Linux via Mac Edge (myqops, Token has expired and refresh failed, Error loading SSO Token, expired SSO session), and tracking verified how-tos across chats. Use to find or save Alex's procedures that no other skill owns. After the first lookup that fills a gap, check for repeats. Suggest updating the owning skill before adding a procedure here. Not general Git, browser automation or skill creation."
---

# Procedures

Check the skill that owns the task first. Only keep steps specific to Alex's setup here if no other skill owns them. If the right skill lacks a step, track the gap, not a second copy of its guide. For browser automation, load [browser-control](../browser-control/SKILL.md); its Apple Events and cookie-auth specialist guides apply only where that router says.

## AWS SSO login

Run the login script on the Linux host:

```bash
~/.agents/skills/procedures/scripts/login.ts
```

Flags: `--sso-session`, `--profile`, `--check`, `--force`, `--timeout`. It prints one JSON line with `status`, `sso_session`, `profile`, `account`, and `arn`. Never print, log, or inspect cached SSO tokens or access keys, and run one login at a time. Read the [AWS SSO guide](references/aws-sso-login.md) for the device-code flow, 2FA handoff, limits, and the Linux relay namespace rule.

## Git as acastro2

Only for an acastro2 repo over HTTPS. Check the remote before acting. Pull with the script; extra flags pass to `git pull`:

```bash
~/.agents/skills/procedures/scripts/git-pull-acastro2
```

For an authorized push, use the interactive zsh function `git-push-acastro2`. Follow the [acastro2 Git guide](references/git-acastro2.md) to check the push URL and account first. Never print a token or switch the active account.

## Repeatable procedures

Only the root session counts a task. Start with the first time you had to look up and verify reusable steps missing from the relevant guides. Skip retries and handoffs of the same task, facts, sensitive or one-off work, and steps already documented.

1. Pick a stable generic verb-object slug of two to four short lowercase words joined by hyphens.
2. Reuse an existing slug with `bun ~/.agents/skills/procedures/scripts/repeat.ts list`.
3. Record the verified lookup with `bun ~/.agents/skills/procedures/scripts/repeat.ts record <slug>`. It prints `first`, `seen`, or `suggest`.
4. Only `suggest` means the same steps came up in another chat. Ask once through the host decision tool bound in the global asking rule. Name the steps and their destination: update the owning skill if one fits, otherwise add them here. Offer to skip. Never ask on `first` or `seen`. A cancelled or failed question is not consent; add nothing.

Never create, save, or modify a skill or procedure without Alex's approval. Do not mine chats, install watchers, publish, or store secrets, credentials, private data, URLs, or commands in the repeat state. When Alex approves an addition, write it where the owner lives: add a short section with the trigger, the steps, one check, and the safety limits. Do not create a new skill for one procedure. For a structural skill change, load `skill-creator` at `~/.agents/skills/skill-creator/SKILL.md`. Read the [repeat guide](references/repeat.md) for state, CLI rules, and verification.
