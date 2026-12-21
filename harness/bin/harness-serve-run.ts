import { spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import path from "node:path"
const isFile = (p: string) => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
export function main(argv: string[] = process.argv.slice(2)): number {
  const state = process.env.HARNESS_STATE_DIR || `${process.env.HOME ?? ""}/.local/state/harness`
  let dir = `${state}/current/harness`
  if (!isFile(`${dir}/dist/serve.aot`) && !isFile(`${dir}/src/serve/main.ts`))
    dir = path.resolve(path.dirname(import.meta.path), "..")
  const bun = process.env.HARNESS_BUN || Bun.which("bun") || ""
  if (!bun) {
    process.stderr.write("harness-serve-run: bun not found (set HARNESS_BUN)\n")
    return 127
  }
  const r = spawnSync(
    bun,
    isFile(`${dir}/dist/serve.aot`)
      ? ["--aot-program-file", `${dir}/dist/serve.aot`, ...argv]
      : [`${dir}/src/serve/main.ts`, ...argv],
    { stdio: "inherit" },
  )
  return r.status ?? (r.error ? 127 : 1)
}
if (import.meta.main) process.exit(main())
