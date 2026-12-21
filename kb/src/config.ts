import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function resolveRoot(flag?: string): string {
  const raw = flag ?? process.env.KB_ROOT ?? process.env.KNOWLEDGE_ROOT ?? join(homedir(), 'Knowledge');
  return resolve(expandHome(raw));
}

export function resolveBucket(flag?: string): string {
  return flag ?? process.env.KB_BUCKET ?? 'knowledge';
}

export function resolveStateFile(flag?: string): string {
  return resolve(expandHome(flag ?? process.env.KB_STATE ?? '~/.local/state/kb/state.json'));
}

export type Auth = { token: string; accountId: string };

export async function loadAuth(): Promise<Auth> {
  let token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!token) {
    const xdg = process.env.XDG_CONFIG_HOME?.trim();
    const configBase = xdg ? expandHome(xdg) : join(homedir(), '.config');
    const cfCandidates = [
      join(homedir(), 'Library/Preferences/cloudflare/config/default.json'),
      join(configBase, 'cloudflare/config/default.json'),
    ];
    for (const file of cfCandidates) {
      try {
        const cfg = JSON.parse(await readFile(file, 'utf8'));
        if (typeof cfg?.oauth_token === 'string' && cfg.oauth_token.trim()) {
          token = cfg.oauth_token.trim();
          break;
        }
      } catch {
        // try next candidate
      }
    }
    if (!token) {
      const wranglerCandidates = [
        join(homedir(), 'Library/Preferences/.wrangler/config/default.toml'),
        join(configBase, '.wrangler/config/default.toml'),
      ];
      for (const file of wranglerCandidates) {
        try {
          const text = await readFile(file, 'utf8');
          token = text.match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1];
          if (token) break;
        } catch {
          // try next candidate
        }
      }
    }
  }
  let accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || process.env.KB_ACCOUNT_ID?.trim();
  if (!accountId) {
    try {
      const cfg = JSON.parse(await readFile(join(homedir(), '.config/kb/config.json'), 'utf8'));
      if (typeof cfg.account_id === 'string') accountId = cfg.account_id.trim();
    } catch {
      // fall through to the missing-account error
    }
  }
  if (!token) {
    throw new Error('missing Cloudflare token: set CLOUDFLARE_API_TOKEN or log in with cf auth login');
  }
  if (!accountId) {
    throw new Error('missing Cloudflare account id: set CLOUDFLARE_ACCOUNT_ID or KB_ACCOUNT_ID, or write {"account_id":"..."} to ~/.config/kb/config.json');
  }
  return { token, accountId };
}
