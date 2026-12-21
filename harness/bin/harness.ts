import { spawnSync } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import path from "node:path"
const isFile = (p: string) => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
export function main(argv: string[] = process.argv.slice(2)): number {
  let self = import.meta.path
  try {
    self = realpathSync(self)
  } catch {}
  const dir = path.dirname(self),
    aot = `${dir}/../dist/cli.aot`
  const m =
    !process.env.BUN && !Bun.which("bun") && Bun.which("mise")
      ? spawnSync("mise", ["which", "bun"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      : null
  const bun = process.env.BUN || Bun.which("bun") || (m?.status === 0 ? m.stdout.trim() : "")
  if (!bun) {
    process.stderr.write("harness: bun not found (set BUN)\n")
    return 1
  }
  const r = spawnSync(bun, isFile(aot) ? ["--aot-program-file", aot, ...argv] : [`${dir}/../src/cli.ts`, ...argv], {
    stdio: "inherit",
  })
  return r.status ?? (r.error ? 127 : 1)
}
if (import.meta.main) process.exit(main())
