import { chmodSync, constants, copyFileSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isExecutableFile, isRegularFile } from "./common";

const BUN_HOOKS: Record<string, string> = {
  "python3 ~/.claude/hooks/mermaid-render-guard.py": "mermaid-render-guard",
  'python3 "$HOME/.claude/hooks/rex-tab-label.py"': "rex-tab-label",
  'python3 "$HOME/.claude/hooks/statusline.py"': "statusline",
};
const OLD_REFRESH = 'bash "$HOME/.claude/hooks/sync-agents-skills.sh"';
const NEW_REFRESH =
  'S="$HOME/.local/share/setup/bin"; ( "$S/setup-sync"; "$S/setup-apply" ) </dev/null >/dev/null 2>&1 &';
const HERDR_HOOK = /herdr-(?:tab-label|agent-state)/;

/** Old command -> [hook name, new command], only where the replacement can run on this host. */
function replacementsFor(homeDir: string, repoDir: string): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  const hooks = path.join(repoDir, "clients/claude/hooks");
  let linked = false;
  try {
    linked = realpathSync(path.join(homeDir, ".claude/hooks")) === realpathSync(hooks);
  } catch {
    // No hooks folder on this host yet.
  }
  if (linked && isRegularFile(path.join(hooks, "run"))) {
    for (const [old, name] of Object.entries(BUN_HOOKS)) {
      if (isRegularFile(path.join(hooks, `${name}.ts`))) {
        out.set(old, [name, `bash "$HOME/.claude/hooks/run" ${name}`]);
      }
    }
  }
  const bin = path.join(homeDir, ".local/share/setup/bin");
  if (isExecutableFile(path.join(bin, "setup-sync")) && isExecutableFile(path.join(bin, "setup-apply"))) {
    out.set(OLD_REFRESH, ["sync-agents-skills", NEW_REFRESH]);
  }
  return out;
}

/** The objects whose `command` Claude Code runs: statusLine and every hook entry. */
function commandHolders(settings: any): any[] {
  const groups = Object.values(settings?.hooks ?? {}).flatMap((g) => (Array.isArray(g) ? g : []));
  return [settings?.statusLine, ...groups.flatMap((g: any) => (Array.isArray(g?.hooks) ? g.hooks : []))].filter(Boolean);
}

/**
 * Point known old hook commands in ~/.claude/settings.json at their Bun versions.
 * The edit is made on the raw text, so every other byte stays. It is written only
 * if the result parses to the old settings with exactly those commands changed.
 */
export function migrateClaudeSettings(opts: {
  homeDir: string;
  repoDir: string;
  dryRun: boolean;
  logChange: (msg: string) => void;
  logWarn: (msg: string) => void;
}): void {
  const file = path.join(opts.homeDir, ".claude/settings.json");
  const tmp = `${file}.setup-tmp-${process.pid}`;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error("not a regular file");

    const before = readFileSync(file);
    const text = before.toString("utf8");
    const expected = JSON.parse(text);
    const removed: string[] = [];
    for (const event of Object.keys(expected?.hooks ?? {})) {
      const groups = expected.hooks[event];
      if (!Array.isArray(groups)) continue;
      const keptGroups: any[] = [];
      for (const group of groups) {
        const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
        const keptHooks = hooks.filter(
          (h: any) => !(typeof h?.command === "string" && HERDR_HOOK.test(h.command)),
        );
        if (keptHooks.length !== hooks.length) removed.push(`herdr-${event}`);
        if (keptHooks.length > 0) keptGroups.push({ ...group, hooks: keptHooks });
      }
      if (keptGroups.length !== groups.length) expected.hooks[event] = keptGroups;
    }
    const map = replacementsFor(opts.homeDir, opts.repoDir);
    const changed: string[] = [];
    for (const holder of commandHolders(expected)) {
      const hit = map.get(holder.command);
      if (!hit) continue;
      changed.push(hit[0]);
      holder.command = hit[1];
    }
    if (changed.length === 0 && removed.length === 0) return;

    let after: string;
    if (removed.length > 0) {
      after = JSON.stringify(expected, null, 2) + "\n";
      if (JSON.stringify(JSON.parse(after)) !== JSON.stringify(expected)) {
        throw new Error("the edit would touch more than the known hook commands");
      }
    } else {
      after = text;
      for (const [old, [, next]] of map) {
        const key = /("command"\s*:\s*)/.source;
        const literal = JSON.stringify(old).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        after = after.replace(new RegExp(key + literal, "g"), (_, prefix: string) => prefix + JSON.stringify(next));
      }
      if (!Buffer.from(text, "utf8").equals(before) || JSON.stringify(JSON.parse(after)) !== JSON.stringify(expected)) {
        throw new Error("the edit would touch more than the known hook commands");
      }
    }

    if (!opts.dryRun) {
      const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
      writeFileSync(tmp, after, { flag: "wx", mode: stat.mode & 0o777 });
      chmodSync(tmp, stat.mode & 0o777); // writeFileSync applies the umask
      copyFileSync(file, `${file}.setup-bak-${stamp}`, constants.COPYFILE_EXCL);
      if (!readFileSync(file).equals(before)) throw new Error("it changed during the edit");
      renameSync(tmp, file);
    }
    for (const name of [...removed, ...changed]) opts.logChange(`MIGRATE: claude settings hook ${name}`);
  } catch (err) {
    rmSync(tmp, { force: true });
    // JSON parse errors can quote file content, so never print them.
    const why = err instanceof SyntaxError ? "not valid JSON" : ((err as NodeJS.ErrnoException).code ?? (err as Error).message);
    opts.logWarn(`${file}: ${why}; leaving untouched`);
  }
}
