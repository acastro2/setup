import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isImportSecret } from './files.ts';

export const IMPORT_FOLDERS = [
  'Bard',
  'Scribe',
  'Evidence',
  'Reports',
  '40 Writing/Voice',
  '40 Writing/Forge Drafts',
];

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

export async function runImport(from: string, root: string): Promise<void> {
  const srcStat = await stat(from).catch(() => null);
  if (!srcStat || !srcStat.isDirectory()) {
    throw new Error(`import source is not a directory: ${from}`);
  }

  const counts = new Map<string, number>(IMPORT_FOLDERS.map((name) => [name, 0]));
  const secrets: string[] = [];
  const unreadable: { path: string; reason: string }[] = [];

  async function walk(dir: string, relDir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.obsidian' || entry.name === '.git') continue;
        await walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isImportSecret(rel)) {
        secrets.push(rel);
        continue;
      }
      const folder = IMPORT_FOLDERS.find((name) => rel.startsWith(`${name}/`));
      if (!folder) continue;
      const dest = join(root, rel);
      const tmp = `${dest}.kb-import-tmp-${process.pid}`;
      try {
        if (!(await pathExists(dest))) {
          await mkdir(dirname(dest), { recursive: true });
          await copyFile(full, tmp, constants.COPYFILE_EXCL).catch((err: any) => {
            if (err?.code !== 'EEXIST') throw err;
          });
          await rename(tmp, dest);
        }
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      } catch (err: any) {
        await unlink(tmp).catch(() => {});
        unreadable.push({ path: rel, reason: err?.code ?? err?.message ?? String(err) });
      }
    }
  }

  await walk(from, '');

  let total = 0;
  for (const name of IMPORT_FOLDERS) {
    const n = counts.get(name) ?? 0;
    total += n;
    console.log(`${name}: ${n}`);
  }
  console.log(`total: ${total}`);
  console.log('skipped secrets:');
  if (secrets.length === 0) {
    console.log('  none');
  } else {
    secrets.sort();
    for (const rel of secrets) console.log(`  ${rel}`);
  }
  if (unreadable.length > 0) {
    console.log('unreadable:');
    for (const item of unreadable) console.log(`  ${item.path} (${item.reason})`);
    throw new Error(
      `import copied ${total} files but ${unreadable.length} source files could not be read; materialize them and run import again`,
    );
  }
}
