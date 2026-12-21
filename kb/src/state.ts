import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type StateEntry = { etag: string; md5: string; size: number };

export type State = {
  version: 1;
  bucket: string;
  files: Record<string, StateEntry>;
};

export async function loadState(file: string, bucket: string): Promise<State> {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) {
      throw new Error(`invalid state file: ${file}`);
    }
    return {
      version: 1,
      bucket: typeof parsed.bucket === 'string' ? parsed.bucket : bucket,
      files: parsed.files,
    };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { version: 1, bucket, files: {} };
    throw err;
  }
}

export async function saveState(file: string, state: State): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await rename(tmp, file);
}
