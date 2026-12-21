import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export function isImportSecret(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  const base = p.split('/').pop() ?? p;
  return /\.pem$/i.test(base) || p.startsWith('10 Work/credentials/');
}

export function isSyncSecret(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  if (isImportSecret(p)) return true;
  const segments = p.split('/');
  return segments.includes('.obsidian') || segments.includes('.git');
}

export type LocalWalk = {
  files: Map<string, number>;
  secrets: string[];
};

export async function walkLocal(root: string, opts: { missingOk?: boolean } = {}): Promise<LocalWalk> {
  const files = new Map<string, number>();
  const secrets: string[] = [];

  async function walk(dir: string, relDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err: any) {
      if (relDir === '' && err?.code === 'ENOENT' && opts.missingOk) return;
      if (relDir === '' && err?.code === 'ENOENT') throw new Error(`root does not exist: ${root}`);
      throw err;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (entry.isSymbolicLink()) {
        if (isSyncSecret(rel)) secrets.push(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSyncSecret(rel)) {
        secrets.push(rel);
        continue;
      }
      const st = await lstat(full);
      files.set(rel, st.size);
    }
  }

  await walk(root, '');
  const sortedFiles = new Map([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
  secrets.sort();
  return { files: sortedFiles, secrets };
}
