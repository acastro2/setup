#!/usr/bin/env bun
/**
 * Score a draft against Alex's measured voice fingerprint.
 *
 * usage: voice_check.py FILE --register {blog,docs,comms,exec,chat,spoken}
 * Exit 1 only when a blocker is found (em dash, banned phrase, stock closer,
 * shorthand, lowercase standalone i). Everything else is a warning.
 */
import fs from "node:fs";
import path from "node:path";

const PY_WS = "[\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const PY_W = "[\\p{L}\\p{N}_]";
const PY_B = `(?:(?<!${PY_W})(?=${PY_W})|(?<=${PY_W})(?!${PY_W}))`;
const PY_WS_SET = new Set([0x9, 0xa, 0xb, 0xc, 0xd, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]);
const isPyWs = (cp: number) => PY_WS_SET.has(cp) || (cp >= 0x2000 && cp <= 0x200a);
const pyStrip = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && isPyWs(s.codePointAt(a)!)) a += s.codePointAt(a)! > 0xffff ? 2 : 1;
  while (b > a) {
    const c = s.charCodeAt(b - 1);
    const cp = c >= 0xdc00 && c <= 0xdfff && b - 2 >= a ? s.codePointAt(b - 2)! : c;
    if (!isPyWs(cp)) break;
    b -= cp > 0xffff ? 2 : 1;
  }
  return s.slice(a, b);
};
const pySplit = (s: string) => { const t = pyStrip(s); return t ? t.split(new RegExp(`${PY_WS}+`, "u")) : []; };
const pySplitlines = (s: string) => {
  if (!s) return [];
  const parts = s.split(/\n|\v|\f|\x1c|\x1d|\x1e|\x85|\u2028|\u2029/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
};
const pyRe = (pat: string, flags = "") => {
  let out = "", inClass = false;
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "\\" && i + 1 < pat.length) {
      const n = pat[++i];
      if (n === "w") out += inClass ? "\\p{L}\\p{N}_" : PY_W;
      else if (n === "b" && !inClass) out += PY_B;
      else if (n === "s") out += inClass ? PY_WS.slice(1, -1) : PY_WS;
      else if (n === "S" && !inClass) out += `[^${PY_WS.slice(1, -1)}]`;
      else if (n === "A" && !inClass) out += "^";
      else out += "\\" + n;
    } else {
      if (ch === "[" && !inClass) inClass = true;
      else if (ch === "]" && inClass) inClass = false;
      out += ch;
    }
  }
  return new RegExp(out, flags.includes("u") ? flags : flags + "u");
};
const f64Buf = new ArrayBuffer(8);
const f64View = new Float64Array(f64Buf);
const u64View = new BigUint64Array(f64Buf);
const pyRound1 = (x: number): string => {
  // Exact IEEE-754 binary64 round-half-to-even to 1 decimal place (matches Python round(x, 1)).
  const neg = Object.is(x, -0) || x < 0;
  const abs = Math.abs(x);
  if (abs === 0) return (neg ? "-" : "") + "0.0";
  f64View[0] = abs;
  const bits = u64View[0], eb = Number((bits >> 52n) & 0x7ffn), fb = bits & ((1n << 52n) - 1n);
  const mant = eb === 0 ? fb : (1n << 52n) | fb, exp = eb === 0 ? -1074 : eb - 1075;
  let num = mant * 10n, den = 1n;
  if (exp >= 0) num <<= BigInt(exp); else den <<= BigInt(-exp);
  let q = num / den;
  const twoR = (num % den) << 1n;
  if (twoR > den || (twoR === den && (q & 1n) === 1n)) q += 1n;
  const d = q.toString().padStart(2, "0");
  return (neg ? "-" : "") + d.slice(0, -1) + "." + d.slice(-1);
};
const pyRepr = (s: string): string => {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === q) out += "\\" + q;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp !== 0x20 && /[\p{C}\p{Z}]/u.test(ch)) {
      out += cp <= 0xff ? `\\x${cp.toString(16).padStart(2, "0")}` : cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\U${cp.toString(16).padStart(8, "0")}`;
    } else out += ch;
  }
  return out + q;
};
const countRe = (pat: RegExp, text: string) => { let n = 0; for (const _ of text.matchAll(pat)) n++; return n; };

type Pattern = [RegExp, string];
const CALL_OFFER =
  "\\b(jump|hop|get) on a (quick )?call\\b|\\b(book|schedule|set up|grab) (a|some|those) (quick )?(calls?|meetings?)\\b" +
  "|\\bschedule some time\\b|\\blet['’]?s sync\\b|\\b(talk|chat|speak|discuss)( about)?( it| this| that)? (on|over) a (quick )?call\\b";

const BANNED: Pattern[] = ([
  ["—", "em dash"],
  ["here['’]?s the (thing|deal)", "here's the thing/deal"],
  ["\\bbut here['’]?s\\b", "but here's..."],
  ["\\bthe truth is\\b", "the truth is"],
  ["\\blet me be direct\\b", "let me be direct"],
  ["\\bfull disclosure\\b", "full disclosure"],
  ["\\bi['’]?ll be honest\\b", "I'll be honest"],
  ["\\bspoiler alert\\b", "spoiler alert"],
  ["\\blet['’]?s (dive|unpack|explore)\\b", "let's dive/unpack/explore"],
  ["\\bdive deep\\b", "dive deep"],
  ["\\bdelv(e|ing)\\b", "delve"],
  ["\\bleverag(e|es|ing)\\b", "leverage"],
  ["\\butiliz(e|es|ing)\\b", "utilize"],
  ["\\brobust\\b", "robust"],
  ["\\bcomprehensive\\b", "comprehensive"],
  ["\\bseamless(ly)?\\b", "seamless"],
  ["\\bstreamlin(e|ed|ing)\\b", "streamline"],
  ["\\bgame.?changer\\b", "game-changer"],
  ["\\bparadigm\\b", "paradigm"],
  ["\\bnavigat(e|ing) the\\b", "navigate the..."],
  ["\\bit['’]?s (important|worth) (to note|noting)\\b", "it's important to note"],
  ["\\bin today['’]?s\\b", "in today's..."],
  ["\\bever.evolving\\b", "ever-evolving"],
  ["\\b(elevate|empower|foster)(s|ed|ing)?\\b", "elevate/empower/foster"],
  ["\\blitmus\\b", "litmus"],
  ["\\bcutting.edge\\b", "cutting-edge"],
  ["\\bhere['’]?s what\\b", "here's what..."],
  ["\\bthis is where\\b", "this is where..."],
  ["\\banything else\\b", "stock closer: anything else"],
  ["\\bhappy to help\\b", "stock closer: happy to help"],
  ["\\bhope this helps\\b", "stock closer: hope this helps"],
  ["\\bfeel free to reach out\\b", "stock closer: feel free to reach out"],
  [CALL_OFFER, "call offer (Alex works async, never offer a call or meeting)"],
  ["(?<![\\w-])(quick q|wtv|plx|imho|imo|gimme|tho|ty|np|idk)(?![\\w-])", "abbreviated word (quick q, wtv, plx, imho, imo, gimme, tho, ty, np, idk)"],
] as [string, string][]).map(([p, l]) => [pyRe(p, "gi"), l]);

const OLD_SKILL_PHRASES: [string, string][] = [
  ["my bad", "\\bmy bad\\b"], ["was my miss", "\\bwas my miss\\b"], ["I promise", "\\bi promise\\b"],
  ["cool, but", "\\bcool, but\\b"], ["trust me", "\\btrust me\\b"], ["don't get me wrong", "\\bdon['’]t get me wrong\\b"],
  ["let me diagram that", "\\blet me diagram that\\b"], ["etc!", "\\betc!"], ["one quick tip", "\\bone quick tip\\b"],
];

const WARN_PHRASES: [RegExp, string, string[]][] = ([
  ["\\b(i|we)['’]ll\\b|\\b(you|we)['’]re\\b|\\bi['’]ve\\b", "contraction Alex rarely types (I'll, we'll, you're, we're, I've)", []],
  ["\\blets\\b(?! (you|me|us|him|her|them|it|the|a|users|people|teams)\\b)|\\bwhats\\b|\\bits (a|not|the|ok|fine|just|been|going)\\b", "typing slip (lets, whats, its for it is): Alex does not imitate typos", []],
  ["\\bok so\\b", "machine habit: 'ok so'", []],
  ["\\bhelp me\\b", "machine habit: 'help me'", []],
  ["\\bi want you to\\b", "machine habit: 'I want you to'", []],
  ["\\bexplain to me\\b", "machine habit: 'explain to me'", []],
  ["(?<!\\bor )\\bno\\?", "machine habit: tag question 'no?'", ["comms", "spoken"]],
  ...OLD_SKILL_PHRASES.map(([name, pat]): [string, string, string[]] => [pat, `old-skill phrase: '${name}'`, ["blog"]]),
] as [string, string, string[]][]).map(([p, l, skip]) => [pyRe(p, "gi"), l, skip]);

const BANNED_CS: Pattern[] = [[pyRe("(?<![\\w./-])i(?!\\w|\\.\\w|-\\w|/\\w|['’](?!\\w))", "g"), "lowercase standalone i"]];
const BANNED_SKIP: Record<string, string[]> = { "stock closer: anything else": ["spoken"] };
const SKIPPED_IN = Object.fromEntries(WARN_PHRASES.map(([, l, s]) => [l, s]));
const MIN_WORDS_FOR_RATES = 100;
const TARGETS: Record<string, Record<string, [number, number]>> = {
  blog:   { avg_sent: [14, 21], p90_sent: [28, 42], q: [30, 80], bang: [15, 70], paren: [60, 220], the_start_pct: [0, 10], one_line_para_pct: [0, 35], lower_start_pct: [0, 2] },
  docs:   { avg_sent: [8, 20], p90_sent: [14, 36], q: [0, 90], bang: [0, 20], paren: [20, 150], the_start_pct: [0, 12], one_line_para_pct: [0, 60], lower_start_pct: [0, 10] },
  comms:  { avg_sent: [8, 18], p90_sent: [14, 50], bang: [0, 250], paren: [0, 60], the_start_pct: [0, 10], lower_start_pct: [0, 2] },
  exec:   { avg_sent: [6, 20], p90_sent: [14, 34], q: [0, 30], bang: [0, 10], paren: [0, 80], the_start_pct: [0, 15], one_line_para_pct: [0, 60], lower_start_pct: [0, 1] },
  chat:   {},
  spoken: { avg_sent: [9, 24], p90_sent: [18, 50], the_start_pct: [0, 12], tag_q: [0, 150] },
};
const SPOKEN_LONG: Record<string, [number, number]> = { avg_sent: [10, 18], p90_sent: [18, 40], the_start_pct: [0, 8], tag_q: [15, 115], opinion: [10, 80] };
const SPOKEN_LONG_MIN_WORDS = 300;
const CHAT_CAPS: Record<string, number> = { "?": 3, "!": 2, "(": 2 };
const CHAT_MARKERS = [
  "\\b(right|(?<!\\bor )no|correct)\\?|\\bmake(s)? sense\\?", "\\bok so\\b", "\\bsweet\\b", "\\bamazing\\b",
  "\\bwohoo\\b", "\\b[a-z]*([a-z])\\1{2,}[a-z]*\\b", "\\b(shit|damn|wtf|sucks|crap)\\b",
].map((p) => pyRe(p, "gi"));
const MAX_DRAFT_WORDS: Record<string, [number, string]> = {
  chat: [40, "longer than about 94% of his chat replies"],
  comms: [60, "longer than 91% of his emails; fine only for a new thread, pushback, or handover"],
};
const MAX_BLOG_PARAGRAPH_WORDS = 120;

const R_FM = pyRe("\\A---.*?\\n---\\s*", "s");
const R_FENCE = /```.*?```/gs;
const R_CODE = /`[^`]*`/g;
const R_IMG = /!\[[^\]]*\]\([^)]*\)/g;
const R_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const R_HTML = /<[^>]+>/g;
const R_URL = pyRe("https?://\\S+", "g");
const R_LINE_PFX = pyRe("(?:^|(?<=\\n))\\s*(#+|[-*]|\\d+\\.|>)\\s*", "g");
const R_SENT_SPLIT = pyRe("(?<=[.!?])\\s+|\\n+");
const R_PARA_SPLIT = pyRe("\\n\\s*\\n");
const R_WORDS = /[A-Za-z'’]+/g;
const R_TAG_Q = pyRe("\\b(right|(?<!\\bor )no|correct)\\?|make(s)? sense\\?", "gi");
const R_COMMS_TAG = pyRe("\\b(right|(?<!\\bor )no)\\?|\\bmakes? sense\\?", "gi");
const R_OPINION = pyRe("\\b(i think|to me,|in my (honest |personal )?opinion|i do think)\\b", "gi");
const R_ITHINK = pyRe("\\bi think\\b", "gi");

const stripMarkup = (text: string) =>
  text.replace(R_FM, "").replace(R_FENCE, " ").replace(R_CODE, " ").replace(R_IMG, " ")
      .replace(R_LINK, "$1").replace(R_HTML, " ").replace(R_URL, " ").replace(R_LINE_PFX, "");
const sentences = (text: string) =>
  text.replace(/[ \t]+/g, " ").split(R_SENT_SPLIT).map(pyStrip).filter((p) => pySplit(p).length >= 2);
const hits = (pats: Pattern[], text: string): [string, number][] =>
  pats.map(([r, l]): [string, number] => [l, countRe(r, text)]).filter(([, c]) => c > 0);

interface Stats {
  words: number; sentences: number; avg_sent: number; p90_sent: number;
  q: number; bang: number; paren: number; emdash: number; tag_q: number; opinion: number;
  the_start_pct: number; lower_start_pct: number; one_line_para_pct: number;
  text: string; lines: string[]; phrases: [string, number][]; banned: [string, number][];
}

function analyze(raw: string): Stats {
  const text = stripMarkup(raw);
  const words = text.match(R_WORDS) ?? [];
  const n = Math.max(words.length, 1);
  const sents = sentences(text);
  const lens = sents.length ? sents.map((s) => pySplit(s).length).sort((a, b) => a - b) : [0];
  const paras = text.split(R_PARA_SPLIT).filter((p) => pyStrip(p).length > 0);
  const oneLine = paras.filter((p) => sentences(p).length <= 1).length;
  const per10k = (r: RegExp) => Number(pyRound1((10000 * countRe(r, text)) / n));
  const denom = Math.max(sents.length, 1);
  return {
    words: words.length, sentences: sents.length,
    avg_sent: Number(pyRound1(lens.reduce((a, b) => a + b, 0) / lens.length)),
    p90_sent: sents.length ? lens[Math.trunc(lens.length * 0.9)] : 0,
    q: per10k(/\?/g), bang: per10k(/!/g), paren: per10k(/\(/g), emdash: per10k(/—/g),
    tag_q: per10k(R_TAG_Q), opinion: per10k(R_OPINION),
    the_start_pct: Number(pyRound1((100 * sents.filter((s) => pySplit(s)[0].toLowerCase() === "the").length) / denom)),
    lower_start_pct: Number(pyRound1((100 * sents.filter((s) => /^\p{Ll}/u.test(s)).length) / denom)),
    one_line_para_pct: Number(pyRound1((100 * oneLine) / Math.max(paras.length, 1))),
    text, lines: pySplitlines(text).map(pyStrip).filter(Boolean),
    phrases: hits(WARN_PHRASES.map(([r, l]) => [r, l]), text),
    banned: [...hits(BANNED, text), ...hits(BANNED_CS, text)],
  };
}

function report(stats: Stats, register: string): [string[], string[]] {
  const blockers = stats.banned.filter(([l]) => !(BANNED_SKIP[l] ?? []).includes(register)).map(([l, c]) => `${l} x${c}`);
  const warnings = stats.phrases.filter(([l]) => !SKIPPED_IN[l].includes(register)).map(([l, c]) => `${l} x${c}`);
  if (register === "chat") {
    const joined = stats.lines.join("\n");
    for (const [mark, cap] of Object.entries(CHAT_CAPS)) {
      const cnt = joined.split(mark).length - 1;
      if (cnt > cap) warnings.push(`chat has ${cnt} '${mark}' (cap ${cap})`);
    }
    const markers = CHAT_MARKERS.reduce((sum, r) => sum + countRe(r, joined), 0);
    if (markers >= 2) warnings.push(`chat has ${markers} signature markers (budget 1)`);
    for (const line of stats.lines) {
      const count = pySplit(line).length;
      if (count > 30) warnings.push(`chat line has ${count} words: this is a channel post, use comms`);
      else if (count >= 3 && line.endsWith(".") && !line.endsWith(".."))
        warnings.push(`chat line ends with a period: ${pyRepr(Array.from(line).slice(0, 40).join(""))}`);
    }
  }
  if (register === "comms") {
    const qs = stats.text.split("?").length - 1;
    if (qs > 1) warnings.push(`comms has ${qs} '?' (keep one at most)`);
    const tags = countRe(R_COMMS_TAG, stats.text);
    if (tags) warnings.push(`tag question x${tags} (right? / make sense? / no?): state it instead`);
    const thinks = countRe(R_ITHINK, stats.text);
    if (thinks >= 2) warnings.push(`'I think' x${thinks}: say it plainly`);
  }
  if (register in MAX_DRAFT_WORDS) {
    const [limit, why] = MAX_DRAFT_WORDS[register];
    if (stats.words > limit) warnings.push(`draft is ${stats.words} words, ${why}`);
  } else if (register === "blog") {
    for (const p of stats.text.split(R_PARA_SPLIT)) {
      const n = pySplit(p).length;
      if (n > MAX_BLOG_PARAGRAPH_WORDS) warnings.push(`paragraph is ${n} words; his paragraphs run about 60`);
    }
  }
  if (stats.words < MIN_WORDS_FOR_RATES) return [blockers, warnings];
  const bands = register === "spoken" && stats.words >= SPOKEN_LONG_MIN_WORDS ? SPOKEN_LONG : TARGETS[register];
  for (const [key, [low, high]] of Object.entries(bands)) {
    const val = stats[key as keyof Stats] as number;
    const fmt = key === "p90_sent" ? String(val) : pyRound1(val);
    if (val < low) warnings.push(`${key}=${fmt} is LOW for ${register} (target ${low}-${high})`);
    else if (val > high) warnings.push(`${key}=${fmt} is HIGH for ${register} (target ${low}-${high})`);
  }
  return [blockers, warnings];
}

function main(): number {
  const prog = path.basename(process.argv[1] || "voice_check.ts");
  const choices = Object.keys(TARGETS).sort();
  const usage = `usage: ${prog} [-h] [--register {${choices.join(",")}}]\n${" ".repeat(prog.length + 8)}[--stats]\n${" ".repeat(prog.length + 8)}file`;
  const dieArg = (msg: string): never => { process.stderr.write(`${usage}\n${prog}: error: ${msg}\n`); process.exit(2); };
  const argv = process.argv.slice(2);
  let file = "", register = "blog", showStats = false, stopOpts = false;
  const bad: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!stopOpts && a === "--") { stopOpts = true; continue; }
    if (!stopOpts && (a === "-h" || a === "--help")) {
      console.log(`${usage}\n\nScore a draft against Alex's measured voice fingerprint.\n\nusage: voice_check.py FILE --register {blog,docs,comms,exec,chat,spoken}\nExit 1 only when a blocker is found (em dash, banned phrase, stock closer,\nshorthand, lowercase standalone i). Everything else is a warning.\n\npositional arguments:\n  file\n\noptions:\n  -h, --help            show this help message and exit\n  --register {${choices.join(",")}}\n  --stats               also print the raw metrics`);
      return 0;
    }
    if (!stopOpts && a === "--stats") { showStats = true; continue; }
    if (!stopOpts && (a === "--register" || a.startsWith("--register="))) {
      const val = a === "--register" ? (i + 1 < argv.length ? argv[++i] : dieArg("argument --register: expected one argument")) : a.slice(11);
      if (!choices.includes(val)) dieArg(`argument --register: invalid choice: ${pyRepr(val)} (choose from ${choices.map(pyRepr).join(", ")})`);
      register = val;
      continue;
    }
    if (!stopOpts && a.startsWith("-") && a.length > 1) { bad.push(a); continue; }
    if (!file) file = a; else bad.push(a);
  }
  if (bad.length) dieArg(`unrecognized arguments: ${bad.join(" ")}`);
  if (!file) dieArg("the following arguments are required: file");

  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(fs.readFileSync(file)).replace(/\r\n?/g, "\n");
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
  const s = analyze(raw);
  const [blockers, warnings] = report(s, register);
  const notes = [`words=${s.words}`];
  if (s.words < MIN_WORDS_FOR_RATES) notes.push("short-form: rates not scored");
  if (register === "spoken") notes.push("punctuation from speech-to-text, not calibrated");
  const verdict = !blockers.length && !warnings.length ? "PASS: inside Alex's measured range" : `${blockers.length} blocker, ${warnings.length} warn`;
  const fname = path.basename(file);
  console.log(`voice_check ${fname === "." ? "" : fname} [${register}] ${notes.join(", ")} -> ${verdict}`);
  for (const item of blockers) console.log(`  BLOCKER: ${item}`);
  for (const item of warnings) console.log(`  warn: ${item}`);
  if (showStats) {
    console.log(`  stats: sentences=${s.sentences} avg_sent=${pyRound1(s.avg_sent)} p90_sent=${s.p90_sent} ?/10k=${pyRound1(s.q)} !/10k=${pyRound1(s.bang)} (/10k=${pyRound1(s.paren)} emdash/10k=${pyRound1(s.emdash)}`);
    console.log(`  stats: tag_q/10k=${pyRound1(s.tag_q)} opinion/10k=${pyRound1(s.opinion)} the_start%=${pyRound1(s.the_start_pct)} lower_start%=${pyRound1(s.lower_start_pct)} one_line_para%=${pyRound1(s.one_line_para_pct)}`);
  }
  return blockers.length ? 1 : 0;
}

process.exit(main());
