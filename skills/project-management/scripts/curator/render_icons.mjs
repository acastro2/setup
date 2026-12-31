#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const [, , manifestPath, outDir] = process.argv;
if (!manifestPath || !outDir) {
  console.error("Usage: node render_icons.mjs <manifest.json> <outdir>");
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const glyphsPath = path.resolve(here, "../../../visual-design/scenes/assets/glyphs.json");
const glyphs = fs.existsSync(glyphsPath) ? JSON.parse(fs.readFileSync(glyphsPath, "utf8")) : {};
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (!Array.isArray(manifest)) throw new Error("manifest must be a JSON array");

fs.mkdirSync(outDir, { recursive: true });
const items = manifest.filter(
  (it) =>
    it &&
    typeof it.glyph === "string" &&
    typeof it.color === "string" &&
    typeof it.file === "string" &&
    /^#[0-9a-fA-F]{6}$/.test(it.color) &&
    path.basename(it.file) === it.file &&
    typeof glyphs[it.glyph] === "string",
);

if (items.length === 0) process.exit(0);

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 48, height: 48 } });
  for (const { glyph, color, file } of items) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${glyphs[glyph]}</svg>`;
    await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
    await page.screenshot({
      path: path.join(outDir, file),
      omitBackground: true,
      clip: { x: 0, y: 0, width: 48, height: 48 },
    });
  }
} finally {
  await browser.close();
}
