import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { checkedLaunchJob, publishLaunchdPlists, type LaunchDirectory } from '../../deploy/host/launchd.js';
import { planHostRegistry } from '../../deploy/host/registry.js';
import { firstInstallRoleApproval } from '../../deploy/runtime/cli.js';

const fault = vi.hoisted(() => ({ fileSync: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fsyncSync(fd: number) {
    if (fault.fileSync && fs.fstatSync(fd).isFile()) throw new Error('simulated file sync failure');
    fs.fsyncSync(fd);
  } };
});

const labels = [
  'com.patrick.caddy', 'com.patrick.service', 'com.patrick.autoloop-hub', 'com.patrick.autoloop-worker',
  'com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor',
];

function fixture(onTestFinished: (callback: () => void) => void) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'patrick-launchd-install-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, 'LaunchDaemons');
  mkdirSync(path, { mode: 0o755 });
  const { dev, ino } = lstatSync(path);
  const directory: LaunchDirectory = { path, device: dev, inode: ino };
  const plists = Object.fromEntries(labels.map(label => [
    label, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string></dict></plist>\n`,
  ]));
  return { root, directory, plists };
}

test('publishes the registered jobs and reuses their physical pins on retry', async ({ onTestFinished }) => {
  const { directory, plists } = fixture(onTestFinished);
  const target = await publishLaunchdPlists(directory, plists, () => {});
  expect(target.launchDaemons).toEqual(directory);
  expect(target.jobs.map(job => job.label).sort()).toEqual(Object.keys(plists).sort());
  for (const job of target.jobs) {
    const path = checkedLaunchJob(directory, job);
    expect(readFileSync(path, 'utf8')).toBe(plists[job.label]);
    expect(lstatSync(path).mode & 0o7777).toBe(0o644);
  }
  await expect(publishLaunchdPlists(directory, plists, () => {})).resolves.toEqual(target);
  expect(readdirSync(directory.path).sort()).toEqual(Object.keys(plists).map(label => `${label}.plist`).sort());
});

test('rejects an incomplete inventory or a conflicting job before publishing any other file', async ({ onTestFinished }) => {
  const { root, directory, plists } = fixture(onTestFinished);
  await expect(publishLaunchdPlists(directory, { 'com.patrick.service': plists['com.patrick.service']! }, () => {}))
    .rejects.toThrow('LAUNCHD_ADMISSION_FAILED');
  expect(readdirSync(directory.path)).toEqual([]);

  const path = join(directory.path, 'com.patrick.service.plist');
  const original = join(root, 'existing.plist');
  writeFileSync(original, 'existing', { mode: 0o644 });
  symlinkSync(original, path);
  const beforePublish = vi.fn(async () => {});
  await expect(publishLaunchdPlists(directory, plists, () => {}, { beforePublish })).rejects.toThrow('LAUNCHD_ADMISSION_FAILED');
  expect(beforePublish).not.toHaveBeenCalled();
  expect(readdirSync(directory.path)).toEqual(['com.patrick.service.plist']);
  expect(readFileSync(original, 'utf8')).toBe('existing');
});

test('finishes an interrupted publication without replacing the visible job', async ({ onTestFinished }) => {
  const { directory, plists } = fixture(onTestFinished);
  let linkedJob: { path: string; inode: number } | undefined;
  await expect(publishLaunchdPlists(directory, plists, () => {
    const visible = readdirSync(directory.path).find(name => name.endsWith('.plist'));
    if (visible) {
      const path = join(directory.path, visible);
      const { ino, nlink } = lstatSync(path);
      expect(nlink).toBe(2);
      linkedJob = { path, inode: ino };
      throw new Error('simulated interruption');
    }
  })).rejects.toThrow('simulated interruption');

  expect(linkedJob).toBeDefined();
  const resumed = await publishLaunchdPlists(directory, plists, () => {});
  expect(resumed.jobs).toHaveLength(labels.length);
  const info = lstatSync(linkedJob!.path);
  expect({ inode: info.ino, links: info.nlink }).toEqual({ inode: linkedJob!.inode, links: 1 });
});

test('retries the file sync before exposing a staged job to launchd', async ({ onTestFinished }) => {
  const { directory, plists } = fixture(onTestFinished);
  const publish = () => publishLaunchdPlists(directory, plists, () => {});
  fault.fileSync = true;
  try {
    await expect(publish()).rejects.toThrow('simulated file sync failure');
    await expect(publish()).rejects.toThrow('simulated file sync failure');
    expect(readdirSync(directory.path).filter(name => name.endsWith('.plist'))).toEqual([]);
  } finally { fault.fileSync = false; }
  const target = await publish();
  expect(target.jobs).toHaveLength(labels.length);
});

test('role publication approval binds the selected generation and the exact privileged registry scripts', ({ onTestFinished }) => {
  const { root, directory } = fixture(onTestFinished);
  const subject = {
    install: { installationId: 'install', releaseId: 'release' }, operationId: 'first-install',
    operation: { planSha256: 'a'.repeat(64) }, generation: {}, selectionSha256: 'b'.repeat(64), launchDaemons: directory,
    caddy: { path: join(root, 'caddy'), sha256: 'e'.repeat(64) },
  };
  const role = (uid: number) => ({ uid, gid: uid, entry: 'export {}' });
  const registry = {
    registryRoot: join(root, 'controller'), node: { path: process.execPath, sha256: 'c'.repeat(64) },
    roles: { service: role(401), hub: role(402), worker: role(403) },
    supervisor: { entry: 'export {}' }, cli: { entry: 'export {}' },
  };
  const key = generateKeyPairSync('ed25519');
  const plan = planHostRegistry(registry);
  const payload = firstInstallRoleApproval(subject, plan);
  const approval = sign(null, payload, key.privateKey);
  expect(verify(null, payload, key.publicKey, approval)).toBe(true);
  const changed = planHostRegistry({ ...registry, cli: { entry: 'export const changed = true' } });
  expect(verify(null, firstInstallRoleApproval(subject, changed), key.publicKey, approval)).toBe(false);
  expect(verify(null, firstInstallRoleApproval({ ...subject, selectionSha256: 'd'.repeat(64) }, plan), key.publicKey, approval)).toBe(false);
  expect(verify(null, firstInstallRoleApproval({ ...subject, caddy: { ...subject.caddy, sha256: 'f'.repeat(64) } }, plan),
    key.publicKey, approval)).toBe(false);
});
