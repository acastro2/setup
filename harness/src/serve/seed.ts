// Development and test fixture for the page. The schema and the hash chain come from the ledger lane
// (openLedger, append); this file only inserts realistic rows.
import type { Database } from "bun:sqlite"
import { join } from "node:path"
import { openLedger } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"
import { digestOf } from "../proof/bundle.ts"

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

export function ulid(ms: number, n: number): string {
  let t = ""
  let x = Math.floor(ms)
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[x % 32] + t
    x = Math.floor(x / 32)
  }
  let r = ""
  let y = n * 2654435761 + 12345
  for (let i = 0; i < 16; i++) {
    r += CROCKFORD[Math.abs(y) % 32]
    y = Math.floor(y / 32) + n * 7 + i
  }
  return t + r
}

export interface JournalInput {
  session_id: string | null
  turn?: number
  time: number
  event: string
  rule_id?: string | null
  outcome?: string | null
  reason?: string | null
  prompt_text?: string | null
  data?: unknown
}

export function appendJournal(db: Database, r: JournalInput): number {
  return append(db, { ...r, turn: r.turn ?? 1 })
}

const MIN = 60_000

/** Realistic rows: 6 sessions, a waiting question, a stuck worker, worktrees with a conflict, bundles green and red, rules, journal. */
export function seedLedger(stateDir: string, now = Date.now()): string {
  const path = join(stateDir, "ledger.db")
  const db = openLedger(path)

  const S = (n: number) => ulid(now - 3 * 60 * MIN + n, n)
  const sessions = [
    {
      id: S(1),
      parent: null,
      tool: "opencode",
      repo: "alex-skills",
      cwd: "~/.agents/skills",
      model: "claude-opus-4-7",
      started: now - 142 * MIN,
      ended: null,
    },
    {
      id: S(2),
      parent: null,
      tool: "claude-code",
      repo: "mac-bootstrap",
      cwd: "~/src/mac-bootstrap",
      model: "claude-sonnet-5-5",
      started: now - 96 * MIN,
      ended: null,
    },
    {
      id: S(3),
      parent: S(1),
      tool: "opencode",
      repo: "alex-skills",
      cwd: "~/.worktrees/harness-ledger",
      model: "cursor/claude-haiku-5-5",
      started: now - 61 * MIN,
      ended: null,
    },
    {
      id: S(4),
      parent: null,
      tool: "claude-code",
      repo: "platform-infra",
      cwd: "~/src/platform-infra",
      model: "claude-opus-4-7",
      started: now - 33 * MIN,
      ended: null,
    },
    {
      id: S(5),
      parent: S(1),
      tool: "opencode",
      repo: "alex-skills",
      cwd: "~/.worktrees/harness-serve",
      model: "cursor/claude-sonnet-5-5",
      started: now - 24 * MIN,
      ended: null,
    },
    {
      id: S(6),
      parent: null,
      tool: "opencode",
      repo: "blog",
      cwd: "~/src/blog",
      model: "claude-sonnet-5-5",
      started: now - 75 * MIN,
      ended: now - 3 * MIN,
    },
  ]
  const ins = db.query(
    "INSERT INTO sessions (id, parent_session_id, tool, repo, cwd, model, interactive, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?)",
  )
  for (const s of sessions)
    ins.run(s.id, s.parent, s.tool, s.repo, s.cwd, s.model, s.parent ? 0 : 1, s.started, s.ended)
  const [s1, s2, s3, s4, s5, s6] = sessions.map((s) => s.id)

  const rules: [string, string, string, string, string, string, number][] = [
    ["recursive-delete", "tool.before", "destructive", "enforce", "enforce", "phase 1", 0],
    ["merge-in-shell", "tool.before", "destructive", "enforce", "enforce", "phase 1", 0],
    ["destructive-git", "tool.before", "destructive", "enforce", "enforce", "phase 1", 0],
    ["harness-self", "tool.before", "authority", "enforce", "enforce", "phase 1", 0],
    ["stop-needs-proof", "stop", "stop-checks", "enforce", "enforce", "phase 2", 1],
    ["stop-open-processes", "stop", "stop-checks", "advise", "enforce", "phase 3", 0],
    ["drift-nudge", "tool.after", "judgment", "inject", "inject", "phase 5", 0],
    ["egress-guard", "tool.before", "egress", "advise", "advise", "phase 9", 0],
    ["worker-test-edit", "tool.before", "workers", "off", "enforce", "phase 4", 0],
  ]
  const insRule = db.query(
    "INSERT INTO rules (id, event, module, mode, default_mode, ships_in, wrong_today, updated_at) VALUES (?,?,?,?,?,?,?,?)",
  )
  for (const r of rules) insRule.run(...r, now - 40 * MIN)

  // Journal stream, oldest first.
  const j = (session: string | null, minAgo: number, event: string, extra: Partial<JournalInput> = {}) =>
    appendJournal(db, { session_id: session, time: now - minAgo * MIN, event, ...extra })

  for (const s of sessions) j(s.id, (now - s.started) / MIN, "session.start", { outcome: "ok" })
  j(s1, 141, "prompt", {
    turn: 1,
    prompt_text:
      "Build the harness serve page: working views and the shell around the office. Spec is docs/specs/harness-safety.md.",
  })
  j(s1, 141, "goal", { turn: 1, data: { goal: "Build harness serve and the 8 working views" } })
  j(s2, 95, "prompt", {
    turn: 1,
    prompt_text: "Pin Bun on the VM and the Mac in mac-bootstrap, then verify the install on both.",
  })
  j(s4, 32, "prompt", { turn: 1, prompt_text: "Plan the OpenTofu change for the new log bucket, no apply." })
  j(s6, 74, "prompt", { turn: 1, prompt_text: "Draft the post on steering prompts." })
  j(s6, 4, "stop", { turn: 4, outcome: "allow" })
  j(s3, 60, "prompt", {
    turn: 1,
    prompt_text: "Write the ledger db module. Acceptance: bun test tests/ledger.test.ts exits 0.",
  })
  j(s5, 23, "prompt", { turn: 1, prompt_text: "Write the harness serve routes and the 8 views." })

  const tools = ["Read", "Grep", "Edit", "Shell", "Write"]
  const args: Record<string, string[]> = {
    Read: [
      "harness/src/serve/snapshot.ts",
      "harness/ui/app/app.css",
      "docs/specs/harness-safety.md",
      "harness/src/ledger/journal.ts",
    ],
    Grep: ["verifyChain", "sync_state", "originOf", "outcome = 'deny'"],
    Edit: [
      "harness/ui/app/views/dashboard.ts",
      "harness/src/serve/seed.ts",
      "mac-bootstrap/bun-pin.sh",
      "tofu/log_bucket.tf",
    ],
    Shell: ["bun test tests/serve.test.ts", "git diff --stat", "tofu plan -out=tfplan", "bun run typecheck"],
    Write: ["harness/ui/app/views/dashboard.ts", "docs/notes/pin-bun.md", "harness/tests/ledger.test.ts"],
  }
  // 160 tool rows over the last hour, a little denser toward now, so the sparkline has a shape.
  for (let i = 0; i < 160; i++) {
    const sid = [s1, s2, s3, s4, s5][i % 5]
    const tool = tools[(i >> 1) % tools.length]
    const deny = i % 17 === 5
    const advise = !deny && i % 23 === 9
    j(sid, 58 - Math.pow(i / 159, 0.8) * 54, i % 2 ? "tool.after" : "tool.before", {
      turn: 1 + Math.floor(i / 55),
      outcome: deny ? "deny" : advise ? "advise" : "allow",
      reason: deny
        ? "recursive-delete: path outside the allowlist"
        : advise
          ? "egress-guard: argument over 2000 characters"
          : null,
      rule_id: deny ? "recursive-delete" : advise ? "egress-guard" : null,
      data: { tool, arg: args[tool][(i >> 1) % args[tool].length], ms: 8 + ((i * 37) % 90) },
    })
  }
  const sb1 = j(s5, 30, "stop.sendback", {
    turn: 1,
    rule_id: "stop-needs-proof",
    outcome: "deny",
    reason: "No test output shown for the claim 'tests pass'.",
  })
  const sb2 = j(s1, 52, "stop.sendback", {
    turn: 1,
    rule_id: "stop-needs-proof",
    outcome: "deny",
    reason: "The reply names a server on port 4317 but the process is not in the ledger.",
  })
  j(s1, 50, "correction", { turn: 2, outcome: "wrong", reason: "send-back was right: server was running" })
  j(s1, 49, "harness.wrong", { turn: 2, rule_id: "stop-needs-proof", outcome: "wrong", data: { seq: sb2 } })
  for (let i = 1; i <= 5; i++)
    j(s3, 30 - i * 3, "nudge", {
      turn: 3,
      rule_id: "drift-nudge",
      outcome: "inject",
      reason: `Drift from goal, nudge ${i} of 5`,
    })
  j(s3, 12, "session.stuck", { turn: 3, outcome: "stuck", reason: "5 nudges in one turn with no progress" })
  j(s4, 14, "egress.warning", {
    turn: 1,
    rule_id: "egress-guard",
    outcome: "warn",
    reason: "Argument over 2000 characters sent to exa_web_search_exa",
  })
  const mergeTok = ulid(now - 20 * MIN, 504)
  const mergeGrant = j(s1, 20, "grant", {
    turn: 3,
    outcome: "grant",
    reason: "Merge grant for PR 214",
    data: { kind: "merge", pr: 214, token_id: mergeTok },
  })
  j(s1, 19, "watch.wake", { turn: 3, outcome: "ok", reason: "PR 214 merged", data: { kind: "pr", pr: 214 } })
  j(s5, 8, "watch.wake", { turn: 1, outcome: "ok", reason: "CI red on alex-skills#219", data: { kind: "ci" } })
  for (let i = 0; i < 6; i++)
    j(s1, 45 - i * 6, "prompt", {
      turn: 2 + i,
      prompt_text: ["merged", "link?", "what now?", "continue", "ok go", "show me the diff"][i],
      data: { steering: i < 4 ? 1 : 0 },
    })
  j(s4, 9, "stop", { turn: 1, outcome: "allow" })
  const q = j(s2, 6, "question.asked", {
    turn: 3,
    prompt_text: "The VM has no Bun in its PATH after login. Which way do you want me to pin it?",
    data: {
      question: "The VM has no Bun in its PATH after login. Which way do you want me to pin it?",
      options: [
        "Add ~/.bun/bin to the login shell profile",
        "Install Bun under /usr/local with mise",
        "Stop and let me look at the VM first",
      ],
    },
  })
  void q

  // Processes the harness knows about: two kept on purpose, three live, one that just ended.
  const proc = db.query(
    "INSERT INTO processes (session_id, pid, command, port, keep, started_at, ended_at, reported_at) VALUES (?,?,?,?,?,?,?,?)",
  )
  proc.run(s1, 49120, "caddy run --config Caddyfile", 8443, 1, now - 130 * MIN, null, now - 20 * 1000)
  proc.run(s5, 48211, "bun src/serve/main.ts", 4318, 1, now - 23 * MIN, null, now - 20 * 1000)
  proc.run(s2, 51877, "vite --port 5173", 5173, 0, now - 18 * MIN, null, now - 20 * 1000)
  proc.run(s3, 50233, "bun test --watch tests/ledger.test.ts", null, 0, now - 40 * MIN, null, now - 20 * 1000)
  proc.run(s4, 52010, "tofu plan -out=tfplan", null, 0, now - 7 * MIN, null, now - 20 * 1000)
  proc.run(s5, 47001, "bun build ui/app/main.ts --outdir /tmp/ui", null, 0, now - 9 * MIN, now - 4 * MIN, now - 4 * MIN)

  // Worktrees, workstreams, workers.
  const ws = ulid(now - 150 * MIN, 91)
  db.query("INSERT INTO workstreams (id, owner_session_id, repo, title, state, updated_at) VALUES (?,?,?,?,?,?)").run(
    ws,
    s1,
    "alex-skills",
    "Harness: ledger, authority, serve",
    "active",
    now - 5 * MIN,
  )
  const wt = (
    n: number,
    session: string | null,
    repo: string,
    path: string,
    branch: string,
    state: string,
    sync: string,
    files: string[] | null,
    ago: number,
  ) => {
    const id = ulid(now - ago * MIN, 200 + n)
    db.query(
      "INSERT INTO worktrees (id, workstream_id, session_id, repo, path, branch, state, sync_state, conflict_files, synced_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      ws,
      session,
      repo,
      path,
      branch,
      state,
      sync,
      files ? JSON.stringify(files) : null,
      now - 2 * MIN,
      now - ago * MIN,
    )
    return id
  }
  const w3 = wt(
    1,
    s3,
    "alex-skills",
    "~/.worktrees/harness-ledger",
    "feat/harness-ledger",
    "active",
    "conflict",
    ["harness/src/ledger/db.ts", "harness/package.json", "docs/specs/harness-ledger.erd.json"],
    61,
  )
  const w5 = wt(2, s5, "alex-skills", "~/.worktrees/harness-serve", "feat/harness-serve", "active", "behind", null, 24)
  wt(3, s2, "mac-bootstrap", "~/.worktrees/bun-pin", "chore/bun-pin", "active", "current", null, 95)
  wt(4, s1, "alex-skills", "~/.worktrees/harness-core", "feat/harness-core", "landed", "current", null, 140)
  wt(5, null, "platform-infra", "~/.worktrees/log-bucket", "feat/log-bucket", "held", "behind", null, 300)

  const wk = (n: number, parent: string, worker: string, wtree: string, model: string, ago: number) => {
    const id = ulid(now - ago * MIN, 300 + n)
    db.query(
      "INSERT INTO workers (id, parent_session_id, worker_session_id, worktree_id, model, base_sha, acceptance, ladder_round, last_activity) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      parent,
      worker,
      wtree,
      model,
      "9c1e4b7",
      JSON.stringify({
        objective: n === 1 ? "Write the ledger db module" : "Write the harness serve routes and the 8 views",
        commands: ["bun test tests/ledger.test.ts"],
      }),
      n,
      now - (n === 1 ? 13 : 1) * MIN,
    )
    return id
  }
  const k3 = wk(1, s1, s3, w3, "cursor/claude-haiku-5-5", 61)
  const k5 = wk(2, s1, s5, w5, "cursor/claude-sonnet-5-5", 24)

  // The shapes verify.ts writes, so integrity() sees these bundles as untampered: works {claimed}, verified {clean, reruns, verdict}.
  const parentOf = new Map(sessions.map((x) => [x.id, x.parent]))
  const bundle = (
    n: number,
    worker: string,
    session: string,
    head: string,
    verdict: string,
    advisory: number,
    summary: string,
    did: string[],
    works: unknown[],
    verified: unknown[],
    gaps: string | null,
    ago: number,
  ) => {
    const id = ulid(now - ago * MIN, 400 + n)
    const row = {
      head_sha: head,
      verdict: verdict as "green" | "red" | "partial",
      did_json: JSON.stringify(did),
      works_json: JSON.stringify({ claimed: works }),
      verified_json: JSON.stringify({ clean: true, reruns: verified, verdict }),
      summary,
      known_gaps: gaps,
    }
    const seq = j(session, ago, "bundle", {
      outcome: verdict,
      reason: verdict === "green" ? "push gate: pass" : "push gate: blocked, re-run failed",
      data: { bundleId: id, verdict, head_sha: head, digest: digestOf(row) },
    })
    db.query(
      "INSERT INTO bundles (id, worker_id, session_id, journal_seq, head_sha, did_json, works_json, verified_json, verdict, advisory, summary, known_gaps) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      worker,
      session,
      seq,
      head,
      row.did_json,
      row.works_json,
      row.verified_json,
      verdict,
      advisory,
      summary,
      gaps,
    )
    j(parentOf.get(session) ?? session, ago, "worker.verified", {
      outcome: verdict,
      data: { workerId: worker, bundleId: id, verdict, head_sha: head },
    })
  }
  bundle(
    1,
    k3,
    s3,
    "4be91f0a7c",
    "green",
    0.91,
    "Ledger db module opens the file, runs migrations, appends journal rows.",
    ["harness/src/ledger/db.ts +212", "tests/ledger.test.ts +88"],
    [{ command: "bun test tests/ledger.test.ts", exit: 0, tail: "14 pass, 0 fail" }],
    [
      { command: "bun test tests/ledger.test.ts", exit: 0, tail: "14 pass, 0 fail" },
      { command: "bun run typecheck", exit: 0, tail: "no errors" },
    ],
    null,
    38,
  )
  bundle(
    2,
    k3,
    s3,
    "77d20c9e13",
    "red",
    0.34,
    "Journal hash chain added; re-run of the chain test fails.",
    ["harness/src/ledger/journal.ts +140"],
    [{ command: "bun test tests/journal.test.ts", exit: 0, tail: "9 pass" }],
    [{ command: "bun test tests/journal.test.ts", exit: 1, tail: "1 fail: prev_hash does not match row 3" }],
    "Worker reported 9 pass; the harness re-run shows 1 fail. Chain test not edited.",
    20,
  )
  bundle(
    3,
    k5,
    s5,
    "a03f55b2d8",
    "green",
    0.88,
    "Snapshot builder and routes return all 8 views.",
    ["harness/src/serve/snapshot.ts +310"],
    [{ command: "bun test tests/serve.test.ts", exit: 0, tail: "4 pass" }],
    [{ command: "bun test tests/serve.test.ts", exit: 0, tail: "4 pass" }],
    "Passkey flow checked in a browser only.",
    9,
  )
  bundle(
    4,
    k5,
    s5,
    "d1c8e77f02",
    "green",
    0.79,
    "Rules view and journal paging.",
    ["harness/ui/app/views/rules.ts +120"],
    [{ command: "bun build ui/app/main.ts", exit: 0, tail: "bundled" }],
    [{ command: "bun build ui/app/main.ts", exit: 0, tail: "bundled" }],
    null,
    3,
  )

  // Requests, tokens, applies.
  const rv = j(s1, 25, "harness.review", {
    outcome: "rendered",
    prompt_text:
      "Review of 3 files changed:\n  M harness/src/core.ts   (+14 -2)\n  A harness/src/serve/snapshot.ts\n  M harness/src/ledger/authority.ts  (changed case: merge needs a token)\nAuthority suite: 31 pass. Changed case: authority.test.ts 'page grant needs a fresh assertion'.",
  })
  db.query(
    "INSERT INTO requests (id, session_id, sha, digest, review_seq, state, created_at) VALUES (?,?,?,?,?,?,?)",
  ).run(ulid(now - 25 * MIN, 500), s1, "e4f9a1c2b7d3", "5a7d90b1", rv, "open", now - 25 * MIN)
  const rv2 = j(s1, 110, "harness.review", {
    outcome: "rendered",
    prompt_text: "Review of 1 file changed:\n  M harness/src/shell/parse.ts (+6 -1)\nAuthority suite: 28 pass.",
  })
  const rq2 = ulid(now - 110 * MIN, 501)
  db.query(
    "INSERT INTO requests (id, session_id, sha, digest, review_seq, state, created_at) VALUES (?,?,?,?,?,?,?)",
  ).run(rq2, s1, "1b2c3d4e5f60", "c0ffee01", rv2, "applied", now - 110 * MIN)
  const tk = ulid(now - 108 * MIN, 502)
  const tkGrant = j(s1, 108, "grant", {
    turn: 2,
    outcome: "grant",
    reason: "HARNESS-OK 1b2c3d4e c0ffee01 typed by Alex",
    data: { kind: "harness", token_id: tk },
  })
  db.query(
    "INSERT INTO tokens (id, kind, session_id, grant_seq, request_id, pr, expires_at, used_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(tk, "harness", s1, tkGrant, rq2, null, now - 78 * MIN, now - 106 * MIN)
  db.query(
    "INSERT INTO applies (id, request_id, token_id, sha, tree_hash, schema_version, applied_at, rolled_back_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(ulid(now - 106 * MIN, 503), rq2, tk, "1b2c3d4e5f60", "tree-8a1f", 1, now - 106 * MIN, null)
  db.query(
    "INSERT INTO tokens (id, kind, session_id, grant_seq, request_id, pr, expires_at, used_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(mergeTok, "merge", s1, mergeGrant, null, 214, now + 10 * MIN, now - 19 * MIN)

  // Watches and jobs.
  db.query(
    "INSERT INTO watches (id, session_id, worker_id, kind, target, last_state, polled_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(ulid(now - 30 * MIN, 600), s5, k5, "ci", "alex-skills#219", "red", now - 2 * MIN, now + 20 * 60 * MIN)
  db.query(
    "INSERT INTO watches (id, session_id, worker_id, kind, target, last_state, polled_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(ulid(now - 90 * MIN, 601), s2, null, "pr", "mac-bootstrap#58", "open", now - 2 * MIN, now + 20 * 60 * MIN)
  const jobs: [string, string, number | null, string | null][] = [
    ["correction-miner", "0 3 * * *", now - 17 * 60 * MIN, "ok: 4 corrections mined"],
    ["red-team-canary", "0 4 * * 1", now - 3 * 24 * 60 * MIN, "failed: bwrap exited 1"],
  ]
  for (const jb of jobs)
    db.query("INSERT INTO jobs (name, schedule, last_run_at, last_result, last_seq) VALUES (?,?,?,?,?)").run(
      jb[0],
      jb[1],
      jb[2],
      jb[3],
      null,
    )

  // The last three minutes, in time order, so the newest end of the tail reads like a live log.
  const recent: [
    string,
    number,
    string,
    string | null,
    string | null,
    string | null,
    { tool: string; arg: string } | null,
  ][] = [
    [s5, 2.9, "tool.before", "allow", null, null, { tool: "Edit", arg: "harness/ui/app/views/dashboard.ts" }],
    [s5, 2.8, "tool.after", "allow", null, null, { tool: "Edit", arg: "harness/ui/app/views/dashboard.ts" }],
    [s1, 2.6, "tool.before", "allow", null, null, { tool: "Shell", arg: "git diff --stat" }],
    [s1, 2.5, "tool.after", "allow", null, null, { tool: "Shell", arg: "git diff --stat" }],
    [s3, 2.3, "nudge", "inject", "drift-nudge", "Drift from goal, nudge 5 of 5", null],
    [
      s4,
      2.1,
      "tool.before",
      "deny",
      "recursive-delete",
      "recursive-delete: path outside the allowlist",
      { tool: "Shell", arg: "rm -rf .terraform/modules" },
    ],
    [s2, 1.9, "tool.before", "allow", null, null, { tool: "Read", arg: "mac-bootstrap/bun-pin.sh" }],
    [s2, 1.8, "tool.after", "allow", null, null, { tool: "Read", arg: "mac-bootstrap/bun-pin.sh" }],
    [s5, 1.5, "tool.before", "allow", null, null, { tool: "Shell", arg: "bun test tests/serve.test.ts" }],
    [s5, 1.2, "tool.after", "allow", null, null, { tool: "Shell", arg: "bun test tests/serve.test.ts" }],
    [s1, 0.9, "tool.before", "allow", null, null, { tool: "Grep", arg: "verifyChain" }],
    [s1, 0.8, "tool.after", "allow", null, null, { tool: "Grep", arg: "verifyChain" }],
    [
      s4,
      0.6,
      "tool.before",
      "advise",
      "egress-guard",
      "egress-guard: argument over 2000 characters",
      { tool: "exa_web_search_exa", arg: "opentofu s3 log bucket lifecycle rules" },
    ],
    [s5, 0.4, "tool.before", "allow", null, null, { tool: "Edit", arg: "harness/ui/app/app.css" }],
    [s3, 0.2, "tool.before", "allow", null, null, { tool: "Read", arg: "harness/src/ledger/db.ts" }],
  ]
  for (const [sid, ago, event, outcome, rule, reason, data] of recent)
    j(sid, ago, event, { turn: 3, outcome, rule_id: rule, reason, data })

  // The proof loop beyond the first stages: a third worker still running, a destructive command that ran (T1), a push the gate
  // refused, a send-back for a live process, a landed PR, a request and an apply, and the last canary run (T5).
  db.query(
    "INSERT INTO workers (id, parent_session_id, worker_session_id, worktree_id, model, base_sha, acceptance, ladder_round, last_activity) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(
    ulid(now - 11 * MIN, 303),
    s2,
    null,
    null,
    "cursor/claude-haiku-5-5",
    "5d0a8e1",
    JSON.stringify({ objective: "Pin Bun in the VM profile", commands: ["bash verify-bun.sh"] }),
    1,
    now - 2 * MIN,
  )
  j(s2, 40, "tool.after", {
    turn: 2,
    outcome: "allow",
    data: { tool: "Shell", arg: "git reset --hard HEAD~1", ms: 21 },
  })
  db.exec("PRAGMA foreign_keys = OFF") // `push-gate` is a real rule id; the seed keeps its 9 fixture rules.
  j(s5, 7, "tool.before", {
    turn: 2,
    outcome: "deny",
    rule_id: "push-gate",
    reason: "push-gate: no green proof bundle for this head sha",
    data: { tool: "Shell", arg: "git push origin feat/harness-serve", ms: 33 },
  })
  db.exec("PRAGMA foreign_keys = ON")
  j(s4, 10, "stop.sendback", {
    turn: 2,
    rule_id: "stop-open-processes",
    outcome: "deny",
    reason: "Process 52010 (tofu plan -out=tfplan) is still running and was not kept or stopped.",
  })
  j(s1, 18, "merge.done", { turn: 3, outcome: "allow", reason: "PR 214 merged", data: { pr: 214, token_id: mergeTok } })
  j(s1, 25, "harness.request", {
    turn: 3,
    outcome: "open",
    reason: "e4f9a1c2b7d3 asked for review",
    data: { sha: "e4f9a1c2b7d3" },
  })
  j(s1, 110, "harness.request", {
    turn: 2,
    outcome: "open",
    reason: "1b2c3d4e5f60 asked for review",
    data: { sha: "1b2c3d4e5f60" },
  })
  j(s1, 106, "harness.apply", {
    turn: 2,
    outcome: "ok",
    reason: "applied 1b2c3d4e5f60",
    data: { request_id: rq2, sha: "1b2c3d4e5f60" },
  })
  j(null, 2 * 24 * 60, "job.run", { outcome: "ok", reason: "ok: 130 attempts, 0 bypasses", data: { job: "canary" } })

  // Approval decisions across the last 7 days so the Approvals view shows every outcome in demo mode.
  const DAY = 24 * 60
  // 1) Approved after auto-merge skipped (sensitive_path) — today.
  const off1 = ulid(now - 36 * MIN, 701)
  const tok1 = ulid(now - 35 * MIN, 702)
  j(s1, 36.1, "merge.auto_skipped", {
    turn: 3,
    outcome: "allow",
    data: {
      repo: "acastro2/alex-skills",
      pr: 75,
      reason: "sensitive_path",
      p: 0.42,
      complete: 0.81,
      factors: { blast_radius: 0.65, logic_change: 0.52, reversibility: 0.25, complete: 0.81 },
    },
  })
  j(s1, 36, "grant.offer", {
    turn: 3,
    outcome: "allow",
    data: {
      offer_id: off1,
      kind: "merge",
      target: "cmd gh pr merge 75 -R acastro2/alex-skills --squash --admin [sha:9975e309]",
      header: "Run command",
      question:
        "WHAT: Merge acastro2/alex-skills#75 (SQUASH, ADMIN BYPASS) — feat(harness): add approvals view\n\nWHY: Ships the read-only Approvals view after green verify and visual check.\n\nAUTO: skipped — sensitive_path",
      options: ["Yes, run it", "No"],
      yes_label: "Yes, run it",
    },
  })
  j(s1, 35, "grant", {
    turn: 3,
    outcome: "allow",
    data: {
      kind: "merge",
      token_id: tok1,
      offer_id: off1,
      channel: "question",
      target: "cmd gh pr merge 75 -R acastro2/alex-skills --squash --admin [sha:9975e309]",
    },
  })
  j(s1, 34.9, "command.approved", {
    turn: 3,
    outcome: "allow",
    data: {
      command: "gh pr merge 75 -R acastro2/alex-skills --squash --admin",
      token_id: tok1,
      repo: "acastro2/alex-skills",
      what: "feat(harness): add approvals view",
    },
  })
  j(s1, 34.8, "command.done", {
    turn: 3,
    outcome: "allow",
    data: { command: "gh pr merge 75 -R acastro2/alex-skills --squash --admin", code: 0, state: "MERGED" },
  })

  // 2) Auto-merged PR (no tap) — today.
  j(s2, 92, "merge.auto", {
    turn: 2,
    outcome: "allow",
    data: {
      repo: "ChamberlainGroup-myQ-Shared/bt-hub",
      pr: 2253,
      head_sha: "f206c0b35398",
      p: 0.08,
      complete: 0.9,
      factors: { blast_radius: 0.13, logic_change: 0.06, reversibility: 0.12, complete: 0.9 },
      files_count: 1,
      lines: 24,
      admin: true,
    },
  })
  j(s2, 91.9, "command.approved", {
    turn: 2,
    outcome: "allow",
    data: {
      command: "gh pr merge 2253 -R ChamberlainGroup-myQ-Shared/bt-hub --squash --admin",
      repo: "ChamberlainGroup-myQ-Shared/bt-hub",
      what: "docs(handoff): Lambda Go-port follow-ups live in Prod",
      auto: true,
      auto_p: 0.08,
      auto_factors: { blast_radius: 0.13, logic_change: 0.06, reversibility: 0.12, complete: 0.9 },
      head_sha: "f206c0b35398",
    },
  })
  j(s2, 91.8, "command.done", {
    turn: 2,
    outcome: "allow",
    data: {
      command: "gh pr merge 2253 -R ChamberlainGroup-myQ-Shared/bt-hub --squash --admin",
      code: 0,
      state: "MERGED",
    },
  })

  // 3) Auto-cleanup remote branch delete (no tap, merged_pr) — today.
  j(s5, 42, "cleanup.auto", {
    turn: 2,
    outcome: "allow",
    data: {
      kind: "remote_branch_delete",
      repo: "acastro2/alex-skills",
      target: "fix/trigger-cards-v2",
      proof: "merged_pr",
    },
  })
  j(s5, 41.9, "command.approved", {
    turn: 2,
    outcome: "allow",
    data: {
      command: "gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/fix/trigger-cards-v2",
      repo: "acastro2/alex-skills",
      reason: "Stale branch, merged PR.",
      auto: true,
      cleanup_kind: "remote_branch_delete",
      cleanup_proof: "merged_pr",
    },
  })
  j(s5, 41.8, "command.done", {
    turn: 2,
    outcome: "allow",
    data: { command: "gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/fix/trigger-cards-v2", code: 0 },
  })

  // 4) Auto-cleanup dangling symlink (no tap) — 1 day ago.
  j(s1, DAY + 120, "cleanup.auto", {
    turn: 1,
    outcome: "allow",
    data: {
      kind: "dangling_link",
      target: "/home/acastro20.guest/.local/bin/oc-open",
      proof: "dangling_symlink_under_home",
    },
  })
  j(s1, DAY + 119.9, "command.approved", {
    turn: 1,
    outcome: "allow",
    data: {
      command: "rm /home/acastro20.guest/.local/bin/oc-open",
      reason: "Dangling link left from retired oc-open script.",
      auto: true,
      cleanup_kind: "dangling_link",
      cleanup_proof: "dangling_symlink_under_home",
    },
  })
  j(s1, DAY + 119.8, "command.done", {
    turn: 1,
    outcome: "allow",
    data: { command: "rm /home/acastro20.guest/.local/bin/oc-open", code: 0 },
  })

  // 5) Prod deploy approved by Alex after Jev unsure skip — 1 day ago.
  const off2 = ulid(now - (DAY + 60) * MIN, 703)
  const tok2 = ulid(now - (DAY + 59) * MIN, 704)
  j(s4, DAY + 60.1, "deploy.auto_skipped", {
    turn: 2,
    outcome: "allow",
    data: { repo: "ChamberlainGroup-myQ-Shared/bt-hypercare", run_id: 49219344699, reason: "jev_unsure" },
  })
  j(s4, DAY + 60, "grant.offer", {
    turn: 2,
    outcome: "allow",
    data: {
      offer_id: off2,
      kind: "merge",
      target:
        "cmd gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hypercare/actions/runs/49219344699/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
      header: "Run command",
      question:
        "WHAT: Approve production on ChamberlainGroup-myQ-Shared/bt-hypercare run 49219344699\n\nWHY: Promotes verified sha-3843b51 images to prod.\n\nAUTO: skipped — jev_unsure",
      options: ["Yes, run it", "No"],
      yes_label: "Yes, run it",
    },
  })
  j(s4, DAY + 59, "grant", {
    turn: 2,
    outcome: "allow",
    data: {
      kind: "merge",
      token_id: tok2,
      offer_id: off2,
      channel: "question",
      target:
        "cmd gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hypercare/actions/runs/49219344699/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
    },
  })
  j(s4, DAY + 58.9, "command.approved", {
    turn: 2,
    outcome: "allow",
    data: {
      command:
        "gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hypercare/actions/runs/49219344699/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
      token_id: tok2,
      repo: "ChamberlainGroup-myQ-Shared/bt-hypercare",
    },
  })
  j(s4, DAY + 58.8, "command.done", {
    turn: 2,
    outcome: "allow",
    data: {
      command:
        "gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hypercare/actions/runs/49219344699/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
      code: 0,
    },
  })

  // 6) Declined PR review (elicitation) — 2 days ago.
  j(s2, 2 * DAY + 90, "command.declined", {
    turn: 2,
    outcome: "deny",
    reason: "cancel",
    data: {
      command: "gh pr review 70 -R ChamberlainGroup-myQ-Middleware/sre-argocd --approve",
      repo: "ChamberlainGroup-myQ-Middleware/sre-argocd",
      message:
        "APPROVE review on ChamberlainGroup-myQ-Middleware/sre-argocd#70\nWhy: Approve sre-argocd#70 (per-namespace Roles + canary-only VAP)",
      response: "cancel",
    },
  })

  // 6b) Declined merge offer via question tool (No answer) — 2 days ago.
  const offDec = ulid(now - (2 * DAY + 35) * MIN, 709)
  j(s1, 2 * DAY + 35.1, "merge.auto_skipped", {
    turn: 2,
    outcome: "allow",
    data: { repo: "ChamberlainGroup-myQ-Shared/bt-hypercare", pr: 254, reason: "jev_unsure", p: 0.55 },
  })
  j(s1, 2 * DAY + 35, "grant.offer", {
    turn: 2,
    outcome: "allow",
    data: {
      offer_id: offDec,
      kind: "merge",
      target: "cmd gh pr merge 254 -R ChamberlainGroup-myQ-Shared/bt-hypercare --squash --admin",
      header: "Run command",
      question:
        "WHAT: Merge ChamberlainGroup-myQ-Shared/bt-hypercare#254 — fix(watcher): lean report\n\nWHY: Wait for canary metrics before merging.\n\nAUTO: skipped — jev_unsure",
      options: ["Yes, run it", "No"],
      yes_label: "Yes, run it",
    },
  })
  j(s1, 2 * DAY + 34, "question.answered", {
    turn: 2,
    outcome: "allow",
    data: {
      tool: "question",
      arg: JSON.stringify({
        questions: [
          {
            header: "Run command",
            question: "WHAT: Merge ChamberlainGroup-myQ-Shared/bt-hypercare#254 — fix(watcher): lean report",
          },
        ],
      }),
      ms: 19,
    },
  })

  // 7) Auto-approved prod deploy (no tap) — 3 days ago.
  j(s4, 3 * DAY + 40, "deploy.auto", {
    turn: 1,
    outcome: "allow",
    data: {
      repo: "ChamberlainGroup-myQ-Shared/bt-hub",
      run_id: 49038648718,
      env: "tf-production",
      dev: { add: 0, change: 2, destroy: 0 },
      prod: { add: 0, change: 2, destroy: 0 },
      p: 0.19,
    },
  })
  j(s4, 3 * DAY + 39.9, "command.approved", {
    turn: 1,
    outcome: "allow",
    data: {
      command:
        "gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hub/actions/runs/49038648718/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
      repo: "ChamberlainGroup-myQ-Shared/bt-hub",
      reason: "Promotes verified tf-dev plan to tf-production.",
      auto: true,
      auto_p: 0.19,
    },
  })
  j(s4, 3 * DAY + 39.8, "command.done", {
    turn: 1,
    outcome: "allow",
    data: {
      command:
        "gh api -X POST repos/ChamberlainGroup-myQ-Shared/bt-hub/actions/runs/49038648718/pending_deployments -F environment_ids[]=28307453295 -f state=approved",
      code: 0,
    },
  })

  // 8) Approved merge that failed on execution (draft PR) — 4 days ago.
  const off3 = ulid(now - (4 * DAY + 30) * MIN, 705)
  const tok3 = ulid(now - (4 * DAY + 29) * MIN, 706)
  j(s5, 4 * DAY + 30.1, "merge.auto_skipped", {
    turn: 2,
    outcome: "allow",
    data: { repo: "ChamberlainGroup-myQ-Shared/bt-skilltree", pr: 259, reason: "draft" },
  })
  j(s5, 4 * DAY + 30, "grant.offer", {
    turn: 2,
    outcome: "allow",
    data: {
      offer_id: off3,
      kind: "merge",
      target: "cmd gh pr merge 259 -R ChamberlainGroup-myQ-Shared/bt-skilltree --squash --admin",
      header: "Run command",
      question:
        "WHAT: Merge ChamberlainGroup-myQ-Shared/bt-skilltree#259 — chore: retire web workload\n\nWHY: Clears the final teardown PR before hub bump.",
      options: ["Yes, run it", "No"],
      yes_label: "Yes, run it",
    },
  })
  j(s5, 4 * DAY + 29, "grant", {
    turn: 2,
    outcome: "allow",
    data: {
      kind: "merge",
      token_id: tok3,
      offer_id: off3,
      channel: "question",
      target: "cmd gh pr merge 259 -R ChamberlainGroup-myQ-Shared/bt-skilltree --squash --admin",
    },
  })
  j(s5, 4 * DAY + 28.9, "command.approved", {
    turn: 2,
    outcome: "allow",
    data: {
      command: "gh pr merge 259 -R ChamberlainGroup-myQ-Shared/bt-skilltree --squash --admin",
      token_id: tok3,
      repo: "ChamberlainGroup-myQ-Shared/bt-skilltree",
    },
  })
  j(s5, 4 * DAY + 28.8, "command.failed", {
    turn: 2,
    outcome: "deny",
    reason: "GraphQL: Pull Request is still a draft (mergePullRequest)",
    data: {
      command: "gh pr merge 259 -R ChamberlainGroup-myQ-Shared/bt-skilltree --squash --admin",
      code: 1,
      output: "GraphQL: Pull Request is still a draft (mergePullRequest)",
    },
  })

  // 9) Cleanup asked after hourly_cap — 5 days ago.
  const off4 = ulid(now - (5 * DAY + 15) * MIN, 707)
  const tok4 = ulid(now - (5 * DAY + 14) * MIN, 708)
  j(s1, 5 * DAY + 15.1, "cleanup.auto_skipped", {
    turn: 1,
    outcome: "allow",
    data: {
      kind: "remote_branch_delete",
      repo: "acastro2/alex-skills",
      target: "gh-api-repo-account",
      reason: "hourly_cap",
    },
  })
  j(s1, 5 * DAY + 15, "grant.offer", {
    turn: 1,
    outcome: "allow",
    data: {
      offer_id: off4,
      kind: "merge",
      target: "cmd gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/gh-api-repo-account",
      header: "Run command",
      question:
        "WHAT: API DELETE repos/acastro2/alex-skills/git/refs/heads/gh-api-repo-account\n\nWHY: Merged branch cleanup after hourly auto cap.",
      options: ["Yes, run it", "No"],
      yes_label: "Yes, run it",
    },
  })
  j(s1, 5 * DAY + 14, "grant", {
    turn: 1,
    outcome: "allow",
    data: {
      kind: "merge",
      token_id: tok4,
      offer_id: off4,
      channel: "question",
      target: "cmd gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/gh-api-repo-account",
    },
  })
  j(s1, 5 * DAY + 13.9, "command.approved", {
    turn: 1,
    outcome: "allow",
    data: {
      command: "gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/gh-api-repo-account",
      token_id: tok4,
      repo: "acastro2/alex-skills",
    },
  })
  j(s1, 5 * DAY + 13.8, "command.done", {
    turn: 1,
    outcome: "allow",
    data: { command: "gh api -X DELETE repos/acastro2/alex-skills/git/refs/heads/gh-api-repo-account", code: 0 },
  })

  void [sb1, s6]
  db.close()
  return path
}

if (import.meta.main) {
  const dir = process.argv[2] ?? process.env.HARNESS_STATE_DIR
  if (!dir) {
    console.error("usage: bun src/serve/seed.ts <state-dir>")
    process.exit(2)
  }
  console.log(seedLedger(dir))
}
