#!/usr/bin/env node
// Online snapshot of the local PAtrick databases using better-sqlite3's backup() API.
// Safe to run while the service is up. Credentials are deliberately NOT copied.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const option = (name) => {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    'Usage: npm run backup:local -- [--data-dir <dir>] [--out <dir>] [--keep <n>]\n'
    + '  --data-dir  local data directory (default: $PATRICK_DATA_DIR or ~/.patrick/local)\n'
    + '  --out       backup directory (default: <data-dir>/backups)\n'
    + '  --keep      newest snapshots to retain per database (default 14; 0 keeps everything)\n'
    + 'Snapshots are written with mode 0600 as <name>-<UTC timestamp>.<ext>.\n',
  );
  process.exit(0);
}

const dataDir = resolve(option('--data-dir') ?? process.env.PATRICK_DATA_DIR ?? join(homedir(), '.patrick', 'local'));
const outDir = resolve(option('--out') ?? join(dataDir, 'backups'));
const keepRaw = option('--keep') ?? '14';
const keep = Number(keepRaw);
if (!Number.isInteger(keep) || keep < 0) {
  process.stderr.write(`--keep must be a non-negative integer, got ${keepRaw}\n`);
  process.exit(2);
}

const targets = [
  { name: 'patrick', file: 'patrick.db', ext: 'db' },
  { name: 'answers', file: 'answers.sqlite', ext: 'sqlite' },
];
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

const present = targets.filter((t) => existsSync(join(dataDir, t.file)));
if (!existsSync(join(dataDir, 'patrick.db'))) {
  process.stderr.write(`No local database at ${join(dataDir, 'patrick.db')}. Start the service once first.\n`);
  process.exit(1);
}

const Database = require('better-sqlite3');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
try { chmodSync(outDir, 0o700); } catch { /* not ours to change */ }

let failed = false;
for (const target of present) {
  const final = join(outDir, `${target.name}-${stamp}.${target.ext}`);
  const partial = `${final}.partial`;
  const source = new Database(join(dataDir, target.file), { readonly: true, fileMustExist: true });
  try {
    closeSync(openSync(partial, 'wx', 0o600));
    await source.backup(partial);
    chmodSync(partial, 0o600);
    renameSync(partial, final);
    const check = new Database(final, { readonly: true });
    const verdict = check.pragma('integrity_check', { simple: true });
    check.close();
    if (verdict !== 'ok') throw new Error(`integrity_check reported ${verdict}`);
    process.stdout.write(`${final} (${statSync(final).size} bytes)\n`);
  } catch (error) {
    failed = true;
    rmSync(partial, { force: true });
    process.stderr.write(`Backup of ${target.file} failed: ${error instanceof Error ? error.message : String(error)}\n`);
  } finally {
    source.close();
  }
}

if (keep > 0) {
  for (const target of targets) {
    const pattern = new RegExp(`^${target.name}-\\d{8}T\\d{6}Z\\.${target.ext}$`);
    const files = readdirSync(outDir).filter((f) => pattern.test(f)).sort();
    for (const stale of files.slice(0, Math.max(0, files.length - keep))) {
      rmSync(join(outDir, stale), { force: true });
      process.stdout.write(`pruned ${join(outDir, stale)}\n`);
    }
  }
}
process.exitCode = failed ? 1 : 0;
