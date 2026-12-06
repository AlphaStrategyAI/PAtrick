import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const script = (name: string) => join(root, 'scripts', name);
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'patrick-ops-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('doctor reports OK, summarises PATRICK_* env and never prints secret values', () => {
  const secret = 'sk-test-super-secret-value';
  const run = spawnSync(process.execPath, [script('doctor.mjs'), '--json', '--data-dir', join(dir, 'data')], {
    encoding: 'utf8',
    env: { ...process.env, PATRICK_MODEL_TOKEN: secret, PATRICK_HUB_OWNER_KEY: secret, GITHUB_TOKEN: secret, PATRICK_PORT: '7777' },
  });
  expect(run.status).toBe(0);
  expect(run.stdout).not.toContain(secret);
  expect(run.stderr).not.toContain(secret);
  const report = JSON.parse(run.stdout) as { ok: boolean; env: { name: string; value: string }[]; results: { name: string; level: string }[] };
  expect(report.ok).toBe(true);
  expect(run.stdout).toContain('native host');
  expect(report.env).toContainEqual({ name: 'PATRICK_MODEL_TOKEN', value: 'set' });
  expect(report.env).toContainEqual({ name: 'PATRICK_PORT', value: '7777' });
  expect(report.results.find(r => r.name === 'runtime mode')?.level).toBe('ok');
  expect(report.results.find(r => r.name === 'better-sqlite3')?.level).toBe('ok');
});

it('doctor detects optional CLI binaries installed under <dataDir>/tools/node_modules/.bin', async () => {
  const data = join(dir, 'data');
  const binDir = join(data, 'tools', 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const fakeCodex = join(binDir, 'codex');
  const { chmodSync, writeFileSync } = await import('node:fs');
  writeFileSync(fakeCodex, '#!/bin/sh\necho "codex-managed 9.9.9"\n');
  chmodSync(fakeCodex, 0o755);
  const run = spawnSync(process.execPath, [script('doctor.mjs'), '--json', '--data-dir', data], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/bin:/bin' },
  });
  expect(run.status).toBe(0);
  const report = JSON.parse(run.stdout) as { results: { name: string; level: string; detail: string }[] };
  expect(report.results).toContainEqual({ name: 'cli:codex', level: 'ok', detail: 'codex-managed 9.9.9' });
});

it('doctor fails hard when the data directory is not writable', () => {
  const run = spawnSync(process.execPath, [script('doctor.mjs'), '--data-dir', '/proc/patrick-nope/data'], { encoding: 'utf8' });
  expect(run.status).toBe(1);
  expect(run.stdout).toContain('data dir');
});

it('local-backup writes 0600 snapshots and keeps only the newest ones', () => {
  const data = join(dir, 'data');
  mkdirSync(data);
  const db = new Database(join(data, 'patrick.db'));
  db.exec('create table t(v text); insert into t values (\'hello\')');
  db.close();
  const out = join(dir, 'backups');
  mkdirSync(out);
  for (const stale of ['patrick-20200101T000000Z.db', 'patrick-20200102T000000Z.db']) {
    new Database(join(out, stale)).close();
  }
  execFileSync(process.execPath, [script('local-backup.mjs'), '--data-dir', data, '--out', out, '--keep', '2']);
  const files = readdirSync(out).sort();
  expect(files).toHaveLength(2);
  expect(files).not.toContain('patrick-20200101T000000Z.db');
  const fresh = files.find(f => !f.includes('2020'));
  expect(fresh).toBeDefined();
  const path = join(out, fresh as string);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const copy = new Database(path, { readonly: true });
  expect(copy.prepare('select v from t').get()).toEqual({ v: 'hello' });
  copy.close();
  expect(existsSync(`${path}.partial`)).toBe(false);
});

it('install-launchagent prints a user-level plist by default and writes nothing', () => {
  const out = execFileSync(process.execPath, [script('install-launchagent.mjs'), '--port', '7788', '--data-dir', join(dir, 'd')], {
    encoding: 'utf8', env: { ...process.env, HOME: dir },
  });
  expect(out).toContain('<key>Label</key><string>ai.alphastrategy.patrick.local</string>');
  expect(out).toContain('<key>PATRICK_PORT</key>');
  expect(out).toContain('<string>7788</string>');
  expect(out).toContain('apps/service/src/server.ts');
  expect(out).not.toMatch(/TOKEN|SECRET/);
  expect(existsSync(join(dir, 'Library'))).toBe(false);
});
