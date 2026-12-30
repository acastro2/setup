// orchestrate.ts — the autoresearch safety gate.
//
//   screen-cmd <shell-string>  → "ok" exit 0 | "refuse" exit 1 safety gate
//
// Run before any derived or persisted shell command is executed. Prints "ok"
// to allow, "refuse" to block. Pure and CI-usable via exit codes.

// Exact [[:space:]] set (excluding \n) in GNU grep/awk under C.UTF-8.
const SP = "\\t\\x0b\\x0c\\r \\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000";
const RE_CNTRL = /[\x00-\x08\x0b-\x1f\x7f]/;
const RE_SCAN_DELIM = new RegExp(`[${SP}\\n;&|()<>]`);
const RE_ALL_SPACE = new RegExp(`[${SP}\\n]`, "g");
const RE_SP_PLUS = new RegExp(`[${SP}]+`);

const RE_LIVE_EXPANSION = new RegExp("`|\\$(?:$|[^\"" + SP + "])");
const RE_BRACE_LIST = new RegExp(`\\{[^${SP}{}]*(?:,|\\.\\.)[^${SP}{}]*\\}`);

const RE_REDIRECT = new RegExp(`[0-9]*[<>]+[&|]?[${SP}]*[^${SP};&|(){}<>]*`, "g");
const RE_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const RE_RESERVED = /^(?:if|then|else|elif|do|while|until|!)$/;
const RE_LAUNCHER =
  /^(?:sudo|doas|env|exec|command|builtin|nohup|time|nice|ionice|timeout|xargs|stdbuf|chrt|taskset|eval)$/;

const CMD_START = `(?:^|[${SP};&|(){\`\\\\$<>])`;
const CMD_PATH = `(?:[^${SP};&|(){\`<>]*/)?`;
const CMD_END = `(?:[${SP};&|()<>]|$)`;
const INTERP = "(?:sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)";
const INTERP_XARGS = "(?:sh|bash|zsh|dash|ksh|python[0-9.]*|perl|ruby|node|php)";

const RE_NESTED_SHELL = new RegExp(
  `(?:^|[${SP};&|(){\`<>])${CMD_PATH}(?:eval|sh|bash|zsh|dash|ksh|fish|source|su)${CMD_END}`,
);
const RE_DOT_BUILTIN = new RegExp(`(?:^|[;&|(){\`])[${SP}]*\\.[${SP}]`);
const RE_ENV_SPLIT = new RegExp(
  `(?:^|[${SP};&|(){\`<>])${CMD_PATH}env(?:[${SP}]+[^${SP};&|()<>]+)*[${SP}]+(?:-[a-zA-Z]*S|--split-string)`,
);

const RE_RM = new RegExp(`${CMD_START}${CMD_PATH}rm${CMD_END}`);
const RE_RM_REC = new RegExp(`(?:^|[${SP}])-[a-zA-Z]*[rR]|(?:^|[${SP}])--r(?:e(?:c(?:u(?:r(?:s(?:i(?:ve?)?)?)?)?)?)?)?(?:[^\\p{L}\\p{N}_-]|$)`, "u");
const RE_RM_FORCE = new RegExp(`(?:^|[${SP}])-[a-zA-Z]*[fF]|(?:^|[${SP}])--f(?:o(?:r(?:ce?)?)?)?(?:[^\\p{L}\\p{N}_-]|$)`, "u");

const RE_CURL_PIPE = new RegExp(`(?:curl|wget)[^|]*\\|[${SP}]*(?:[^${SP}]*/)?${INTERP}${CMD_END}`);
const RE_CURL_LAUNCHER = new RegExp(`(?:curl|wget)[^|]*\\|[${SP}]*(?:sudo|doas|env|exec|command|nohup|time)(?:[${SP}]+[^${SP}|]+)*[${SP}]+(?:[^${SP}]*/)?${INTERP}${CMD_END}`);
const RE_PROC_SUB = new RegExp(`(?:${INTERP}|source|\\.)[${SP}]+(?:<[${SP}]*)?<\\([${SP}]*(?:curl|wget)`);
const RE_CMD_SUB = new RegExp(`(?:${INTERP}(?:[${SP}]+(?:[^${SP};&|]|[<>]&|&>)+)*[${SP}]+-[a-zA-Z]*c[a-zA-Z]*|eval)[${SP}]+["']?(?:\\$\\(|\`)[${SP}]*(?:curl|wget)`);
const RE_CURL_XARGS = new RegExp(`(?:curl|wget)[^|]*\\|.*xargs.*[${SP}](?:[^${SP}]*/)?${INTERP_XARGS}${CMD_END}`);
const RE_NC_PIPE = new RegExp(`\\|[${SP}]*(?:[^${SP}]*/)?(?:nc|ncat|netcat)${CMD_END}`);

const RE_RAW_DEV = new RegExp(`(?:of=|>[${SP}]*)/dev/(?:sd|hd|vd|nvme|disk|mapper|loop|xvd|mmcblk|md|dm-)`);
const RE_MKFS = new RegExp(`${CMD_START}${CMD_PATH}(?:mkfs|mke2fs)`);
const RE_FIND = new RegExp(`${CMD_START}${CMD_PATH}find${CMD_END}`);
const RE_FIND_DELETE = new RegExp(`[${SP}]-delete${CMD_END}`);
const RE_SHRED = new RegExp(`${CMD_START}${CMD_PATH}shred${CMD_END}`);
const RE_TRUNCATE = new RegExp(`${CMD_START}${CMD_PATH}truncate${CMD_END}`);
const RE_TRUNCATE_ZERO = new RegExp(`(?:-s[${SP}]*0|--size[${SP}]*=?[${SP}]*0)${CMD_END}`);
const RE_CHMOD = new RegExp(`${CMD_START}${CMD_PATH}chmod${CMD_END}`);
const RE_CHMOD_REC = new RegExp(`(?:-R|--recursive)${CMD_END}`);
const RE_CHMOD_ZERO = new RegExp(`(?:^|[${SP}])(?:000|00|0)${CMD_END}`);

const RE_AWS_KEY = /AKIA[0-9A-Z]{16}/;
const RE_PASSWORD = new RegExp(`PASSWORD[${SP}]*=`);
const RE_PRIVATE_KEY = /BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY/;

const RE_PG_SCHEME = /postgres(?:ql)?:\/\//g;
const RE_PG_UNSAFE_CHAR = new RegExp(`postgres(?:ql)?://[^${SP};|<>()]*[%,#\\\\]`);
const RE_PG_UNSAFE_QUERY = new RegExp(`postgres(?:ql)?://[^${SP};|<>()]*[?&](?:host|hostaddr|dbname|service)=`, "i");
const RE_PG_EMPTY_HOST = new RegExp(`postgres(?:ql)?://(?:[${SP};&|<>()"'\`]|$)`);
const RE_PG_QUOTED_SPACE = new RegExp(`["']postgres(?:ql)?://[^"']*[${SP}]`);
const RE_PG_INNER_QUOTE = new RegExp(`postgres(?:ql)?://[^${SP};&|<>()]*["'\`][^${SP};&|<>()"'\`]`);
const RE_PG_URL_1 = new RegExp(`postgres(?:ql)?://[^${SP};&|<>()"'\`]+`, "g");
const RE_PG_URL_2 = new RegExp(`postgres(?:ql)?://(?:[^${SP}/@]*@)?[^${SP};&|<>()"'\`]+`, "g");
const RE_DB_HOST_PLAIN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const RE_DB_NAME_SAFE = /(?:_test|_ci)$/;

function splitGrepLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function grepLines(text: string, re: RegExp): boolean {
  for (const line of splitGrepLines(text)) {
    if (re.test(line)) return true;
  }
  return false;
}

function scanQuotes(cmd: string): { live: string; unquoted: string; parts: string[] } {
  const chars = Array.from(cmd);
  let q = "";
  let a = "";
  let b = "";
  let part = "";
  let hadQ = false;
  const parts: string[] = [];

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (q === "'") {
      if (c === "'") {
        q = "";
        a += c;
        b += c;
      } else {
        part += c;
      }
      continue;
    }
    if (c === "\\") {
      i++;
      const nc = chars[i] ?? "";
      a += "_";
      if (q === "") {
        b += "_";
        part += nc;
      } else {
        part += c + nc;
      }
      continue;
    }
    if (q === '"') {
      a += c;
      if (c === '"') {
        q = "";
        b += c;
      } else {
        part += c;
      }
      continue;
    }
    if (c === "$" && chars[i + 1] === '"') a += "`";
    if (c === "'" || c === '"') {
      q = c;
      hadQ = true;
      a += c;
      b += c;
      continue;
    }
    if (RE_SCAN_DELIM.test(c)) {
      if (hadQ) {
        parts.push(part);
        hadQ = false;
      }
      part = "";
    } else {
      part += c;
    }
    a += c;
    b += c;
  }
  if (hadQ) parts.push(part);
  return { live: a, unquoted: b, parts };
}

function hasGlobCommandName(unquoted: string): boolean {
  for (const rawLine of splitGrepLines(unquoted)) {
    const line = rawLine.replace(RE_REDIRECT, " ");
    for (const seg of line.split(/[;&|(){}<>]/)) {
      let launched = false;
      for (const x of seg.split(RE_SP_PLUS)) {
        if (x === "" || RE_ASSIGN.test(x) || x.startsWith("-") || /^[0-9]+$/.test(x)) continue;
        if (RE_RESERVED.test(x)) continue;
        const slash = x.lastIndexOf("/");
        const y = slash === -1 ? x : x.slice(slash + 1);
        if (RE_LAUNCHER.test(y)) {
          launched = true;
          continue;
        }
        if (x === "[" || x === "[[") break;
        if (/[*?[]/.test(x)) return true;
        if (!launched) break;
      }
    }
  }
  return false;
}

function checkPostgresUrls(cmd: string, bare: string): boolean {
  const seenUrls = (bare.match(RE_PG_SCHEME) ?? []).length;
  const plainUrls = (cmd.match(RE_PG_SCHEME) ?? []).length;
  if (seenUrls !== plainUrls) return false;
  if (plainUrls === 0) return true;

  if (
    grepLines(cmd, RE_PG_UNSAFE_CHAR) ||
    grepLines(cmd, RE_PG_UNSAFE_QUERY) ||
    grepLines(cmd, RE_PG_EMPTY_HOST) ||
    grepLines(cmd, RE_PG_QUOTED_SPACE) ||
    grepLines(cmd, RE_PG_INNER_QUOTE)
  ) {
    return false;
  }

  const urls: string[] = [];
  const lines = splitGrepLines(cmd);
  for (const re of [RE_PG_URL_1, RE_PG_URL_2]) {
    for (const line of lines) {
      for (const m of line.matchAll(re)) urls.push(m[0]);
    }
  }

  for (const url of urls) {
    const rest = url.slice(url.indexOf("://") + 3);
    const slashIdx = rest.indexOf("/");
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    if (/.*@.*@/.test(authority)) return false;
    if (/[?#].*@/.test(authority)) return false;
    const atIdx = authority.lastIndexOf("@");
    let dbHost = atIdx === -1 ? authority : authority.slice(atIdx + 1);
    let dbPath = dbHost.includes("?") ? "" : rest.slice(authority.length);
    dbHost = dbHost.replace(/[:?].*$/, "");
    dbPath = dbPath.replace(/\?.*$/, "");
    const dbName = dbPath.startsWith("/") ? dbPath.slice(1) : dbPath;
    if (/[\${}*\[~]/.test(dbName)) return false;

    const hostOk =
      dbHost === "localhost" || dbHost === "127.0.0.1" || RE_DB_HOST_PLAIN.test(dbHost);
    if (!hostOk && !RE_DB_NAME_SAFE.test(dbName)) return false;
  }
  return true;
}

export function screenCmd(cmd: string): "ok" | "refuse" {
  if (RE_CNTRL.test(cmd) || cmd.includes("\\\n")) return "refuse";

  const bare = cmd
    .replace(/["'\\]/g, "")
    .replace(/\$\{IFS\}/g, " ")
    .replace(/\$IFS/g, " ")
    .replace(/[{},]/g, " ");

  const { live, unquoted, parts } = scanQuotes(cmd);
  if (grepLines(live, RE_LIVE_EXPANSION) || grepLines(unquoted, RE_BRACE_LIST)) return "refuse";
  if (hasGlobCommandName(unquoted)) return "refuse";

  if (grepLines(bare, RE_NESTED_SHELL) || grepLines(bare, RE_DOT_BUILTIN)) {
    if (cmd.includes("\\$") || cmd.includes("\\`")) return "refuse";
    for (const part of parts) {
      if (part.replace(RE_ALL_SPACE, "").length === 0) continue;
      if (screenCmd(part) !== "ok") return "refuse";
    }
  }

  if (grepLines(bare, RE_ENV_SPLIT)) return "refuse";

  if (grepLines(bare, RE_RM)) {
    if (grepLines(bare, RE_RM_REC) && grepLines(bare, RE_RM_FORCE)) return "refuse";
  }

  if (
    grepLines(bare, RE_CURL_PIPE) ||
    grepLines(bare, RE_CURL_LAUNCHER) ||
    grepLines(bare, RE_PROC_SUB) ||
    grepLines(bare, RE_CMD_SUB) ||
    grepLines(bare, RE_CURL_XARGS) ||
    grepLines(bare, RE_NC_PIPE) ||
    grepLines(bare, RE_RAW_DEV) ||
    grepLines(bare, RE_MKFS) ||
    (grepLines(bare, RE_FIND) && grepLines(bare, RE_FIND_DELETE)) ||
    grepLines(bare, RE_SHRED) ||
    (grepLines(bare, RE_TRUNCATE) && grepLines(bare, RE_TRUNCATE_ZERO)) ||
    (grepLines(bare, RE_CHMOD) &&
      grepLines(bare, RE_CHMOD_REC) &&
      grepLines(bare, RE_CHMOD_ZERO)) ||
    cmd.includes(":(){ :|:") ||
    cmd.includes(":(){") ||
    RE_AWS_KEY.test(cmd) ||
    grepLines(cmd, RE_PASSWORD) ||
    RE_PRIVATE_KEY.test(cmd)
  ) {
    return "refuse";
  }

  if (!checkPostgresUrls(cmd, bare)) return "refuse";
  return "ok";
}

export function main(argv: string[], prog = process.argv[1] ?? "orchestrate.ts"): number {
  const [sub, ...rest] = argv;
  if (sub === "screen-cmd") {
    const cmd = rest[0];
    if (!cmd) {
      process.stderr.write("usage: screen-cmd <shell-string>\n");
      return 1;
    }
    const result = screenCmd(cmd);
    process.stdout.write(`${result}\n`);
    return result === "ok" ? 0 : 1;
  }
  process.stderr.write(`usage: ${prog} screen-cmd <shell-string>\n`);
  return 64;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
