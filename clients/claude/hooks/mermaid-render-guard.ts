import { readFileSync } from "node:fs";
import {
  isPlainObject,
  PY_WS,
  pySplitlines,
  pyStrip,
  pyTruthy,
  readStdinJson,
} from "./lib/hook";

const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UNIVERSAL_NEWLINE = /\r\n|\n|\r/;
const DIAGRAM_START = new RegExp(
  `^${PY_WS}*(?:graph|flowchart)${PY_WS}+(?:TD|TB|BT|LR|RL)(?![\\p{L}\\p{N}\\p{Pc}])` +
    `|^${PY_WS}*(?:sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram)(?![\\p{L}\\p{N}\\p{Pc}])`,
  "u",
);
// Match Python's re.M `^` (start of string or right after `\n` only) with re.S `.`.
const FENCE = /(?<![^\n])```([^\n`]*)\n(.*?)(?<![^\n])```/gs;

// Match Python json.dumps default separators (": " and ", ") byte-for-byte.
const BLOCK_OUTPUT =
  '{"decision": "block", "reason": "Your reply pastes raw mermaid source in a plain code fence. The terminal cannot draw it. Render it with `node ~/.claude/scripts/mermaid-art/render.mjs` (diagram on stdin) and replace the fence with the Unicode art. On a non-zero exit, use a ```mermaid fence and say why it did not render."}\n';

function lastTurnText(transcriptPath: string): string | null {
  let raw: string;
  try {
    raw = UTF8_STRICT.decode(readFileSync(transcriptPath));
  } catch {
    return null;
  }
  let texts: string[] = [];
  for (const line of raw.split(UNIVERSAL_NEWLINE)) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const msg = isPlainObject(entry.message) ? entry.message : {};
    const content = msg.content;
    if (entry.type === "user") {
      // A real prompt, not a tool result, starts a new turn.
      const isPrompt =
        typeof content === "string" ||
        (Array.isArray(content) &&
          content.some((item) => isPlainObject(item) && item.type === "text"));
      if (isPrompt) {
        texts = [];
      }
    } else if (entry.type === "assistant" && Array.isArray(content)) {
      for (const item of content) {
        if (isPlainObject(item) && item.type === "text") {
          texts.push(typeof item.text === "string" ? item.text : "");
        }
      }
    }
  }
  return texts.join("\n");
}

async function main(): Promise<void> {
  const data = await readStdinJson();
  if (!data) return;
  if (pyTruthy(data.stop_hook_active)) return;

  let text: unknown = data.last_assistant_message;
  if (!pyTruthy(text) && pyTruthy(data.transcript_path) && typeof data.transcript_path === "string") {
    text = lastTurnText(data.transcript_path);
  }
  if (typeof text !== "string" || !text) return;

  for (const match of text.matchAll(FENCE)) {
    const lang = match[1] ?? "";
    const body = match[2] ?? "";
    if (pyStrip(lang).toLowerCase() === "mermaid") continue;
    const first = pySplitlines(body).find((line) => pyStrip(line).length > 0) ?? "";
    if (DIAGRAM_START.test(first)) {
      process.stdout.write(BLOCK_OUTPUT);
      return;
    }
  }
}

try {
  await main();
} catch {
  // Invalid input exits 0 silently.
}
