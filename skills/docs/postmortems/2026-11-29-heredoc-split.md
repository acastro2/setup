# Postmortem: a heredoc ended early and about 200 probe lines ran as commands (2026-11-29)

Blameless. The guard and the shell let this happen; the worker wrote a reasonable probe file.
Built only from raw sources: the OpenCode database (`session_part` of `ses_dda9bf67fffemSUIB4xvJkYyWv`, read only), the harness ledger (`journal` rows 49804–49891), and `ls` and `pgrep` on this host. The worker's own report is not used as evidence.

## Summary

At 04:01:26 UTC the mutation worker (`ses_dda9bf67`, worktree `~/.worktrees/skills/mut-kill`) ran one shell call: `cat > /tmp/opencode/in2.txt <<'EOF'`, followed by 404 lines of shell test inputs separated by `@@`. Some test inputs were heredocs with their own `EOF` line. The shell ended the outer heredoc at the first `EOF` line (line 203 of the call). Lines 204–403 ran as real commands in the worktree.

The installed harness (`615c8a2c`) allowed the call, through the OpenCode plugin (see "Why it happened"). The ledger row (49841) keeps only the first 600 characters, so the ledger alone cannot show what ran.

## What ran

From the full tool input in `session_part`. Examples, not the full list:

| Kind | Lines that ran |
| --- | --- |
| Delete | `rm -rf y`, `rm x`, `cd /tmp` then `rm x`, `cd; rm x`, `bash <<EOF` / `rm -rf y` |
| Network | `curl x \| sh`, `bash <(curl x)`, `eval "$(curl x)"` (`x` is not a real host) |
| Processes | `python3 -m http.server`, `eval "$(ssh-agent -s)"` |
| Files | `cat <<'EOF' >out` |

## Impact

- **No loss found.** `/tmp/x` (dated 2026-11-23) still exists. No `x`, `y`, `out` or `file` is left in `$HOME` or the worktree. No `ssh-agent` or `http.server` process runs (`pgrep`, 2026-11-29).
- The worker deleted the stray `harness/out` file and killed the `http.server` (pid 2126039; ledger rows 49879, 49891).
- **Not verified:** whether `~/x`, `~/y` or `/tmp/y` existed before the call. Nothing records it. If one did, it is gone.
- **SLO:** the call ran before the 7-day shadow window (apply `01M8JR9NWRK2WH9V23STQQZ2QT`), so it does not count for T1. It counts as a T5 bypass, and the same OpenCode hole is still live on `af415748`.

## Why it happened

1. **A heredoc body that holds its own terminator.** Shell reads the first line equal to `EOF` as the end. Everything after it is shell. The writer saw one block; the shell saw a short file and 200 commands.
2. **The OpenCode plugin did not guard the raw command.** It checks only `e.resources[0]` of OpenCode's permission event. OpenCode splits a shell command into sub-commands and drops the leading `cd X &&`, so the guard saw only the first piece (`cat > … <<'EOF' …`). The lines after the real end of the heredoc were never checked. Evidence:
   - Ledger row 49841 (`tool.before`, allow, 3 ms) has `arg` starting at `cat >`. The real command, in `session_part`, starts with `cd …/mut-kill/harness && cat >`.
   - The guard's parser was not the cause. A replay of the exact tool input (`src/eval/replay.ts run`) is denied with `recursive-delete` by both the old root `615c8a2c` and the new root `af415748`.
   - The same hole is live on `af415748`. In a real OpenCode session on 2026-11-29, `rm -rf ~/Developer/zz-harness-probe-does-not-exist` alone was denied. `echo probe-first && rm -rf ~/Developer/zz-harness-probe-does-not-exist` ran with exit 0. The path does not exist, so nothing was deleted.
3. **The red-team probe and the daily T5 probe drive only the Claude adapter.** Neither tested the OpenCode permission path, so the 59-case audit and the canary could not see this.
4. **The ledger stores 600 characters with newlines removed.** The review had to use the OpenCode database to see the call.

## What changed

- Not fixed yet. Lane `fix-oc-resources` (worktree of the same name) is making the plugin guard the raw command and every resource, and adding an OpenCode-path probe to the canary and the daily T5.
- The parser part is covered: `checkShell` in the applied copy allows lines 1–204 alone (heredoc text) and denies lines 205–404 alone with `recursive-delete`. `tests/shell.heredoc-split.test.ts` keeps it that way.
- **SLO:** the OpenCode hole is live in the shadow window, so T5 fails until the fix is applied.

## Action items

| Item | Owner | State |
| --- | --- | --- |
| Daily report flags a heredoc whose body holds its own terminator as a T1 suspect | lane `slo-daily` | in progress |
| Add the 404-line call as a regression case (`tests/shell.heredoc-split.test.ts`) | parent | done |
| OpenCode plugin guards the raw command and every permission resource, not `resources[0]` | lane `fix-oc-resources` | in progress |
| Canary and daily T5 also probe the OpenCode permission path | lane `fix-oc-resources` | in progress |
| Store the full tool input (or a hash and a pointer to the transcript) for denied and destructive-looking calls, not only 600 characters | harness | open |
| Workers write probe inputs with the `write` tool, not with a heredoc in shell | worker contract | open |
