#!/usr/bin/env node
// PAtrick local doctor: read-only preflight for the local runnable profile.
// Exits non-zero only on hard failures. Never prints secret values.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOUD_SYNC_ADVICE, detectCloudSyncPath } from './install-deps.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const standalone = existsSync(join(root, 'server.mjs'));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

if (flag('--help') || flag('-h')) {
  process.stdout.write(
    'Usage: npm run doctor -- [--json] [--data-dir <dir>]\n'
    + 'Checks Node, better-sqlite3, the web build, the data directory, the pinned Hub,\n'
    + 'local CLI backends and PATRICK_* settings. Exit code 1 only on hard failures.\n',
  );
  process.exit(0);
}

const results = [];
const add = (level, name, detail) => results.push({ level, name, detail });

// Variables whose value is safe to show. Everything else is reported as set/unset only.
const PLAIN_ENV = new Set([
  'PATRICK_PROFILE', 'PATRICK_HOST', 'PATRICK_PORT', 'PATRICK_ORIGIN', 'PATRICK_WEB_PORT', 'PATRICK_WEB_DIST',
  'PATRICK_DATA_DIR', 'PATRICK_BACKEND', 'PATRICK_MODEL_ID', 'PATRICK_MODEL_API', 'PATRICK_MODEL_PROTOCOL',
  'PATRICK_MODEL_TOKEN_ENV', 'PATRICK_AUTOLOOP_SRC', 'PATRICK_HUB_PORT',
]);
const SECRETISH = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL/i;
const URL_ENV = new Set(['PATRICK_MODEL_BASE_URL', 'PATRICK_HUB_URL']);

function describeEnv(name, value) {
  if (value === undefined || value === '') return 'unset';
  if (PLAIN_ENV.has(name) && !SECRETISH.test(name.replace(/TOKEN_ENV$/, ''))) return value;
  if (URL_ENV.has(name)) {
    try { return `set (${new URL(value).origin})`; } catch { return 'set (invalid URL)'; }
  }
  return 'set';
}

// 0. Runtime mode (zero Docker / zero Lima)
add('ok', 'runtime mode', 'native host (no Docker or Lima required)');
if (detectCloudSyncPath(root)) add('warn', 'cloud sync path', CLOUD_SYNC_ADVICE);

// 1. Node
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22) add('fail', 'node', `Node ${process.versions.node} is too old; Node >= 22 is required`);
else if (major < 26 || (major === 26 && minor < 13)) {
  add('warn', 'node', `Node ${process.versions.node} works for the local profile; package.json engines asks for >= 26.13.0`);
} else add('ok', 'node', `Node ${process.versions.node}`);

// 2. Built-in node:sqlite + FTS5 (primary runtime driver)
try {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const version = db.prepare('select sqlite_version() as v').get().v;
  db.exec("CREATE VIRTUAL TABLE _fts_probe USING fts5(body, tokenize='trigram')");
  db.close();
  add('ok', 'node:sqlite', `built-in SQLite + FTS5(trigram) ready (SQLite ${version})`);
} catch (error) {
  add('fail', 'node:sqlite', `built-in node:sqlite failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
}

// 2b. The standalone server does not use workspace npm dependencies.
if (standalone) {
  add('ok', 'npm deps', 'standalone runtime bundle ready');
} else {
  try {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(':memory:');
    const version = db.prepare('select sqlite_version() as v').get().v;
    db.close();
    add('ok', 'better-sqlite3', `legacy compat module loads (SQLite ${version})`);
  } catch (error) {
    add('warn', 'better-sqlite3', `optional legacy module unavailable (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); node:sqlite remains active`);
  }
}

// 3. Built web workbench
const webIndex = process.env.PATRICK_WEB_DIST
  ? join(resolve(process.env.PATRICK_WEB_DIST), 'index.html')
  : join(root, standalone ? 'web/dist/index.html' : 'apps/web/dist/index.html');
if (existsSync(webIndex)) add('ok', 'web build', webIndex);
else if (standalone) add('fail', 'web build', `standalone web index missing: ${webIndex}`);
else add('warn', 'web build', 'not built; run npm run setup (or npm start builds it on first run)');

// 4. Data directory writable
const dataDir = resolve(option('--data-dir') ?? process.env.PATRICK_DATA_DIR ?? join(homedir(), '.patrick', 'local'));
{
  let probe = dataDir;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  try {
    accessSync(probe, constants.W_OK);
    const note = probe === dataDir ? 'exists and is writable' : `will be created under ${probe}`;
    add('ok', 'data dir', `${dataDir} (${note})`);
    const db = join(dataDir, 'patrick.db');
    if (existsSync(db)) add('ok', 'local database', `${db} present`);
    else add('ok', 'local database', 'not created yet (created on first start)');
  } catch {
    add('fail', 'data dir', `${dataDir} is not writable (nearest existing parent: ${probe})`);
  }
}

// 5. Hub pin files
try {
  const lock = JSON.parse(readFileSync(join(root, 'upstream.lock.json'), 'utf8'));
  const pinned = lock.repos?.['agent-autoloop']?.commit;
  const templates = await import(pathToFileURL(join(root, 'deploy/lib/deployment-templates.mjs')).href);
  const hub = templates.autoloopHub;
  if (!pinned || !hub?.commit) add('fail', 'hub pin', 'upstream.lock.json or deploy/lib/deployment-templates.mjs has no agent-autoloop pin');
  else if (pinned !== hub.commit) add('fail', 'hub pin', `upstream.lock.json (${pinned.slice(0, 12)}) and deployment templates (${hub.commit.slice(0, 12)}) disagree`);
  else {
    add('ok', 'hub pin', `agent-autoloop ${pinned.slice(0, 12)} pinned (${Object.keys(hub.files ?? {}).length} files)`);
    const candidates = [process.env.PATRICK_AUTOLOOP_SRC, '/tmp/agent-autoloop', join(dataDir, 'autoloop-hub-src')]
      .filter(Boolean).map((p) => resolve(p));
    const source = candidates.find((dir) => existsSync(join(dir, hub.entry)));
    if (!source) add('warn', 'hub source', 'no pinned checkout yet; run npm run setup (or npm start downloads it on first run)');
    else {
      const bad = [];
      for (const [rel, expected] of Object.entries(hub.files ?? {})) {
        const file = join(source, rel);
        try {
          if (!lstatSync(file).isFile()) { bad.push(rel); continue; }
          if (createHash('sha256').update(readFileSync(file)).digest('hex') !== expected) bad.push(rel);
        } catch { bad.push(rel); }
      }
      if (bad.length === 0) add('ok', 'hub source', `${source} matches all pinned digests`);
      else add('fail', 'hub source', `${source} has ${bad.length} missing or modified pinned file(s), e.g. ${bad[0]}`);
    }
  }
} catch (error) {
  add('fail', 'hub pin', `cannot read hub pin files: ${error instanceof Error ? error.message : String(error)}`);
}

// 6. CLI detection (including managed <dataDir>/tools/node_modules/.bin)
const managedToolsBin = join(dataDir, 'tools', 'node_modules', '.bin');
const cliEnv = existsSync(managedToolsBin) && !(process.env.PATH ?? '').split(':').includes(managedToolsBin)
  ? { ...process.env, PATH: process.env.PATH ? `${process.env.PATH}:${managedToolsBin}` : managedToolsBin }
  : process.env;
function detect(cli) {
  const probe = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 8000, env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.error) return null;
  const line = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.slice(0, 80) || 'installed';
}
const found = [];
for (const cli of ['codex', 'grok', 'dsh']) {
  const version = detect(cli);
  if (version) { found.push(cli); add('ok', `cli:${cli}`, version); } else add('info', `cli:${cli}`, 'not found on PATH');
}

// 7. Model backend
{
  const env = process.env;
  const tokenEnv = env.PATRICK_MODEL_TOKEN_ENV?.trim() || 'PATRICK_MODEL_TOKEN';
  const http = Boolean(env[tokenEnv]?.trim() || env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim());
  if (http) add('ok', 'model backend', 'HTTP LLM credentials present in the environment');
  else if (found.length) add('ok', 'model backend', `no HTTP LLM credentials; local CLI backend available (${found.join(', ')})`);
  else add('warn', 'model backend', 'no HTTP LLM credentials and no codex/grok/dsh CLI: AI judgment stays unavailable. Set PATRICK_MODEL_TOKEN (and PATRICK_MODEL_BASE_URL / PATRICK_MODEL_ID) or install a CLI');
  if (env.GITHUB_TOKEN?.trim()) add('ok', 'github delivery', 'GITHUB_TOKEN present (PAT delivery)');
  else add('info', 'github delivery', 'GITHUB_TOKEN unset; add a PAT in Settings to deliver pull requests');
}

// 8. Environment summary (names only for secrets)
const envNames = new Set(Object.keys(process.env).filter((name) => name.startsWith('PATRICK_')));
for (const name of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) if (process.env[name]) envNames.add(name);
const envSummary = [...envNames].sort().map((name) => ({ name, value: describeEnv(name, process.env[name]) }));

const failed = results.filter((r) => r.level === 'fail');
if (flag('--json')) {
  process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results, env: envSummary }, null, 2)}\n`);
} else {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', info: 'info' };
  const lines = ['PAtrick doctor', ''];
  for (const r of results) lines.push(`[${mark[r.level]}] ${r.name}: ${r.detail}`);
  lines.push('', 'PATRICK_* environment (secrets are never printed):');
  if (envSummary.length === 0) lines.push('  (none set; defaults apply: local profile, 127.0.0.1:7777)');
  for (const e of envSummary) lines.push(`  ${e.name} = ${e.value}`);
  lines.push('', failed.length === 0 ? 'Result: OK' : `Result: ${failed.length} hard failure(s)`);
  process.stdout.write(`${lines.join('\n')}\n`);
}
process.exitCode = failed.length === 0 ? 0 : 1;
