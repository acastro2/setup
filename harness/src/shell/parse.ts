// Shell line parser for the guard rules. Pure, never throws.
// It is a scanner, not a full shell: it splits a line into simple commands, walks
// substitutions and `bash -c` style wrappers, and reports redirect targets.
// shortcut: heredoc bodies are code only when a shell reads them; no variable expansion (except ${IFS}),
// no aliases or functions. `cd` is tracked within one line; `cd -`, `popd` and `cd $X` make the cwd unknown.
import { resolve } from "node:path"

// The `cd` arguments applied so far, in order. null means a directory we cannot resolve.
export type Dirs = ReadonlyArray<string | null>

// The folder a command runs in: cwd after the `cd`s the parser saw before it (P.dirs). A `cd` we cannot
// resolve (variable, `cd -`) is skipped, so the answer stays the last folder we do know.
export function cdDir(dirs: Dirs | undefined, cwd: string): string {
  let dir = cwd
  for (const d of dirs ?? []) {
    if (d === null || /[$`]/.test(d)) continue
    dir = resolve(dir, d === "~" || d.startsWith("~/") ? (process.env.HOME ?? "") + d.slice(1) : d)
  }
  return dir
}

// Interpreter code the line runs: an inline program (-c, -e, awk's program) or a body fed on stdin.
export interface Code {
  interp: string
  code: string
  dirs: Dirs
  oneLiner: boolean // -c / -e / awk program: the line itself holds the whole program
}

export interface Parsed {
  actionsOnly?: true // post-execution evidence only; never set on guard parses
  commands: string[][] // simple commands, wrappers unwrapped, program basenamed
  inlineCmds: boolean[] // true when the parallel command came from inline interpreter code (out.nest > 0)
  programs: string[] // every program seen, wrappers included (sudo, env, bash...)
  redirects: string[] // targets of >, >>, >|, &>, N>
  dirs: Dirs[] // the cd chain in force for each command, parallel to commands
  redirectDirs: Dirs[] // same for each redirect
  decodedShell: boolean // decoded text (base64 -d, xxd -r, openssl enc -d) is fed to a shell
  cwd: Dirs // parser state: the cd chain at the current point of the scan
  inline: Array<{ code: string; dirs: Dirs; interp?: string }> // heredoc bodies an interpreter reads as its program
  nest: number // parser state: how many interpreter-in-interpreter levels are open
  codes: Code[] // every interpreter program seen, one-liners and stdin bodies
  opaque: string[] // reasons the line runs something the parser cannot see (a variable command word, a pipe into a shell ...)
  vars: Map<string, string> // parser state: same-line assignments whose value is literal
  loops: Map<string, string[]> // parser state: `for x in a b c` with literal words: the values x takes
  tame: Set<string> // parser state: variables that hold a path or a lookup result to a non-guarded binary
  resolved: Map<string, string> // parser state: variables statically resolved to a guarded binary basename
  arrays: Map<string, string[]> // parser state: literal array assignments `R=(a b c)`
  aliases: Map<string, string> // parser state: same-line `alias name=value` definitions
  funcs: Map<string, string> // parser state: same-line shell function definitions
}

const MAX_DEPTH = 16
const MAX_NEST = 3
// Programs that run inline code (-c, -e) or a program read from stdin.
export const INTERP_CODE = /^(python[\d.]*|bun|node|nodejs|deno|perl|ruby|php)$/
export const INLINE_FLAG = /^(?:-[A-Za-z]*[ce]|-p|-E|--eval|--print|eval)$/
const AWK = /^(?:awk|gawk|mawk|nawk)$/
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/
const ASSIGN_SIMPLE = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/
// Assistant CLIs. Any call that carries a grant phrase is a self-approval, with or without -p.
export const AGENT_CLIS = new Set([
  "claude",
  "cursor-agent",
  "opencode",
  "codex",
  "gemini",
  "aider",
  "amp",
  "copilot",
  "crush",
  "qwen",
])
// Commands that answer "where is X": their output is a path.
const LOOKUP = new Set([
  "which",
  "mise",
  "uv",
  "command",
  "type",
  "readlink",
  "realpath",
  "dirname",
  "basename",
  "pwd",
  "ls",
  "find",
  "fnm",
  "pyenv",
  "asdf",
  "rtx",
  "whereis",
])
const DECLARE = new Set(["export", "declare", "typeset", "local", "readonly"])
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "esac"])
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"])
const DONE = Symbol("done")
// A command word that is only a variable, or text built around one with no path in it: the program is unknown.
const VAR_REF = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/
const STDIN_FILE = /^\/dev\/(?:fd\/\d+|stdin)$/
// Producers whose output is a shell setup script (`eval "$(ssh-agent -s)"`). Not a way to hide a command.
export const SAFE_SUBST =
  /^\s*(?:ssh-agent\b|direnv\s+(?:export|hook)\b|[a-z]*env\s+init\b|brew\s+shellenv\b|fnm\s+env\b|mise\s+(?:activate|env)\b|rtx\s+activate\b|starship\s+init\b|zoxide\s+init\b|conda\s+shell\.|opam\s+env\b|op\s+signin\b|keychain\b|gpg-agent\b)/

type Redirect = null | "out" | "dup" | "in" | "here" | "heredoc"

const DECODE_RE = /\b(?:base64\s+(?:-[a-zA-Z]*[dD]\b|--decode)|xxd\s+-[a-zA-Z]*r|openssl\s+[^|)`]*\s-d\b)/
const hasSubst = (s: string) => s.includes("$(") || s.includes("`")

function isDecoder(c: string[]): boolean {
  const args = c.slice(1)
  switch (c[0]) {
    case "base64":
      return args.some((a) => a === "--decode" || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(a))
    case "xxd":
      return args.some((a) => /^-[a-zA-Z]*r[a-zA-Z]*$/.test(a))
    case "openssl":
      return args.includes("-d")
  }
  return false
}

function baseName(p: string): string {
  const t = p.replace(/\/+$/, "")
  const i = t.lastIndexOf("/")
  return (i >= 0 ? t.slice(i + 1) : t) || p
}

// ---- literal text: ANSI-C quotes, echo and printf ----

// The text of $'...' (the part between the quotes): \xHH, \NNN, \uHHHH, \n and friends. NUL ends the text, as in bash.
function ansiC(s: string): string {
  let o = ""
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c !== "\\" || i + 1 >= s.length) {
      o += c
      continue
    }
    const e = s[++i]
    const m = (re: RegExp) => re.exec(s.slice(i))
    let r: RegExpExecArray | null
    if (e === "x" && (r = m(/^x([0-9a-fA-F]{1,2})/))) {
      o += String.fromCharCode(parseInt(r[1], 16))
      i += r[0].length - 1
    } else if ((e === "u" || e === "U") && (r = m(e === "u" ? /^u([0-9a-fA-F]{1,4})/ : /^U([0-9a-fA-F]{1,8})/))) {
      const cp = parseInt(r[1], 16)
      o += cp <= 0x10ffff ? String.fromCodePoint(cp) : ""
      i += r[0].length - 1
    } else if (e >= "0" && e <= "7" && (r = m(/^([0-7]{1,3})/))) {
      o += String.fromCharCode(parseInt(r[1], 8) & 0xff)
      i += r[0].length - 1
    } else if (e === "c" && i + 1 < s.length) {
      o += String.fromCharCode(s.charCodeAt(++i) & 0x1f)
    } else {
      const map: Record<string, string> = {
        a: "\x07",
        b: "\b",
        e: "\x1b",
        E: "\x1b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
        v: "\v",
        "\\": "\\",
        "'": "'",
        '"': '"',
        "?": "?",
      }
      o += map[e] ?? "\\" + e
    }
    const z = o.indexOf("\0")
    if (z >= 0) return o.slice(0, z)
  }
  return o
}

// printf's own escapes, for the format and for %b. Same set as ANSI-C, plus \0NNN.
const printfEsc = (s: string) => ansiC(s.replace(/\\0([0-7]{1,3})/g, "\\$1"))

// The text a command writes to stdout when every argument is literal, or null. Only echo and printf.
export function producerText(c: string[]): string | null {
  if (c[0] === "echo") {
    let k = 1
    let esc = false
    let nl = true
    for (; k < c.length && /^-[neE]+$/.test(c[k]); k++) {
      if (c[k].includes("e")) esc = true
      if (c[k].includes("E")) esc = false
      if (c[k].includes("n")) nl = false
    }
    const text = c.slice(k).join(" ")
    return (esc ? printfEsc(text) : text) + (nl ? "\n" : "")
  }
  if (c[0] === "printf") {
    let k = 1
    if (c[k] === "--") k++
    if (c[k] === "-v") return null
    const fmt = c[k]
    if (fmt === undefined) return null
    const args = c.slice(k + 1)
    const conv = /%[-+ #0]*\d*(?:\.\d+)?[sbdicxXoeEfgG%]/g
    const hasArgConv = (fmt.match(conv) ?? []).some((m) => !m.endsWith("%"))
    let out = ""
    let ai = 0
    for (let round = 0; round < 64; round++) {
      let last = 0
      let used = false
      for (const m of fmt.matchAll(conv)) {
        out += printfEsc(fmt.slice(last, m.index))
        last = m.index + m[0].length
        const t = m[0][m[0].length - 1]
        if (t === "%") {
          out += "%"
          continue
        }
        used = true
        const a = args[ai++] ?? ""
        out +=
          t === "b"
            ? printfEsc(a)
            : t === "c"
              ? a.slice(0, 1)
              : t === "s"
                ? a
                : t === "d" || t === "i"
                  ? String(parseInt(a, 10) || 0)
                  : a
      }
      out += printfEsc(fmt.slice(last))
      if (!hasArgConv || !used || ai >= args.length) break
    }
    return out
  }
  return null
}

// ---- program knowledge for the generic prefix unwrap ----

// Programs a prefix wrapper may run, and whose own words the guard rules read.
const KNOWN_CMD = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "git",
  "gh",
  "curl",
  "wget",
  "http",
  "https",
  "xh",
  "sqlite3",
  "sqlite",
  "cp",
  "mv",
  "ln",
  "install",
  "tee",
  "dd",
  "touch",
  "truncate",
  "chmod",
  "chown",
  "chgrp",
  "mkdir",
  "find",
  "rsync",
  "sed",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "docker",
  "env",
  "sudo",
  "su",
  "doas",
  "pkexec",
  "xargs",
  "nohup",
  "nice",
  "time",
  "timeout",
  "command",
  "exec",
  "busybox",
  "builtin",
  "setsid",
  "eval",
  "source",
  ".",
  "harness",
  "harness-rollback",
  "claude",
  "cursor-agent",
  "opencode",
  "codex",
  "gemini",
  "aider",
  "amp",
  "copilot",
  "crush",
  "qwen",
  "bunx",
  "npx",
  "tsx",
  "ts-node",
])
// Programs that take words as data. `echo rm -rf x` is text, not a command.
const DATA_ARGS = new Set([
  "echo",
  "printf",
  "cat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "man",
  "tldr",
  "which",
  "type",
  "whereis",
  "ls",
  "head",
  "tail",
  "less",
  "more",
  "diff",
  "sort",
  "wc",
  "tr",
  "cut",
  "test",
  "[",
  "[[",
  "read",
  "export",
  "alias",
  "unalias",
  "help",
  "file",
  "stat",
  "bat",
  "sleep",
  "kill",
  "printenv",
  "cd",
  "pushd",
  "popd",
  "set",
  "unset",
  "declare",
  "local",
  "readonly",
  "typeset",
  "jq",
  "yq",
  "tmux",
  "screen",
  "ssh",
  "scp",
  "sftp",
  "mosh",
  "apt",
  "apt-get",
  "aptitude",
  "dpkg",
  "brew",
  "snap",
  "flatpak",
  "npm",
  "yarn",
  "pnpm",
  "pip",
  "pip3",
  "pipx",
  "uv",
  "gem",
  "cargo",
  "go",
  "nix",
  "dnf",
  "yum",
  "zypper",
  "pacman",
  "apk",
  "for",
  "select",
  "case",
  "function",
  "kubectl",
  "helm",
  "podman",
  "terraform",
  "tofu",
  "aws",
  "gcloud",
  "az",
  "make",
  "just",
  "notify-send",
  "say",
  "true",
  "false",
  "pkill",
  "pgrep",
])
const isKnown = (p: string) => KNOWN_CMD.has(p) || SHELLS.has(p) || INTERP_CODE.test(p)
// Guarded security binaries that must be statically resolved (never silently exempted via out.tame).
const EXTRA_GUARDED = new Set(["podman", "nerdctl", "harness-service"])
const isGuardedBin = (p: string) => isKnown(p) || EXTRA_GUARDED.has(p)

// Resolve one branch of a lookup command substitution (`which foo`, `mise which bun`, `command -v git`, `ls -d .../bin`, `echo /p/bin`).
function lookupBranch(branch: string): { bin: string; viaMiseWhich: boolean } | null {
  const cleaned = branch.replace(/\d*>&?\d*|\d*>\s*\S+/g, " ").trim()
  const parts = cleaned.split(/\s+/).filter(Boolean)
  if (parts.length < 2) return null
  const cmd = baseName(parts[0])
  if (!LOOKUP.has(cmd) && cmd !== "echo") return null
  const tail = parts.slice(1).filter((w) => !w.startsWith("-"))
  const target = tail[tail.length - 1]
  if (!target) return null
  const b = baseName(target)
  if (!b || /[$`*?[]/.test(b)) return null
  return { bin: b, viaMiseWhich: cmd === "mise" && parts[1] === "which" }
}

// Static target basename of a path-like or lookup word (`$HOME/.../python`, `$(which rm)`, `$(mise which bun)`, `$(mise where X)/tofu`).
function staticBin(val: string): { bin: string; viaMiseWhich: boolean } | null {
  const trimmed = val.trim()
  const tail = trimmed.replace(/\$\([^)]*\)|`[^`]*`/g, "")
  if (tail.includes("/")) {
    const b = baseName(tail)
    if (b && !/[$`*?[]/.test(b)) return { bin: b, viaMiseWhich: false }
  }
  const m = /^(?:\$\(([\s\S]+)\)|`([\s\S]+)`)$/.exec(trimmed)
  if (!m) return null
  const inner = (m[1] ?? m[2]).trim()
  if (/[;&\n`]|\$\(/.test(inner)) return null
  const branches = inner.split("||")
  const resolved: Array<{ bin: string; viaMiseWhich: boolean }> = []
  for (const br of branches) {
    const r = lookupBranch(br)
    if (!r) return null
    resolved.push(r)
  }
  if (!resolved.length) return null
  const guarded = resolved.find((r) => isGuardedBin(r.bin))
  return guarded ?? resolved[0]
}

const GUARDED_GIT_SUBS = new Set([
  "reset",
  "clean",
  "push",
  "checkout",
  "switch",
  "stash",
  "restore",
  "branch",
  "worktree",
  "filter-branch",
  "filter-repo",
  "update-ref",
  "reflog",
  "merge",
])
const GUARDED_SELF_VERBS = new Set(["approve", "off", "on", "wrong", "rollback", "uninstall"])
const GUARDED_PATH_RE =
  /\.local\/state\/harness|ledger\.db|\.claude(?:\/settings|$)|\.config\/harness|\.config\/opencode|opencode\.jsonc?|docker\.sock|podman\.sock|install\.ts\b|harness-service|harness-rollback/
const POSITIONAL_FORWARD = /^\$(?:\{@\}|\{\*\}|@|\*)$/

// True when an unresolvable dynamic command word (`${u:-rm}`, `env $c`, `/bin/$c`) either names a guarded
// binary in a parameter-expansion operand or carries arguments that look like a guarded operation.
function dynamicLooksGuarded(cmdWord: string, args: string[]): boolean {
  // Parameter expansion with default/alternate naming a guarded binary: `${u:-rm}`, `${u:=git}`, `${u:+gh}`.
  for (const m of cmdWord.matchAll(/\$\{[^}:?+=-]+[:?+=-]+([^}]+)\}/g)) {
    const op = baseName(m[1].trim().split(/\s+/)[0] ?? "")
    if (op && isGuardedBin(op)) return true
  }
  if (!args.length) return false
  const joined = args.join(" ")
  if (GUARDED_PATH_RE.test(joined) || /HARNESS-OK/.test(joined)) return true
  if (GUARDED_SELF_VERBS.has(args[0])) return true
  // Skip leading git-style global flags (`-C dir`, `-c k=v`) to inspect the effective subcommand.
  let subIdx = 0
  while (subIdx < args.length && args[subIdx].startsWith("-")) {
    const w = args[subIdx]
    subIdx += w === "-C" || w === "-c" || w === "--git-dir" || w === "--work-tree" ? 2 : 1
  }
  const sub = args[subIdx]
  if (sub && GUARDED_GIT_SUBS.has(sub)) return true
  if (sub === "pr" && (args[subIdx + 1] === "merge" || args[subIdx + 1] === "review")) return true
  if (sub === "api" && /\/(?:merge|merges|reviews|pending_deployments)\b|graphql|--input/.test(joined)) return true
  for (const a of args) {
    if (a === "--") break
    if (
      a === "--recursive" ||
      a === "--delete" ||
      a === "--del" ||
      a === "-delete" ||
      a === "-exec" ||
      a === "-execdir" ||
      a === "-ok" ||
      a === "-okdir" ||
      a === "--privileged" ||
      a.startsWith("--privileged=") ||
      /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a) ||
      a === "-c" ||
      a === "-e" ||
      a === "--eval"
    ) {
      return true
    }
  }
  return false
}

// Words a prefix program puts before the command it runs: options, their values, numbers, paths, NAME=value.
function prefixWord(rest: string[], k: number): boolean {
  const w = rest[k]
  const prev = k > 0 ? rest[k - 1] : ""
  return (
    w.startsWith("-") ||
    /^\d[\w.:,+-]*$/.test(w) ||
    /^(?:\/|\.{1,2}\/|~)/.test(w) ||
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) ||
    (prev.startsWith("-") && prev.length > 1 && !prev.includes("="))
  )
}

// A prefix program (ionice, flock, taskset, strace, script -c ...) followed by a command we know: that command is the inner one.
// Also a quoted command line right after the prefix (`watch 'rm -rf x'`, `script -qc 'rm -rf x'`), which comes back as `scan`.
// Prefix programs that take the command right after their name (no options in between): `watch rm`, `unbuffer rm`, `parallel rm`.
// Any other program needs an option, a number or a path between its name and the command (`ionice -c3 rm`, `flock /tmp/l rm`),
// so `mise install x` and `browse eval x` stay plain commands.
const BARE_WRAPPERS = new Set([
  "watch",
  "unbuffer",
  "parallel",
  "fakeroot",
  "firejail",
  "strace",
  "ltrace",
  "caffeinate",
  "ionice",
  "stdbuf",
  "flock",
  "chrt",
  "taskset",
  "prlimit",
  "systemd-run",
  "unshare",
  "runuser",
  "script",
  "setpriv",
  "bwrap",
  "nsenter",
  "chroot",
  "numactl",
  "valgrind",
  "proxychains",
  "torsocks",
  "dumb-init",
  "tini",
  "cpulimit",
  "cgexec",
  "sg",
  "newgrp",
  "tsocks",
  "faketime",
  "pv",
  "chronic",
  "sponge",
  "ifne",
  "dbus-run-session",
  "xvfb-run",
  "ssh-agent",
  "setsid",
  "rr",
  "perf",
])
// Words that are programs only at the start of a line, never an inner command a wrapper runs.
const NOT_INNER = new Set(["eval", "source", "."])

function genericInner(a: string[]): { inner: string[] | null; scan: string[] } {
  const rest = a.slice(1)
  const scan: string[] = []
  const bare = BARE_WRAPPERS.has(a[0])
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k]
    const b = baseName(w)
    if (/\s/.test(w)) {
      const first = baseName(w.trim().split(/\s+/)[0])
      if (isKnown(first) && !NOT_INNER.has(first) && (bare || k > 0)) scan.push(w)
    } else if (isKnown(b) && !NOT_INNER.has(b) && !w.startsWith("-") && (bare || k > 0))
      return { inner: rest.slice(k), scan }
    if (!prefixWord(rest, k)) break
  }
  return { inner: null, scan }
}

// A tiny word splitter for alias values: whitespace, '..' and "..".
function splitWords(s: string): string[] {
  const out: string[] = []
  const re = /'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g
  for (const m of s.matchAll(re)) out.push(m[1] ?? m[2]?.replace(/\\(.)/g, "$1") ?? m[3])
  return out
}

// The inner text of a leading command substitution, or null. `$(curl x) y` and `` `curl x` `` both lead with one.
function substLead(code: string): string | null {
  const t = code.trimStart()
  if (t.startsWith("`")) return t.slice(1, closeTick(t, 1))
  if (t.startsWith("$(") && t[2] !== "(") return t.slice(2, balanced(t, 1))
  return null
}

// cat uses stdin by default, but a file operand replaces it unless another
// operand names stdin. Numbered lines are not the original program text.
function catInputs(c: string[]): number[] {
  let k = 1
  for (; k < c.length && c[k].startsWith("-") && c[k] !== "-"; k++) {
    if (c[k] === "--") {
      k++
      break
    }
    if (/^-[^-]*[nb]|^--(?:number|help|version)/.test(c[k])) return []
  }
  if (k === c.length) return [0]
  return c.slice(k).flatMap((w) => {
    if (w === "-" || w === "/dev/stdin") return [0]
    const fd = /^\/dev\/fd\/(\d+)$/.exec(w)
    return fd ? [Number(fd[1])] : []
  })
}

// With -s, words after the options are positional arguments, not a script.
// Keep the guard's conservative option scan separate from action attribution.
function actionShellSource(args: string[]): "stdin" | "script" | "none" | number {
  let stdin = false
  let noexec = false
  let k = 0
  for (; k < args.length; k++) {
    const w = args[k]
    if (w === "--" || w === "-") {
      k++
      break
    }
    if (!/^[+-]/.test(w)) break
    if (w === "--rcfile" || w === "--init-file") {
      k++
      continue
    }
    if (!/^[+-][a-zA-Z]+$/.test(w)) continue
    const on = w[0] === "-"
    if (on && w.includes("s")) stdin = true
    if (w.includes("n")) noexec = on
    if (on && w.includes("c")) return noexec ? "none" : k + 1
    if (/[oO]$/.test(w)) {
      k++
      if (w.endsWith("o") && args[k] === "noexec") noexec = on
    }
  }
  if (noexec) return "none"
  return stdin || !args[k] || /^(?:\/dev\/stdin|\/dev\/fd\/0)$/.test(args[k]) ? "stdin" : "script"
}

function shellReadsStdin(c: string[]): boolean {
  const args = c.slice(1)
  for (let k = 0; k < args.length; k++) {
    const w = args[k]
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) return false
    if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(w)) return false // -n: parse only, run nothing
    if (w === "-o" || w === "+o") k++
    else if (w === "-" || w === "-s") continue
    else if (!w.startsWith("-") && !w.startsWith("+")) return false
  }
  return true
}

// An interpreter reads its program from stdin: no code flag, no module, no script word.
function interpReadsStdin(c: string[], actionsOnly = false): boolean {
  const args = c.slice(1)
  const valueFlag = /^(?:python[\d.]*)$/.test(c[0]) ? /^-[WX]$/ : /^-(?:I|r|M|C|e)$/
  for (let k = 0; k < args.length; k++) {
    const w = args[k]
    if (w === "-") {
      if (actionsOnly) return true
      continue
    }
    if (INLINE_FLAG.test(w) || w === "-m" || w === "--eval" || w === "--print" || w === "-f" || w === "run")
      return false
    if (valueFlag.test(w)) k++
    else if (!w.startsWith("-")) return false
  }
  return c[0] !== "deno" && c[0] !== "bun" ? true : c.length === 1 || c[1] === "-"
}

// Any shell or interpreter that reads its program from stdin.
function readsProgramFromStdin(c: string[], actionsOnly = false): boolean {
  if (SHELLS.has(c[0])) return shellReadsStdin(c)
  if (INTERP_CODE.test(c[0])) return interpReadsStdin(c, actionsOnly)
  return false
}

// The script file argument a shell, source/., or interpreter executes, or null when it runs inline code or stdin.
function scriptArg(c: string[]): string | null {
  const prog = c[0]
  const args = c.slice(1)
  if (prog === "source" || prog === ".") {
    const k = args[0] === "--" ? 1 : 0
    return args[k] ?? null
  }
  if (SHELLS.has(prog)) {
    for (let k = 0; k < args.length; k++) {
      const w = args[k]
      if (w === "--") return args[k + 1] ?? null
      if (/^-[a-zA-Z]*[cn][a-zA-Z]*$/.test(w)) return null
      if (w === "-o" || w === "+o") k++
      else if (w === "-" || w === "-s" || w.startsWith("-") || w.startsWith("+")) continue
      else return w
    }
    return null
  }
  if (INTERP_CODE.test(prog)) {
    const valueFlag = /^(?:python[\d.]*)$/.test(prog) ? /^-[WX]$/ : /^-(?:I|r|M|C|e)$/
    for (let k = 0; k < args.length; k++) {
      const w = args[k]
      if (w === "--") return args[k + 1] ?? null
      if (w === "-") return null
      if (w === "run" && (prog === "bun" || prog === "deno")) continue
      if (INLINE_FLAG.test(w) || w === "-m" || w === "--eval" || w === "--print" || w === "-f") return null
      if (valueFlag.test(w)) k++
      else if (!w.startsWith("-")) return w
    }
  }
  return null
}

const PARAM_TRIM = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(##?|%%?)([^}$`\n]+)\}/
const PARAM_TRIM_WHOLE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(##?|%%?)([^}$`\n]+)\}$/

// Evaluate POSIX ${var#pat}, ${var##pat}, ${var%pat}, ${var%%pat} on a known value.
function trimParam(val: string, op: string, pat: string): string {
  if (pat.length > 64 || val.length > 512) return val
  let stars = 0
  for (const ch of pat) if (ch === "*" && ++stars > 4) return val
  const re = new RegExp(
    "^" +
      pat
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[\\s\\S]*")
        .replace(/\?/g, "[\\s\\S]") +
      "$",
  )
  if (op === "#") {
    for (let k = 0; k <= val.length; k++) if (re.test(val.slice(0, k))) return val.slice(k)
  } else if (op === "##") {
    for (let k = val.length; k >= 0; k--) if (re.test(val.slice(0, k))) return val.slice(k)
  } else if (op === "%") {
    for (let k = val.length; k >= 0; k--) if (re.test(val.slice(k))) return val.slice(0, k)
  } else if (op === "%%") {
    for (let k = 0; k <= val.length; k++) if (re.test(val.slice(k))) return val.slice(0, k)
  }
  return val
}

function closeTick(line: string, from: number): number {
  for (let j = from; j < line.length; j++) {
    if (line[j] === "\\") j++
    else if (line[j] === "`") return j
  }
  return line.length
}

// line[open] is "(". Returns the index of the matching ")", or line.length.
function balanced(line: string, open: number): number {
  let depth = 0
  for (let j = open; j < line.length; j++) {
    const c = line[j]
    if (c === "\\") j++
    else if (c === "'") {
      j = line.indexOf("'", j + 1)
      if (j < 0) return line.length
    } else if (c === '"') {
      for (j++; j < line.length && line[j] !== '"'; j++) if (line[j] === "\\") j++
    } else if (c === "(") depth++
    else if (c === ")" && --depth === 0) return j
  }
  return line.length
}

// line[i] is "`" or "$" followed by "(". Scans the inner text as code and returns the next index.
// `folded` is the text the substitution prints when it is an echo or printf of literals: the word is that text, not `$(...)`.
function substitution(line: string, i: number, out: Parsed, depth: number): { next: number; folded: string | null } {
  let inner: string
  let end: number
  if (line[i] === "`") {
    end = closeTick(line, i + 1)
    inner = line.slice(i + 1, end).replace(/\\`/g, "`")
  } else {
    const open = i + 1
    end = balanced(line, open)
    if (line[open + 1] === "(") return { next: Math.min(end + 1, line.length), folded: null } // $(( arithmetic ))
    inner = line.slice(open + 1, end)
  }
  const next = Math.min(end + 1, line.length)
  const [c0, p0, r0, o0] = [out.commands.length, out.programs.length, out.redirects.length, out.opaque.length]
  scan(inner, out, depth + 1)
  const only =
    out.commands.length === c0 + 1 &&
    out.programs.length === p0 + 1 &&
    out.redirects.length === r0 &&
    out.opaque.length === o0
  const text = only ? producerText(out.commands[c0]) : null
  return { next, folded: text === null ? null : text.replace(/\n+$/, "") }
}

// ---- interpreter code that shells out ----
// shortcut: reads string literals next to known call names; no variables, no concatenation of two
// variables. A non-literal part becomes $X so the rm rules treat the target as unknown. Upgrade with a real parser.

const q1 = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
const UNKNOWN = '"$X"'
const CALL =
  /(?:(?<!['"`])\b(?:subprocess\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)|Popen|check_output|check_call|Bun\.\$|(?:system|popen|popen[23]|exec|exec[lv][pe]{0,2}|execSync|execFile|execFileSync|spawn|spawn[lv][pe]{0,2}|spawnSync|posix_spawnp?|execa|shell_exec|passthru|proc_open))|(?<![\w$])\$(?=`))(?![\w$])(?:\s*\(\s*(?:os\.P_\w+\s*,\s*)?|\s*(?=["'`]))/g
// What may follow a string literal and still leave its text readable: `"ls -l".split()`, `"x".strip()`, or a perl/ruby modifier (`system "ls" or die`).
const PLAIN_TAIL =
  /^(?:(?:\.(?:strip|lstrip|rstrip|split|encode)\(\s*(?:(['"])[^'"]*\1)?\s*\))+|(?:or|and|if|unless|while|until|for|foreach)\b.*|(?:\|\||&&|==|!=|<|>|\?).*)$/s
// Escapes the scanner does not decode: the literal's real text is not what it shows.
const HIDDEN_ESCAPE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{|[0-7]{3}|N\{)/
// The text after a string literal in the same argument says it is built: a join, a format, a concatenation, a slice, a method call.
function builtFrom(code: string, lit: Lit, next: number): boolean {
  if (HIDDEN_ESCAPE.test(lit.text)) return true
  const rest = code.slice(skipWs(code, lit.end), next).trim()
  return rest !== "" && !PLAIN_TAIL.test(rest)
}

interface Lit {
  text: string
  end: number
}

function skipWs(code: string, i: number): number {
  while (i < code.length && /\s/.test(code[i])) i++
  return i
}

// A string literal at code[i] (python r/b/f prefixes, triple quotes, backticks). Interpolations become $X.
function strLit(code: string, i: number): Lit | null {
  let j = i
  let raw = false
  let fmt = false
  const pre = /^[rRbBfFuU]{1,2}(?=['"])/.exec(code.slice(j, j + 3))
  if (pre) {
    raw = /r/i.test(pre[0])
    fmt = /f/i.test(pre[0])
    j += pre[0].length
  }
  const quote = code[j]
  if (quote !== "'" && quote !== '"' && quote !== "`") return null
  const close = quote !== "`" && code.startsWith(quote.repeat(3), j) ? quote.repeat(3) : quote
  j += close.length
  let text = ""
  while (j < code.length && !code.startsWith(close, j)) {
    const c = code[j]
    const e = code[j + 1]
    if (c === "\\" && e !== undefined) {
      if (raw) text += c + e
      else text += e === "n" ? "\n" : e === "t" ? "\t" : "\"'`\\".includes(e) ? e : c + e
      j += 2
    } else if (
      ((fmt || quote === "`") && c === "{") ||
      (c === "$" && e === "{" && quote !== "'") ||
      (c === "#" && e === "{" && quote === '"')
    ) {
      const open = c === "{" ? j : j + 1
      const k = code.indexOf("}", open)
      text += "$X"
      j = k < 0 ? code.length : k + 1
    } else {
      text += c
      j++
    }
  }
  return { text, end: Math.min(j + close.length, code.length) }
}

// Index of the next top-level `,` or closer after an expression.
function skipExpr(code: string, i: number): number {
  let depth = 0
  while (i < code.length) {
    const c = code[i]
    const lit = strLit(code, i)
    if (lit) i = lit.end
    else if ("([{".includes(c)) {
      depth++
      i++
    } else if (")]}".includes(c)) {
      if (depth === 0) return i
      depth--
      i++
    } else if ((c === "," || c === ";") && depth === 0) return i
    else i++
  }
  return i
}

interface Item {
  k: "s" | "l" | "u" | "stop" // string, list, unknown, keyword argument or object (end of the command part)
  raw: string
  words: string[] // shell words
  partial: boolean // a literal joined to something we cannot see
}

function listItem(code: string, i: number): { item: Item; end: number } {
  const words: string[] = []
  i++
  for (let n = 0; n < 64; n++) {
    i = skipWs(code, i)
    if (i >= code.length || code[i] === "]") break
    const lit = strLit(code, i)
    let end = lit ? lit.end : i
    const next = skipExpr(code, end)
    if (lit) words.push(builtFrom(code, lit, next) ? q1(lit.text) + UNKNOWN : q1(lit.text))
    else words.push(UNKNOWN)
    end = next
    i = code[end] === "," ? end + 1 : end
  }
  return { item: { k: "l", raw: "", words, partial: false }, end: code[i] === "]" ? i + 1 : i }
}

function callItems(code: string, from: number): Item[] {
  const res: Item[] = []
  let i = from
  for (let n = 0; n < 16; n++) {
    i = skipWs(code, i)
    const c = code[i]
    if (c === undefined || c === ")" || c === ";") break
    let item: Item
    let end: number
    const qw = /^qw\s*\(([^)]*)\)/.exec(code.slice(i, i + 400))
    if (c === "[") {
      const l = listItem(code, i)
      item = l.item
      end = l.end
    } else if (qw) {
      item = { k: "l", raw: "", words: qw[1].split(/\s+/).filter(Boolean).map(q1), partial: false }
      end = i + qw[0].length
    } else {
      const lit = strLit(code, i)
      if (lit) {
        const next = skipExpr(code, lit.end)
        const partial = builtFrom(code, lit, next)
        item = { k: "s", raw: lit.text, words: [partial ? q1(lit.text) + UNKNOWN : q1(lit.text)], partial }
      } else {
        const stop = c === "{" || /^[A-Za-z_]\w*\s*=(?!=)/.test(code.slice(i, i + 80))
        item = { k: stop ? "stop" : "u", raw: "", words: [UNKNOWN], partial: false }
      }
      end = skipExpr(code, lit ? lit.end : i)
    }
    if (item.k === "stop") break
    res.push(item)
    i = code[end] === "," ? end + 1 : end
    if (code[end] !== ",") break
  }
  return res
}

// The command line a call such as os.system("...") or subprocess.run(["rm", "-rf", x]) runs, or null.
function callCommand(code: string, from: number): string | null {
  const it = callItems(code, from)
  const first = it[0]
  if (!first || first.k === "u") return null
  if (first.k === "l") return first.words.join(" ")
  const second = it[1]
  if (second && (second.k === "s" || second.k === "l")) {
    return it.flatMap((x) => (x.k === "u" ? [UNKNOWN] : x.words)).join(" ")
  }
  return first.raw + (first.partial ? "$X" : "")
}

// `system "ls"` with no parenthesis is a call in perl, ruby and php. In python or node the same words sit inside a string.
const bareCall = (m: RegExpMatchArray, interp: string) =>
  /[(]\s*(?:os\.P_\w+\s*,\s*)?$/.test(m[0]) || /^(?:perl|ruby|php)$/.test(interp) || m[0].startsWith("$")

// Shell command lines that inline interpreter code runs through system(), exec(), subprocess and the like.
function shellOuts(code: string, interp: string): string[] {
  const found: string[] = []
  for (const m of code.matchAll(CALL)) {
    if (!bareCall(m, interp)) continue
    const cmd = callCommand(code, m.index + m[0].length)
    if (cmd) found.push(cmd)
  }
  if (interp === "awk") {
    // print | "cmd"   and   "cmd" | getline
    for (const m of code.matchAll(/\|\s*(?=")|(?<=")\s*\|\s*getline/g)) {
      let at = m.index + m[0].length
      if (!m[0].startsWith("|")) {
        // `"cmd" | getline`: walk back from the closing quote to its opening quote
        at = m.index - 2
        while (at > 0 && !(code[at] === '"' && code[at - 1] !== "\\")) at--
      }
      const lit = strLit(code, at)
      if (lit?.text.trim()) found.push(lit.text)
    }
  }
  if (/^(ruby|perl|php)$/.test(interp)) {
    for (let i = code.indexOf("`"); i >= 0; i = code.indexOf("`", i)) {
      const lit = strLit(code, i) as Lit
      if (lit.text.trim()) found.push(lit.text)
      i = lit.end
    }
    for (const m of code.matchAll(/(?:%x|\bqx)\(([^)]*)\)/g)) found.push(m[1])
  }
  return found
}

// True when the code calls system()/exec()/subprocess/spawn with a program it does not spell out: a variable, an argv slot,
// a string joined to something, an interpolation. A literal program (`os.system('ls')`) is not unresolved: shellOuts reads it.
// getattr(os, "sys" + "tem"), __import__(name): the module or the function is picked at run time.
const DYN_ATTR =
  /\bgetattr\s*\(\s*(?:os|subprocess|__import__\([^)]*\))\s*,\s*(?!['"]\w+['"]\s*[,)])|\b__import__\s*\(\s*(?!['"][\w.]+['"]\s*[,)])/
const OBF_CODE = /\bchr\b|fromCharCode|b64decode|base64|unhexlify|fromhex|__import__/
export function unresolvedExec(code: string, interp: string): boolean {
  if (DYN_ATTR.test(code)) return true
  const childProc = /child_process|execa|\bBun\.\$|popen|open3|subprocess|shell_exec|passthru/i.test(code)
  for (const m of code.matchAll(CALL)) {
    if (!bareCall(m, interp)) continue
    // `re.exec(s)` is a regex call, not a command, unless the code also reaches a process API.
    if (code[m.index - 1] === "." && /^exec(?![\w$])/.test(m[0]) && !childProc) continue
    const it = callItems(code, m.index + m[0].length)
    const first = it[0]
    if (!first) continue
    if (first.k === "u" && /^subprocess\./.test(m[0]) && !/shell\s*=\s*True/.test(code) && !OBF_CODE.test(code)) {
      // `for c in (['git','status'], ...): subprocess.run(c)`: the argv comes from a literal list in the same code.
      const name = /^\s*([A-Za-z_]\w*)\s*[,)]/.exec(code.slice(m.index + m[0].length))?.[1]
      if (name && new RegExp(`\\b${name}\\b\\s*(?:=|in)\\s*[(\\[]`).test(code)) continue
    }
    if (first.k === "u" || first.partial) return true
    if (first.k === "l" ? first.words[0]?.includes(UNKNOWN) : first.raw.includes("$X")) return true
  }
  return false
}

// Scan the shell lines hidden in interpreter code, as if they were typed. Nesting is capped.
function scanInline(code: string, interp: string, out: Parsed, depth: number): void {
  if (out.nest >= MAX_NEST) return
  out.nest++
  try {
    for (const cmd of shellOuts(code, interp)) scan(cmd, out, depth + 1)
  } finally {
    out.nest--
  }
}

// Git's -C takes a path, and the shell expands an unquoted ~ or ~/ before git sees it.
// `marks` is parallel to `seg`: true when the word followed -C and began with an unquoted ~.
// `c` is the final command after wrapper unwrapping, a suffix of `seg` (only index 0 may be rebased).
function expandGitCTilde(c: string[], seg: string[], marks: boolean[]): void {
  if (c[0] !== "git") return
  const off = seg.length - c.length
  if (off < 0 || c.slice(1).some((w, i) => w !== seg[off + i + 1])) return
  for (let i = 1; i < c.length; i++) {
    const a = c[i]
    if (!a.startsWith("-") || a === "--") return
    if (a === "-c" || GIT_VALUE_OPTS.has(a)) {
      if (a === "-C" && i + 1 < c.length && marks[off + i + 1]) {
        c[i + 1] = (process.env.HOME ?? "") + c[i + 1].slice(1)
      }
      i++
    }
  }
}

function scan(line: string, out: Parsed, depth: number, inScript = false): void {
  if (depth > MAX_DEPTH) return
  const savedDirs = out.cwd
  const n = line.length
  let seg: string[] = []
  let segTilde: boolean[] = []
  let cur = ""
  let inWord = false
  let tilde = 0 // 1: word started with unquoted "~", 2: with unquoted "~/"
  let pending: Redirect = null
  const heredocs: string[] = []
  const readers = out.actionsOnly ? new Map<number, { prog: string; dirs: Dirs }>() : null
  // Only the final binding of the program's descriptor supplies its input.
  // A descriptor copy (`<&3`) takes the value bound at that point.
  type Input = { doc: number } | { text: string } | { file: string }
  const inputs = out.actionsOnly ? new Map<number, Input>() : null
  let inputFd = 0
  let copyFd = false
  let stdoutRedirected = false
  let docs: string[] = [] // heredoc bodies and here-strings of the current line
  let lineProg = out.programs.length
  let lineCmd = out.commands.length
  let decoded = false // a decoder ran earlier in the current pipeline
  let procDecoded = false // the current command reads a <(...) that decodes text
  const parens: Dirs[] = []
  let i = 0
  // What feeds the current command's stdin, for a shell or interpreter that reads its program from there.
  type Src = { cmd: string[] | null; doc: boolean; inputs?: Input[] } // the segment before a `|`
  let segIn: string | null = null // target of `< file`
  let segDoc = false // the current segment has a heredoc or here-string
  let segHere: string[] = [] // here-strings (`<<< text`) of the current segment
  let segProcs: Array<string | null> = [] // literal output of each <(...) in the current segment, null when unknown
  let pendingPipe: Src | null = null
  let lastSeg: Src = { cmd: null, doc: false }

  // Inside `[[ ... ]]` the operators || && ( ) belong to the test.
  const inTest = () => (seg[0] === "[[" || (inWord && cur === "[[" && seg.length === 0)) && !seg.includes("]]")
  const flush = () => {
    if (!inWord) return
    const raw = cur
    const tw = tilde
    cur = ""
    inWord = false
    tilde = 0
    const kind = pending
    pending = null
    const w = raw
    if (kind === "out") addRedirect(w)
    else if (kind === "dup") {
      if (!/^(\d+|-)$/.test(w)) addRedirect(w)
    } else if (kind === "heredoc") {
      inputs?.set(inputFd, { doc: heredocs.length })
      heredocs.push(w)
    } else if (kind === "here") {
      if (inputs) inputs.set(inputFd, { text: w })
      else segHere.push(w)
    } else if (kind === "in") {
      if (inputs) inputs.set(inputFd, (copyFd ? inputs.get(Number(w)) : null) ?? { file: w })
      else segIn = w
    } else if (kind === null) {
      const afterC = seg[seg.length - 1] === "-C"
      seg.push(w)
      segTilde.push((tw === 2 || (tw === 1 && w === "~")) && afterC)
    }
  }
  const addRedirect = (w: string) => {
    out.redirects.push(w)
    out.redirectDirs.push(out.cwd)
  }
  // `$x`, `${x}`, or `${x#pat}` / `${x%pat}` at line[i]: the value when the line assigned it earlier, else the text as written.
  const putVar = (quoted: boolean): number => {
    const slice = line.slice(i, i + 128)
    let matchedLen = 0
    let v: string | undefined
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(slice)
    if (m) {
      matchedLen = m[0].length
      v = out.vars.get(m[1] ?? m[2])
    } else {
      const tm = PARAM_TRIM.exec(slice)
      if (tm && out.vars.has(tm[1])) {
        matchedLen = tm[0].length
        v = trimParam(out.vars.get(tm[1])!, tm[2], tm[3])
      } else {
        cur += "$"
        inWord = true
        return i + 1
      }
    }
    if (v === undefined) {
      cur += slice.slice(0, matchedLen)
      inWord = true
    } else if (quoted || !/\s/.test(v)) {
      if (quoted || v !== "") {
        cur += v
        inWord = true
      }
    } else {
      // An unquoted value with spaces splits into words.
      v.split(/\s+/)
        .filter(Boolean)
        .forEach((part, k) => {
          if (k > 0) flush()
          cur += part
          inWord = true
        })
    }
    return i + matchedLen
  }
  // `a=b` as a whole command sets a variable, when its value is literal. `export a=b` too.
  const recordAssigns = (words: string[]) => {
    let k = 0
    while (k < words.length && RESERVED.has(words[k])) k++
    if (k >= words.length) return
    // `for x in a b c`: x holds one of the words. Resolve static path/lookup items too so normal rules run on each value.
    if (words[k] === "for" && words[k + 2] === "in") {
      const vals = words.slice(k + 3)
      const vname = words[k + 1]
      out.resolved.delete(vname)
      const resolvedLoop: string[] = []
      let allResolved = vals.length > 0
      for (const v of vals) {
        if (!/[$`]/.test(v)) resolvedLoop.push(v)
        else {
          const sb = staticBin(v)
          if (sb) resolvedLoop.push(sb.bin)
          else {
            allResolved = false
            break
          }
        }
      }
      if (allResolved) {
        out.loops.set(vname, resolvedLoop)
        out.tame.delete(vname)
      } else {
        out.loops.delete(vname)
        out.tame.delete(vname)
      }
      return
    }
    if (DECLARE.has(words[k])) while (++k < words.length && words[k].startsWith("-"));
    else if (!words.slice(k).every((w) => ASSIGN_SIMPLE.test(w))) return
    for (; k < words.length; k++) {
      const m = ASSIGN_SIMPLE.exec(words[k])
      if (!m) continue
      const [, name, plus, val] = m
      const tm = !plus ? PARAM_TRIM_WHOLE.exec(val) : null
      if (tm && out.loops.has(tm[1])) {
        out.vars.delete(name)
        out.resolved.delete(name)
        out.loops.set(
          name,
          out.loops.get(tm[1])!.map((v) => trimParam(v, tm[2], tm[3])),
        )
        out.tame.delete(name)
        continue
      }
      out.loops.delete(name)
      if (tm && out.vars.has(tm[1])) {
        const resolved = trimParam(out.vars.get(tm[1])!, tm[2], tm[3])
        out.vars.set(name, resolved)
        const sb = staticBin(resolved)
        if (sb && !isGuardedBin(sb.bin)) {
          out.tame.add(name)
          out.resolved.delete(name)
        } else if (sb) {
          out.resolved.set(name, sb.bin)
          out.tame.delete(name)
        } else {
          out.tame.delete(name)
          out.resolved.delete(name)
        }
        continue
      }
      if (/[$`]/.test(val)) out.vars.delete(name)
      else out.vars.set(name, (plus ? (out.vars.get(name) ?? "") : "") + val)
      const sb = staticBin(val)
      if (sb) {
        if (isGuardedBin(sb.bin) && !(sb.viaMiseWhich && INTERP_CODE.test(sb.bin))) {
          out.resolved.set(name, sb.bin)
          out.tame.delete(name)
        } else {
          out.tame.add(name)
          out.resolved.delete(name)
        }
      } else {
        out.tame.delete(name)
        out.resolved.delete(name)
      }
    }
  }
  const opaque = (why: string) => out.opaque.push(why)
  // Text fed to a shell or interpreter runs as code. Scan it the way a heredoc body is scanned.
  const feed = (text: string, interp: string | null) => {
    if (interp === null) scan(text, out, depth + 1, true)
    else {
      out.inline.push({ code: text, dirs: out.cwd, interp })
      out.codes.push({ interp, code: text, dirs: out.cwd, oneLiner: false })
      scanInline(text, interp, out, depth)
    }
  }
  // A shell, interpreter, or assistant CLI whose program/prompt comes from a pipe, a `<` file or a <(...): scan it when literal, else opaque.
  const stdinCheck = (c: string[], src: Src | null) => {
    const prog = c[0]
    if (AGENT_CLIS.has(prog)) {
      if (segIn !== null && segIn !== "/dev/null") {
        if (STDIN_FILE.test(segIn)) {
          if (!segProcs.length || segProcs.some((t) => t === null))
            opaque(`${prog} reads its prompt from a stream the parser cannot see`)
        } else {
          opaque(`${prog} reads its prompt from ${segIn}, which the guard cannot read`)
        }
        return
      }
      if (src && !src.doc) {
        const t = src.cmd ? producerText(src.cmd) : null
        if (t === null) opaque(`${prog} reads its prompt from ${src.cmd?.[0] ?? "a pipe"}, which the guard cannot read`)
      }
      return
    }
    const shellLike = SHELLS.has(prog) || prog === "source" || prog === "."
    if (!shellLike && !INTERP_CODE.test(prog)) return
    const interp = shellLike ? null : prog
    const script = scriptArg(c)
    const procArg = script !== null && STDIN_FILE.test(script)
    const stdin = prog !== "source" && prog !== "." && readsProgramFromStdin(c, out.actionsOnly)
    const procIn = segIn !== null && STDIN_FILE.test(segIn)
    if (procArg || (stdin && procIn)) {
      if (!segProcs.length) opaque(`${prog} reads its program from a stream the parser cannot see`)
      for (const t of segProcs)
        t === null ? opaque(`${prog} runs the output of a process substitution`) : feed(t, interp)
      return
    }
    if (!stdin) return
    if (segIn !== null) {
      if (segIn !== "/dev/null") opaque(`${prog} runs a program read from ${segIn}`)
      return
    }
    if (!src || src.doc) return
    const t = src.cmd ? producerText(src.cmd) : null
    if (t === null) opaque(`${prog} runs the output of ${src.cmd?.[0] ?? "a pipe"}, which the guard cannot read`)
    else feed(t, interp)
  }
  const endSeg = () => {
    flush()
    pending = null
    const pipeSrc = pendingPipe
    pendingPipe = null
    const bound = inputs?.get(0)
    const stdin = bound ? [bound] : pipeSrc?.inputs
    if (inputs) {
      segDoc = !!stdin?.some((s) => !("file" in s))
      if (bound && "file" in bound) segIn = bound.file
    }
    let last: string[] | null = null
    if (seg.length) {
      recordAssigns(seg)
      const c = emit(seg, out, depth, inScript)
      last = c
      if (c) {
        expandGitCTilde(c, seg, segTilde)
        if ((decoded || procDecoded) && (SHELLS.has(c[0]) || c[0] === "source" || c[0] === ".")) out.decodedShell = true
        if (isDecoder(c)) decoded = true
        stdinCheck(c, inputs?.has(0) ? null : pipeSrc)
        // A here-string is the program text only for a shell or interpreter in the same command.
        if (segHere.length) {
          if (SHELLS.has(c[0]) && shellReadsStdin(c)) for (const d of segHere) feed(d, null)
          else if (INTERP_CODE.test(c[0]) && interpReadsStdin(c, out.actionsOnly))
            for (const d of segHere) feed(d, c[0])
        }
      }
    }
    segHere = []
    lastSeg = { cmd: last, doc: segDoc }
    // A shell on the same line is not evidence it ran this body. Keep the
    // reader with its own input, including a pipeline such as `cat <<A | sh`.
    if (readers && inputs && last) {
      const sources = (fd: number): Input[] => {
        if (fd === 0) {
          if (stdin) return stdin
          if (last[0] !== "cat" && last[0] !== "tee") return []
          const text = pipeSrc?.cmd ? producerText(pipeSrc.cmd) : null
          return text === null ? [] : [{ text }]
        }
        const value = inputs.get(fd)
        return value ? [value] : []
      }
      const fd = /^\/dev\/fd\/(\d+)$/.exec(scriptArg(last) ?? "")
      if (fd || readsProgramFromStdin(last, true)) {
        for (const source of sources(fd ? Number(fd[1]) : 0)) {
          if ("doc" in source) readers.set(source.doc, { prog: last[0], dirs: out.cwd })
          if ("text" in source) feed(source.text, SHELLS.has(last[0]) ? null : last[0])
        }
      } else if (last[0] === "cat") {
        lastSeg.inputs = [...new Set(catInputs(last))].flatMap(sources)
      } else if (last[0] === "tee") {
        lastSeg.inputs = sources(0)
      }
    }
    if (out.actionsOnly && stdoutRedirected) lastSeg = { cmd: null, doc: true }
    stdoutRedirected = false
    inputs?.clear()
    segIn = null
    segDoc = false
    segProcs = []
    procDecoded = false
    seg = []
    segTilde = []
  }
  // Text a shell reads from stdin runs as commands. Only when a shell program is on the line.
  // An interpreter with no script argument reads its program from stdin: the body is its inline code.
  const flushDocs = () => {
    if (readers) {
      const dirs = out.cwd
      for (const [i, reader] of readers) {
        if (docs[i] === undefined) continue
        out.cwd = reader.dirs
        feed(docs[i], SHELLS.has(reader.prog) ? null : reader.prog)
      }
      out.cwd = dirs
      readers.clear()
    } else if (docs.length) {
      const interp = out.commands.slice(lineCmd).find((c) => INTERP_CODE.test(c[0]) && interpReadsStdin(c))
      // A body read by an interpreter is its code (below), not shell text, even when a shell runs later on the same line.
      if (!interp && out.programs.slice(lineProg).some((p) => SHELLS.has(p)))
        for (const d of docs) scan(d, out, depth + 1, true)
      if (interp)
        for (const d of docs) {
          out.inline.push({ code: d, dirs: out.cwd, interp: interp[0] })
          scanInline(d, interp[0], out, depth)
        }
    }
    docs = []
    lineProg = out.programs.length
    lineCmd = out.commands.length
  }
  const dropFd = (defaultFd = 0) => {
    if (inWord && /^\d+$/.test(cur)) {
      const fd = Number(cur)
      cur = ""
      inWord = false
      return fd
    }
    flush()
    return defaultFd
  }

  while (i < n) {
    const c = line[i]
    if (tilde === 1) {
      if (c === "/") tilde = 2
      else if (!/[\s;|&()<>]/.test(c)) tilde = 0
    }
    if (!inWord && pending === null && !inTest() && seg.every((w) => RESERVED.has(w)) && /[A-Za-z_]/.test(c)) {
      const fn = matchFuncDef(line, i)
      if (fn) {
        seg = []
        segTilde = []
        out.funcs.set(fn.name, fn.body)
        scan(fn.body, out, depth + 1, inScript)
        i = fn.next
        continue
      }
    }
    if (c === "\\") {
      if (line[i + 1] === "\n") i += 2
      else if (i + 1 < n) {
        cur += line[i + 1]
        inWord = true
        i += 2
      } else i++
    } else if (c === "'") {
      const j = line.indexOf("'", i + 1)
      const end = j < 0 ? n : j
      cur += line.slice(i + 1, end)
      inWord = true
      i = end + 1
    } else if (c === '"') {
      inWord = true
      i++
      while (i < n && line[i] !== '"') {
        const d = line[i]
        if (d === "\\" && i + 1 < n) {
          const e = line[i + 1]
          if (e === "\n") {
            /* continuation */
          } else if ('"\\$`'.includes(e)) cur += e
          else cur += d + e
          i += 2
        } else if (d === "`" || (d === "$" && line[i + 1] === "(")) {
          const s = substitution(line, i, out, depth)
          cur += s.folded ?? line.slice(i, s.next)
          i = s.next
        } else if (d === "$" && /[A-Za-z_{]/.test(line[i + 1] ?? "")) {
          i = putVar(true)
        } else {
          cur += d
          i++
        }
      }
      i++
    } else if (c === "$" && line[i + 1] === "'") {
      // ANSI-C quoting: $'\x72\x6d' is the word rm.
      inWord = true
      i += 2
      const start = i
      while (i < n && line[i] !== "'") i += line[i] === "\\" ? 2 : 1
      cur += ansiC(line.slice(start, Math.min(i, n)))
      i++
    } else if (c === "$" && line[i + 1] === '"') {
      i++ // locale quoting $"..." is a plain double-quoted string
    } else if (c === "$" && line[i + 1] === "{") {
      const slice = line.slice(i, i + 130)
      const tm = PARAM_TRIM.exec(slice)
      if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(slice) || (tm && out.vars.has(tm[1]))) i = putVar(false)
      else {
        // ${(f)"$(cmd)"}, ${x:-$(cmd)}: find the real closing brace, and scan the substitutions inside as commands.
        const end = braceEnd(line, i)
        for (let j = i; j < end; j++) {
          if ((line[j] === "$" && line[j + 1] === "(" && line[j + 2] !== "(") || line[j] === "`")
            j = substitution(line, j, out, depth).next - 1
        }
        cur += line.slice(i, end)
        inWord = true
        i = end
      }
    } else if (c === "(" && inWord && /^[A-Za-z_]\w*\+?=$/.test(cur)) {
      // Array assignment `name=(a b $(c))`: words, not a subshell. Record literal arrays so `"${name[@]}"` expands.
      const end = balanced(line, i)
      const isPlus = cur.endsWith("+=")
      const arrName = cur.slice(0, isPlus ? -2 : -1)
      const before = out.commands.length
      scan("echo " + line.slice(i + 1, end), out, depth + 1)
      if (out.commands.length === before + 1 && out.commands[before][0] === "echo") {
        const elems = out.commands[before].slice(1)
        if (elems.length && elems.every((w) => !/[$`]/.test(w))) {
          out.arrays.set(arrName, isPlus ? [...(out.arrays.get(arrName) ?? []), ...elems] : elems)
        } else {
          out.arrays.delete(arrName)
        }
      } else {
        out.arrays.delete(arrName)
      }
      cur += "()"
      i = Math.min(end + 1, n)
    } else if (c === "`" || (c === "$" && line[i + 1] === "(")) {
      const s = substitution(line, i, out, depth)
      cur += s.folded ?? line.slice(i, s.next)
      inWord = true
      i = s.next
    } else if (c === "$" && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      i = putVar(false)
    } else if (c === "#" && !inWord) {
      while (i < n && line[i] !== "\n") i++
    } else if (c === " " || c === "\t" || c === "\r") {
      flush()
      i++
    } else if (c === "\n") {
      endSeg()
      decoded = false
      i++
      while (heredocs.length) {
        const d = heredocs.shift() as string
        const body: string[] = []
        while (i < n) {
          let e = line.indexOf("\n", i)
          if (e < 0) e = n
          const l = line.slice(i, e)
          i = e + 1
          if (l === d || l.replace(/^\t+/, "") === d) break
          body.push(l)
        }
        docs.push(body.join("\n"))
      }
      flushDocs()
    } else if (c === "|" && inTest() && line[i + 1] === "|") {
      i += 2 // `[[ a || b ]]`: one test command
    } else if (c === "&" && inTest() && line[i + 1] === "&") {
      i += 2
    } else if ((c === "(" || c === ")") && inTest()) {
      cur += c
      inWord = true
      i++
    } else if (c === "|") {
      endSeg()
      if (line[i + 1] === "|") {
        decoded = false
        i += 2
      } else {
        pendingPipe = lastSeg
        i += line[i + 1] === "&" ? 2 : 1
      }
    } else if (c === "(" || c === ")") {
      endSeg()
      decoded = false
      if (c === "(") parens.push(out.cwd)
      else if (parens.length) out.cwd = parens.pop() as Dirs
      i++
    } else if (c === ";") {
      endSeg()
      decoded = false
      i++
    } else if (c === "&") {
      if (line[i + 1] === ">") {
        flush()
        stdoutRedirected = true
        i += line[i + 2] === ">" ? 3 : 2
        pending = "out"
      } else {
        endSeg()
        decoded = false
        i++
      }
    } else if (c === ">") {
      if (dropFd(1) === 1) stdoutRedirected = true
      i++
      if (line[i] === ">" || line[i] === "|") i++
      if (line[i] === "&") {
        i++
        pending = "dup"
      } else pending = "out"
    } else if (c === "<" && line[i + 1] === "(") {
      // Process substitution: the word is a file name, the inner text runs as commands.
      const end = balanced(line, i + 1)
      const before = out.commands.length
      scan(line.slice(i + 2, end), out, depth + 1)
      const inner = out.commands.slice(before)
      if (inner.some(isDecoder)) procDecoded = true
      segProcs.push(inner.length === 1 ? producerText(inner[0]) : null)
      cur += "/dev/fd/63"
      inWord = true
      i = Math.min(end + 1, n)
    } else if (c === "<") {
      inputFd = dropFd()
      copyFd = false
      if (line.startsWith("<<<", i)) {
        i += 3
        pending = "here"
        segDoc = true
      } else if (line.startsWith("<<", i)) {
        i += 2
        if (line[i] === "-") i++
        pending = "heredoc"
        segDoc = true
      } else {
        i++
        if (line[i] === "&") {
          copyFd = true
          i++
        }
        pending = "in"
      }
    } else {
      if (!inWord) tilde = c === "~" ? 1 : 0
      cur += c
      inWord = true
      i++
    }
  }
  endSeg()
  flushDocs()
  if (depth > 0) out.cwd = savedDirs
}

// The index after the `}` that closes the `${` at line[i], skipping quotes and substitutions.
function braceEnd(line: string, i: number): number {
  let d = 0
  for (let j = i; j < line.length; j++) {
    const c = line[j]
    if (c === "\\") j++
    else if (c === "'") {
      j = line.indexOf("'", j + 1)
      if (j < 0) return line.length
    } else if (c === '"') {
      for (j++; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\") j++
        else if (line[j] === "$" && line[j + 1] === "(") j = balanced(line, j + 1)
      }
    } else if (c === "$" && line[j + 1] === "(") j = balanced(line, j + 1)
    else if (c === "{") d++
    else if (c === "}" && --d === 0) return j + 1
  }
  return line.length
}

// Index after the `}` that closes a function body starting at `{` (line[openBrace]).
function funcBodyEnd(line: string, openBrace: number): number {
  let d = 0
  for (let j = openBrace; j < line.length; j++) {
    const c = line[j]
    if (c === "\\") j++
    else if (c === "'") {
      j = line.indexOf("'", j + 1)
      if (j < 0) return line.length
    } else if (c === '"') {
      for (j++; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\") j++
        else if (line[j] === "`") j = closeTick(line, j + 1)
        else if (line[j] === "$" && line[j + 1] === "(") j = balanced(line, j + 1)
      }
    } else if (c === "`") {
      j = closeTick(line, j + 1)
    } else if (c === "$" && line[j + 1] === "(") {
      j = balanced(line, j + 1)
    } else if (c === "#" && (j === openBrace || /[\s;(]/.test(line[j - 1]))) {
      const nl = line.indexOf("\n", j + 1)
      if (nl < 0) return line.length
      j = nl
    } else if (c === "{") {
      d++
    } else if (c === "}" && --d === 0) {
      return j + 1
    }
  }
  return line.length
}

const FUNC_KW_RE = /^function[ \t]+([A-Za-z_][A-Za-z0-9_.-]*)(?:[ \t]*\(\s*\))?[ \t\r\n]*\{/
const FUNC_POSIX_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*\(\s*\)[ \t\r\n]*\{/

function matchFuncDef(line: string, i: number): { name: string; body: string; next: number } | null {
  const slice = line.slice(i)
  const m = FUNC_KW_RE.exec(slice) ?? FUNC_POSIX_RE.exec(slice)
  if (!m) return null
  const openBrace = i + m[0].length - 1
  const end = funcBodyEnd(line, openBrace)
  const closed = end <= line.length && line[end - 1] === "}"
  const body = line.slice(openBrace + 1, closed ? end - 1 : end)
  return { name: m[1], body, next: end }
}

// Substitute positional parameters ($@, $*, $1..$9, ${1}..) in a shell function body with the call's arguments.
function substituteFuncArgs(body: string, args: string[]): string {
  const escDouble = (s: string) => s.replace(/(["\\$`])/g, "\\$1")
  const allQuoted = () => args.map(q1).join(" ")
  const argAt = (n: number) => args[n - 1]
  let out = ""
  const len = body.length
  let i = 0
  while (i < len) {
    const c = body[i]
    if (c === "\\") {
      out += body.slice(i, i + 2)
      i += 2
    } else if (c === "'") {
      const end = body.indexOf("'", i + 1)
      if (end < 0) {
        out += body.slice(i)
        break
      }
      out += body.slice(i, end + 1)
      i = end + 1
    } else if (c === '"') {
      if (body.startsWith('"$@"', i)) {
        out += allQuoted()
        i += 4
        continue
      }
      if (body.startsWith('"${@}"', i)) {
        out += allQuoted()
        i += 6
        continue
      }
      if (body.startsWith('"$*"', i)) {
        out += args.length ? q1(args.join(" ")) : '""'
        i += 4
        continue
      }
      if (body.startsWith('"${*}"', i)) {
        out += args.length ? q1(args.join(" ")) : '""'
        i += 6
        continue
      }
      out += '"'
      i++
      while (i < len && body[i] !== '"') {
        const d = body[i]
        if (d === "\\") {
          out += body.slice(i, i + 2)
          i += 2
        } else if (d === "$") {
          const rest = body.slice(i)
          const bm = /^\$\{([@*]|[1-9]\d*)\}/.exec(rest)
          if (bm) {
            const k = bm[1]
            const v = k === "@" || k === "*" ? args.join(" ") : (argAt(Number(k)) ?? "")
            out += escDouble(v)
            i += bm[0].length
            continue
          }
          const sm = /^\$([@*]|[1-9])/.exec(rest)
          if (sm) {
            const k = sm[1]
            const v = k === "@" || k === "*" ? args.join(" ") : (argAt(Number(k)) ?? "")
            out += escDouble(v)
            i += sm[0].length
            continue
          }
          out += d
          i++
        } else {
          out += d
          i++
        }
      }
      if (i < len) {
        out += '"'
        i++
      }
    } else if (c === "$") {
      const rest = body.slice(i)
      const bm = /^\$\{([@*]|[1-9]\d*)\}/.exec(rest)
      if (bm) {
        const k = bm[1]
        out += k === "@" || k === "*" ? allQuoted() : argAt(Number(k)) !== undefined ? q1(argAt(Number(k))!) : ""
        i += bm[0].length
        continue
      }
      const sm = /^\$([@*]|[1-9])/.exec(rest)
      if (sm) {
        const k = sm[1]
        out += k === "@" || k === "*" ? allQuoted() : argAt(Number(k)) !== undefined ? q1(argAt(Number(k))!) : ""
        i += sm[0].length
        continue
      }
      out += c
      i++
    } else {
      out += c
      i++
    }
  }
  return out
}

function recordAliases(a: string[], out: Parsed): void {
  if (a[0] === "unalias") {
    for (const w of a.slice(1)) {
      if (w === "-a") out.aliases.clear()
      else if (w !== "--" && !w.startsWith("-")) out.aliases.delete(w)
    }
    return
  }
  let dd = false
  for (const w of a.slice(1)) {
    if (!dd && w === "--") {
      dd = true
      continue
    }
    if (!dd && w.startsWith("-")) continue
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*)=([\s\S]*)$/.exec(w)
    if (m) out.aliases.set(m[1], m[2])
  }
}

// Option skipping shared by the wrappers. Returns the index of the first non-option word.
function skipOpts(rest: string[], withArg: ReadonlySet<string>, assigns = false): number {
  let k = 0
  while (k < rest.length) {
    const w = rest[k]
    if (w === "--") return k + 1
    if (withArg.has(w)) k += 2
    else if (w.startsWith("-") && w.length > 1) k++
    else if (assigns && ASSIGN.test(w)) k++
    else break
  }
  return k
}

const set = (...s: string[]) => new Set(s)
const SUDO_ARGS = set("-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U")
const XARGS_ARGS = set(
  "-I",
  "-n",
  "-P",
  "-L",
  "-d",
  "-E",
  "-s",
  "-a",
  "--max-args",
  "--max-procs",
  "--max-lines",
  "--delimiter",
  "--arg-file",
  "--eof",
)
const ENV_ARGS = set("-u", "-C", "--unset", "--chdir")
const GIT_VALUE_OPTS = set(
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
)
const GIT_CMD_KEY =
  /^(?:core\.(?:sshCommand|pager|editor|fsmonitor|askPass)|sequence\.editor|diff\.external|gpg\.program)=([\s\S]*)$/i

function unwrap(a: string[], out: Parsed, depth: number): string[] | null | typeof DONE {
  const p = a[0]
  const rest = a.slice(1)
  const inner = (k: number) => (k < rest.length ? rest.slice(k) : null)

  // Inline interpreter code (-c, -e) may shell out: scan the command lines it runs.
  if (INTERP_CODE.test(p) && rest.some((w) => INLINE_FLAG.test(w))) {
    out.codes.push({ interp: p, code: rest.join("\n"), dirs: out.cwd, oneLiner: true })
    scanInline(rest.join("\n"), p, out, depth)
  }
  if (AWK.test(p)) {
    const prog = awkProgram(rest)
    if (prog !== null) {
      out.codes.push({ interp: "awk", code: prog, dirs: out.cwd, oneLiner: true })
      scanInline(prog, "awk", out, depth)
    }
  }
  // The text a shell or eval is about to run starts with a command substitution we cannot read.
  const runsText = (text: string) => {
    const lead = substLead(text)
    if (lead !== null && !SAFE_SUBST.test(lead))
      out.opaque.push(`${p} runs the output of $(${lead.trim().slice(0, 40)}), which the guard cannot read`)
  }

  if (SHELLS.has(p)) {
    if (out.actionsOnly) {
      const source = actionShellSource(rest)
      if (source === "none") return DONE
      // Normalize stdin readers to the bare shell. Its positional arguments
      // are data, not a script name or commands for the wrapper fallback.
      if (source === "stdin") a.length = 1
      if (typeof source !== "number" || rest[source] === undefined) return null
      runsText(rest[source])
      scan(rest[source], out, depth + 1, true)
      return DONE
    }
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k]
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) {
        if (rest[k + 1] === undefined) return null
        if (hasSubst(rest[k + 1]) && DECODE_RE.test(rest[k + 1])) out.decodedShell = true
        runsText(rest[k + 1])
        scan(rest[k + 1], out, depth + 1, true)
        return DONE
      }
      if (w === "-o" || w === "+o") k++
      else if (!w.startsWith("-") && !w.startsWith("+")) return null
    }
    return null
  }
  switch (p) {
    case "eval":
      if (!rest.length) return null
      if (hasSubst(rest.join(" ")) && DECODE_RE.test(rest.join(" "))) out.decodedShell = true
      runsText(rest.join(" "))
      scan(rest.join(" "), out, depth + 1, true)
      return DONE
    case "git": {
      // `git -c alias.x='!cmd' x` runs cmd as a shell line.
      // Config keys whose value git runs as a command line (core.pager, core.sshCommand ...) are scanned too.
      // `git -c alias.x='reset --hard' x` is `git reset --hard`: expand the alias, so the git rules see the real command.
      const aliases = new Map<string, string>()
      const kept: string[] = []
      let k = 0
      for (; k < rest.length && rest[k].startsWith("-"); k++) {
        if (rest[k] === "-c" && rest[k + 1] !== undefined) {
          const v = rest[k + 1]
          const al = /^alias\.([^=]+)=([\s\S]*)$/i.exec(v)
          if (al && !al[2].startsWith("!")) aliases.set(al[1].toLowerCase(), al[2])
          else {
            const m = /^alias\.[^=]+=!([\s\S]*)$/i.exec(v) ?? GIT_CMD_KEY.exec(v)
            if (m) scan(m[1], out, depth + 1)
            kept.push("-c", v)
          }
          k++
        } else {
          kept.push(rest[k])
          if (GIT_VALUE_OPTS.has(rest[k]) && rest[k + 1] !== undefined) kept.push(rest[++k])
        }
      }
      const al = rest[k] === undefined ? undefined : aliases.get(rest[k].toLowerCase())
      return al === undefined ? null : ["git", ...kept, ...splitWords(al), ...rest.slice(k + 1)]
    }
    case "find": {
      // Unwrap every -exec / -execdir / -ok / -okdir template so all shell rules evaluate the inner command.
      let si = 0
      while (si < rest.length && (["-H", "-L", "-P"].includes(rest[si]) || rest[si].startsWith("-O"))) si++
      const starts: string[] = []
      for (; si < rest.length && !rest[si].startsWith("-") && !["(", ")", "!"].includes(rest[si]); si++)
        starts.push(rest[si])
      const roots = starts.length ? starts : ["."]
      for (let k = 0; k < rest.length; k++) {
        if (!["-exec", "-execdir", "-ok", "-okdir"].includes(rest[k])) continue
        const innerWords: string[] = []
        let j = k + 1
        for (; j < rest.length && rest[j] !== ";" && rest[j] !== "+"; j++) {
          const w = rest[j]
          if (w === "{}") innerWords.push(...roots)
          else if (w.includes("{}")) innerWords.push(w.replace(/\{\}/g, roots[0]))
          else innerWords.push(w)
        }
        if (innerWords.length) emit(innerWords, out, depth + 1)
        k = j
      }
      return null
    }
    case "busybox":
    case "builtin":
    case "setsid":
      return inner(skipOpts(rest, set()))
    case "env": {
      const si = rest.findIndex((w) => w === "-S" || w === "--split-string")
      if (si >= 0 && rest[si + 1] !== undefined) {
        scan(rest[si + 1], out, depth + 1)
        return DONE
      }
      return inner(skipOpts(rest, ENV_ARGS, true))
    }
    case "sudo":
      return inner(skipOpts(rest, SUDO_ARGS, true))
    case "xargs":
      return inner(skipOpts(rest, XARGS_ARGS))
    case "nohup":
    case "command":
      // `command -v x` looks a name up. It runs nothing.
      if (rest.slice(0, skipOpts(rest, set())).some((w) => /^-[a-zA-Z]*[vV][a-zA-Z]*$/.test(w))) return null
      return inner(skipOpts(rest, set()))
    case "time":
      return inner(skipOpts(rest, p === "time" ? set("-f", "-o") : set()))
    case "exec":
      return inner(skipOpts(rest, set("-a")))
    case "nice":
      return inner(skipOpts(rest, set("-n")))
    case "timeout":
      return inner(skipOpts(rest, set("-s", "-k", "--signal", "--kill-after")) + 1)
  }
  // Message arguments stay data, including `env logger -- gh pr create`.
  if (out.actionsOnly && (p === "logger" || p === "print")) return null
  // Any other prefix program (ionice, flock, taskset, strace, script -c, watch ...): a later word we know is the inner command.
  if (!isKnown(p) && !DATA_ARGS.has(p) && !/\.(?:sh|py|js|ts|mjs|rb|pl)$/.test(p)) {
    const g = genericInner(a)
    for (const w of g.scan) scan(w, out, depth + 1)
    return g.inner
  }
  return null
}

// awk's program text: the first word that is not an option, or the -e text. null when the program comes from a file.
function awkProgram(rest: string[]): string | null {
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k]
    if (w === "--") return rest[k + 1] ?? null
    if (w === "-f" || w === "--file" || w.startsWith("--file=")) return null
    if (w === "-e" || w === "--source") return rest[k + 1] ?? null
    if (w === "-F" || w === "-v" || w === "-W") k++
    else if (!w.startsWith("-")) return w
  }
  return null
}

// A `cd` (or pushd) changes the directory for the commands after it. popd and `cd -` make it unknown.
function applyCd(a: string[], out: Parsed): void {
  if (a[0] === "popd") out.cwd = [...out.cwd, null]
  else {
    const pos = a.slice(1).filter((w) => w !== "--" && !/^-[LPe@]+$/.test(w))
    out.cwd = [...out.cwd, pos[0] === "-" ? null : (pos[0] ?? "~")]
  }
}

// Returns the final command it recorded itself, or null when wrappers handed the work to a nested scan.
function emit(raw: string[], out: Parsed, depth: number, inScript = false): string[] | null {
  if (depth > MAX_DEPTH) return null
  let a = raw.slice()
  for (;;) {
    while (a.length && (RESERVED.has(a[0]) || ASSIGN.test(a[0]))) a.shift()
    if (!a.length) return null
    // `R=(uv run ...); "${R[@]}" ...`: expand literal array assignments so normal rules inspect the real command.
    const av = /^\$\{([A-Za-z_]\w*)\[[@*]\]\}$/.exec(a[0])?.[1]
    const arr = av === undefined ? undefined : out.arrays.get(av)
    if (arr) {
      a = [...arr, ...a.slice(1)]
      continue
    }
    // `for c in claude git; do $c --version; done`: run the rules on each value the loop gives the variable.
    const lv = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(a[0])?.[1]
    const vals = lv === undefined ? undefined : out.loops.get(lv)
    if (vals) {
      let last: string[] | null = null
      for (const v of vals) last = emit([...v.split(/\s+/).filter(Boolean), ...a.slice(1)], out, depth, inScript)
      return last
    }
    // Variable statically resolved to a guarded binary (`c=$(which rm)`, `PY=$HOME/.../python`): run normal rules on it.
    if (lv !== undefined && out.resolved.has(lv)) {
      a[0] = out.resolved.get(lv)!
      continue
    }
    // Direct lookup/path command word (`$(which rm)`, `$(mise which bun)`, `$(mise where X)/tofu`): resolve statically when possible.
    let staticTame = false
    if (/[$`]/.test(baseName(a[0]))) {
      const sb = staticBin(a[0])
      if (sb) {
        if (isGuardedBin(sb.bin) && !(sb.viaMiseWhich && INTERP_CODE.test(sb.bin))) {
          a[0] = sb.bin
          continue
        }
        // `$(mise which bun)` stays tame unless it invokes a protected harness target directly.
        if (!sb.viaMiseWhich || !GUARDED_PATH_RE.test(a.slice(1).join(" "))) {
          staticTame = true
        } else {
          a[0] = sb.bin
          continue
        }
      }
    }
    // Inside shell script text (`bash -c`, `eval`, shell stdin/heredoc), every unresolvable dynamic command word
    // is opaque except positional forwarding (`"$@"` / `"$*"`) and safe shell-setup substitutions (`eval "$(ssh-agent -s)"`).
    // Outside script text, unresolvable dynamic command words (`${u:-rm}`, `env $c`, `/bin/$c`) are opaque only when
    // they name a guarded binary or carry arguments that look like a guarded operation.
    // Inside interpreter code the scanner writes an unknown value as $X: unresolvedExec reads that code, not this check.
    const base = baseName(a[0])
    const trimmedCmd = a[0].trim()
    const safeSubstWord =
      (trimmedCmd.startsWith("$(") &&
        trimmedCmd[2] !== "(" &&
        balanced(trimmedCmd, 1) === trimmedCmd.length - 1 &&
        SAFE_SUBST.test(trimmedCmd.slice(2, -1))) ||
      (trimmedCmd.startsWith("`") &&
        closeTick(trimmedCmd, 1) === trimmedCmd.length - 1 &&
        SAFE_SUBST.test(trimmedCmd.slice(1, -1)))
    if (
      out.nest === 0 &&
      /[$`]/.test(base) &&
      !staticTame &&
      !safeSubstWord &&
      !(lv !== undefined && out.tame.has(lv)) &&
      (inScript ? !POSITIONAL_FORWARD.test(a[0]) : dynamicLooksGuarded(a[0], a.slice(1)))
    ) {
      out.opaque.push(`the command word ${a[0]} comes from a variable`)
    }
    // Same-line alias expansion (`alias g=gh; g api ...`, `alias g='gh api'; g ...`), non-recursive per alias name.
    // Expansion only adds commands; fall through so the original call stays visible and a wrapper can never mask a deny.
    if (!a[0].includes("/") && out.aliases.has(a[0])) {
      const name = a[0]
      const val = out.aliases.get(name)!
      out.aliases.delete(name)
      try {
        const expanded = val + (a.length > 1 ? " " + a.slice(1).map(q1).join(" ") : "")
        scan(expanded, out, depth + 1, inScript)
      } finally {
        out.aliases.set(name, val)
      }
    }
    // Same-line shell function call (`g() { gh "$@"; }; g api ...`), non-recursive per function name.
    // Expansion only adds commands; fall through so the original call stays visible and a wrapper can never mask a deny.
    if (!a[0].includes("/") && out.funcs.has(a[0])) {
      const name = a[0]
      const body = out.funcs.get(name)!
      out.funcs.delete(name)
      try {
        scan(substituteFuncArgs(body, a.slice(1)), out, depth + 1, inScript)
      } finally {
        out.funcs.set(name, body)
      }
    }
    a[0] = base
    out.programs.push(a[0])
    const next = unwrap(a, out, depth)
    if (next === DONE) return null
    if (next === null) {
      out.commands.push(a)
      out.inlineCmds.push(out.nest > 0)
      out.dirs.push(out.cwd)
      if (a[0] === "cd" || a[0] === "pushd" || a[0] === "popd") applyCd(a, out)
      else if (a[0] === "alias" || a[0] === "unalias") recordAliases(a, out)
      return a
    }
    a = next
  }
}

const PARSE_CACHE_MAX = 32
const parseCache = new Map<string, Parsed>()

export function parse(line: string): Parsed {
  const src = String(line ?? "")
  // Expanded git -C paths depend on HOME, so a cached parse is only valid for the same HOME.
  const key = `${process.env.HOME ?? ""}\0${src}`
  const cached = parseCache.get(key)
  if (cached) return cached
  const out = parseLine(src, false)
  if (parseCache.size >= PARSE_CACHE_MAX) {
    const oldest = parseCache.keys().next().value
    if (oldest !== undefined) parseCache.delete(oldest)
  }
  parseCache.set(key, out)
  return out
}

// Post-execution interpretations must never read or populate the guard cache.
export function parseActions(line: string): Parsed {
  return parseLine(line, true)
}

function parseLine(src: string, actionsOnly: boolean): Parsed {
  const out: Parsed = {
    commands: [],
    inlineCmds: [],
    programs: [],
    redirects: [],
    dirs: [],
    redirectDirs: [],
    decodedShell: false,
    cwd: [],
    inline: [],
    nest: 0,
    codes: [],
    opaque: [],
    vars: new Map(),
    tame: new Set(),
    resolved: new Map(),
    arrays: new Map(),
    loops: new Map(),
    aliases: new Map(),
    funcs: new Map(),
  }
  if (actionsOnly) out.actionsOnly = true
  try {
    // ${IFS} and $IFS are whitespace in practice: `rm${IFS}-rf${IFS}/x` is `rm -rf /x`.
    scan(src.replace(/\$\{IFS\}|\$IFS(?![A-Za-z0-9_])/g, " "), out, 0)
  } catch {
    // keep what we have
  }
  return out
}

export const commands = (line: string): string[][] => parse(line).commands
export const programs = (line: string): string[] => parse(line).programs
export const redirects = (line: string): string[] => parse(line).redirects
