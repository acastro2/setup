// Per-session transfer between independent Den VM ledgers.
// prepare freezes the source, mints a transfer signing key, and returns the verification key plus a hash commitment and portable workstream payload.
// stage freezes a pending destination and returns a signed, persistent destination challenge.
// release verifies that challenge, binds it as the single confirmation, signs the local preimage as the receipt, and keeps the source frozen.
// activate verifies the receipt signature with the transfer verification key and local staged identity, restores the workstream, unfreezes the target, and creates its 15-minute ownership lease.
// The destination service renews only current, unexpired, unfrozen destination leases every 5 minutes. Expiry blocks prompts, tools and normal transfer; only the exact expired destination can reclaim its current epoch, rotating it atomically.
// Recovery is local to each VM ledger: there is no offline global failover or cross-VM lease arbitration, and an unavailable owner VM cannot be reclaimed from another VM.
import type { Database } from "bun:sqlite"
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto"
import { resolve } from "node:path"
import { openLedger } from "./ledger/db.ts"
import { ulid } from "./ledger/ulid.ts"

interface PayloadStep {
  text: string
  state: string
}

interface Payload {
  title: string | null
  objective: string | null
  steps: PayloadStep[]
}

interface SourceRow {
  id: string
  source_session_id: string
  token: string
  commitment: string
  preimage: string
  payload_json: string
  worktree: string | null
  verify_key: string
  signing_key: string
  confirmation: string | null
  receipt_json: string | null
  state: "prepared" | "released" | "cancelled"
}

interface StageRow {
  id: string
  target_session_id: string
  worktree: string
  commitment: string
  payload_json: string
  verify_key: string
  challenge: string
  destination_key: string
  destination_private_key: string
  state: "staged" | "activated"
  workstream_id: string | null
}

interface StageConfirmation {
  transferId: string
  target: string
  worktree: string
  commitment: string
  challenge: string
  destinationKey: string
  confirmation: string
}

interface LeaseRow {
  session_id: string
  transfer_id: string
  epoch: string
  state: "active" | "expired"
  expires_at: number
  created_at: number
  renewed_at: number | null
  reclaimed_at: number | null
}

export interface LeaseStatus {
  state: "active" | "expired" | "none"
  epoch: string
  expiresAt: number
}

export interface LeaseRenewResult {
  renewed: string[]
  expired: string[]
}

export const MAX_TRANSFER_INPUT_BYTES = 256 * 1024
export const LEASE_MS = 900_000
export const LEASE_RENEW_MS = 300_000

const commit = (id: string, preimage: string): string =>
  createHash("sha256").update(`den-transfer:v1\n${id}\n${preimage}`).digest("hex")

function same(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function newKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  }
}

function signText(text: string, privateKey: string): string {
  return sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64")
}

function verifyText(text: string, signature: string, publicKey: string): boolean {
  try {
    return verify(null, Buffer.from(text, "utf8"), publicKey, Buffer.from(signature, "base64"))
  } catch {
    return false
  }
}

function stageMessage(s: Omit<StageConfirmation, "confirmation">): string {
  return JSON.stringify([
    "den-transfer:stage:v1",
    s.transferId,
    s.commitment,
    s.target,
    s.worktree,
    s.challenge,
    s.destinationKey,
  ])
}

function receiptMessage(r: {
  transferId: string
  commitment: string
  preimage: string
  destinationKey: string
  challenge: string
  verificationKey: string
}): string {
  return JSON.stringify([
    "den-transfer:receipt:v1",
    r.transferId,
    r.commitment,
    r.preimage,
    r.destinationKey,
    r.challenge,
    r.verificationKey,
  ])
}

function requireString(v: unknown, what: string): string {
  if (typeof v !== "string" || !v) throw new Error(`${what} is missing`)
  return v
}

function parseObject(text: string, what: string): Record<string, any> {
  if (typeof text !== "string" || !text.trim()) throw new Error(`${what} is empty`)
  if (Buffer.byteLength(text, "utf8") > MAX_TRANSFER_INPUT_BYTES) throw new Error(`${what} is too large`)
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error(`${what} is not valid JSON`)
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} must be a JSON object`)
  return v as Record<string, any>
}

function normalizePayload(raw: unknown): Payload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("prepare payload must be an object")
  const p = raw as Record<string, any>
  for (const k of Object.keys(p))
    if (!["title", "objective", "steps"].includes(k)) throw new Error(`unexpected payload field: ${k}`)
  const title = p.title ?? null
  const objective = p.objective ?? null
  if (title !== null && typeof title !== "string") throw new Error("payload title must be a string or null")
  if (objective !== null && typeof objective !== "string") throw new Error("payload objective must be a string or null")
  if (!Array.isArray(p.steps)) throw new Error("payload steps must be an array")
  const steps = p.steps.map((s: any) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("payload step must be an object")
    if (typeof s.text !== "string") throw new Error("payload step text must be a string")
    if (s.state !== undefined && s.state !== null && typeof s.state !== "string")
      throw new Error("payload step state must be a string")
    return { text: s.text, state: s.state || "todo" }
  })
  return { title, objective, steps }
}

function ensureSessionRow(db: Database, id: string): void {
  db.query("insert or ignore into sessions(id, tool, started_at) values(?, 'unknown', ?)").run(id, Date.now())
}

function requireSourceSession(db: Database, id: string): void {
  if (!db.query("select 1 as x from sessions where id = ?").get(id)) throw new Error(`unknown source session: ${id}`)
}

function freeze(db: Database, session: string, transferId: string, role: "source" | "destination"): void {
  ensureSessionRow(db, session)
  db.query(
    "insert into transfer_freezes(session_id, transfer_id, role, created_at) values(?, ?, ?, ?) on conflict(session_id) do nothing",
  ).run(session, transferId, role, Date.now())
}

function leaseRow(db: Database, session: string): LeaseRow | null {
  return db.query("select * from transfer_leases where session_id = ?").get(session) as LeaseRow | null
}

function leaseView(row: LeaseRow, now: number): LeaseStatus {
  return {
    state: row.state === "active" && row.expires_at > now ? "active" : "expired",
    epoch: row.epoch,
    expiresAt: row.expires_at,
  }
}

// Only the activated destination of the lease's transfer, still unfrozen and not since made a source
// of another prepared/released transfer, is the current lease owner. Old released sources never qualify.
function isCurrentLeaseOwner(db: Database, session: string, transferId: string): boolean {
  if (db.query("select 1 as x from transfer_freezes where session_id = ?").get(session)) return false
  if (
    db
      .query("select 1 as x from transfers_source where source_session_id = ? and state in ('prepared', 'released')")
      .get(session)
  ) {
    return false
  }
  return !!db
    .query("select 1 as x from transfers_stage where id = ? and target_session_id = ? and state = 'activated'")
    .get(transferId, session)
}

// An expired lease blocks every normal transfer verb on that session until explicit reclaim.
function assertLeaseTransferable(db: Database, session: string, now: number): void {
  const row = leaseRow(db, session)
  if (row && leaseView(row, now).state !== "active") {
    throw new Error(`session lease expired: ${session}; reclaim the current epoch before transfer`)
  }
}

export function leaseStatus(db: Database, session: string, now = Date.now()): LeaseStatus {
  const row = leaseRow(db, session)
  if (!row) return { state: "none", epoch: "", expiresAt: 0 }
  if (!isCurrentLeaseOwner(db, session, row.transfer_id)) {
    return { state: "expired", epoch: row.epoch, expiresAt: row.expires_at }
  }
  return leaseView(row, now)
}

export function renewLease(db: Database, session: string, epoch: string, now = Date.now()): LeaseStatus {
  return db
    .transaction(() => {
      const row = leaseRow(db, session)
      if (!row) throw new Error(`no lease for session: ${session}`)
      if (!isCurrentLeaseOwner(db, session, row.transfer_id)) {
        throw new Error("session is not the current unfrozen destination lease owner")
      }
      if (epoch !== row.epoch) throw new Error("lease epoch is stale")
      if (row.state !== "active" || now >= row.expires_at) throw new Error("lease has expired")
      const changed = db
        .query(
          "update transfer_leases set expires_at = ?, renewed_at = ? where session_id = ? and epoch = ? and state = 'active' and expires_at > ?",
        )
        .run(now + LEASE_MS, now, session, epoch, now).changes
      if (changed !== 1) throw new Error("lease renewal state changed")
      return leaseView(leaseRow(db, session)!, now)
    })
    .immediate()
}

export function reclaimLease(db: Database, session: string, epoch: string, now = Date.now()): LeaseStatus {
  return db
    .transaction(() => {
      const row = leaseRow(db, session)
      if (!row) throw new Error(`no lease for session: ${session}`)
      if (!isCurrentLeaseOwner(db, session, row.transfer_id)) {
        throw new Error("session is not the current unfrozen destination lease owner")
      }
      if (epoch !== row.epoch) throw new Error("lease epoch is stale")
      if (row.state === "active" && now < row.expires_at) {
        throw new Error("lease has not expired; renew instead of reclaiming")
      }
      const nextEpoch = randomBytes(16).toString("hex")
      const changed = db
        .query(
          "update transfer_leases set epoch = ?, state = 'active', expires_at = ?, renewed_at = null, reclaimed_at = ? where session_id = ? and epoch = ? and (state != 'active' or expires_at <= ?)",
        )
        .run(nextEpoch, now + LEASE_MS, now, session, epoch, now).changes
      if (changed !== 1) throw new Error("lease reclaim state changed")
      return leaseView(leaseRow(db, session)!, now)
    })
    .immediate()
}

// Service callback every 5 minutes: extend only current unexpired unfrozen destinations; never revive expired owners.
export function renewDueLeases(db: Database, now = Date.now()): LeaseRenewResult {
  return db
    .transaction(() => {
      const overdue = db
        .query("select session_id from transfer_leases where state = 'active' and expires_at <= ? order by session_id")
        .all(now) as { session_id: string }[]
      const expired = overdue.map((r) => r.session_id)
      if (expired.length) {
        db.query("update transfer_leases set state = 'expired' where state = 'active' and expires_at <= ?").run(now)
      }
      const rows = db
        .query(
          `select l.session_id, l.epoch, l.transfer_id from transfer_leases l
           where l.state = 'active' and l.expires_at > ?
             and not exists (select 1 from transfer_freezes f where f.session_id = l.session_id)
             and not exists (
               select 1 from transfers_source s
               where s.source_session_id = l.session_id and s.state in ('prepared', 'released')
             )
             and exists (
               select 1 from transfers_stage t
               where t.id = l.transfer_id and t.target_session_id = l.session_id and t.state = 'activated'
             )
           order by l.session_id`,
        )
        .all(now) as { session_id: string; epoch: string; transfer_id: string }[]
      const update = db.query(
        "update transfer_leases set expires_at = ?, renewed_at = ? where session_id = ? and epoch = ? and state = 'active' and expires_at > ?",
      )
      const renewed: string[] = []
      for (const r of rows) {
        if (update.run(now + LEASE_MS, now, r.session_id, r.epoch, now).changes === 1) renewed.push(r.session_id)
      }
      return { renewed, expired }
    })
    .immediate()
}

// A destination is reserved only when it is a new import: no session row yet, or our own pending
// destination freeze for this same transfer. An existing session with any history or owner is never frozen.
function reserveDestination(db: Database, target: string, id: string): void {
  const sess = db.query("select 1 as x from sessions where id = ?").get(target)
  if (!sess) {
    freeze(db, target, id, "destination")
    return
  }
  const fr = db.query("select transfer_id, role from transfer_freezes where session_id = ?").get(target) as {
    transfer_id: string
    role: string
  } | null
  if (fr?.role === "destination" && fr.transfer_id === id) return
  if (fr) throw new Error("target session is frozen by another transfer")
  throw new Error("target session already exists; stage requires a fresh new-session")
}

function prepare(db: Database, source: string, id: string) {
  if (!source || !id) throw new Error("usage: harness transfer prepare <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      assertLeaseTransferable(db, source, Date.now())
      if (db.query("select 1 as x from transfers_source where id = ?").get(id))
        throw new Error(`transfer already exists: ${id}`)
      if (db.query("select 1 as x from transfer_freezes where session_id = ?").get(source))
        throw new Error(`session is already frozen: ${source}`)
      const child = db
        .query(
          `select w.id from workers w
           where w.parent_session_id = ? and w.finished_at is null
             and (w.worker_session_id is null or not exists (
               select 1 from sessions s where s.id = w.worker_session_id and s.ended_at is not null
             ))
           limit 1`,
        )
        .get(source) as { id: string } | null
      if (child) throw new Error("source session has an active worker; stop it before transfer")
      const selfWorker = db
        .query(
          `select w.id from workers w
           where w.worker_session_id = ? and coalesce(w.parent_session_id, '') != w.worker_session_id
             and w.finished_at is null
             and not exists (select 1 from sessions s where s.id = ? and s.ended_at is not null)
           limit 1`,
        )
        .get(source, source) as { id: string } | null
      if (selfWorker) throw new Error("an active worker session cannot transfer")

      const ws = db
        .query(
          "select id, title, objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
        )
        .get(source) as { id: string; title: string | null; objective: string | null } | null
      const steps = ws
        ? (db
            .query("select text, state from workstream_steps where workstream_id = ? order by position, id")
            .all(ws.id) as { text: string | null; state: string | null }[])
        : []
      const payload: Payload = {
        title: ws?.title ?? null,
        objective: ws?.objective ?? null,
        steps: steps.map((s) => ({ text: s.text ?? "", state: s.state || "todo" })),
      }
      const ownedWts = db
        .query(
          "select path, workstream_id from worktrees where session_id = ? and state = 'active' and removed_at is null order by created_at desc, id desc",
        )
        .all(source) as { path: string | null; workstream_id: string | null }[]
      if (ownedWts.length > 1)
        throw new Error("source session owns multiple active worktrees; resolve them before transfer")
      const candidate = ownedWts[0] ?? null
      const related =
        candidate &&
        (ws ? candidate.workstream_id === null || candidate.workstream_id === ws.id : candidate.workstream_id === null)
      const worktree = candidate && related && candidate.path ? resolve(candidate.path) : null

      const preimage = randomBytes(32).toString("hex")
      const commitment = commit(id, preimage)
      const keys = newKeyPair()
      const now = Date.now()
      db.query(
        `insert into transfers_source(id, source_session_id, token, commitment, preimage, payload_json, worktree, verify_key, signing_key, state, created_at)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?)`,
      ).run(
        id,
        source,
        commitment,
        commitment,
        preimage,
        JSON.stringify(payload),
        worktree,
        keys.publicKey,
        keys.privateKey,
        now,
      )
      freeze(db, source, id, "source")
      return {
        version: 1,
        transferId: id,
        token: commitment,
        commitment,
        verificationKey: keys.publicKey,
        payload,
        worktree,
      }
    })
    .immediate()
}

function stage(db: Database, target: string, id: string, worktreeArg: string, input: string) {
  if (!target || !id || !worktreeArg)
    throw new Error("usage: harness transfer stage <new-session> <transfer-id> <worktree>")
  const existing = db.query("select target_session_id, state from transfers_stage where id = ?").get(id) as {
    target_session_id: string
    state: string
  } | null
  if (existing) {
    if (existing.target_session_id !== target) reserveDestination(db, target, id)
    throw new Error(`transfer already staged: ${id}`)
  }
  if (db.query("select 1 as x from transfers_stage where target_session_id = ?").get(target)) {
    throw new Error("target session already has a staged transfer")
  }
  // Reserve a fresh destination or keep our own pending destination frozen before validating the request.
  reserveDestination(db, target, id)

  const p = parseObject(input, "prepare JSON on stdin")
  if (p.version !== undefined && p.version !== 1) throw new Error("unsupported prepare version")
  if (p.transferId !== id) throw new Error("prepare transfer id does not match")
  if (typeof p.token !== "string" || !p.token) throw new Error("prepare token is missing")
  if (typeof p.commitment !== "string" || !p.commitment) throw new Error("prepare commitment is missing")
  if (!same(p.token, p.commitment)) throw new Error("prepare token does not match commitment")
  const verificationKey = requireString(p.verificationKey, "prepare verification key")
  try {
    createPublicKey(verificationKey)
  } catch {
    throw new Error("prepare verification key is invalid")
  }
  if (p.worktree !== undefined && p.worktree !== null && typeof p.worktree !== "string")
    throw new Error("prepare worktree must be a string or null")
  const payload = normalizePayload(p.payload)

  const wtAbs = resolve(worktreeArg)
  const owned = db.query("select session_id from worktrees where path = ?").get(wtAbs) as {
    session_id: string | null
  } | null
  if (owned && owned.session_id && owned.session_id !== target) throw new Error("worktree belongs to another session")

  const challenge = randomBytes(32).toString("hex")
  const destination = newKeyPair()
  const base = {
    transferId: id,
    commitment: p.commitment,
    target,
    worktree: wtAbs,
    challenge,
    destinationKey: destination.publicKey,
  }
  const signature = signText(stageMessage(base), destination.privateKey)
  const now = Date.now()
  db.transaction(() => {
    db.query(
      `insert into transfers_stage(id, target_session_id, worktree, commitment, payload_json, verify_key, challenge, destination_key, destination_private_key, state, created_at)
       values(?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)`,
    ).run(
      id,
      target,
      wtAbs,
      p.commitment,
      JSON.stringify(payload),
      verificationKey,
      challenge,
      destination.publicKey,
      destination.privateKey,
      now,
    )
  }).immediate()
  return { v: 1, ...base, verificationKey, signature }
}

function verifyStageConfirmation(id: string, row: SourceRow, input: string): StageConfirmation {
  const s = parseObject(input, "stage JSON on stdin")
  if (s.v !== undefined && s.v !== 1) throw new Error("unsupported stage version")
  const transferId = requireString(s.transferId, "stage transfer id")
  if (transferId !== id) throw new Error("stage transfer id does not match")
  const commitment = requireString(s.commitment, "stage commitment")
  if (!same(commitment, row.commitment)) throw new Error("stage commitment does not match")
  const verificationKey = requireString(s.verificationKey, "stage verification key")
  if (!same(verificationKey, row.verify_key)) throw new Error("stage verification key does not match")
  const target = requireString(s.target, "stage target")
  const worktree = requireString(s.worktree, "stage worktree")
  const challenge = requireString(s.challenge, "stage challenge")
  const destinationKey = requireString(s.destinationKey, "stage destination key")
  const signature = requireString(s.signature, "stage signature")
  const base = { transferId: id, commitment, target, worktree, challenge, destinationKey }
  if (!verifyText(stageMessage(base), signature, destinationKey)) throw new Error("stage signature is invalid")
  return { ...base, confirmation: JSON.stringify([destinationKey, challenge]) }
}

function release(db: Database, source: string, id: string, input: string) {
  if (!source || !id) throw new Error("usage: harness transfer release <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      const row = db
        .query("select * from transfers_source where id = ? and source_session_id = ?")
        .get(id, source) as SourceRow | null
      if (!row) throw new Error(`transfer not found for source: ${id}`)
      if (row.state === "cancelled") throw new Error("transfer was cancelled before release")
      const stage = verifyStageConfirmation(id, row, input)
      if (row.state === "released") {
        if (!row.confirmation || !row.receipt_json) throw new Error("transfer release confirmation is missing")
        if (!same(row.confirmation, stage.confirmation))
          throw new Error("transfer already released with a different confirmation")
        return JSON.parse(row.receipt_json)
      }
      assertLeaseTransferable(db, source, Date.now())
      const base = {
        transferId: id,
        commitment: row.commitment,
        preimage: row.preimage,
        destinationKey: stage.destinationKey,
        challenge: stage.challenge,
        verificationKey: row.verify_key,
      }
      const receipt = { v: 1, ...base, signature: signText(receiptMessage(base), row.signing_key) }
      const now = Date.now()
      const changed = db
        .query(
          "update transfers_source set state = 'released', released_at = ?, confirmation = ?, receipt_json = ? where id = ? and state = 'prepared'",
        )
        .run(now, stage.confirmation, JSON.stringify(receipt), id).changes
      if (changed !== 1) throw new Error("transfer release state changed")
      // The source stays frozen after release; only activate on the destination moves ownership.
      freeze(db, source, id, "source")
      return receipt
    })
    .immediate()
}

function cancel(db: Database, source: string, id: string) {
  if (!source || !id) throw new Error("usage: harness transfer cancel <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      const row = db
        .query("select * from transfers_source where id = ? and source_session_id = ?")
        .get(id, source) as SourceRow | null
      if (!row) throw new Error(`transfer not found for source: ${id}`)
      if (row.state === "released") throw new Error("transfer already released; source cannot reopen")
      if (row.state === "cancelled") return { transferId: id, cancelled: true }
      db.query(
        "update transfers_source set state = 'cancelled', cancelled_at = ? where id = ? and state = 'prepared'",
      ).run(Date.now(), id)
      db.query("delete from transfer_freezes where session_id = ? and transfer_id = ? and role = 'source'").run(
        source,
        id,
      )
      return { transferId: id, cancelled: true }
    })
    .immediate()
}

function activate(db: Database, target: string, id: string, input: string) {
  if (!target || !id) throw new Error("usage: harness transfer activate <new-session> <transfer-id>")
  const row = db.query("select * from transfers_stage where id = ?").get(id) as StageRow | null
  if (!row) throw new Error(`transfer not staged on this ledger: ${id}`)
  if (row.target_session_id !== target) throw new Error("transfer is staged for another session")
  const receipt = parseObject(input, "release receipt JSON on stdin")
  if (receipt.v !== undefined && receipt.v !== 1) throw new Error("unsupported receipt version")
  if (receipt.transferId !== id) throw new Error("receipt transfer id does not match")
  const preimage = requireString(receipt.preimage, "receipt preimage")
  const commitment = requireString(receipt.commitment, "receipt commitment")
  if (!same(commitment, row.commitment)) throw new Error("receipt commitment does not match")
  if (!same(commit(id, preimage), row.commitment)) throw new Error("receipt preimage does not match commitment")
  const destinationKey = requireString(receipt.destinationKey, "receipt destination key")
  if (!same(destinationKey, row.destination_key))
    throw new Error("receipt destination key does not match staged identity")
  const challenge = requireString(receipt.challenge, "receipt challenge")
  if (!same(challenge, row.challenge)) throw new Error("receipt challenge does not match staged identity")
  const verificationKey = requireString(receipt.verificationKey, "receipt verification key")
  if (!same(verificationKey, row.verify_key)) throw new Error("receipt verification key does not match")
  const signature = requireString(receipt.signature, "receipt signature")
  const signed = { transferId: id, commitment, preimage, destinationKey, challenge, verificationKey }
  if (!verifyText(receiptMessage(signed), signature, row.verify_key)) throw new Error("receipt signature is invalid")
  if (row.state === "activated") {
    return { activated: true, transferId: id, workstreamId: row.workstream_id, worktree: row.worktree }
  }
  const payload = normalizePayload(JSON.parse(row.payload_json))
  ensureSessionRow(db, target)
  return db
    .transaction(() => {
      const fr = db.query("select transfer_id, role from transfer_freezes where session_id = ?").get(target) as {
        transfer_id: string
        role: string
      } | null
      if (!fr || fr.role !== "destination" || fr.transfer_id !== id) {
        throw new Error("destination freeze is missing or does not match this transfer")
      }
      const now = Date.now()
      const wsId = ulid()
      const repo =
        (db.query("select repo from sessions where id = ?").get(target) as { repo: string | null } | null)?.repo ?? null
      db.query(
        "insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)",
      ).run(wsId, target, repo, payload.title, payload.objective, now)
      payload.steps.forEach((s, i) => {
        db.query("insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, ?, ?, ?)").run(
          ulid(),
          wsId,
          i + 1,
          s.text,
          s.state,
        )
      })
      const existingWt = db.query("select id, session_id from worktrees where path = ?").get(row.worktree) as {
        id: string
        session_id: string | null
      } | null
      if (existingWt) {
        if (existingWt.session_id && existingWt.session_id !== target)
          throw new Error("worktree belongs to another session")
        db.query(
          "update worktrees set workstream_id = ?, session_id = ?, state = 'active', removed_at = null, repo = coalesce(repo, ?) where id = ?",
        ).run(wsId, target, repo, existingWt.id)
      } else {
        db.query(
          "insert into worktrees(id, workstream_id, session_id, repo, path, branch, state, sync_state, created_at) values(?, ?, ?, ?, ?, null, 'active', null, ?)",
        ).run(ulid(), wsId, target, repo, row.worktree, now)
      }
      const changed = db
        .query(
          "update transfers_stage set state = 'activated', activated_at = ?, workstream_id = ? where id = ? and target_session_id = ? and state = 'staged'",
        )
        .run(now, wsId, id, target).changes
      if (changed !== 1) throw new Error("transfer activation state changed")
      db.query("delete from transfer_freezes where session_id = ? and transfer_id = ? and role = 'destination'").run(
        target,
        id,
      )
      const epoch = randomBytes(16).toString("hex")
      db.query(
        `insert into transfer_leases(session_id, transfer_id, epoch, state, expires_at, created_at, renewed_at, reclaimed_at)
         values(?, ?, ?, 'active', ?, ?, null, null)
         on conflict(session_id) do update set transfer_id = excluded.transfer_id, epoch = excluded.epoch,
           state = 'active', expires_at = excluded.expires_at, created_at = excluded.created_at,
           renewed_at = null, reclaimed_at = null`,
      ).run(target, id, epoch, now + LEASE_MS, now)
      return { activated: true, transferId: id, workstreamId: wsId, worktree: row.worktree }
    })
    .immediate()
}

function checkArg(a: string, max = 512): void {
  if (typeof a !== "string" || !a || a.length > max || a.includes("\0") || /[\r\n]/.test(a))
    throw new Error("invalid transfer argument")
}

function requireArgs(rest: string[], count: number, usage: string): void {
  if (rest.length !== count) throw new Error(`usage: ${usage}`)
  const limits = [512, 512, 4096, 4096]
  for (let i = 0; i < count; i++) checkArg(rest[i]!, limits[i])
}

const USAGE =
  "harness transfer prepare <session> <id> | stage <new-session> <id> <worktree> | release <session> <id> | activate <new-session> <id> | cancel <session> <id> | lease-status <session> | renew <session> <epoch> | reclaim <session> <epoch>"

export function runTransfer(args: string[], input: string): unknown {
  if (!Array.isArray(args)) throw new Error(`usage: ${USAGE}`)
  const [verb, ...rest] = args
  if (typeof input !== "string") throw new Error("transfer input must be text")
  const db = openLedger()
  try {
    switch (verb) {
      case "prepare":
        requireArgs(rest, 2, "harness transfer prepare <session> <id>")
        return prepare(db, rest[0]!, rest[1]!)
      case "stage":
        requireArgs(rest, 3, "harness transfer stage <new-session> <id> <worktree>")
        return stage(db, rest[0]!, rest[1]!, rest[2]!, input)
      case "release":
        requireArgs(rest, 2, "harness transfer release <session> <id>")
        return release(db, rest[0]!, rest[1]!, input)
      case "activate":
        requireArgs(rest, 2, "harness transfer activate <new-session> <id>")
        return activate(db, rest[0]!, rest[1]!, input)
      case "cancel":
        requireArgs(rest, 2, "harness transfer cancel <session> <id>")
        return cancel(db, rest[0]!, rest[1]!)
      case "lease-status":
        requireArgs(rest, 1, "harness transfer lease-status <session>")
        return leaseStatus(db, rest[0]!)
      case "renew":
        requireArgs(rest, 2, "harness transfer renew <session> <epoch>")
        return renewLease(db, rest[0]!, rest[1]!)
      case "reclaim":
        requireArgs(rest, 2, "harness transfer reclaim <session> <epoch>")
        return reclaimLease(db, rest[0]!, rest[1]!)
      default:
        throw new Error(`usage: ${USAGE}`)
    }
  } finally {
    db.close()
  }
}
