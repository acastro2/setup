import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, statSync } from "node:fs"
const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
export function main(): number {
  if (!Bun.which("mkcert")) {
    process.stderr.write("harness-tls: mkcert not found on PATH\n")
    return 1
  }
  const dir = process.env.HARNESS_TLS_DIR || `${process.env.HOME ?? ""}/.config/harness/tls`
  const cert = `${dir}/localhost.pem`,
    key = `${dir}/localhost-key.pem`
  const ca = spawnSync("mkcert", ["-CAROOT"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
  if (ca.status !== 0) return ca.status ?? 1
  const root = `${ca.stdout.replace(/\n+$/, "")}/rootCA.pem`
  if (!isFile(root)) {
    process.stderr.write(`harness-tls: no mkcert root CA at ${root} (run mkcert -install once)\n`)
    return 1
  }
  if (
    isFile(cert) &&
    isFile(key) &&
    spawnSync("openssl", ["verify", "-CAfile", root, cert], { stdio: "ignore" }).status === 0 &&
    spawnSync("openssl", ["x509", "-in", cert, "-noout", "-checkend", String(30 * 86400)], { stdio: "ignore" })
      .status === 0
  ) {
    process.stdout.write(`no change: ${cert}\n`)
    return 0
  }
  mkdirSync(dir, { recursive: true })
  const gen = spawnSync("mkcert", ["-cert-file", cert, "-key-file", key, "localhost", "127.0.0.1", "::1"], {
    stdio: "ignore",
  })
  if (gen.status !== 0) return gen.status ?? 1
  chmodSync(key, 0o600)
  process.stdout.write(`issued: ${cert}\n`)
  return 0
}
if (import.meta.main) process.exit(main())
