#!/usr/bin/env bun
// Render a Builder Hub demo from demo.json.
// Deps: node, ffmpeg, ffprobe, and rsvg-convert for card/caption scenes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const specPath = resolve(process.argv[2] || "");
if (!process.argv[2] || !existsSync(specPath)) { console.error("usage: render.mjs <demo.json>"); process.exit(2); }
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const root = dirname(specPath), outDir = join(root, "out"), scenesDir = join(outDir, "scenes");
const W = spec.size?.[0] ?? 1920, H = spec.size?.[1] ?? 1080, FPS = spec.fps ?? 30;
if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0 || W % 2 || H % 2) {
  console.error(`error: size must be two positive even integers, got ${JSON.stringify(spec.size)}`); process.exit(1);
}
if (typeof FPS !== "number" || !Number.isFinite(FPS) || FPS <= 0) {
  console.error(`error: fps must be a positive number, got ${JSON.stringify(spec.fps)}`); process.exit(1);
}
const b = {
  // visual-design, dark theme, brand "chamberlain" (the desk blue)
  bg: "#0D0E0F", dot: "#25272A", surface: "#151719", sunken: "#090A0B",
  fg: "#E3E5E8", muted: "#8D939B", line: "#454A52", soft: "#2A2D32",
  signal: "#5CA2F0", ink: "#69AFFE", onSignal: "#111111",
  mono: "JetBrains Mono, DejaVu Sans Mono", sans: "Inter, DejaVu Sans",
  ...(spec.brand || {}),
};
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Reserve a full glyph for punctuation and fallback fonts, not an average letter.
const advanceEm = (ch, mono) => {
  if (mono) return /^[ -~]$/.test(ch) ? 0.68 : 1.2;
  if (" ilIjtfr.,:;'|!".includes(ch)) return 0.44;
  if ("MWmw".includes(ch)) return 1.08;
  if (/[A-Z]/.test(ch)) return 0.86;
  if (/[a-z0-9]/.test(ch)) return 0.70;
  return 1.2;
};
const widthOf = (text, size, track, mono) => {
  let w = 0;
  for (const ch of text) w += advanceEm(ch, mono) * size + track;
  return w;
};

// Split oversized words at code point boundaries.
function wrapWidth(text, maxWidth, measure) {
  const lines = [];
  let line = "";
  const commit = () => { if (line) lines.push(line); line = ""; };
  for (const word of String(text ?? "").trim().split(/\s+/).filter(Boolean)) {
    const sep = line ? " " : "";
    if (measure(line + sep + word) <= maxWidth) { line += sep + word; continue; }
    if (line && measure(word) <= maxWidth) { commit(); line = word; continue; }
    commit();
    const chars = Array.from(word);
    for (let i = 0; i < chars.length;) {
      let chunk = "", j = i;
      while (j < chars.length && measure(chunk + chars[j]) <= maxWidth) chunk += chars[j++];
      if (j === i) throw new Error("caption text is wider than the panel");
      if (j < chars.length) lines.push(chunk); else line = chunk;
      i = j;
    }
  }
  commit();
  return lines;
}

function captionLayout(sc, where) {
  const boxW = Math.floor(Math.min(1180, W * 0.854));
  const x = Math.floor((W - boxW) / 2);
  const scale = Math.max(0.75, Math.min(W, H) / 1080);
  const padX = Math.round(40 * scale);
  const textW = boxW - padX * 2;
  if (textW < 1) throw new Error(`${where}: caption and label have no room at ${W}x${H}`);
  const labelSize = Math.round(30 * scale), labelTrack = Math.round(3 * scale);
  const labelLineH = Math.round(labelSize * 1.4), bodySize = Math.round(42 * scale);
  const bodyLineH = Math.round(bodySize * 1.4), padTop = Math.round(40 * scale);
  const gap = Math.round(16 * scale), bottomPad = Math.round(38 * scale);
  const position = sc.captionPosition ?? "bottom";
  if (position !== "top" && position !== "bottom") {
    throw new Error(`${where}: captionPosition must be "top" or "bottom", got ${JSON.stringify(position)}`);
  }
  let labelLines, bodyLines;
  try {
    labelLines = wrapWidth(String(sc.label ?? "").toUpperCase(), textW, (s) => widthOf(s, labelSize, labelTrack, true));
    bodyLines = wrapWidth(String(sc.caption ?? ""), textW, (s) => widthOf(s, bodySize, 0, false));
  } catch (e) { throw new Error(`${where}: ${e.message}`); }
  const bodyStart = padTop + (labelLines.length ? labelLines.length * labelLineH + gap : 0);
  const last = bodyLines.length ? bodyStart + (bodyLines.length - 1) * bodyLineH
    : labelLines.length ? padTop + (labelLines.length - 1) * labelLineH : padTop;
  const boxH = last + bottomPad;
  const marginY = Math.round(Math.min(W, H) * 0.06);
  if (boxH + marginY * 2 > H) {
    throw new Error(`${where}: caption and label are too long for the ${W}x${H} safe area ` +
      `(needs ${boxH}px height, safe height is ${H - marginY * 2}px)`);
  }
  return { x, y0: position === "top" ? marginY : H - boxH - marginY, boxW, boxH, padX, padTop,
    labelSize, labelTrack, labelLineH, labelLines, bodySize, bodyLineH, bodyLines, bodyStart };
}

function svgCard(sc) {
  const title = sc.title ?? "", size = title.length > 22 ? 64 : title.length > 14 ? 76 : 88;
  const x = W * 0.073, base = H / 2 + 18, eyebrowY = base - size - 78;
  const cursW = Math.round(size * 0.5), cursX = Math.round(x + (2 + title.length) * 0.6 * size + 12);
  const eyebrow = (sc.eyebrow ?? sc.label ?? "").toUpperCase();
  const head = eyebrow ? `<circle cx="${x + 4}" cy="${eyebrowY - 4}" r="4" fill="${b.signal}"/>
  <text x="${x + 18}" y="${eyebrowY}" font-family="${b.mono}" font-size="19"
        letter-spacing="2.4" fill="${b.muted}">${esc(eyebrow)}</text>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs><pattern id="d" width="22" height="22" patternUnits="userSpaceOnUse">
    <circle cx="1" cy="1" r="1" fill="${b.dot}"/></pattern></defs>
  <rect width="${W}" height="${H}" fill="${b.bg}"/>
  <rect width="${W}" height="${H}" fill="url(#d)"/>
  ${head}
  <text x="${x}" y="${base}" font-family="${b.mono}" font-size="${size}"
        font-weight="500" letter-spacing="${(-0.03 * size).toFixed(1)}"
        fill="${b.fg}">&gt; ${esc(title)}</text>
  <rect x="${cursX}" y="${base - Math.round(size * 0.76)}" width="${cursW}"
        height="${Math.round(size * 0.76)}" fill="${b.signal}"/>
  <text x="${x + 4}" y="${base + 74}" font-family="${b.sans}" font-size="32"
        fill="${b.muted}">${esc(sc.sub ?? "")}</text>
</svg>`;
}

function svgCaption(l) {
  const lines = (items, y, lh, attrs) => items
    .map((line, i) => `<text x="${l.x + l.padX}" y="${y + i * lh}" ${attrs}>${esc(line)}</text>`)
    .join("\n  ");
  const label = lines(l.labelLines, l.y0 + l.padTop, l.labelLineH,
    `font-family="${b.mono}" font-size="${l.labelSize}" letter-spacing="${l.labelTrack}" fill="${b.ink}"`);
  const body = lines(l.bodyLines, l.y0 + l.bodyStart, l.bodyLineH,
    `font-family="${b.sans}" font-size="${l.bodySize}" fill="${b.fg}"`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect x="${l.x}" y="${l.y0}" width="${l.boxW}" height="${l.boxH}" rx="3"
        fill="${b.surface}" fill-opacity="0.96" stroke="${b.line}"/>
  <rect x="${l.x}" y="${l.y0}" width="3" height="${l.boxH}" fill="${b.signal}"/>
  ${label}
  ${body}
</svg>`;
}

function png(svg, name) {
  const s = join(scenesDir, name.replace(/\.png$/, "") + ".svg"), p = join(scenesDir, name);
  writeFileSync(s, svg);
  execFileSync("rsvg-convert", ["-w", String(W), "-h", String(H), s, "-o", p]);
  return p;
}

// -abort_on fails the encode when a stream gets no frames, so no empty shot is kept.
const ff = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-abort_on", "empty_output_stream", ...args], {
  stdio: ["ignore", "inherit", "inherit"],
});
const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const color = (c) => "0x" + c.replace("#", "");
const ENC = [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", String(FPS),
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
];
const SILENT = ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"];

function probeMedia(f) {
  const r = run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,duration,r_frame_rate,avg_frame_rate", "-of", "json", f]);
  if (r.error || r.status !== 0 || !r.stdout) {
    throw new Error((r.stderr || r.error?.message || `ffprobe exit ${r.status}`).trim().split("\n")[0]);
  }
  const info = JSON.parse(r.stdout), streams = Array.isArray(info.streams) ? info.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const rate = (s) => {
    const [n, d] = String(s || "").split("/").map(Number);
    return n > 0 && d > 0 ? n / d : 0;
  };
  const videoDur = Number.parseFloat(videoStream?.duration ?? "");
  const durationKnown = Number.isFinite(videoDur) && videoDur > 0;
  return {
    video: Boolean(videoStream),
    audio: streams.some((s) => s.codec_type === "audio"),
    // Audio can outlast the picture. Some containers only give a file duration.
    duration: durationKnown ? videoDur : Number.parseFloat(info.format?.duration),
    durationKnown,
    rate: videoStream ? rate(videoStream.avg_frame_rate) || rate(videoStream.r_frame_rate) : 0,
  };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hashFile = (path) => {
  const hash = createHash("sha256"), fd = openSync(path, "r"), buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null));) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
};
const toolVersion = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }).toString().split("\n")[0].trim() || "unknown";
  } catch { return "unavailable"; }
};
const findOnPath = (cmd) => (process.env.PATH || "").split(":").filter(Boolean)
  .map((dir) => join(dir, cmd)).find((p) => { try { return statSync(p).isFile(); } catch { return false; } }) || null;
const RENDERER_HASH = hashFile(fileURLToPath(import.meta.url));
const FFMPEG_VERSION = toolVersion("ffmpeg", ["-version"]);
const FFPROBE_VERSION = toolVersion("ffprobe", ["-version"]);
let rsvgHash;
const rasterVersion = () => {
  if (rsvgHash === undefined) {
    const bin = findOnPath("rsvg-convert");
    rsvgHash = bin ? hashFile(bin) : "unavailable";
  }
  return rsvgHash;
};

const final = join(outDir, (spec.demo ? slug(spec.demo) : "demo") + ".mp4");
const poster = join(outDir, (spec.demo ? slug(spec.demo) : "demo") + "-poster.png");

// ---- Preflight: inspect the entire shot list before any encode ---------------
const where = (sc, i) => `scene [${i + 1}] ${sc?.id ?? sc?.kind ?? "?"}`;
const errors = [], warnings = [], prepared = [];
const scenes = Array.isArray(spec.scenes) ? spec.scenes : [];
const rsvgOk = Boolean(findOnPath("rsvg-convert"));
if (!scenes.length) errors.push("spec.scenes must be a non-empty array");

function prepCard(sc, tag) {
  const seconds = sc.seconds ?? 2.5;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`${tag}: card seconds must be a positive number, got ${JSON.stringify(sc.seconds)}`);
  }
  if (!rsvgOk) throw new Error(`${tag}: rsvg-convert not found on PATH (needed for card)`);
  return { seconds };
}

function prepClip(sc, tag) {
  const ok = (cond, why) => { if (!cond) throw new Error(`${tag}: ${why}`); };
  ok(typeof sc.source === "string" && sc.source.trim(), "missing source path");
  const src = resolve(root, sc.source);
  ok(existsSync(src) && statSync(src).isFile(), `missing source ${src}`);
  let media;
  try { media = probeMedia(src); } catch (e) { ok(false, `bad clip ${src}: ${e.message}`); }
  ok(media.video, `clip has no video stream: ${src}`);
  ok(Number.isFinite(media.duration) && media.duration > 0, `clip has no usable duration: ${src}`);
  const speed = sc.speed === undefined ? 1 : sc.speed;
  ok(typeof speed === "number" && Number.isFinite(speed) && speed > 0,
    `speed must be a positive number, got ${JSON.stringify(sc.speed)}`);
  const ss = sc.in === undefined ? 0 : sc.in;
  ok(typeof ss === "number" && Number.isFinite(ss) && ss >= 0,
    `in must be a non-negative number, got ${JSON.stringify(sc.in)}`);
  ok(ss < media.duration, `in ${ss}s is outside source duration ${media.duration}s`);
  const srcDur = sc.dur === undefined ? media.duration - ss : sc.dur;
  ok(typeof srcDur === "number" && Number.isFinite(srcDur) && srcDur > 0,
    `dur must be a positive number, got ${JSON.stringify(sc.dur)}`);
  const tol = 1e-6;
  const srcFrame = 1 / (media.rate || FPS);
  const outDur = srcDur / speed;
  ok(sc.dur === undefined || ss + srcDur <= media.duration + tol,
    `in ${ss}s + dur ${srcDur}s exceeds source duration ${media.duration}s`);
  ok(srcDur >= srcFrame - tol,
    `trim ${srcDur.toFixed(4)}s is less than one source frame (${srcFrame.toFixed(4)}s)`);
  ok(outDur >= 1 / FPS - tol,
    `speed ${speed}x leaves ${outDur.toFixed(4)}s, less than one output frame (${(1 / FPS).toFixed(4)}s)`);
  if (!media.durationKnown) {
    // No video stream duration: prove one frame exists in the requested interval.
    const frame = run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-abort_on", "empty_output_stream",
      "-ss", String(ss), "-t", String(srcDur), "-i", src,
      "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-",
    ]);
    ok(frame.status === 0, `no video frame in requested trim ${ss}s + ${srcDur}s in ${src}`);
  }
  let layout = null;
  const rasterNeeded = Boolean(sc.caption || sc.label);
  if (rasterNeeded) {
    layout = captionLayout(sc, tag);
    ok(rsvgOk, "rsvg-convert not found on PATH (needed for caption)");
  }
  if (speed !== 1 && media.audio) warnings.push(`${tag}: speed ${speed}x drops audio (source has audio; speed 1 keeps it)`);
  return { src, ss, srcDur, speed, dur: outDur, keepAudio: speed === 1 && media.audio, layout };
}

for (const [i, sc] of scenes.entries()) {
  const tag = where(sc, i);
  try {
    if (!sc || typeof sc !== "object") throw new Error(`${tag}: scene must be an object`);
    if (sc.kind === "card") prepared[i] = prepCard(sc, tag);
    else if (sc.kind === "clip") prepared[i] = prepClip(sc, tag);
    else throw new Error(`${tag}: unknown scene kind ${JSON.stringify(sc.kind)} (known kinds: card, clip)`);
  } catch (e) { errors.push(e.message); }
}
if (errors.length) {
  for (const e of errors) console.error(`error: ${e}`);
  console.error(`preflight failed: ${errors.length} error(s); no scenes encoded`);
  process.exit(1);
}
for (const w of warnings) console.error(`warning: ${w}`);
mkdirSync(scenesDir, { recursive: true });

// ---- Shot reuse: keyed by bytes, settings and tool identity ------------------
const sceneKey = (sc, sourceHash, rasterNeeded) => sha256(JSON.stringify({
  renderer: RENDERER_HASH,
  tools: { ffmpeg: FFMPEG_VERSION, ffprobe: FFPROBE_VERSION, rsvg: rasterNeeded ? rasterVersion() : null },
  width: W, height: H, fps: FPS, brand: b, scene: sc, sourceHash: sourceHash ?? null,
}));

function reused(dest, key) {
  const metaPath = dest + ".key.json";
  try {
    if (!existsSync(dest) || !existsSync(metaPath)) return false;
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    return Boolean(meta && meta.key === key && typeof meta.sha256 === "string" && hashFile(dest) === meta.sha256);
  } catch { return false; }
}

function encodeScene(dest, key, args) {
  const tmp = dest + ".tmp.mp4";
  rmSync(tmp, { force: true });
  try { ff([...args, tmp]); renameSync(tmp, dest); }
  catch (e) { rmSync(tmp, { force: true }); throw e; }
  writeFileSync(dest + ".key.json", JSON.stringify({ key, sha256: hashFile(dest) }));
}

const parts = [];
for (const [i, sc] of scenes.entries()) {
  const name = String(i + 1).padStart(2, "0") + "-" + slug(sc.id ?? sc.kind);
  const dest = join(scenesDir, name + ".mp4"), info = prepared[i];
  parts.push(dest);
  const rasterNeeded = sc.kind === "card" || Boolean(sc.caption || sc.label);
  const key = sceneKey(sc, sc.kind === "clip" ? hashFile(info.src) : null, rasterNeeded);
  if (reused(dest, key)) { console.error(`reuse: ${name}.mp4`); continue; }
  let args;
  if (sc.kind === "card") {
    const still = png(svgCard(sc), name + ".png");
    args = ["-loop", "1", "-framerate", String(FPS), "-t", String(info.seconds), "-i", still,
      ...SILENT, "-shortest", "-vf", `scale=${W}:${H},setsar=1,format=yuv420p`, ...ENC];
  } else {
    const cap = rasterNeeded ? png(svgCaption(info.layout), name + "-cap.png") : null;
    const chain = [
      `scale=${W}:${H}:force_original_aspect_ratio=decrease`,
      `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${color(b.bg)}`,
      "setsar=1", `setpts=PTS/${info.speed}`, `fps=${FPS}`,
    ];
    args = ["-ss", String(info.ss), "-t", String(info.dur * info.speed), "-i", info.src];
    if (cap) args.push("-i", cap);
    if (!info.keepAudio) args.push(...SILENT);
    if (cap) {
      args.push("-filter_complex", `[0:v]${chain.join(",")}[bg];[bg][1:v]overlay=0:0:format=auto[v]`, "-map", "[v]");
    } else {
      args.push("-vf", chain.join(","), "-map", "0:v");
    }
    // A valid cut can start after the audio track ends. Fill only the missing tail.
    if (info.keepAudio) args.push("-af", "apad");
    args.push("-map", info.keepAudio ? "0:a" : `${cap ? 2 : 1}:a`, "-t", String(info.dur), ...ENC);
  }
  encodeScene(dest, key, args);
}

const list = join(scenesDir, "list.txt");
writeFileSync(list, parts.map((p) => `file '${p}'`).join("\n") + "\n");
try {
  ff(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", final]);
} finally { rmSync(list, { force: true }); }
if (!existsSync(final) || statSync(final).size === 0) throw new Error(`final video was not written: ${final}`);

// ---- Verify the final video in one decode pass: decode + black gaps ----------
const scan = run("ffmpeg", [
  "-hide_banner", "-loglevel", "info", "-xerror", "-i", final,
  "-vf", "blackdetect=d=0:pix_th=0.02", "-f", "null", "-",
]);
if (scan.status !== 0) throw new Error(`final video failed to decode: ${(scan.stderr || `ffmpeg exit ${scan.status}`).trim()}`);
const gapRe = /black_start:([0-9.]+)\s+black_end:([0-9.]+)/g;
for (let m = gapRe.exec(scan.stderr || ""); m; m = gapRe.exec(scan.stderr || "")) {
  console.error(`warning: black gap at ${Number(m[1]).toFixed(3)}s to ${Number(m[2]).toFixed(3)}s in ${final}`);
}

const probes = JSON.parse(execFileSync("ffprobe", [
  "-v", "error", "-show_entries", "format=duration:stream=width,height,r_frame_rate", "-of", "json", final,
]).toString());

// ---- Poster: select a nonblack frame; fail clearly when none exists ----------
// FFmpeg can exit successfully without writing a frame. Never accept an old PNG.
rmSync(poster, { force: true });
const kept = run("ffmpeg", [
  "-hide_banner", "-loglevel", "error", "-y", "-i", final, "-vf",
  "blackframe=amount=0:threshold=21,metadata=mode=select:key=lavfi.blackframe.pblack:value=98:function=less,thumbnail=30",
  "-frames:v", "1", poster,
]);
const posterOk = kept.status === 0 && existsSync(poster) && statSync(poster).size > 0 &&
  readFileSync(poster).subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
if (!posterOk) { rmSync(poster, { force: true }); throw new Error(`no nonblack poster frame found in ${final}; poster not written`); }

console.log(JSON.stringify({ video: final, poster, probes }, null, 2));
