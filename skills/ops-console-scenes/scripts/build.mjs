#!/usr/bin/env node
// Build and audit Ops Console scenes.
//
//   node scripts/build.mjs scenes.js --out dir          audit, then write dir/scenes.fragment.html and dir/page.html
//   node scripts/build.mjs scenes.js --icons --out dir  audit icon scenes at 72 px, then write dir/icons.json and dir/scene.css
//   node scripts/build.mjs scenes.js --audit            audit only; exit 1 on any problem
//
// scenes.js is a plain script that defines
//   var SCENES = { id: { title, note, label, build(s, GL), opt } }
//   var PAGE   = { title, bar, eyebrow, heading, lead }      (optional, used by page.html)
// GL holds Lucide glyph markup by name (assets/glyphs.json). KITS holds the recipes (assets/recipes.js).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const A = (f) => fs.readFileSync(path.join(here, "..", "assets", f), "utf8");
const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith("--"));
const flag = (n) => args.includes("--" + n);
const opt = (n, d) => (args.includes("--" + n) ? args[args.indexOf("--" + n) + 1] : d);
if (!src) {
  console.error("usage: node scripts/build.mjs scenes.js [--out dir] [--icons] [--audit]");
  process.exit(2);
}

const kit = A("scene-kit.js");
const recipes = A("recipes.js");
const glyphs = JSON.parse(A("glyphs.json"));
const source = fs.readFileSync(src, "utf8");
const Scene = new Function(kit + ";return Scene")();
const used = new Set();
const GL = new Proxy(glyphs, {
  get(t, k) {
    if (typeof k !== "string") return undefined;
    if (!(k in t)) throw new Error('no glyph "' + k + '". Available: ' + Object.keys(t).join(" "));
    used.add(k);
    return t[k];
  },
});
const { SCENES, PAGE } = new Function("Scene", recipes + "\n" + source + '\n;return {SCENES:SCENES,PAGE:typeof PAGE==="undefined"?null:PAGE}')(Scene);

// ---- icon mode: audit at 72 px, write icons.json and scene.css ----
if (flag("icons")) {
  const iconEntries = Object.entries(SCENES).filter(([, sc]) => sc.opt && sc.opt.icon);
  if (!iconEntries.length) {
    console.error("FAIL: no icon scenes found (set opt: { icon: true }).");
    process.exit(1);
  }
  let problems = 0;
  const rows = [];
  for (const [id, sc] of iconEntries) {
    const s = new Scene();
    sc.build(s, GL);
    const t = process.hrtime.bigint();
    const a = s.audit(72, { maxUnit: sc.opt && sc.opt.maxUnit, icon: true });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    rows.push(`${id.padEnd(12)} ${String(72).padStart(5)}px  ${String(a.stats.parts).padStart(4)} parts  ${ms.toFixed(1).padStart(6)} ms  ${a.problems.length ? "✕ " + a.problems.length + " problems" : "✓ clean"}`);
    a.problems.forEach((p) => rows.push("      ✕ " + p));
    a.warnings.forEach((p) => rows.push("      ▲ " + p));
    problems += a.problems.length;
  }
  console.log(rows.join("\n"));
  console.log(problems ? `\nFAIL: ${problems} problem(s). Fix the geometry, then build again.` : `\nPASS: ${iconEntries.length} icon(s) clean at 72 px.`);
  if (problems || flag("audit")) process.exit(problems ? 1 : 0);

  const out = opt("out", ".");
  fs.mkdirSync(out, { recursive: true });
  const icons = {};
  for (const [id, sc] of iconEntries) {
    const s = new Scene();
    sc.build(s, GL);
    icons[id] = s.render(96, {
      motion: false,
      icon: true,
      label: sc.label || sc.title || id,
      maxUnit: sc.opt && sc.opt.maxUnit,
    });
  }
  const iconsPath = path.join(out, "icons.json");
  const cssPath = path.join(out, "scene.css");
  fs.writeFileSync(iconsPath, JSON.stringify(icons, null, 2) + "\n");
  fs.writeFileSync(cssPath, A("scene.css"));
  console.log(`wrote ${iconsPath} (${iconEntries.length} icons) and ${cssPath}`);
  process.exit(0);
}

// ---- audit: three widths, zero problems ----
let problems = 0;
const rows = [];
for (const [id, sc] of Object.entries(SCENES)) {
  for (const w of [1100, 620, 361]) {
    const s = new Scene();
    sc.build(s, GL);
    const t = process.hrtime.bigint();
    const a = s.audit(w, { maxUnit: sc.opt && sc.opt.maxUnit, compact: w < 540 ? true : undefined });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    rows.push(`${id.padEnd(12)} ${String(w).padStart(5)}px  ${String(a.stats.parts).padStart(4)} parts  ${ms.toFixed(1).padStart(6)} ms  ${a.problems.length ? "✕ " + a.problems.length + " problems" : "✓ clean"}${a.stats.compact ? "  (pins and legend)" : ""}`);
    if (w !== 620) {
      a.problems.forEach((p) => rows.push("      ✕ " + p));
      if (w === 1100) a.warnings.forEach((p) => rows.push("      ▲ " + p));
    }
    problems += a.problems.length;
  }
}
console.log(rows.join("\n"));
console.log(problems ? `\nFAIL: ${problems} problem(s). Fix the geometry, then build again.` : "\nPASS: audit clean at 1100, 620 and 361 px.");
if (problems || flag("audit")) process.exit(problems ? 1 : 0);

// ---- write the fragment and the page ----
const out = opt("out", ".");
fs.mkdirSync(out, { recursive: true });
const gl = {};
[...used].sort().forEach((k) => (gl[k] = glyphs[k]));
const mount =
  'var SCENE_MOUNTS={};document.querySelectorAll("[data-scene]").forEach(function(el){var sc=SCENES[el.getAttribute("data-scene")];if(!sc)return;var o={label:sc.label};for(var k in sc.opt||{})o[k]=sc.opt[k];' +
  'var out=el.closest(".fig")&&el.closest(".fig").querySelector("output");if(sc.readout&&out)o.onStep=function(step){out.textContent=typeof sc.readout==="function"?sc.readout(step):sc.readout};' +
  'var m=SCENE_MOUNTS[el.getAttribute("data-scene")]=Scene.mount(el,function(s){sc.build(s,GL)},o);' +
  // A scene with lift-apart levels gets its control in the figure card.
  'var fb=o.explode&&el.closest(".fig")&&el.closest(".fig").querySelector(".fig-b");if(fb){var b=document.createElement("button");b.type="button";b.className="btn";b.textContent="Take apart";b.setAttribute("aria-pressed","false");fb.insertBefore(b,fb.lastElementChild);b.addEventListener("click",function(){var on=m.explode();b.setAttribute("aria-pressed",on);b.textContent=on?"Put together":"Take apart"})}});';
// A literal "</script" inside the inlined source would close the tag early.
const safe = (js) => js.replace(/<\/script/gi, "<\\/script");
const fragment = `<style>\n${A("scene.css")}</style>\n<script>\n${safe(kit)}\n${safe(recipes)}\nvar GL=${safe(JSON.stringify(gl))};\n${safe(source)}\n${mount}\n</script>\n`;
fs.writeFileSync(path.join(out, "scenes.fragment.html"), fragment);

const P = PAGE || {};
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
let n = 0;
const figs = Object.entries(SCENES)
  .map(([id, sc]) => `<div class="fig"><div class="fig-t"><span>Fig ${++n}</span><b>${esc(sc.title || id)}</b></div><div class="fig-s"><div data-scene="${id}"></div></div><div class="fig-b"><span>${esc(sc.note)}</span><output></output></div></div>`)
  .join("\n");
const page = `<title>${esc(P.title || "Scenes")}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&family=Inter:wght@400;500;600&display=swap">
<style>
/* Layout: sticky console bar with primary color, replay and theme toggle; a short intro; one figure card per scene. */
${A("page/base.css")}
${A("page/toggle.css")}
.figs{display:grid;gap:1rem;grid-template-columns:minmax(0,1fr)} .fig-s>div{min-width:0} .fig-b .btn{margin:-.3rem auto -.3rem 0}
h1.t{font:500 clamp(1.5rem,4vw,2.4rem)/1.15 var(--mono);letter-spacing:-.03em;margin:.5rem 0 0;text-wrap:balance} h1.t::before{content:"> ";color:var(--signal)}
.lead2{font:400 1rem/1.6 var(--sans);color:var(--muted);max-width:62ch;margin:.4rem 0 0}
.eyebrow{font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;margin:0} .eyebrow::before{content:"";display:inline-block;width:.7em;height:.7em;background:var(--signal);border-radius:50%;margin-right:.7em}
</style>
<header class="bar"><div class="wrap">
  <b>Ops Console <i>// ${esc(P.bar || "scenes")}</i></b>
  <label class="ctl" for="brand">Primary<select id="brand"></select></label>
  <div class="seg"><button type="button" id="all">Replay</button><button type="button" id="hold" aria-pressed="false">Pause</button></div>
  ${A("page/toggle.html").trim()}
</div></header>
<main class="wrap">
<section>${P.eyebrow ? `<p class="eyebrow">${esc(P.eyebrow)}</p>` : ""}<h1 class="t">${esc(P.heading || P.title || "Scenes")}</h1>${P.lead ? `<p class="lead2">${esc(P.lead)}</p>` : ""}</section>
<section><div class="figs">
${figs}
</div></section>
</main>
${fragment}<script>
var PRE=${A("page/presets.json").trim()},ORDER=["orange","red","amber","green","teal","cyan","blue","indigo","violet","pink","graphite","chamberlain","myq"],NAME={chamberlain:"Chamberlain",myq:"myQ"};
var root=document.documentElement,brand="orange",KEY="ops-scenes-brand";try{var sv=localStorage.getItem(KEY);if(sv&&PRE[sv])brand=sv}catch(e){}
var sel=document.getElementById("brand");ORDER.forEach(function(k){var o=document.createElement("option");o.value=k;o.textContent=NAME[k]||k.charAt(0).toUpperCase()+k.slice(1);sel.appendChild(o)});
function applyBrand(){var t=PRE[brand],m={"--sig-l":t.light.signal,"--ink-l":t.light.ink,"--on-l":t.light.on,"--sig-d":t.dark.signal,"--ink-d":t.dark.ink,"--on-d":t.dark.on};Object.keys(m).forEach(function(k){root.style.setProperty(k,m[k])});sel.value=brand;try{localStorage.setItem(KEY,brand)}catch(e){}}
sel.addEventListener("change",function(){brand=sel.value;applyBrand()});applyBrand();
document.getElementById("all").addEventListener("click",function(){Object.keys(SCENE_MOUNTS).forEach(function(k){SCENE_MOUNTS[k].replay()})});
var hold=document.getElementById("hold");hold.addEventListener("click",function(){var on=hold.getAttribute("aria-pressed")!=="true";hold.setAttribute("aria-pressed",on);hold.textContent=on?"Play":"Pause";Object.keys(SCENE_MOUNTS).forEach(function(k){SCENE_MOUNTS[k].pause(on)})});
${A("page/toggle.js")}
</script>
`;
fs.writeFileSync(path.join(out, "page.html"), page);
console.log(`wrote ${path.join(out, "scenes.fragment.html")} (${(fragment.length / 1024).toFixed(0)} KB) and ${path.join(out, "page.html")} (${(page.length / 1024).toFixed(0)} KB)`);
