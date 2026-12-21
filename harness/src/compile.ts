// Compile harness entrypoints ahead-of-time with Bun 1.5.0 (`bun compile --no-compile-runtime --compile-in-place`).
// Usage: bun src/compile.ts
import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const ENTRYPOINTS: readonly [entry: string, out: string][] = [
  ["guard-lite.ts", "dist/guard-lite.aot"],
  ["src/adapters/claude.ts", "dist/claude.aot"],
  ["src/cli.ts", "dist/cli.aot"],
  ["src/mcp/agent.ts", "dist/agent.aot"],
  ["src/serve/main.ts", "dist/serve.aot"],
]

const ROOT = resolve(dirname(import.meta.path), "..")

export function bunBin(): string {
  const stateDir = process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
  const stable = join(stateDir, "bin", "bun")
  return existsSync(stable) ? stable : process.execPath
}

export function compileAll(root = ROOT): void {
  mkdirSync(join(root, "dist"), { recursive: true })
  const bun = bunBin()
  for (const [entry, out] of ENTRYPOINTS) {
    const entryPath = join(root, entry)
    const outPath = join(root, out)
    const res = Bun.spawnSync(
      [bun, "compile", "--no-compile-runtime", "--compile-in-place", "--outfile", outPath, entryPath],
      {
        cwd: root,
        env: process.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    )
    if (res.exitCode !== 0) {
      const detail = (res.stderr.toString() + res.stdout.toString()).trim()
      throw new Error(`bun compile failed for ${entry} (exit ${res.exitCode ?? 1}): ${detail}`)
    }
  }
}

if (import.meta.main) {
  try {
    compileAll()
  } catch (e) {
    console.error((e as Error).message)
    process.exit(1)
  }
}
