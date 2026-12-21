import type { Auth } from './config.ts';

export type RemoteObject = { etag: string; size: number };

function objectsUrl(auth: Auth, bucket: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${auth.accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects`;
}

function cleanEtag(value: unknown): string {
  return String(value ?? '').replace(/^"|"$/g, '');
}

function errorDetail(res: Response, body: any): string {
  const fromErrors = Array.isArray(body?.errors)
    ? body.errors.map((e: any) => e?.message).filter(Boolean).join('; ')
    : '';
  return fromErrors || res.statusText || 'request failed';
}

// A 5xx or 429 from the API is transient (seen: 502 Bad Gateway mid-push); retry a few times.
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export async function listObjects(auth: Auth, bucket: string): Promise<Map<string, RemoteObject>> {
  const out = new Map<string, RemoteObject>();
  let cursor: string | undefined;
  for (;;) {
    const url = new URL(objectsUrl(auth, bucket));
    url.searchParams.set('per_page', '1000');
    if (cursor) url.searchParams.set('cursor', cursor);
    let body: any;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${auth.token}` } });
      body = await res.json().catch(() => null);
      if (res.ok && body?.success) break;
      if (!RETRYABLE.has(res.status) || attempt >= 4) {
        throw new Error(`R2 list failed (HTTP ${res.status}): ${errorDetail(res, body)}`);
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    for (const item of body.result ?? []) {
      out.set(item.key, { etag: cleanEtag(item.etag), size: Number(item.size) });
    }
    const next = body.result_info?.cursor ?? body.cursor;
    const truncated = body.result_info?.is_truncated;
    if (truncated === false || !next || next === cursor) break;
    cursor = next;
  }
  return out;
}

export async function getObject(auth: Auth, bucket: string, key: string): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${objectsUrl(auth, bucket)}/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    });
    if (res.ok) {
      return new Uint8Array(await res.arrayBuffer());
    }
    const body: any = await res.json().catch(() => null);
    if (!RETRYABLE.has(res.status) || attempt >= 4) {
      throw new Error(`R2 get ${key} failed (HTTP ${res.status}): ${errorDetail(res, body)}`);
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
}

export async function putObject(auth: Auth, bucket: string, key: string, bytes: Uint8Array): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${objectsUrl(auth, bucket)}/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: bytes,
    });
    const body: any = await res.json().catch(() => null);
    if (res.ok && body?.success) {
      const etag = cleanEtag(body.result?.etag);
      if (!etag) throw new Error(`R2 put ${key} returned no etag`);
      return etag;
    }
    if (!RETRYABLE.has(res.status) || attempt >= 4) {
      throw new Error(`R2 put ${key} failed (HTTP ${res.status}): ${errorDetail(res, body)}`);
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
}
