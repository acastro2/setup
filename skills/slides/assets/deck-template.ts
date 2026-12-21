#!/usr/bin/env bun
/**
 * Render Ops Console HTML slides (1920x1080 each) from a JSON spec.
 * Usage:
 *   bun deck-template.ts --input deck.json --output deck.html [--scenes out/scenes.fragment.html]
 *   bun deck-template.ts --example deck-example.html
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Brand = { signal: string; ink: string; on: string; strip: string };
type JsonObj = Record<string, any>;

export const BRANDS: Record<string, Brand> = {
  "ops-orange": { signal: "#DA4800", ink: "#A22B00", on: "#111111", strip: "#FF8642" },
  blue: { signal: "#2563EB", ink: "#1C59E0", on: "#FFFFFF", strip: "#6A9BFD" },
  teal: { signal: "#0E9488", ink: "#0C7066", on: "#111111", strip: "#41B3A6" },
  cyan: { signal: "#0891B2", ink: "#056E88", on: "#111111", strip: "#3BAECF" },
  green: { signal: "#199A52", ink: "#05743A", on: "#111111", strip: "#44B86F" },
  amber: { signal: "#BD760A", ink: "#8F5702", on: "#111111", strip: "#D78B2A" },
  red: { signal: "#D92D20", ink: "#C8140B", on: "#FFFFFF", strip: "#F66E5D" },
  indigo: { signal: "#4F46E5", ink: "#4F46E5", on: "#FFFFFF", strip: "#8792FF" },
  violet: { signal: "#7C3AED", ink: "#7936E9", on: "#FFFFFF", strip: "#A486FD" },
  pink: { signal: "#DB2777", ink: "#C30265", on: "#FFFFFF", strip: "#F06A99" },
  graphite: { signal: "#52525B", ink: "#52525B", on: "#FFFFFF", strip: "#9D9DA7" },
};
const TRIANGLE_ALERT_SVG =
  '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />' +
  '<path d="M12 9v4" /><path d="M12 17h.01" />';
const renderCss = (b: Brand): string => `
:root{--sig:${b.signal};--ink:${b.ink};--on:${b.on};--strip:${b.strip};--bg:#EAEAE7;--dot:#C9C9C5;--surface:#F5F5F2;--sunken:#E0E0DC;
--fg:#141414;--muted:#575757;--line:#141414;--soft:#C4C4BF;--ok:#1A7F37;--warn:#8A5A00;--crit:#C62531;
--signal:${b.signal};--signal-ink:${b.ink};--on-signal:${b.on};--info:#4A5568;
--mono:"JetBrains Mono",Menlo,Consolas,ui-monospace,monospace;--sans:Inter,"Segoe UI",system-ui,-apple-system,Arial,sans-serif}
*{box-sizing:border-box;margin:0;padding:0}
body{background:#777;font-family:var(--mono);color:var(--fg)}
.slide{width:1920px;height:1080px;position:relative;overflow:hidden;background-color:var(--bg);
 background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px;margin:0 auto 40px;padding:88px 96px 0}
.cover{background:var(--sig);color:var(--on);display:flex;flex-direction:column;justify-content:center}
.eyebrow{font:500 22px var(--mono);letter-spacing:.1em;text-transform:uppercase;display:flex;align-items:center;gap:14px}
.eyebrow:before{content:"";width:14px;height:14px;border-radius:50%;background:currentColor}
.cover h1{font:500 104px/1.08 var(--mono);letter-spacing:-.03em;margin:36px 0 32px;max-width:1500px;text-wrap:balance}
.cur{display:inline-block;width:.55em;height:.9em;background:currentColor;vertical-align:-.08em;margin-left:.12em}
.cover .lead{font:400 40px/1.45 var(--sans);max-width:1450px;opacity:.95}
.cover .lead b{font-weight:700}
h2{font:500 58px/1.12 var(--mono);letter-spacing:-.03em;max-width:1728px;text-wrap:balance}
h2 .p{color:var(--ink)}
.sub{font:400 30px/1.4 var(--sans);color:var(--muted);margin-top:18px;max-width:1600px;text-wrap:balance}
.foot{position:absolute;left:0;right:0;bottom:0;height:58px;background:var(--surface);border-top:2px dashed var(--soft);
 display:flex;align-items:center;justify-content:space-between;padding:0 96px;font:500 20px var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.cover .foot{background:transparent;border-top:2px dashed rgba(255,255,255,.45);color:rgba(255,255,255,.85)}
.foot .mid{color:var(--ink)} .cover .foot .mid{color:var(--on)}
.panel{background:var(--surface);border:2px dashed var(--line);border-radius:3px;overflow:hidden}
.strip{background:var(--fg);color:var(--bg);font:500 22px var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:12px 22px}
.strip i{font-style:normal;color:var(--strip)}
.pbody{padding:22px 26px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:32px}
.stat .v{font:500 84px/1 var(--mono);letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.stat .c{font:400 26px/1.35 var(--sans);color:var(--muted);margin-top:12px}
.bars{padding:16px 26px 12px}
.legend{display:flex;gap:30px;margin-top:10px;padding-top:10px;border-top:2px dashed var(--soft);font:400 20px var(--sans);color:var(--muted)}
.lg i{display:inline-block;width:18px;height:18px;border-radius:3px;margin-right:9px;vertical-align:-3px}
.ic{color:var(--ink);display:inline-block}
.bar{display:grid;grid-template-columns:740px 1fr 110px 110px;align-items:center;gap:18px;height:28px;font:400 21px var(--mono)}
.bar.no-note{grid-template-columns:740px 1fr 110px}
.bar b{font-weight:700}.bar .t{height:19px;background:var(--sig);border-radius:3px}
.bar .n{text-align:right;font-variant-numeric:tabular-nums;font-weight:500}.bar .ai{color:var(--ink)}
ul.b{list-style:none} ul.b li{font:400 34px/1.4 var(--sans);padding-left:46px;position:relative;margin-bottom:22px}
ul.b li:before{content:"→";position:absolute;left:0;color:var(--ink);font-family:var(--mono)}
ul.l li{font-size:44px;margin-bottom:38px;padding-left:56px}
ul.vis li{font-size:32px;margin-bottom:26px}ul.vis li b{font-weight:700}
.alert{border:2px solid var(--warn);background:#EFE6D2;border-radius:3px;padding:22px 28px;font:400 28px/1.4 var(--sans)}
.alert.sm{margin-top:16px;padding:10px 14px;font:400 19px/1.35 var(--sans);border-width:1.5px}
.alert.sm b svg{vertical-align:-3px}.alert b{font-family:var(--mono);color:var(--warn);letter-spacing:.04em}
.alert b svg{display:inline-block;margin:0 6px 0 0;vertical-align:-4px}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:34px}
.split{display:grid;grid-template-columns:1.25fr .75fr;gap:40px;margin-top:26px}
mark.ph{background:#FFE58F;color:#8A5A00;font-weight:700;padding:0 6px;border-radius:3px}
.scn{display:flex;align-items:center;justify-content:center;background:var(--bg);background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px}
.scn .sc text,.scn svg text{font-family:var(--mono)}
.hero{display:grid;grid-template-columns:820px 1fr;gap:40px;align-items:center;height:900px}
.hero h1{font-size:84px;margin:30px 0 0}
.hero .scn{border-radius:3px;border:2px solid rgba(255,255,255,.5);height:760px;padding:10px;color:var(--fg)}
.bigstat{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:22px}
.bigstat .v{font:500 96px/1 var(--mono);letter-spacing:-.03em;color:var(--ink)}
.bigstat .c{font:400 28px/1.35 var(--sans);color:var(--fg);margin-top:10px}
b.hl{color:var(--ink);font-weight:700}
.note{font:400 26px/1.4 var(--sans);color:var(--muted);margin-top:18px}
.win .wtop{display:flex;align-items:center;justify-content:space-between;gap:10px}
.win .wimg{flex:0 1 300px;min-width:0;overflow:hidden;height:250px;display:flex;align-items:center;border-radius:3px;background-color:transparent}
.win .v{font:500 88px/1 var(--mono);letter-spacing:-.03em;color:var(--ink)}
.win .c{font:600 30px/1.3 var(--sans);margin:10px 0 22px}
.win ul.b li{font-size:27px;margin-bottom:14px;padding-left:38px}
.chips{display:flex;flex-wrap:wrap;gap:10px 22px;font:400 21px var(--sans);color:var(--muted);margin-top:14px}
.chips b{font:700 21px var(--mono);color:var(--fg);margin-right:6px}
`;
const PY_STRIP_RE = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
const pyStrip = (s: string): string => s.replace(PY_STRIP_RE, "");
const pyStr = (v: unknown): string => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));
const pyGet = <T>(o: JsonObj, k: string, fallback: T): T => (Object.hasOwn(o, k) ? (o[k] as T) : fallback);
const pyLen = (s: string): number => [...s].length;
const pyTruthy = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" ? Object.keys(v).length > 0 : Boolean(v);
function pyRepr(v: unknown): string {
  if (typeof v !== "string") return pyStr(v);
  const q = v.includes("'") && !v.includes('"') ? '"' : "'";
  const esc = (ch: string): string => {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\" || ch === q) return "\\" + ch;
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    return cp < 0x20 || cp === 0x7f ? `\\x${cp.toString(16).padStart(2, "0")}` : ch;
  };
  return q + [...v].map(esc).join("") + q;
}
// Match Python f"{pct:.1f}" round-half-to-even for exact binary halves (k + 0.25 / k + 0.75).
function pyFormat1f(n: number): string {
  if (Number.isFinite(n) && Math.abs(n) < 2 ** 49 && Math.abs(n * 4) % 2 === 1) {
    const scaled = Math.abs(n) * 10;
    const lo = Math.floor(scaled);
    return `${n < 0 || Object.is(n, -0) ? "-" : ""}${((lo % 2 === 0 ? lo : Math.ceil(scaled)) / 10).toFixed(1)}`;
  }
  return n.toFixed(1);
}
const E = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const ph = (text: string): string => E(text).replace(/(\[[A-Z0-9 ,/_-]+\])/g, '<mark class="ph">$1</mark>');
export const richInline = (text: string): string =>
  text.split(/(\*\*[^*]+\*\*)/).map((p) => (p.startsWith("**") && p.endsWith("**") && p.length > 4 ? `<b>${ph(p.slice(2, -2))}</b>` : ph(p))).join("");
const stripHtml = (text: string): string => {
  const i = text.indexOf("//");
  return i === -1 ? E(text) : `${E(pyStrip(text.slice(0, i)))} <i>// ${E(pyStrip(text.slice(i + 2)))}</i>`;
};
const alertIcon = (px = 20): string =>
  `<svg class="ic" viewBox="0 0 24 24" width="${px}" height="${px}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TRIANGLE_ALERT_SVG}</svg>`;
const titleDetail = (label: string): string => {
  const i = label.indexOf(": ");
  return i === -1 ? ph(label) : `<b>${E(label.slice(0, i))}:</b> ${ph(label.slice(i + 2))}`;
};
const renderAlert = (alert: JsonObj, small = false): string =>
  `<div class="${small ? "alert sm" : "alert"}"><b>${alertIcon(20)} ${E(pyGet(alert, "label", "WARN"))} //</b> ${richInline(alert.text)}</div>`;
const sceneSlot = (scene: JsonObj | string, defaultW = 820): string =>
  typeof scene === "string"
    ? `<div data-scene="${E(scene)}" style="width:${defaultW}px"></div>`
    : `<div data-scene="${E(scene.id)}" style="width:${pyGet(scene, "width", defaultW)}px${Object.hasOwn(scene, "zoom") ? `;zoom:${scene.zoom}` : ""}"></div>`;
const req = (o: JsonObj, k: string): any => { if (!Object.hasOwn(o, k)) throw new Error(`KeyError: ${pyRepr(k)}`); return o[k]; };
const panelCard = (c: JsonObj, extra = ""): string =>
  `<div class="panel stat"${extra}><div class="strip">${stripHtml(req(c, "strip"))}</div>` +
  `<div class="pbody"><div class="v">${E(pyStr(req(c, "value")))}</div><div class="c">${richInline(req(c, "caption"))}</div>` +
  `${pyTruthy(c.alert) ? renderAlert(c.alert, true) : ""}</div></div>`;

export function renderSlide(slide: JsonObj, index: number, meta: JsonObj): string {
  const stype = req(slide, "type");
  const foot = `<div class="foot"><span>${E(pyGet(meta, "owner", ""))}</span><span class="mid">${E(pyGet(meta, "subtitle", pyGet(meta, "title", "")))}</span><span>${String(index).padStart(2, "0")}</span></div>`;
  const sid = `s${index}`;
  if (stype === "cover") {
    const eyebrow = slide.eyebrow ? `<div class="eyebrow">${E(slide.eyebrow)}</div>` : "";
    const lead = slide.lead ? `<div class="lead">${richInline(slide.lead)}</div>` : "";
    const head = `${eyebrow}<h1>${ph(req(slide, "title"))}<span class="cur"></span></h1>${lead}`;
    const body = pyTruthy(slide.scene) ? `<div class="hero"><div>${head}</div><div class="scn">${sceneSlot(slide.scene, 820)}</div></div>` : head;
    return `<section class="slide cover" id="${sid}">${body}${foot}</section>`;
  }
  if (stype === "closing") {
    const eyebrow = slide.eyebrow ? `<div class="eyebrow">${E(slide.eyebrow)}</div>` : "";
    const leadRaw = pyGet(slide, "lead", [] as unknown);
    const leadHtml = Array.isArray(leadRaw) ? leadRaw.map((l) => richInline(l)).join("<br>") : richInline(pyStr(leadRaw));
    return `<section class="slide cover" id="${sid}">${eyebrow}<h1>${ph(req(slide, "title"))}<span class="cur"></span></h1><div class="lead">${leadHtml}</div>${foot}</section>`;
  }
  const h2 = `<h2><span class="p">&gt; </span>${ph(req(slide, "title"))}</h2>`;
  if (stype === "data") {
    const statsHtml = ((pyGet(slide, "stats", []) as JsonObj[]) ?? []).map((st) => panelCard(st)).join("");
    const chart = req(slide, "chart") as JsonObj;
    const rows = req(chart, "rows") as JsonObj[];
    if (!chart.max && !rows.length) throw new Error("ValueError: max() iterable argument is empty");
    const mx = chart.max || Math.max(...rows.map((r) => Number(req(r, "value")))) || 1;
    const hasNote = rows.some((r) => r.note !== undefined && r.note !== null);
    const barCls = hasNote ? "bar" : "bar no-note";
    const barsHtml = rows.map((r) => {
      const pct = (100.0 * Number(req(r, "value"))) / Number(mx);
      const valTxt = E(pyStr(pyGet(r, "display", pyStrip(`${r.value} ${pyStr(pyGet(r, "unit", ""))}`))));
      const noteHtml = hasNote ? `<span class="n ai">${E(pyStr(req(r, "note")))}</span>` : "";
      return `<div class="${barCls}"><span>${titleDetail(req(r, "label"))}</span><div><div class="t" style="width:${pyFormat1f(pct)}%;background:${E(pyGet(r, "color", "var(--sig)"))}"></div></div><span class="n">${valTxt}</span>${noteHtml}</div>`;
    }).join("");
    const legendItems = ((pyGet(chart, "legend", []) as JsonObj[]) ?? []).map((lg) => `<span class="lg"><i style="background:${E(req(lg, "color"))}"></i>${E(req(lg, "name"))}</span>`).join("");
    return `<section class="slide" id="${sid}">${h2}<div class="stats">${statsHtml}</div><div class="panel" style="margin-top:22px"><div class="strip">${stripHtml(req(chart, "strip"))}</div><div class="bars">${barsHtml}${legendItems ? `<div class="legend">${legendItems}</div>` : ""}</div></div>${foot}</section>`;
  }
  if (stype === "pipeline") {
    const sc = slide.scene;
    const scnBox = pyTruthy(sc) ? `<div class="panel scn" style="margin-top:26px;height:${typeof sc === "object" && !Array.isArray(sc) ? pyGet(sc, "height", 440) : 440}px;padding:6px 10px">${sceneSlot(sc, 1000)}</div>` : "";
    const cards = ((pyGet(slide, "cards", []) as JsonObj[]) ?? []).map((c) => `<div class="panel"><div class="strip">${stripHtml(req(c, "strip"))}</div><div class="pbody"><div class="v">${E(pyStr(req(c, "value")))}</div><div class="c">${richInline(req(c, "caption"))}</div></div></div>`).join("");
    return `<section class="slide" id="${sid}">${h2}${scnBox}<div class="bigstat">${cards}</div>${slide.note ? `<div class="note">${richInline(slide.note)}</div>` : ""}${foot}</section>`;
  }
  if (stype === "split") {
    const sc = slide.scene;
    const chips = ((pyGet(slide, "chips", []) as JsonObj[]) ?? []).map((ch) => `<span><b>${E(req(ch, "code"))}</b>${E(req(ch, "label"))}</span>`).join("");
    const left = `<div><div class="panel scn" style="height:640px;padding:6px 10px">${pyTruthy(sc) ? sceneSlot(sc, 1010) : ""}</div>${chips ? `<div class="chips">${chips}</div>` : ""}</div>`;
    const right = ((pyGet(slide, "stats", []) as JsonObj[]) ?? []).map((st, idx) => panelCard(st, idx ? ' style="margin-top:22px"' : "")).join("");
    return `<section class="slide" id="${sid}">${h2}<div class="split">${left}<div>${right}</div></div>${foot}</section>`;
  }
  if (stype === "cards") {
    const cols = ((pyGet(slide, "columns", []) as JsonObj[]) ?? []).map((col) => {
      const wimg = pyTruthy(col.scene) ? `<div class="wimg scn"><div data-scene="${E(col.scene)}" style="width:100%"></div></div>` : "";
      const bullets = ((pyGet(col, "bullets", []) as string[]) ?? []).map((b) => `<li>${richInline(b)}</li>`).join("");
      return `<div class="panel win"><div class="strip">${stripHtml(req(col, "strip"))}</div><div class="pbody"><div class="wtop"><div class="v">${E(pyStr(req(col, "value")))}</div>${wimg}</div><div class="c">${richInline(req(col, "caption"))}</div><ul class="b">${bullets}</ul></div></div>`;
    }).join("");
    return `<section class="slide" id="${sid}">${h2}<div class="grid3">${cols}</div>${foot}</section>`;
  }
  if (stype === "list") {
    const lis = ((pyGet(slide, "items", []) as unknown[]) ?? []).map((item) => {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const o = item as JsonObj;
        return pyTruthy(o.title) ? `<li><b>${E(o.title)}:</b> ${richInline(req(o, "text"))}</li>` : `<li>${richInline(req(o, "text"))}</li>`;
      }
      return `<li>${richInline(pyStr(item))}</li>`;
    }).join("");
    const alertHtml = pyTruthy(slide.alert) ? `<div style="margin-top:26px">${renderAlert(slide.alert)}</div>` : "";
    return `<section class="slide" id="${sid}">${h2}<div class="panel" style="margin-top:34px"><div class="strip">${stripHtml(req(slide, "strip"))}</div><div class="pbody" style="padding:30px 34px"><ul class="b vis">${lis}</ul></div></div>${alertHtml}${foot}</section>`;
  }
  if (stype === "bullets") {
    const lis = ((pyGet(slide, "items", []) as string[]) ?? []).map((item) => `<li>${richInline(item)}</li>`).join("");
    return `<section class="slide" id="${sid}">${h2}<ul class="b l" style="margin-top:44px">${lis}</ul>${foot}</section>`;
  }
  throw new Error(`ValueError: Unsupported slide type: ${pyRepr(stype)}`);
}

export function buildDeck(spec: JsonObj, scenesFragment = ""): string {
  const meta = pyGet(spec, "meta", {} as JsonObj);
  const brandSpec = pyGet(meta, "brand", "ops-orange" as string | JsonObj);
  let brand: Brand;
  if (typeof brandSpec === "string") {
    if (!Object.hasOwn(BRANDS, brandSpec)) throw new Error(`ValueError: Unknown brand preset ${pyRepr(brandSpec)}. Options: ${Object.keys(BRANDS).sort().join(", ")}`);
    brand = BRANDS[brandSpec]!;
  } else {
    brand = { signal: req(brandSpec, "signal"), ink: pyGet(brandSpec, "ink", brandSpec.signal), on: pyGet(brandSpec, "on", "#FFFFFF"), strip: pyGet(brandSpec, "strip", brandSpec.signal) };
  }
  const slidesHtml = (req(spec, "slides") as JsonObj[]).map((s, i) => renderSlide(s, i + 1, meta)).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${E(pyGet(meta, "title", "Presentation"))}</title><style>${renderCss(brand)}</style></head><body>\n${slidesHtml}\n${scenesFragment}</body></html>\n`;
}

export function exampleSpec(): JsonObj {
  return {
    meta: { title: "Q3 platform delivery review", owner: "Platform Engineering", subtitle: "Delivery impact // Jul 1 to Sep 30", brand: "ops-orange" },
    slides: [
      { type: "cover", eyebrow: "Platform Engineering // Q3 review", title: "6 core services shipped in 90 days" },
      {
        type: "data", title: "32 eng-weeks saved vs baseline estimates",
        stats: [
          { strip: "Shipped", value: "6", caption: "production capabilities" },
          { strip: "Spend // quarter", value: "$18.4k", caption: "tooling and compute", alert: { label: "WARN", text: "**$3.2k** came from an unguarded retry job in August." } },
          { strip: "Baseline // team of 6", value: "5 to 11 mo", caption: "floor to typical estimate" },
        ],
        chart: {
          strip: "Delivered // baseline weeks and tracked spend ($2.1k untied)",
          legend: [
            { name: "Developer tools", color: "#17B6A8" }, { name: "Platform delivery", color: "#0961BB" },
            { name: "Security", color: "#7347AF" }, { name: "Operations", color: "#A43068" },
          ],
          rows: [
            { label: "Catalog: service index and search", value: 18, unit: "wk", color: "#17B6A8", note: "$3.8k" },
            { label: "Templates: one-command service setup", value: 24, unit: "wk", color: "#0961BB", note: "$4.1k" },
            { label: "Deploy pipeline: automated canary gates", value: 20, unit: "wk", color: "#0961BB", note: "$3.2k" },
            { label: "Policy checks: boundary auth at ingress", value: 16, unit: "wk", color: "#7347AF", note: "$2.9k" },
            { label: "Token audit: scoped short-lived creds", value: 12, unit: "wk", color: "#7347AF", note: "$1.1k" },
            { label: "Telemetry: SLO alerts and dashboards", value: 14, unit: "wk", color: "#A43068", note: "$1.2k" },
          ],
        },
      },
      {
        type: "pipeline", title: "How the 5 to 11 month estimate was built",
        cards: [
          { strip: "Floor // lean senior team", value: "5 mo", caption: "**62 eng-weeks** for a team of 6" },
          { strip: "Typical // mixed team", value: "11 mo", caption: "**104 eng-weeks** for a team of 6" },
        ],
        note: "Calendar months follow the critical dependency path. Verified as of [REVIEW DATE].",
      },
      {
        type: "split", title: "19 teams already build on the platform",
        chips: [{ code: "GW", label: "API Gateway" }, { code: "BL", label: "Build Runner" }, { code: "CT", label: "Catalog" }],
        stats: [
          { strip: "Teams building", value: "19", caption: "**410 commits** in Q3" },
          { strip: "Requests // 7 days", value: "48.2k", caption: "across **86 engineers**" },
          { strip: "Services live", value: "14", caption: "**11** owned by product teams" },
        ],
      },
      {
        type: "cards", title: "Operational work in the same 90 days",
        columns: [
          { strip: "Standards", value: "42", caption: "architecture records merged", bullets: ["Ingress policy spec approved", "Deprecated queue format retired", "Runbook checks added to CI"] },
          { strip: "Adoption", value: "19", caption: "product teams onboarded", bullets: ["**14 services** using new template", "Median setup down to 2 hours", "Zero manual IAM tickets"] },
          { strip: "Reliability", value: "99.9%", caption: "gateway uptime in Q3", bullets: ["Canary caught 3 bad rollouts", "Mean recovery under 8 minutes", "Alert noise cut by half"] },
        ],
      },
      {
        type: "list", title: "Q4 goals", strip: "Draft priorities // for review",
        items: [
          { title: "Self-serve rollbacks", text: "any service owner reverts a bad release in one click" },
          { title: "Shared test data", text: "seeded sandbox fixtures for every new repo" },
          "[MORE GOALS]",
        ],
      },
      {
        type: "closing", eyebrow: "Next step", title: "Fund Q4 rollout across all teams",
        lead: ["Approve shared sandbox accounts and **2 platform engineers**.", "Target start: **[START DATE]**."],
      },
    ],
  };
}

const usageBlock = (prog: string): string =>
  `usage: ${prog} [-h] [--input INPUT] [--output OUTPUT]\n${" ".repeat(8 + prog.length)}[--scenes SCENES] [--example EXAMPLE]`;
function printHelp(prog: string): void {
  process.stdout.write(
    `${usageBlock(prog)}\n\nBuild Ops Console HTML slides from JSON.\n\noptions:\n` +
      "  -h, --help         show this help message and exit\n  --input INPUT      Input deck JSON path\n" +
      "  --output OUTPUT    Output HTML path\n  --scenes SCENES    Optional ops-console-scenes scenes.fragment.html\n" +
      "  --example EXAMPLE  Write an example deck HTML file to this path\n",
  );
}
export function main(argv = process.argv.slice(2), prog = path.basename(process.argv[1] ?? "deck-template.ts")): number {
  function err(msg: string): never {
    process.stderr.write(`${usageBlock(prog)}\n${prog}: error: ${msg}\n`);
    process.exit(2);
  }
  let [input, output, scenes, example] = [undefined, undefined, undefined, undefined] as Array<string | undefined>;
  const bad: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") { printHelp(prog); return 0; }
    const take = (flag: string): string => { if (i + 1 >= argv.length) err(`argument ${flag}: expected one argument`); return argv[++i]!; };
    if (a === "--input") input = take(a);
    else if (a.startsWith("--input=")) input = a.slice(8);
    else if (a === "--output") output = take(a);
    else if (a.startsWith("--output=")) output = a.slice(9);
    else if (a === "--scenes") scenes = take(a);
    else if (a.startsWith("--scenes=")) scenes = a.slice(9);
    else if (a === "--example") example = take(a);
    else if (a.startsWith("--example=")) example = a.slice(10);
    else bad.push(a);
  }
  if (bad.length > 0) err(`unrecognized arguments: ${bad.join(" ")}`);
  try {
    if (example !== undefined) {
      const target = example === "" ? "." : example;
      const htmlOut = buildDeck(exampleSpec());
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, htmlOut, "utf8");
      process.stdout.write(`wrote example deck to ${target} (${pyLen(htmlOut)} bytes)\n`);
      return 0;
    }
    if (!input || !output) err("--input and --output are required unless --example is passed");
    const spec = JSON.parse(readFileSync(input, "utf8")) as JsonObj;
    const htmlOut = buildDeck(spec, scenes ? readFileSync(scenes, "utf8") : "");
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, htmlOut, "utf8");
    process.stdout.write(`wrote ${spec.slides.length} slides to ${output} (${pyLen(htmlOut)} bytes)\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
if (import.meta.main) process.exit(main());
