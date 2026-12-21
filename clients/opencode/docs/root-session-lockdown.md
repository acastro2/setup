# Root session lockdown

Only the primary `build` agent creates root OpenCode sessions. Subagents can still start
child sessions. The `subtask` plugin creates child sessions. The native `subagent` action
is denied by OpenCode built-in defaults for `general` and `explore`, and by the `smart`
and `verifier` agent configs, so not every subagent can spawn native subagents.

The rules live in `opencode.jsonc`:

- Global `permissions` deny the shell patterns below. Last match wins, so a deny placed
  after the global `*` allow also stops built-in and custom subagents.
- `agents.build.permissions` allows the same patterns. Agent rules come last, so the
  primary build agent keeps these abilities.

## Flow

```mermaid
flowchart TD
  A[Agent runs a shell command] --> B{Primary build agent?}
  B -- yes --> C{Matches root-session deny list?}
  C -- yes --> D[Allowed by build allow rule]
  C -- no --> E[Allowed by global shell allow]
  B -- no --> F[Subagent: global deny applies last]
  F --> G{Is it a root-session command?}
  G -- yes --> H[Denied]
  G -- no --> I{Child delegation? subtask plugin, or native subagent when allowed}
  I -- yes --> J[Child session allowed]
  I -- no --> E
```

Root-session commands include `opencode` with any arguments, so flags placed before
the subcommand (`opencode --standalone run hi`, `opencode --auto run hi`) are denied.
They also include absolute path forms and common wrapper prefixes (`env`, `command`,
`sudo`), with or without flags on the wrapper.

## Denied shell patterns (global)

Patterns are anchored at the start: bare `opencode`, an absolute path ending in
`/opencode`, or an `env`/`command`/`sudo` wrapper prefix. The `opencode *` and
`*/opencode *` patterns deny any command starting with `opencode ` (flags before the
subcommand included). Wrapper patterns cover `env`, `command`, and `sudo` with or
without flags between the wrapper and `opencode` (for example `env -i opencode ...`
and `sudo -u root opencode ...`). Ordinary text that only mentions opencode, such as
`rg "opencode run" .`, is not denied. The `*/...` patterns match any string that
contains that path fragment, so `rg /opencode run docs` is denied because it
contains `/opencode run`.

- `opencode run*`, `*/opencode run*`
- `opencode serve*`, `*/opencode serve*`
- `opencode -s*`, `*/opencode -s*`
- `opencode --session*`, `*/opencode --session*`
- `opencode -c*`, `*/opencode -c*`
- `opencode --continue*`, `*/opencode --continue*`
- `opencode -p*`, `*/opencode -p*`
- `opencode --prompt*`, `*/opencode --prompt*`
- `opencode --fork*`, `*/opencode --fork*`
- `opencode --worktree*`, `*/opencode --worktree*`
- `opencode mini*`, `*/opencode mini*`
- `opencode api post*`, `*/opencode api post*`
- `opencode api session.create*`, `*/opencode api session.create*`
- `opencode api session.fork*`, `*/opencode api session.fork*`
- `opencode api *session.import*`, `*/opencode api *session.import*`
- `opencode session import*`, `*/opencode session import*`
- `opencode`, `*/opencode`
- `opencode acp*`, `*/opencode acp*`
- `env opencode*`, `*/env opencode*`
- `command opencode*`, `*/command opencode*`
- `opencode *`, `*/opencode *`
- `env -* opencode*`, `*/env -* opencode*`
- `command -* opencode*`, `*/command -* opencode*`
- `sudo opencode*`, `*/sudo opencode*`
- `sudo -* opencode*`, `*/sudo -* opencode*`
- `*/cc_restore.py*`, `python3 *cc_restore.py*`

## What remains allowed

- The primary `build` agent may run all the patterns above, including `/cc-restore`
  (defined in `commands/cc-restore.md`) to import a Claude Code session.
- Subagents keep the global shell allow for all other commands, plus the existing
  destructive-git denies.
- Child delegation: the `subtask` plugin creates child sessions. Native `subagent` is
  denied by OpenCode built-in defaults for `general` and `explore`, and by the `smart`
  and `verifier` agent configs, so not every subagent can spawn native subagents.
- `auditreader` is a read-only security-audit subagent that denies all actions. The
  security-audit delegate script grants only read directories through session
  permissions and creates genuine child sessions with it.

## Limits (read this)

These are OpenCode shell-scanner permission rules, not a hard OS boundary. They do not
claim a full sandbox. Flag-before-subcommand coverage (`opencode *`) and common wrapper
prefixes (`env -i opencode ...`, `command -p opencode ...`, `sudo -u root opencode ...`)
are covered, but arbitrary wrappers, environment assignments before the command (for
example `FOO=1 opencode ...`), extra whitespace, shell chaining or scripts, or other
obfuscation are not covered. They can also be bypassed by:

- arbitrary scripts or obfuscated commands that do not match the literal patterns;
- direct HTTP API calls using credentials from `service.json`;
- Code Mode (`execute`) HTTP requests;
- custom plugins.

## Rollout state

This machine only has the change in the worktree branch `agent-root-lockdown`. It is not
merged or pulled yet. Other machines are not updated or verified here.

Reload OpenCode (`/reload`) or start a new session for config, agents, and commands
changes to load. `agents/cc-restore.md` was removed and replaced by
`commands/cc-restore.md`.
