// jev — playground client for Jev (TypeSafe System One) on OpenCode Zen.
// Jev returns typed answers, not prose. See --examples.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ENDPOINT = "https://opencode.ai/zen/v1/systemone";
const DEFAULT_MODEL = "jev-1.14";
const FREE_MODEL = "jev-1.13-free";
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

const USAGE = `jev — ask Jev typed questions, print the typed answers.

Usage:
  jev <request.json>           request JSON from a file
  jev -                        request JSON on stdin
  jev --raw <request.json>     print the raw API response only
  jev --model jev-1.13-free <f>  use the free model (rate-limited); default is jev-1.14 ($0.042/1M input, output free; falls back to jev-1.13-free on HTTP 402, as no jev-1.14-free exists)
  jev --examples               print three ready-to-run request bodies

Request body:
  {"state": "<text or JSON>", "questions": {"<id>": <question>, ...}}

Question types:
  {"type": "noul",   "instructions": "yes/no question"}
  {"type": "choice", "instructions": "pick one", "criteria": {"key": "meaning"}}
  {"type": "score",  "instructions": "rate it",  "criteria": ["low", "mid", "high"]}

Images (experimental; accepted by jev-1.13 and jev-1.14):
  "assets": {"<ref>": {"path": "/abs/pic.png"}}
  Write <ref> in the state, in instructions, or in criteria, inside backticks.
  The format comes from the file extension unless you set "format". The
  TypeSafe-Danger-Zone-Images header is sent for you. PNG or JPEG, 280 to 1568
  pixels per side, 16 MiB per file, and every asset must be referenced.

Key: the opencode-go credential in the OpenCode auth store. If the store key is
rejected with 401, jev retries once with $OPENCODE_API_KEY, so a rotated key
does not break the call. $JEV_API_KEY is ignored on purpose.
`;

const EXAMPLES = `# triage a build failure
{"state": "CI failed on a flaky network test. The feature code is unrelated.",
 "questions": {"blocks_ship": {"type": "noul",
               "instructions": "Is this failure a real blocker for shipping the feature?"}}}

# route a PR to a review lane
{"state": "PR 482 adds a DB migration and an index to a 40M-row table, touches auth middleware, and has no tests.",
 "questions": {"route": {"type": "choice",
                         "instructions": "Which review lane should this take?",
                         "criteria": {"lite": "Small, local, low risk",
                                      "standard": "Normal feature review",
                                      "critical": "Schema, auth, or data-loss risk"}},
               "needs_dba": {"type": "noul",
                             "instructions": "Does a DBA need to look at this before merge?"}}}

# score a customer request
{"state": "My order arrived late and the item is damaged. I want a refund. This is the third time.",
 "questions": {"frustration": {"type": "score",
                               "instructions": "How frustrated is the customer?",
                               "criteria": ["Calm", "Frustrated", "Very angry"]}}}
`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const jqAlt = <T>(a: unknown, b: T): unknown => (a !== undefined && a !== null && a !== false ? a : b);
const jqStr = (v: unknown): string => (v === undefined || v === null ? "null" : typeof v === "string" ? v : JSON.stringify(v));
const pyRepr = (s: string): string =>
  s.includes("'") && !s.includes('"') ? `"${s.replace(/\\/g, "\\\\")}"` : `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const fail = (msg: string, code: number): number => (process.stderr.write(`${msg}\n`), code);

function findOpencodeBin(home: string): string | null {
  const onPath = Bun.which("opencode");
  if (onPath) return onPath;
  const fallback = path.join(home, ".opencode/bin/opencode");
  try { accessSync(fallback, constants.X_OK); return statSync(fallback).isFile() ? fallback : null; } catch { return null; }
}

function resolveApiKey(): string | null {
  const home = process.env.HOME ?? "";
  let k = "";
  try {
    const auth = JSON.parse(readFileSync(path.join(home, ".local/share/opencode/auth.json"), "utf8")) as unknown;
    const entry = isRecord(auth) ? jqAlt(auth["opencode-go"], auth.opencode) : undefined;
    if (isRecord(entry)) {
      const val = jqAlt(entry.key, entry.access);
      if (val !== undefined && val !== null && val !== false) k = String(val);
    }
  } catch {}
  if (k !== "" && k !== "null") return k;
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY;

  const bin = findOpencodeBin(home);
  if (bin) {
    try {
      const res = Bun.spawnSync([bin, "auth", "export"], { stdout: "pipe", stderr: "ignore" });
      const items = res.exitCode === 0 ? (JSON.parse(Buffer.from(res.stdout).toString("utf8")) as unknown) : null;
      if (Array.isArray(items)) {
        for (const c of items) {
          if (isRecord(c) && c.integrationID === "opencode" && Boolean(c.active)) {
            const acc = isRecord(c.value) && c.value.access != null ? String(c.value.access).replace(/\n+$/, "") : "";
            if (acc !== "") return acc;
            break;
          }
        }
      }
    } catch {}
  }
  process.stderr.write("jev: no OpenCode Zen credential. Run: opencode auth login opencode-go\n");
  return null;
}

function expandAssets(assets: Record<string, unknown>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [ref, spec] of Object.entries(assets)) {
    if (!isRecord(spec)) return fail(`jev: asset ${pyRepr(ref)} must be an object`, 2), null;
    if ("data_base64" in spec) {
      out[ref] = { type: "image", format: "format" in spec ? spec.format : "png", data_base64: spec.data_base64 };
      continue;
    }
    const src = typeof spec.path === "string" ? spec.path : "";
    if (!src) return fail(`jev: asset ${pyRepr(ref)} needs a path or data_base64`, 2), null;
    let size: number;
    try {
      const st = statSync(src);
      if (!st.isFile()) return fail(`jev: asset ${pyRepr(ref)}: no such file: ${src}`, 2), null;
      size = st.size;
    } catch {
      return fail(`jev: asset ${pyRepr(ref)}: no such file: ${src}`, 2), null;
    }
    const rawFmt = typeof spec.format === "string" && spec.format ? spec.format : path.extname(src).replace(/^\.+/, "");
    const fmt = rawFmt.toLowerCase();
    if (fmt !== "png" && fmt !== "jpg" && fmt !== "jpeg")
      return fail(`jev: asset ${pyRepr(ref)}: format must be png, jpg, or jpeg, not ${pyRepr(fmt)}`, 2), null;
    if (size > MAX_IMAGE_BYTES)
      return fail(`jev: asset ${pyRepr(ref)}: ${size} bytes, over the 16 MiB image limit`, 2), null;
    let data: string;
    try { data = readFileSync(src).toString("base64"); } catch (e) {
      return fail(`jev: asset ${pyRepr(ref)}: cannot read ${src}: ${e instanceof Error ? e.message : String(e)}`, 2), null;
    }
    out[ref] = { type: "image", format: fmt, data_base64: data };
    process.stderr.write(`jev: ${ref} <- ${src} (${fmt}, ${size} bytes)\n`);
  }
  return out;
}

async function sendRequest(apiKey: string, payload: Record<string, unknown>, hasImages: boolean): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  if (hasImages) headers["TypeSafe-Danger-Zone-Images"] = "true";
  // Trailing newline matches `jq -c > payload_file` sent via `curl --data-binary`.
  const resp = await fetch(ENDPOINT, { method: "POST", headers, body: `${JSON.stringify(payload)}\n` });
  return { status: resp.status, body: await resp.text() };
}

function formatResponse(data: Record<string, unknown>): string {
  const u = isRecord(data.usage) ? data.usage : undefined;
  const lines = [`== ${jqStr(data.model)}  (in ${jqStr(jqAlt(u?.input_tokens, "?"))} / out ${jqStr(jqAlt(u?.output_tokens, "?"))} tokens)`];
  if (isRecord(data.answers)) {
    for (const [k, v] of Object.entries(data.answers)) {
      if (isRecord(v) && v.type === "noul") {
        lines.push(`${k}\t${jqStr(v.noul)}  yes-probability`);
      } else if (isRecord(v) && v.type === "choice") {
        lines.push(`${k}\t${jqStr(v.choice)}  confidence ${jqStr(v.confidence)}`);
      } else if (isRecord(v) && v.type === "score") {
        const entries = v.legend && typeof v.legend === "object" ? Object.entries(v.legend as Record<string, unknown>) : [];
        const legend = entries.map(([lk, lv]) => `${lk}=${jqStr(lv)}`).join(" ");
        lines.push(`${k}\t${jqStr(v.score)}  confidence ${jqStr(v.confidence)}  legend ${legend}`);
      } else {
        lines.push(`${k}\t${JSON.stringify(v)}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function main(argv: string[]): Promise<number> {
  let model = DEFAULT_MODEL, forceModel = false, raw = false, src = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--model") {
      const val = argv[++i];
      if (!val) return fail("jev: --model needs a value", 1);
      model = val; forceModel = true;
    } else if (arg.startsWith("--model=")) {
      model = arg.slice(8); forceModel = true;
    } else if (arg === "--raw") {
      raw = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE); return 0;
    } else if (arg === "--examples") {
      process.stdout.write(EXAMPLES); return 0;
    } else if (arg === "-") {
      src = "-";
    } else if (arg.startsWith("-")) {
      process.stderr.write(`jev: unknown option ${arg}\n${USAGE}`); return 2;
    } else {
      src = arg;
    }
  }

  if (!src) { process.stderr.write(USAGE); return 2; }
  if (src !== "-") {
    try { accessSync(src, constants.R_OK); } catch { return fail(`jev: cannot read ${src}`, 2); }
  }

  const key = resolveApiKey();
  if (key === null) return 1;

  const bodyText = src === "-" ? await Bun.stdin.text() : readFileSync(src, "utf8");
  let parsedBody: unknown;
  try { parsedBody = JSON.parse(bodyText); } catch { return fail("jev: request body is not valid JSON", 2); }
  if (parsedBody === null || parsedBody === false || !isRecord(parsedBody)) {
    return fail("jev: request body is not valid JSON", 2);
  }

  const payload: Record<string, unknown> = { ...parsedBody };
  payload.model = forceModel ? model : jqAlt(payload.model, model);

  let hasImages = false;
  if (isRecord(payload.assets) && Object.keys(payload.assets).length > 0) {
    const expanded = expandAssets(payload.assets);
    if (expanded === null) return 2;
    payload.assets = expanded;
    hasImages = true;
  }

  let activeKey = key;
  let { status, body } = await sendRequest(activeKey, payload, hasImages);

  const envKey = process.env.OPENCODE_API_KEY ?? "";
  if (status === 401 && envKey !== "" && envKey !== key) {
    process.stderr.write("jev: auth store key rejected (HTTP 401); retrying with $OPENCODE_API_KEY\njev: fix the store: opencode auth login opencode-go\n");
    activeKey = envKey;
    ({ status, body } = await sendRequest(activeKey, payload, hasImages));
  }
  if (status === 402 && !forceModel && (payload.model ?? "") !== FREE_MODEL) {
    process.stderr.write("jev: paid model returned HTTP 402; retrying once with jev-1.13-free\n");
    payload.model = FREE_MODEL;
    ({ status, body } = await sendRequest(activeKey, payload, hasImages));
  }
  if (status !== 200) { process.stderr.write(`jev: HTTP ${status}\n${body}\n`); return 1; }

  let parsedResp: unknown, validJson = false;
  if (!raw) {
    try { parsedResp = JSON.parse(body); validJson = parsedResp !== null && parsedResp !== false; } catch {}
  }
  if (raw || !validJson || !isRecord(parsedResp)) { process.stdout.write(`${body}\n`); return 0; }
  process.stdout.write(formatResponse(parsedResp));
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
