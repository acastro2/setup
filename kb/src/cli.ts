import { resolve } from 'node:path';
import { expandHome, resolveBucket, resolveRoot, resolveStateFile } from './config.ts';
import { runImport } from './import.ts';
import { runPull, runPush, runStatus } from './sync.ts';

const HELP = `kb - sync the knowledge vault with a Cloudflare R2 bucket

Usage:
  kb root [--root DIR]
  kb import --from DIR [--root DIR]
  kb push [--dry-run] [--json] [--root DIR] [--bucket BUCKET] [--state FILE]
  kb pull [--dry-run] [--json] [--root DIR] [--bucket BUCKET] [--state FILE]
  kb status [--json] [--root DIR] [--bucket BUCKET] [--state FILE]
  kb --help

Environment:
  KB_ROOT or KNOWLEDGE_ROOT   local vault root (default ~/Knowledge)
  KB_BUCKET                   R2 bucket (default knowledge)
  KB_STATE                    state file (default ~/.local/state/kb/state.json)
  CLOUDFLARE_API_TOKEN        Cloudflare API token
  CLOUDFLARE_ACCOUNT_ID       Cloudflare account id (or KB_ACCOUNT_ID)
`;

type Parsed = {
  command?: string;
  root?: string;
  state?: string;
  bucket?: string;
  from?: string;
  dryRun: boolean;
  json: boolean;
  help: boolean;
};

function parseArgs(argv: string[]): Parsed {
  const opts: Parsed = { dryRun: false, json: false, help: false };
  const valueFlags: Record<string, 'root' | 'state' | 'bucket' | 'from'> = {
    '--root': 'root',
    '--state': 'state',
    '--bucket': 'bucket',
    '--from': 'from',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const key = valueFlags[name];
      if (!key) throw new Error(`unknown flag: ${name}`);
      let value = eq === -1 ? undefined : arg.slice(eq + 1);
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined) throw new Error(`missing value for ${name}`);
      }
      opts[key] = value;
      continue;
    }
    if (!opts.command) {
      opts.command = arg;
      continue;
    }
    throw new Error(`unexpected argument: ${arg}`);
  }
  return opts;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.command === 'help') {
    console.log(HELP);
    return 0;
  }
  if (!opts.command) {
    console.error(HELP);
    return 1;
  }

  const root = resolveRoot(opts.root);
  const bucket = resolveBucket(opts.bucket);
  const stateFile = resolveStateFile(opts.state);

  switch (opts.command) {
    case 'root':
      console.log(root);
      return 0;
    case 'import': {
      if (!opts.from) throw new Error('import requires --from <dir>');
      await runImport(resolve(expandHome(opts.from)), root);
      return 0;
    }
    case 'push':
      return await runPush({ root, bucket, stateFile, dryRun: opts.dryRun, json: opts.json });
    case 'pull':
      return await runPull({ root, bucket, stateFile, dryRun: opts.dryRun, json: opts.json });
    case 'status':
      return await runStatus({ root, bucket, stateFile }, opts.json);
    default:
      throw new Error(`unknown command: ${opts.command}`);
  }
}

try {
  const code = await main();
  process.exit(code);
} catch (err: any) {
  console.error(`error: ${err?.message ?? String(err)}`);
  process.exit(1);
}
