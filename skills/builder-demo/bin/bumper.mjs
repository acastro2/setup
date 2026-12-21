#!/usr/bin/env node
// Generate Ops Console + Chamberlain blue start/end bumper frames for Builder Tools Series.
// Deps: node, rsvg-convert.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const b = {
  bg: "#0D0E0F",
  dot: "#25272A",
  surface: "#151719",
  fg: "#E3E5E8",
  muted: "#8D939B",
  line: "#454A52",
  signal: "#5CA2F0",
  ink: "#69AFFE",
  mono: "JetBrains Mono, DejaVu Sans Mono",
  sans: "Inter, DejaVu Sans",
};

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(
    "usage: bumper.mjs --kind <intro|outro> --out-dir <dir> [--name <prefix>] [--eyebrow <text>] [--title <text>] [--sub <text>] [--pills <csv>] [--accent-pill] [--width <int>] [--height <int>]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--accent-pill") {
    opts.accentPill = true;
    continue;
  }
  if (a === "--no-accent-pill") {
    opts.accentPill = false;
    continue;
  }
  if (!a.startsWith("--")) usage(`unexpected argument: ${a}`);
  const eq = a.indexOf("=");
  const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
  const val = eq === -1 ? args[++i] : a.slice(eq + 1);
  if (val === undefined) usage(`missing value for --${key}`);
  opts[key] = val;
}

const kind = opts.kind;
if (kind !== "intro" && kind !== "outro") {
  usage("--kind must be 'intro' or 'outro'");
}
if (!opts["out-dir"]) {
  usage("--out-dir is required");
}

const defaults =
  kind === "intro"
    ? {
        name: "intro",
        eyebrow: "BUILDER TOOLS SERIES // EP. 01",
        title: "Builder Hub",
        sub: "",
        pills: "builder.tools",
        accentPill: false,
      }
    : {
        name: "outro",
        eyebrow: "BUILDER TOOLS SERIES // JOIN THE CONVERSATION",
        title: "#builder-tools",
        sub: "Come talk to us on Slack — questions, ideas, feedback",
        pills: "Slack · #builder-tools,builder.tools",
        accentPill: true,
      };

const name = opts.name ?? defaults.name;
const eyebrow = opts.eyebrow ?? defaults.eyebrow;
const title = opts.title ?? defaults.title;
const sub = opts.sub !== undefined ? opts.sub : defaults.sub;
const pillsRaw = opts.pills !== undefined ? opts.pills : defaults.pills;
const accentPill = opts.accentPill !== undefined ? opts.accentPill : defaults.accentPill;
const W = Number.parseInt(opts.width ?? "1920", 10);
const H = Number.parseInt(opts.height ?? "1080", 10);
if (!Number.isInteger(W) || W <= 0 || !Number.isInteger(H) || H <= 0) {
  usage("--width and --height must be positive integers");
}

const outDir = resolve(opts["out-dir"]);
mkdirSync(outDir, { recursive: true });

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function gridBackdrop(topBar) {
  const bar = topBar ? `\n  <rect x="0" y="0" width="${W}" height="4" fill="${b.signal}"/>` : "";
  return `  <defs>
    <pattern id="d" width="22" height="22" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r="1" fill="${b.dot}"/>
    </pattern>
  </defs>
  <rect width="${W}" height="${H}" fill="${b.bg}"/>
  <rect width="${W}" height="${H}" fill="url(#d)"/>${bar}`;
}

function buildStartSvg() {
  const r = kind === "intro" ? 6 : 10;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
${gridBackdrop(kind === "outro")}
  <circle cx="${W / 2}" cy="${H / 2}" r="${r}" fill="${b.signal}"/>
</svg>
`;
}

function buildEndSvg() {
  const titleX = 172;
  const availW = W - titleX - 140;
  const baseSize = title.length <= 18 ? 88 : title.length <= 24 ? 76 : 64;
  const maxSize = Math.floor((availW - 16) / ((2 + title.length) * 0.6 + 0.5));
  const size = Math.min(baseSize, maxSize);
  if (size < 36) {
    usage(`--title is too long (${title.length} chars) to fit ${W}px width`);
  }
  const titleY = 506;
  const cursW = Math.round(size * 0.5);
  const cursH = Math.round(size * 0.76);
  const cursX = Math.round(172 + (2 + title.length) * 0.6 * size + 16);

  const eyebrowBlock = eyebrow
    ? `  <circle cx="177" cy="385" r="5" fill="${b.signal}"/>
  <text x="194" y="392" font-family="${b.mono}" font-size="22" letter-spacing="2.6" fill="${b.ink}">${esc(eyebrow.toUpperCase())}</text>`
    : "";

  const subBlock = sub
    ? `\n  <text x="${titleX}" y="578" font-family="${b.sans}" font-size="32" fill="${b.muted}">${esc(sub)}</text>`
    : "";

  const pills = pillsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const pillY = 646;
  const pillH = 52;
  let px = titleX;
  const pillEls = [];
  for (const [idx, label] of pills.entries()) {
    const hasDot = accentPill && idx === 0;
    const pillW = Math.max(180, Math.round(label.length * 14.2) + (hasDot ? 72 : 52));
    const stroke = hasDot ? b.signal : b.line;
    const strokeW = hasDot ? "1.5" : "1";
    const textColor = hasDot ? b.fg : b.muted;
    const textX = px + (hasDot ? 46 : 26);
    pillEls.push(
      `  <rect x="${px}" y="${pillY}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="${b.surface}" stroke="${stroke}" stroke-width="${strokeW}"/>`,
    );
    if (hasDot) {
      pillEls.push(
        `  <circle cx="${px + 28}" cy="${pillY + pillH / 2}" r="5" fill="${b.signal}"/>`,
      );
    }
    pillEls.push(
      `  <text x="${textX}" y="${pillY + 34}" font-family="${b.mono}" font-size="22" fill="${textColor}">${esc(label)}</text>`,
    );
    px += pillW + 16;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
${gridBackdrop(true)}
  <rect x="140" y="340" width="3" height="380" fill="${b.signal}"/>
${eyebrowBlock}
  <text x="${titleX}" y="${titleY}" font-family="${b.mono}" font-size="${size}" font-weight="500" letter-spacing="${(-0.03 * size).toFixed(1)}" fill="${b.fg}">&gt; ${esc(title)}</text>
  <rect x="${cursX}" y="${titleY - cursH}" width="${cursW}" height="${cursH}" fill="${b.signal}"/>${subBlock}
${pillEls.join("\n")}
</svg>
`;
}

function writeAndRender(suffix, svg) {
  const svgPath = resolve(outDir, `${name}-${suffix}.svg`);
  const pngPath = resolve(outDir, `${name}-${suffix}.png`);
  writeFileSync(svgPath, svg, "utf8");
  execFileSync("rsvg-convert", ["-w", String(W), "-h", String(H), svgPath, "-o", pngPath]);
  return pngPath;
}

const startPng = writeAndRender("start", buildStartSvg());
const endPng = writeAndRender("end", buildEndSvg());
console.log(JSON.stringify({ start: startPng, end: endPng }));
