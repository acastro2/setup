/**
 * Compare every upstream-copied skill with its upstream. Read-only; needs `gh` signed in.
 *
 *   bun scripts/upstream_audit.ts               # one line per skill
 *   bun scripts/upstream_audit.ts --detail      # plus commits since, SKILL.md diff
 *   bun scripts/upstream_audit.ts archify peekaboo --json
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { pyCmp, splitLines } from "../../scripts/skillcheck/text";

const ROOT = path.resolve(import.meta.dir, "../../skills");
const PROG = path.basename(import.meta.filename);
const USAGE = `usage: ${PROG} [-h] [--detail] [--json] [skills ...]`;
const HELP = `${USAGE}

Compare every upstream-copied skill with its upstream. Read-only; needs \`gh\`
signed in.

positional arguments:
  skills      limit to these folders

options:
  -h, --help  show this help message and exit
  --detail    commits since our last change, SKILL.md diff
  --json      print JSON instead of a table`;

const UPSTREAMS: ReadonlyArray<readonly [string, string, string]> = [
  ["grilling", "mattpocock/skills", "skills/productivity/grilling"],
  ["codebase-design", "mattpocock/skills", "skills/engineering/codebase-design"],
  ["domain-modeling", "mattpocock/skills", "skills/engineering/domain-modeling"],
  ["improve-codebase-architecture", "mattpocock/skills", "skills/engineering/improve-codebase-architecture"],
  ["find-skills", "vercel-labs/skills", "skills/find-skills"],
  ["mcp-builder", "anthropics/skills", "skills/mcp-builder"],
  ["xlsx", "anthropics/skills", "skills/xlsx"],
  ["skill-creator/vendor/codex", "openai/skills", "skills/.system/skill-creator"],
  ["skill-creator/vendor/claude", "anthropics/skills", "skills/skill-creator"],
  ["peekaboo", "openclaw/Peekaboo", "skills/peekaboo"],
  ["archify", "tt-a1i/archify", "archify"],
  ["security-audit", "cloudflare/security-audit-skill", "skills/security-audit"],
  ["research/scripts", "uditgoenka/autoresearch", ".agents/skills/autoresearch/scripts"],
  ["unslop", "heydamir/unslop", "skills/unslop"],
  ["anatomy", "wheresryan22/anatomy", ""],
  ["cad", "earthtojake/text-to-cad", "skills/cad"],
  ["fea", "earthtojake/text-to-cad", "skills/fea"],
  ["untangle-codebase", "caldoai/skills", "skills/untangle-codebase"],
];

const SKIP_DIRS = new Set(["__pycache__", ".venv", "node_modules", "evals", "tests", ".pytest_cache"]);
const SKIP_PATHS = new Set<string>();

interface TreeInfo { branch: string; head: string; date: string; blobs: Record<string, string>; }
interface AuditRow {
  skill: string; repo: string; branch: string; head: string; head_date: string;
  same: number; differ: string[]; ours_only: string[]; upstream_only: string[];
  last_local_commit?: string;
  upstream_commits_since?: string[];
  skill_md_without_asking?: { upstream_only_lines: number; our_only_lines: number };
}

function gh(apiPath: string): unknown {
  const r = Bun.spawnSync(["gh", "api", apiPath], { stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? JSON.parse(r.stdout.toString("utf-8")) : null;
}

const trees = new Map<string, TreeInfo>();
function upstreamTree(repo: string): TreeInfo {
  const cached = trees.get(repo);
  if (cached) return cached;
  const repoObj = gh(`repos/${repo}`) as { default_branch: string };
  const branch = repoObj.default_branch;
  const head = gh(`repos/${repo}/commits/${branch}`) as { sha: string; commit: { committer: { date: string } } };
  const tree = gh(`repos/${repo}/git/trees/${head.sha}?recursive=1`) as { tree: Array<{ path: string; sha: string; type: string }> };
  const blobs: Record<string, string> = {};
  for (const e of tree.tree) if (e.type === "blob") blobs[e.path] = e.sha;
  const info: TreeInfo = { branch, head: head.sha.slice(0, 7), date: head.commit.committer.date.slice(0, 10), blobs };
  trees.set(repo, info);
  return info;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || SKIP_PATHS.has(path.relative(ROOT, full))) continue;
      walkFiles(full, out);
    } else if (e.isSymbolicLink()) {
      let pointsToDir = false;
      try { pointsToDir = statSync(full).isDirectory(); } catch { /* dangling link is a file, like os.walk */ }
      if (!pointsToDir) out.push(full);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function sourceDir(folder: string): string {
  const local = path.join(ROOT, folder);
  if (existsSync(local)) return local;
  return path.join(ROOT, ".build", folder);
}

function localBlobs(folder: string): Record<string, string> {
  const base = sourceDir(folder);
  const paths = walkFiles(base);
  if (paths.length === 0) return {};
  const r = Bun.spawnSync(["git", "hash-object", "--", ...paths], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git hash-object failed: ${r.stderr.toString("utf-8")}`);
  const shas = r.stdout.toString("utf-8").trim().split(/\s+/);
  const out: Record<string, string> = {};
  for (let i = 0; i < paths.length; i++) out[path.relative(base, paths[i])] = shas[i];
  return out;
}

const stripAsking = (text: string) =>
  text.replace(/\r\n?/g, "\n").replace(/\n## Asking\n\n[\s\S]*?\n\n/g, "\n");

/**
 * Count upstream-only (-) and our-only (+) lines matching difflib.unified_diff(..., n=0).
 * Its header filter drops every emitted line starting with "---" or "+++", including changed
 * lines whose content starts with "--" or "++".
 */
function diffCounts(a: readonly string[], b: readonly string[]): { upstream_only_lines: number; our_only_lines: number } {
  const b2j = new Map<string, number[]>();
  for (let j = 0; j < b.length; j++) {
    const list = b2j.get(b[j]);
    if (list) list.push(j);
    else b2j.set(b[j], [j]);
  }
  // SequenceMatcher(autojunk=True) drops popular b lines from the match index; matches still extend across them.
  if (b.length >= 200) {
    const ntest = Math.floor(b.length / 100) + 1;
    for (const [elt, idxs] of [...b2j]) if (idxs.length > ntest) b2j.delete(elt);
  }
  const findLongest = (alo: number, ahi: number, blo: number, bhi: number): [number, number, number] => {
    let besti = alo, bestj = blo, bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      const js = b2j.get(a[i]);
      if (js) {
        for (const j of js) {
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          next.set(j, k);
          if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
        }
      }
      j2len = next;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--; bestj--; bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };
  const matchedA = new Uint8Array(a.length);
  const matchedB = new Uint8Array(b.length);
  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  while (stack.length) {
    const [alo, ahi, blo, bhi] = stack.pop()!;
    const [i, j, k] = findLongest(alo, ahi, blo, bhi);
    if (k > 0) {
      for (let t = 0; t < k; t++) { matchedA[i + t] = 1; matchedB[j + t] = 1; }
      if (alo < i && blo < j) stack.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) stack.push([i + k, ahi, j + k, bhi]);
    }
  }
  let upstream_only_lines = 0, our_only_lines = 0;
  for (let i = 0; i < a.length; i++) if (!matchedA[i] && !a[i].startsWith("--")) upstream_only_lines++;
  for (let j = 0; j < b.length; j++) if (!matchedB[j] && !b[j].startsWith("++")) our_only_lines++;
  return { upstream_only_lines, our_only_lines };
}

function audit(folder: string, repo: string, relPath: string, detail: boolean): AuditRow {
  const { branch, head, date, blobs } = upstreamTree(repo);
  const prefix = relPath ? `${relPath}/` : "";
  const ours = localBlobs(folder);
  const theirs: Record<string, string> = {};
  for (const [p, s] of Object.entries(blobs)) {
    if (!p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    if (!relPath && !(rel in ours) && rel.includes("/")) continue;
    theirs[rel] = s;
  }
  const ourKeys = Object.keys(ours);
  const row: AuditRow = {
    skill: folder, repo, branch, head, head_date: date,
    same: ourKeys.filter((p) => theirs[p] === ours[p]).length,
    differ: ourKeys.filter((p) => p in theirs && theirs[p] !== ours[p]).sort(pyCmp),
    ours_only: ourKeys.filter((p) => !(p in theirs)).sort(pyCmp),
    upstream_only: Object.keys(theirs).filter((p) => !(p in ours)).sort(pyCmp),
  };
  if (detail && (row.differ.length || row.upstream_only.length)) {
    const log = Bun.spawnSync(["git", "-C", ROOT, "log", "-1", "--format=%cI", "--", folder], { stdout: "pipe", stderr: "pipe" });
    const since = log.stdout.toString("utf-8").trim();
    const query = `repos/${repo}/commits?sha=${branch}&per_page=100` + (since ? `&since=${since}` : "") + (relPath ? `&path=${relPath}` : "");
    const commits = (gh(query) as Array<{ sha: string; commit: { message: string } }> | null) ?? [];
    row.last_local_commit = since.slice(0, 10);
    row.upstream_commits_since = commits.map((c) => `${c.sha.slice(0, 7)} ${(splitLines(c.commit.message)[0] ?? "").slice(0, 80)}`);
    if (row.differ.includes("SKILL.md")) {
      const blob = gh(`repos/${repo}/contents/${prefix}SKILL.md?ref=${branch}`) as { content: string } | null;
      const up = blob ? Buffer.from(blob.content, "base64").toString("utf-8") : "";
      const mine = stripAsking(readFileSync(path.join(sourceDir(folder), "SKILL.md"), "utf-8"));
      row.skill_md_without_asking = diffCounts(splitLines(up), splitLines(mine));
    }
  }
  return row;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let detail = false, asJson = false;
  const skills: string[] = [], unknown: string[] = [];
  const longOptions = ["--help", "--detail", "--json"] as const;
  let positionalOnly = false, skillsClosed = false;
  for (const arg of argv) {
    if (!positionalOnly && arg === "--") {
      if (skillsClosed) unknown.push(arg);
      positionalOnly = true;
      continue;
    }
    if (positionalOnly || arg === "-" || !arg.startsWith("-") || /^-(?:\d+|\d*\.\d+)$/.test(arg)) {
      (skillsClosed ? unknown : skills).push(arg);
      continue;
    }
    // argparse consumes the variadic skills argument in one contiguous group.
    if (skills.length) skillsClosed = true;
    if (arg === "-h") { console.log(HELP); return 0; }
    const eqAt = arg.indexOf("=");
    const base = eqAt >= 0 ? arg.slice(0, eqAt) : arg;
    const eqVal = eqAt >= 0 ? arg.slice(eqAt + 1) : undefined;
    const flag = (longOptions as readonly string[]).includes(base)
      ? base
      : longOptions.find((opt) => opt.startsWith(base));
    if (!flag) { unknown.push(arg); continue; }
    if (eqVal !== undefined) {
      const shown = flag === "--help" ? "-h/--help" : flag;
      console.error(`${USAGE}\n${PROG}: error: argument ${shown}: ignored explicit argument '${eqVal}'`);
      return 2;
    }
    if (flag === "--help") { console.log(HELP); return 0; }
    if (flag === "--detail") detail = true;
    else asJson = true;
  }
  if (unknown.length) {
    console.error(`${USAGE}\n${PROG}: error: unrecognized arguments: ${unknown.join(" ")}`);
    return 2;
  }
  const rows = UPSTREAMS.filter(([f]) => skills.length === 0 || skills.includes(f)).map(([f, r, p]) => audit(f, r, p, detail));
  if (asJson) {
    console.log(JSON.stringify(rows, null, 1).replace(/[\x7f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
    return 0;
  }
  for (const r of rows) {
    console.log(`${r.skill.padEnd(32)} ${r.repo.padEnd(32)} ${r.head} ${r.head_date}  same=${r.same} differ=${r.differ.length} ours_only=${r.ours_only.length} upstream_only=${r.upstream_only.length}`);
    for (const key of ["differ", "ours_only", "upstream_only"] as const) {
      if (r[key].length) {
        const shown = r[key].length > 6 ? [...r[key].slice(0, 6), "..."] : r[key];
        console.log(`    ${key}: ${shown.join(", ")}`);
      }
    }
    if (r.upstream_commits_since) {
      console.log(`    upstream commits since ${r.last_local_commit || "ever"}: ${r.upstream_commits_since.length}`);
      for (const c of r.upstream_commits_since.slice(0, 5)) console.log(`      ${c}`);
    }
    if (r.skill_md_without_asking) {
      const d = r.skill_md_without_asking;
      console.log(`    SKILL.md minus Asking: ${d.upstream_only_lines} upstream-only lines, ${d.our_only_lines} ours-only`);
    }
  }
  return 0;
}

if (import.meta.main) process.exit(main());
