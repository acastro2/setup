import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadAuth } from './config.ts';
import { decide } from './decide.ts';
import { isSyncSecret, walkLocal } from './files.ts';
import { getObject, listObjects, putObject, type RemoteObject } from './r2.ts';
import { loadState, saveState, type State } from './state.ts';

export type SyncOptions = {
  root: string;
  bucket: string;
  stateFile: string;
  dryRun: boolean;
  json: boolean;
};

type Conflict = { path: string; local: string; remote: string };
type SidePath = { side: 'local' | 'remote'; path: string };

function md5Hex(bytes: Uint8Array | Buffer): string {
  return createHash('md5').update(bytes).digest('hex');
}

function log(json: boolean, line: string): void {
  if (!json) console.log(line);
}

async function writeLocal(root: string, rel: string, bytes: Uint8Array): Promise<void> {
  const dest = join(root, rel);
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.kb-tmp-${process.pid}`;
  await writeFile(tmp, bytes);
  await rename(tmp, dest);
}

function isUnsafeKey(key: string): boolean {
  return key.startsWith('/') || key.split('/').includes('..');
}

function remoteParts(
  remote: Map<string, RemoteObject>,
  onSecret: (key: string) => void,
): Map<string, RemoteObject> {
  const clean = new Map<string, RemoteObject>();
  for (const [key, obj] of remote) {
    if (isUnsafeKey(key) || isSyncSecret(key)) onSecret(key);
    else clean.set(key, obj);
  }
  return clean;
}

export async function runPush(opts: SyncOptions): Promise<number> {
  const state = await loadState(opts.stateFile, opts.bucket);
  const local = await walkLocal(opts.root);
  const auth = await loadAuth();
  const remote = await listObjects(auth, opts.bucket);

  const skippedSecrets: SidePath[] = local.secrets.map((path) => ({ side: 'local', path }));
  const remoteClean = remoteParts(remote, (key) => {
    skippedSecrets.push({ side: 'remote', path: key });
  });

  const uploaded: string[] = [];
  const adopted: string[] = [];
  const conflicts: Conflict[] = [];
  const deletedLocallyLeftRemote: string[] = [];
  let unchanged = 0;

  for (const path of local.files.keys()) {
    const bytes = await readFile(join(opts.root, path));
    const localMd5 = md5Hex(bytes);
    const remoteObj = remoteClean.get(path);
    const entry = state.files[path];
    const action = decide('push', {
      localMd5,
      remoteEtag: remoteObj?.etag ?? null,
      stateEtag: entry?.etag ?? null,
      stateMd5: entry?.md5 ?? null,
    });

    if (action === 'adopt') {
      const etag = remoteObj!.etag;
      state.files[path] = { etag, md5: localMd5, size: bytes.length };
      adopted.push(path);
      log(opts.json, `${opts.dryRun ? 'would adopt' : 'adopt'} ${path} (etag ${etag})`);
    } else if (action === 'conflict') {
      const remoteEtag = remoteObj!.etag;
      conflicts.push({ path, local: localMd5, remote: remoteEtag });
      log(opts.json, `CONFLICT ${path} local=${localMd5} remote=${remoteEtag}`);
    } else if (action === 'upload') {
      if (opts.dryRun) {
        uploaded.push(path);
        log(opts.json, `would upload ${path}`);
      } else {
        const etag = await putObject(auth, opts.bucket, path, bytes);
        state.files[path] = { etag, md5: localMd5, size: bytes.length };
        uploaded.push(path);
        log(opts.json, `upload ${path}`);
        // Keep progress if a later request fails; a rerun would otherwise re-list and adopt.
        if (uploaded.length % 25 === 0) await saveState(opts.stateFile, { ...state, bucket: opts.bucket });
      }
    } else {
      unchanged += 1;
    }
  }

  const localPaths = new Set([...local.files.keys(), ...local.secrets]);
  for (const key of [...remoteClean.keys()].sort()) {
    if (state.files[key] && !localPaths.has(key)) {
      deletedLocallyLeftRemote.push(key);
      log(opts.json, `deleted locally, left remote: ${key}`);
    }
  }

  for (const s of skippedSecrets) log(opts.json, `skipped secret (${s.side}): ${s.path}`);

  if (!opts.dryRun) {
    state.bucket = opts.bucket;
    await saveState(opts.stateFile, state as State);
  }

  const summary = {
    command: 'push',
    bucket: opts.bucket,
    root: opts.root,
    state: opts.stateFile,
    dryRun: opts.dryRun,
    uploaded,
    adopted,
    conflicts,
    deletedLocallyLeftRemote,
    skippedSecrets,
    unchanged,
  };
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  return conflicts.length > 0 ? 2 : 0;
}

export async function runPull(opts: SyncOptions): Promise<number> {
  const state = await loadState(opts.stateFile, opts.bucket);
  const local = await walkLocal(opts.root, { missingOk: true });
  const auth = await loadAuth();
  const remote = await listObjects(auth, opts.bucket);

  const skippedSecrets: SidePath[] = local.secrets.map((path) => ({ side: 'local', path }));
  const refused: string[] = [];
  const remoteClean = remoteParts(remote, (key) => refused.push(key));

  const downloaded: string[] = [];
  const adopted: string[] = [];
  const conflicts: Conflict[] = [];
  const localChangedLeft: string[] = [];
  let unchanged = 0;

  for (const key of [...remoteClean.keys()].sort()) {
    const remoteObj = remoteClean.get(key)!;
    const existsLocally = local.files.has(key);
    let localBytes: Buffer | null = null;
    let localMd5: string | null = null;
    if (existsLocally) {
      localBytes = await readFile(join(opts.root, key));
      localMd5 = md5Hex(localBytes);
    }
    const entry = state.files[key];
    const action = decide('pull', {
      localMd5,
      remoteEtag: remoteObj.etag,
      stateEtag: entry?.etag ?? null,
      stateMd5: entry?.md5 ?? null,
    });

    if (action === 'download') {
      if (opts.dryRun) {
        downloaded.push(key);
        log(opts.json, `would pull ${key}`);
      } else {
        const data = await getObject(auth, opts.bucket, key);
        const md5 = md5Hex(data);
        await writeLocal(opts.root, key, data);
        state.files[key] = { etag: remoteObj.etag, md5, size: data.length };
        downloaded.push(key);
        log(opts.json, `pull ${key}`);
        // Keep progress if a later request fails; a rerun would otherwise re-list and adopt.
        if (downloaded.length % 25 === 0) await saveState(opts.stateFile, { ...state, bucket: opts.bucket });
      }
    } else if (action === 'adopt') {
      state.files[key] = { etag: remoteObj.etag, md5: localMd5!, size: localBytes!.length };
      adopted.push(key);
      log(opts.json, `${opts.dryRun ? 'would adopt' : 'adopt'} ${key} (etag ${remoteObj.etag})`);
    } else if (action === 'conflict') {
      conflicts.push({ path: key, local: localMd5!, remote: remoteObj.etag });
      log(opts.json, `CONFLICT ${key} local=${localMd5} remote=${remoteObj.etag}`);
    } else {
      if (entry && localMd5 !== entry.md5) {
        localChangedLeft.push(key);
        log(opts.json, `local change, left local: ${key}`);
      } else {
        unchanged += 1;
      }
    }
  }

  const missingRemotely: string[] = [];
  for (const key of local.files.keys()) {
    if (!remoteClean.has(key)) {
      missingRemotely.push(key);
      log(opts.json, `missing remotely, left local: ${key}`);
    }
  }

  for (const key of refused) log(opts.json, `REFUSED secret-like remote: ${key}`);
  for (const s of skippedSecrets) log(opts.json, `skipped secret (${s.side}): ${s.path}`);

  if (!opts.dryRun) {
    state.bucket = opts.bucket;
    await saveState(opts.stateFile, state as State);
  }

  const summary = {
    command: 'pull',
    bucket: opts.bucket,
    root: opts.root,
    state: opts.stateFile,
    dryRun: opts.dryRun,
    downloaded,
    adopted,
    conflicts,
    localChangedLeft,
    missingRemotely,
    refused,
    skippedSecrets,
    unchanged,
  };
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  return conflicts.length > 0 ? 2 : 0;
}

export async function runStatus(
  opts: { root: string; bucket: string; stateFile: string },
  json: boolean,
): Promise<number> {
  const state = await loadState(opts.stateFile, opts.bucket);
  const local = await walkLocal(opts.root, { missingOk: true });
  const changedLocally: string[] = [];

  for (const path of local.files.keys()) {
    const bytes = await readFile(join(opts.root, path));
    const md5 = md5Hex(bytes);
    const entry = state.files[path];
    if (!entry || entry.md5 !== md5) changedLocally.push(path);
  }
  for (const path of Object.keys(state.files)) {
    if (!local.files.has(path)) changedLocally.push(path);
  }
  changedLocally.sort();

  const summary = {
    root: opts.root,
    bucket: opts.bucket,
    stateFile: opts.stateFile,
    lastSynced: Object.keys(state.files).length,
    changedLocally,
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`root: ${summary.root}`);
    console.log(`bucket: ${summary.bucket}`);
    console.log(`state: ${summary.stateFile}`);
    console.log(`last synced: ${summary.lastSynced}`);
    console.log(`changed locally: ${summary.changedLocally.length}`);
    for (const path of changedLocally) console.log(`  ${path}`);
  }
  return 0;
}
