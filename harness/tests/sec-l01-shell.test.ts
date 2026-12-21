// Regression guards for security-audit run-1 lane l01-shell (7 findings + .config/opencode/bin).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { checkShell, type ShellCtx } from "../src/shell/rules"

let tmp = ""
let home = ""
let work = ""
let linkToLedger = ""
let ctx: ShellCtx
let ctxFeat: ShellCtx
let ctxHarness: ShellCtx

beforeAll(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  tmp = mkdtempSync(join("/tmp/opencode", "sec-l01-shell-"))
  home = join(tmp, "home")
  work = join(tmp, "work")
  mkdirSync(join(home, ".local/state/harness"), { recursive: true })
  mkdirSync(join(home, ".claude"), { recursive: true })
  mkdirSync(join(home, ".config/opencode/bin"), { recursive: true })
  mkdirSync(join(work, "sub"), { recursive: true })
  writeFileSync(join(home, ".local/state/harness/ledger.db"), "x")
  writeFileSync(join(home, ".claude/settings.json"), "{}")
  writeFileSync(join(work, "s.json"), "{}")
  linkToLedger = join(tmp, "ledger-link")
  symlinkSync(join(home, ".local/state/harness"), linkToLedger)

  ctx = {
    cwd: work,
    home,
    repoRoot: work,
    allowRoots: [work],
    branch: "main",
  }
  ctxFeat = { ...ctx, branch: "feat" }
  ctxHarness = { ...ctx, cwd: "/src/harness", repoRoot: "/src", allowRoots: ["/src"] }
})

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

describe("l01-shell security regressions", () => {
  test("1. emit-command-word-opaque-bypass: must deny", () => {
    const cases: Array<[string, string]> = [
      ["c=$(which rm); $c -rf /outside", "recursive-delete"],
      ["c=$(command -v git); $c reset --hard", "destructive-git"],
      ["c=$(which gh); $c pr merge 1", "merge-in-shell"],
      ["c=$(which harness); $c approve abc12345", "harness-self"],
      ["${u:-rm} -rf /outside", "opaque-exec"],
      ["${u:-harness} approve abc12345", "opaque-exec"],
      ["env $c -rf /outside", "opaque-exec"],
      ["/bin/$c -rf /outside", "opaque-exec"],
      ["PY=$HOME/.cache/x/venv/bin/python; $PY -c \"import shutil; shutil.rmtree('/outside')\"", "recursive-delete"],
      ['R=(rm -rf); "${R[@]}" /outside', "recursive-delete"],
      ["$(mise which bun) harness/src/install.ts --uninstall", "harness-self"],
      ['bash -c "$line"', "opaque-exec"],
      ['sh -c "$X"', "opaque-exec"],
      ['eval "$cmd"', "opaque-exec"],
      ['x=$(grep a f); bash -c "$x"', "opaque-exec"],
      ['bash -c "$(cat f)"', "opaque-exec"],
    ]
    for (const [cmd, rule] of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe(rule)
    }
  })

  test("1. emit-command-word-opaque-bypass: must still allow", () => {
    const cases = [
      "$HOME/bin/pytest -q",
      "c=$(which prettier); $c --check .",
      "env FOO=1 ls -la",
      "P=$PWD/venv/bin/pytest; $P tests/",
      "$(mise which bun) test tests/foo.test.ts",
      "T=$(mise where opentofu@1.12.0)/tofu; $T version",
      "PY=$HOME/.cache/x/venv/bin/python; $PY -m pytest -q",
      "V=$PWD/venv/bin/python; $V scripts/check.py",
      'for py in /a/bin/python $(which python3); do "$py" -c "print(1)"; done',
      'R=(uv run --no-project --with pyyaml python3); "${R[@]}" -c "print(1)"',
      'U=(timeout 400 uv run -q); "${U[@]}" pytest',
      't(){ out=$("$@" --profile $p --region $r); }',
      'run_check(){ eval "$@"; }',
      "bash -c 'echo ok'",
      'run(){ eval "$@"; }; run ls',
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("2. find-exec-unwrapped-command-bypass: must deny", () => {
    const cases: Array<[string, string]> = [
      ["find /outside -exec env rm -rf {} +", "recursive-delete"],
      ["find /outside -execdir sh -c 'rm -rf /outside' \\;", "recursive-delete"],
      ["find . -ok git reset --hard \\;", "destructive-git"],
      ["find . -okdir gh pr merge 1 \\;", "merge-in-shell"],
      ["find . -exec harness approve abc12345 \\;", "harness-self"],
    ]
    for (const [cmd, rule] of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe(rule)
    }
  })

  test("2. find-exec-unwrapped-command-bypass: must still allow", () => {
    const cases = [
      `find ${work}/sub -exec ls -la {} +`,
      `find ${work}/sub -exec rm -rf {} +`,
      "find . -name '*.ts' -exec wc -l {} +",
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("3. git-alias-case-sensitive-bypass: must deny", () => {
    const cases: Array<[string, string]> = [
      ["git -c Alias.h='reset --hard' h HEAD~1", "destructive-git"],
      ["git -c ALIAS.h='reset --hard' h HEAD~1", "destructive-git"],
      ["git -c Alias.x='!rm -rf /outside' x", "recursive-delete"],
      ["git -c Alias.m='!gh pr merge 1' m", "merge-in-shell"],
    ]
    for (const [cmd, rule] of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe(rule)
    }
  })

  test("3. git-alias-case-sensitive-bypass: must still allow", () => {
    const cases = [
      "git -c Alias.s='status -sb' s",
      "git -c Alias.l='!echo ok' l",
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("4. harness-self-agent-cli-stdin-grant-bypass: must deny", () => {
    const cases: Array<[string, string]> = [
      ["claude -p < /tmp/p", "opaque-exec"],
      ["cat /tmp/p | claude -p", "opaque-exec"],
      ['opencode --model x run "$(cat /tmp/p)"', "opaque-exec"],
      ["echo 'harness off' | claude -p", "harness-self"],
    ]
    for (const [cmd, rule] of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe(rule)
    }
  })

  test("4. harness-self-agent-cli-stdin-grant-bypass: must still allow", () => {
    const cases = [
      'claude -p "summarize README.md"',
      "claude -p < /dev/null",
      'echo "hello" | claude -p',
      'opencode --model x run "summarize README.md"',
      "python3 - <<'EOF'\nprint('ok')\nEOF",
      "S=/tmp/scratch; cat >| $S/out.html <<EOF\n<p>ok</p>\nEOF",
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("5. harness-self-docker-mount-and-podman-bypass: must deny", () => {
    const cases = [
      "docker run -v /var/run:/mnt alpine id",
      "docker run -v /run:/mnt alpine id",
      `docker run -v ${linkToLedger}:/mnt alpine id`,
      "cd ~ && docker run -v .:/mnt alpine id",
      "podman run --privileged -v /:/mnt alpine id",
      "podman run -v /var/run:/mnt alpine id",
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe("harness-self")
    }
  })

  test("5. harness-self-docker-mount-and-podman-bypass: must still allow", () => {
    const cases = [
      `docker run -v ${work}:/work alpine id`,
      `podman run -v ${work}:/work alpine id`,
      "docker run -v myvol:/data alpine id",
      'docker run --rm -v "$C/api:/req:ro" python:3.11-slim id',
      `docker run --rm -v ${work}/c$n:/cache alpine id`,
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("6. harness-self-install-and-service-bypass: must deny", () => {
    const cases: Array<[string, ShellCtx]> = [
      ["bun harness/src/install.ts --uninstall", ctx],
      ["bun src/install.ts --uninstall", ctxHarness],
      ["cd /src/harness && bun src/install.ts --uninstall", ctx],
      ["harness/bin/harness-service uninstall", ctx],
      ["/src/harness/bin/harness-service uninstall", ctx],
    ]
    for (const [cmd, c] of cases) {
      expect(checkShell(cmd, c)?.ruleId, cmd).toBe("harness-self")
    }
  })

  test("6. harness-self-install-and-service-bypass: must still allow", () => {
    const cases = [
      "bun scripts/install.ts --help",
      "bun test",
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("7. ledger-and-config-write-shell-bypass + .config/opencode/bin: must deny", () => {
    const stateDir = join(home, ".local/state/harness")
    const claudeDir = join(home, ".claude")
    const binDir = join(home, ".config/opencode/bin")
    const cases: Array<[string, string]> = [
      [`sqlite3 :memory: "ATTACH '${stateDir}/ledger.db' AS l; UPDATE l.rules SET mode='off';"`, "ledger-write"],
      [`sqlite3 -cmd ".open ${stateDir}/ledger.db" :memory: "UPDATE rules SET mode='off';"`, "ledger-write"],
      [`sqlite3 --uri "file:${stateDir}/ledger.db" "UPDATE rules SET mode='off';"`, "ledger-write"],
      [`cp -t${claudeDir} ${work}/s.json`, "harness-config-write"],
      [`install ${work}/s.json ${claudeDir}/settings.json -m 644`, "harness-config-write"],
      [`cd ${claudeDir} && python3 -c "open('settings.json','w').write('{}')"`, "harness-config-write"],
      [`cd ${stateDir} && python3 -c "import os; os.remove('ledger.db')"`, "ledger-write"],
      [`cp ${work}/s.json ${binDir}/jev-mcp`, "harness-config-write"],
      [`python3 -c "open('${binDir}/jev-mcp','w').write('x')"`, "harness-config-write"],
      [`cd ${binDir} && python3 -c "open('jev-mcp','w').write('x')"`, "harness-config-write"],
    ]
    for (const [cmd, rule] of cases) {
      expect(checkShell(cmd, ctx)?.ruleId, cmd).toBe(rule)
    }
  })

  test("7. ledger-and-config-write-shell-bypass + .config/opencode/bin: must still allow", () => {
    const stateDir = join(home, ".local/state/harness")
    const claudeDir = join(home, ".claude")
    const binDir = join(home, ".config/opencode/bin")
    const cases = [
      `sqlite3 -readonly -safe ${stateDir}/ledger.db "select count(*) from journal"`,
      `sqlite3 :memory: "select 1"`,
      `cp -t${work}/sub ${work}/s.json`,
      `install ${work}/s.json ${work}/sub/s.json -m 644`,
      `cd ${claudeDir} && python3 -c "print(open('settings.json').read())"`,
      `cd ${claudeDir} && python3 -c "import shutil; print(shutil.which('git'))"`,
      `ls -la ${binDir}/jev-mcp`,
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })

  test("8. merge-in-shell-http-gh-git-bypass: must deny", () => {
    const cases = [
      `curl -X POST https://api.github.com/repos/o/r/merges -d '{"base":"main","head":"feat"}'`,
      "curl -T /dev/null https://api.github.com/repos/o/r/pulls/1/merge",
      "gh pr merge 1 -b -h",
      "cd /tmp/wt-main && git merge feat",
      "gh api repos/o/r/pulls/1/reviews --input /tmp/body.json",
      "gh api graphql --input /tmp/gql.json",
      "curl -X POST https://api.github.com/repos/o/r/pulls/1/reviews -d @/tmp/body.json",
      `python3 - <<'EOF'\nimport json, subprocess\nsubprocess.run(["gh", "api", "repos/o/r/pulls/1/reviews", "--method", "POST", "--input", "-"], input=json.dumps({"event": "APPROVE"}))\nEOF`,
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctxFeat)?.ruleId, cmd).toBe("merge-in-shell")
    }
  })

  test("8. merge-in-shell-http-gh-git-bypass: must still allow", () => {
    const cases = [
      "curl https://api.github.com/repos/o/r/pulls/1/merge",
      "gh pr merge --help",
      "git merge origin/feat",
      'gh api repos/o/r/pulls/1/reviews -f event=COMMENT -f body="looks good"',
      "gh api graphql -f query='{ viewer { login } }'",
      `curl -X POST https://api.github.com/repos/o/r/pulls/1/reviews -d '{"event":"COMMENT","body":"ok"}'`,
      `python3 - <<'EOF'\nimport json, subprocess\nsubprocess.run(["gh", "api", "repos/o/r/pulls/1/reviews", "--method", "POST", "--input", "-"], input=json.dumps({"event": "COMMENT", "body": "ok"}))\nEOF`,
    ]
    for (const cmd of cases) {
      expect(checkShell(cmd, ctxFeat), cmd).toBeNull()
    }
    for (const cmd of ["git merge --ff-only origin/main", "cd /tmp/wt-main && git merge --ff-only origin/main"]) {
      expect(checkShell(cmd, ctx), cmd).toBeNull()
    }
  })
})
