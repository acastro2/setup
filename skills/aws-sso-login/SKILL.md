---
name: aws-sso-login
description: "Renew an expired AWS IAM Identity Center (SSO) session from Linux using `aws sso login --no-browser --use-device-code` and the connected Mac Edge `browse` extension. Use when AWS CLI fails with `Token has expired and refresh failed`, `Error loading SSO Token`, or `SSO session associated with this profile has expired`, or when asked to run `aws sso login` or renew `myqops` or any AWS SSO session without asking Alex to run it manually. Not for general browser automation; use `browser-control` for that."
---

# AWS SSO Login

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. If the host has no question
tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

## Run it

```bash
~/.agents/skills/aws-sso-login/scripts/login.ts
```

Common flags:

- `--sso-session <name>`: SSO session name from `~/.aws/config` (default: `myqops`, or the first `[sso-session ...]` section if `myqops` is absent).
- `--profile <name>`: verify with this profile; if the profile sets `sso_session`, log in with that session, else log in with `--profile <name>`.
- `--check`: check whether the current token is valid via `aws sts get-caller-identity` and exit `0` or `1`; never opens the browser.
- `--force`: skip the pre-check and force a fresh device-code login.
- `--timeout <seconds>`: browser approval timeout in seconds (default: `180`).

The script prints one JSON line on stdout (`status: "valid"` or `status: "ok"`, `sso_session`, `profile`, `account`, `arn`) and exits `0`.

## Why device-code plus browse

The agent runs on a Linux VM while Alex's authenticated Entra ID session lives in Edge on the Mac. Standard `aws sso login` expects a `localhost` callback in the same machine's browser, which cannot reach the Linux CLI. `--no-browser --use-device-code` prints an AWS-hosted verification URL (`https://<region>.signin.aws/platform/authorize?...` or the older `https://device.sso.<region>.amazonaws.com/?user_code=...`) and a `XXXX-XXXX` code instead. `browse` opens that URL in Mac Edge, verifies the code on the page matches the CLI code, clicks `Confirm and continue` (and `Allow access` if the legacy consent step appears), and closes the tab when AWS reports `Request Approved`.

## 2FA and passkey handoff

The script drives the tab with short `browse navigate`, `browse eval`, and `browse tabs close` calls in a local poll loop instead of `browse execute` or `handoff()`. Why: the `browse` relay runs on the Mac, so long-running Linux `browse execute` calls fail the relay's PID check and get aborted.

When Entra ID already has an active session in Mac Edge, approval finishes with zero prompts. If Entra ID shows a sign-in, account picker, MFA, or passkey screen for more than 3 seconds, the script logs the Edge tab ID to stderr and keeps polling every 1.5 seconds until Alex finishes sign-in in Edge or `--timeout` expires.

## Prerequisites and limits

- `browse status --json` must report `connected: true` and `extension.browserConnected: true`. If not, follow its `nextStep` before retrying.
- Never print, log, or inspect cached SSO tokens or access keys.
- Run one login at a time because `browse` drives one shared browser relay.
- `scripts/login.ts` opens and auto-clicks only trusted AWS SSO origins (`<region>.signin.aws`, `device.sso.<region>.amazonaws.com`, and the configured `sso_start_url` `.awsapps.com`/`.amazonaws.com` host), and stops if the verification code on the page does not match the CLI `user_code`.

## Linux callers and the relay PID check

The browse relay runs on the Mac and stops any call whose caller PID it cannot find there ("The client that called this (process N) exited"). A Linux PID never exists on the Mac, so on Linux `scripts/login.ts` runs every `browse` call as `unshare -Urpf browse ...`: in a new PID namespace the caller is PID 1, which is launchd on the Mac. Added 2026-12-10 by Alex Castro after every agent login on the Linux host failed. Needs unprivileged user namespaces (`unshare -Ur true` must exit 0). For a one-off browse call from a Linux shell, use the same form: `unshare -Urpf ~/.local/bin/browse snapshot --tab <id>`.
