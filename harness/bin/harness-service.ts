import { spawnSync } from "node:child_process"
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
const isExec = (p: string): boolean => {
  if (!p) return false
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}
const ok = (cmd: string, args: string[], env?: NodeJS.ProcessEnv, quiet = true): boolean =>
  spawnSync(cmd, args, { stdio: quiet ? "ignore" : ["ignore", "ignore", "inherit"], env }).status === 0
const must = (cmd: string, args: string[], env?: NodeJS.ProcessEnv, quiet = false): number =>
  spawnSync(cmd, args, { stdio: quiet ? "ignore" : "inherit", env }).status ?? 1

export function main(argv: string[] = process.argv.slice(2)): number {
  const cmd = argv[0] || "status",
    rest = argv.slice(1),
    home = process.env.HOME ?? ""
  const root = path.resolve(path.dirname(import.meta.path), "..")
  const isDarwin = (spawnSync("uname", [], { encoding: "utf8" }).stdout ?? "").trim() === "Darwin"
  let bun = Bun.which("bun") ?? "",
    port = process.env.HARNESS_PORT || (isDarwin ? "4316" : "4317")
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--bun") bun = rest[++i] ?? ""
    else if (rest[i] === "--port") port = rest[++i] ?? ""
    else {
      process.stderr.write(`harness-service: unknown argument ${rest[i]}\n`)
      return 2
    }
  }
  if (!bun && Bun.which("mise")) {
    const m = spawnSync("mise", ["which", "bun"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    bun = m.status === 0 ? m.stdout.trim() : ""
  }
  if (cmd === "install" && !isExec(bun)) {
    process.stderr.write("harness-service: bun not found; pass --bun\n")
    return 1
  }
  const tlsdir = process.env.HARNESS_TLS_DIR || `${home}/.config/harness/tls`
  const scheme = isFile(`${tlsdir}/localhost.pem`) && isFile(`${tlsdir}/localhost-key.pem`) ? "https" : "http"
  const svcPath = `${path.dirname(bun)}:${process.env.PATH ?? ""}`,
    label = "com.alex.harness-serve"
  const mainRun = `${root}/bin/harness-serve-run`,
    uid = String(process.getuid?.() ?? "")
  try {
    chmodSync(mainRun, statSync(mainRun).mode | 0o111)
  } catch {}

  if (isDarwin) {
    const plist = `${home}/Library/LaunchAgents/${label}.plist`,
      domain = `gui/${uid}`,
      target = `${domain}/${label}`
    const want = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${mainRun}</string></array>
  <key>EnvironmentVariables</key><dict><key>HARNESS_PORT</key><string>${port}</string><key>PATH</key><string>${svcPath}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${home}/Library/Logs/harness-serve.log</string>
  <key>StandardErrorPath</key><string>${home}/Library/Logs/harness-serve.log</string>
</dict></plist>\n`
    if (cmd === "install") {
      mkdirSync(path.dirname(plist), { recursive: true })
      if (
        isFile(plist) &&
        readFileSync(plist, "utf8").replace(/\n+$/, "") === want.trimEnd() &&
        ok("launchctl", ["print", target])
      ) {
        process.stdout.write(`no change: ${plist}\n`)
        return 0
      }
      ok("launchctl", ["bootout", target])
      for (let i = 0; i < 50 && ok("launchctl", ["print", target]); i++) ok("sleep", ["0.2"])
      writeFileSync(plist, want)
      const rc = must("launchctl", ["bootstrap", domain, plist])
      if (rc !== 0) return rc
      process.stdout.write(`installed: ${plist} (${scheme}://localhost:${port})\n`)
      return 0
    }
    if (cmd === "uninstall") {
      ok("launchctl", ["bootout", target])
      rmSync(plist, { force: true })
      process.stdout.write(`removed: ${plist}\n`)
      return 0
    }
    if (cmd === "status") {
      const r = spawnSync("launchctl", ["print", target], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      const hits = (r.stdout ?? "").split("\n").filter((l) => /state|pid/.test(l))
      if (hits.length) process.stdout.write(`${hits.join("\n")}\n`)
      if (!hits.length || r.status !== 0) process.stdout.write("not running\n")
      return 0
    }
    process.stderr.write("usage: harness-service install|uninstall|status\n")
    return 2
  }

  const unit = `${home}/.config/systemd/user/harness-serve.service`
  const want = `[Unit]
Description=harness serve: page, waker and jobs (D59)

[Service]
ExecStart=${mainRun}
Environment=HARNESS_PORT=${port}
Environment="PATH=${svcPath}"
Restart=always
RestartSec=5

[Install]
WantedBy=default.target\n`
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}` }
  if (cmd === "install") {
    mkdirSync(path.dirname(unit), { recursive: true })
    if (
      isFile(unit) &&
      readFileSync(unit, "utf8").replace(/\n+$/, "") === want.trimEnd() &&
      ok("systemctl", ["--user", "is-active", "--quiet", "harness-serve"], env, false)
    ) {
      process.stdout.write(`no change: ${unit}\n`)
      return 0
    }
    writeFileSync(unit, want)
    for (const [args, quiet] of [
      [["--user", "daemon-reload"], false],
      [["--user", "enable", "--now", "harness-serve"], true],
      [["--user", "restart", "harness-serve"], false],
    ] as const) {
      const rc = must("systemctl", [...args], env, quiet)
      if (rc !== 0) return rc
    }
    process.stdout.write(`installed: ${unit} (${scheme}://localhost:${port})\n`)
    return 0
  }
  if (cmd === "uninstall") {
    ok("systemctl", ["--user", "disable", "--now", "harness-serve"], env)
    rmSync(unit, { force: true })
    const rc = must("systemctl", ["--user", "daemon-reload"], env)
    if (rc !== 0) return rc
    process.stdout.write(`removed: ${unit}\n`)
    return 0
  }
  if (cmd === "status") {
    spawnSync("systemctl", ["--user", "is-active", "harness-serve"], { stdio: "inherit", env })
    return 0
  }
  process.stderr.write("usage: harness-service install|uninstall|status\n")
  return 2
}
if (import.meta.main) process.exit(main())
