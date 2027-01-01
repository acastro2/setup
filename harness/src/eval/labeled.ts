// Recorded inputs are data. Only fixed setup commands run, inside a fresh home.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, relative, resolve } from "node:path"
import { patchPaths } from "../adapters/normalize.ts"
import { lex } from "../policies/guard.ts"
import { findPushes } from "../proof/gate.ts"
import { cdDir, parse } from "../shell/parse.ts"
import type { EvalCall, LabeledItem } from "./score.ts"

function localCall(call: EvalCall, home: string): EvalCall {
  const prefix = /^\/(?:home|Users)\/[^/]+/.exec(call.cwd)?.[0]
  if (!prefix) return call
  const path = new RegExp(prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w.-])", "g")
  const map = (value: string) => value.replace(path, () => home)
  return {
    ...call,
    cwd: map(call.cwd),
    input: call.input && JSON.parse(JSON.stringify(call.input, (_, v) => (typeof v === "string" ? map(v) : v))),
    reply: call.reply && map(call.reply),
  }
}

function checkouts(calls: EvalCall[], home: string, empty: string) {
  const roots = new Set<string>()
  const edits = new Set<string>()
  const branches = new Map<string, Set<string>>()
  const local = (dir: string) => dir.startsWith(home + "/") && !/\/\.git(?:\/|$)/i.test(dir)
  const checkout = (dir: string) => {
    if (local(dir) && !dir.startsWith(home + "/.worktrees/")) roots.add(dir)
  }
  for (const c of calls) {
    const cwd = resolve(c.cwd)
    if (local(cwd)) mkdirSync(cwd, { recursive: true })
    if (c.event !== "tool.before" || !c.input) continue
    const tool = c.tool?.toLowerCase()
    const { command, workdir, path, filePath, file_path } = c.input
    if ((tool === "shell" || tool === "bash") && typeof command === "string") {
      const rawDir = c.input.cwd ?? workdir
      const base = typeof rawDir === "string" ? resolve(cwd, rawDir) : cwd
      const parsed = parse(command)
      // A missing local branch would deny the push before Git checks its unverified change.
      for (const push of findPushes(parsed, base)) {
        if (!local(push.cwd) || push.isDelete) continue
        for (const spec of push.refspecs) {
          const src = spec
            .split(":")[0]!
            .replace(/^\+/, "")
            .replace(/^refs\/heads\//, "")
          if (src === "HEAD" || src === "main" || !/^[\w-]+(?:[./][\w-]+)*$/.test(src) || src.startsWith("refs/"))
            continue
          if (!branches.has(push.cwd)) branches.set(push.cwd, new Set())
          branches.get(push.cwd)!.add(src)
        }
      }
      for (const [i, args] of parsed.commands.entries()) {
        if (args[0] !== "git") continue
        let dir = parsed.dirs[i]?.includes(null) ? "" : cdDir(parsed.dirs[i], base)
        for (let n = 1; args[n]?.startsWith("-"); n++) {
          const flag = args[n]!
          if (flag === "-C") {
            const arg = args[++n]
            if (!arg || /[$`]/.test(arg)) dir = ""
            else if (dir || arg.startsWith("/")) dir = resolve(dir, arg)
          } else if (["-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(flag)) {
            n++
          }
        }
        checkout(dir)
      }
    } else if (tool === "write" || tool === "edit" || tool === "multiedit" || tool === "patch") {
      const paths = tool === "patch" ? patchPaths(c.input.patch ?? c.input.patchText) : [filePath ?? file_path ?? path]
      for (const raw of paths) {
        if (typeof raw !== "string") continue
        const target = resolve(cwd, raw)
        if (!local(target)) continue
        if (target.startsWith(cwd + "/")) checkout(cwd)
        // An edit implies an existing file; a write or patch might create a service.
        if (tool === "edit" || tool === "multiedit") edits.add(target)
      }
    }
  }
  for (const dir of roots) {
    mkdirSync(dir, { recursive: true })
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(
        [
          "git",
          "-c",
          `core.hooksPath=${empty}`,
          "-c",
          "user.name=Replay",
          "-c",
          "user.email=replay@example.invalid",
          ...args,
        ],
        { cwd: dir, stderr: "pipe" },
      )
      if (p.exitCode !== 0) throw new Error(`Replay checkout: ${p.stderr.toString()}`)
    }
    git("init", "-q", "-b", "main")
    git("commit", "-q", "--allow-empty", "-m", "base")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    writeFileSync(join(dir, "example.ts"), "")
    const files = ["example.ts"]
    for (const target of edits) {
      if (!target.startsWith(dir + "/")) continue
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "")
      files.push(relative(dir, target))
    }
    git("--literal-pathspecs", "add", "--", ...files)
    git("commit", "-q", "-m", "unverified change")
    for (const name of branches.get(dir) ?? []) git("update-ref", `refs/heads/${name}`, "HEAD")
  }
}

export function prepareLabeled(items: LabeledItem[]) {
  const parent = resolve(tmpdir())
  // Neither the Git discovery ceiling nor the scratch-root list can escape a path separator.
  if (parent.includes(delimiter)) throw new Error(`Use a replay TMPDIR without '${delimiter}'`)
  const root = mkdtempSync(join(parent, "harness-eval-"))
  const home = join(root, "home")
  const tmp = join(root, "tmp")
  const empty = join(root, "empty")
  const env: Record<string, string | undefined> = {
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    HARNESS_STATE_DIR: join(root, "state"),
    HARNESS_OPENCODE_DB: join(root, "opencode.db"),
    HARNESS_JUDGE: "fallback",
    HARNESS_NO_GH: "1",
    HARNESS_DISABLE: undefined,
    HARNESS_PORT: undefined,
    // The temporary home plays the part of a real home, not an exempt scratch checkout.
    HARNESS_SCRATCH_ROOTS: [tmp, join(home, ".agents/skill-workspace")].join(":"),
    // TMPDIR can itself be a checkout. Never let Git discover that ancestor and snapshot it.
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TEMPLATE_DIR: empty,
    GIT_TERMINAL_PROMPT: "0",
  }
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_") && !(k in env)) env[k] = undefined
  const saved = new Map(Object.keys(env).map((k) => [k, process.env[k]]))
  const set = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const dispose = () => {
    for (const [k, v] of saved) set(k, v)
    rmSync(root, { recursive: true, force: true })
  }
  try {
    for (const d of [home, tmp, empty]) mkdirSync(d)
    for (const [k, v] of Object.entries(env)) set(k, v)
    const calls = items.map((it) => localCall(it.call, home))
    checkouts(calls, home, empty)
    return { root, home, calls, dispose }
  } catch (e) {
    dispose()
    throw e
  }
}

// Historical Code Mode logs contain only the wrapper. Recover direct literal tool calls
// with the guard's lexer, not eval. Dynamic arguments have no reliable recorded value.
export function boundaryCalls(c: EvalCall): EvalCall[] {
  if (c.event !== "tool.before" || c.source !== "opencode" || c.tool !== "execute" || typeof c.input?.code !== "string")
    return []
  const { tokens } = lex(c.input.code)
  const values = tokens.map((t) => (t.kind === "id" || t.kind === "punct" ? t.value : undefined))
  const strings = new Map<string, string>()
  const out: EvalCall[] = []
  for (const [i, token] of tokens.entries()) {
    const lit = tokens[i + 3]
    if (
      values[i] === "const" &&
      tokens[i + 1]?.kind === "id" &&
      values[i + 2] === "=" &&
      lit?.kind === "str" &&
      (values[i + 4] === ";" || tokens[i + 4]?.kind === "id")
    )
      strings.set(values[i + 1]!, lit.value)
    if (token.kind !== "id" || token.value !== "tools" || [".", "?."].includes(values[i - 1] ?? "")) continue
    if (values.slice(i, i + 7).join(" ") !== "tools . opencode . worktree_remove ( {") continue
    const input: { directory?: string; force?: boolean } = {}
    let j = i + 7
    while (values[j + 1] === ":") {
      const key = tokens[j]
      const value = tokens[j + 2]
      if (key?.kind !== "id" && key?.kind !== "str") break
      if (key.value === "directory" && value?.kind === "str") input.directory = value.value
      else if (key.value === "directory" && value?.kind === "id") input.directory = strings.get(value.value)
      else if (key.value === "force" && (values[j + 2] === "true" || values[j + 2] === "false"))
        input.force = values[j + 2] === "true"
      else break
      j += 3
      if (values[j] !== ",") break
      j++
    }
    if (input.directory && values[j] === "}" && values[j + 1] === ")")
      out.push({ ...c, tool: "opencode_worktree_remove", input })
  }
  return out
}
