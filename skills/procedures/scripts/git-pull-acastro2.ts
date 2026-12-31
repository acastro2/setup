const run = (cmd: string[], capture = false, env?: Record<string, string | undefined>) => {
  try {
    return Bun.spawnSync(cmd, { stdin: capture ? "ignore" : "inherit", stdout: capture ? "pipe" : "inherit", stderr: capture ? "ignore" : "inherit", env });
  } catch (e) {
    if (!capture) process.stderr.write(`git-pull-acastro2: ${cmd[0]}: ${(e as Error).message}\n`);
    return null;
  }
};
const out = (cmd: string[]) => {
  const r = run(cmd, true);
  return r?.exitCode === 0 && r.stdout ? r.stdout.toString("utf8").replace(/\n+$/, "") : "";
};
const token = out(["gh", "auth", "token", "--user", "acastro2"]);
if (!token) { process.stderr.write("git-pull-acastro2: not logged in as acastro2. Run: gh auth login\n"); process.exit(1); }
const url = out(["git", "remote", "get-url", "origin"]);
if (url.startsWith("git@") || url.startsWith("ssh://"))
  process.stderr.write("git-pull-acastro2: origin is SSH, so GH_TOKEN is ignored and the machine key picks the account.\n");
process.stdout.write("Pulling as acastro2\n");
const p = run(["git", "pull", "--rebase", ...process.argv.slice(2)], false, { ...process.env, GH_TOKEN: token });
process.exit(p ? (p.exitCode ?? 1) : 127);
