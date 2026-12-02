import { generateKeyPairSync, sign } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import type { ExclusiveRuntimeStaging } from '../../deploy/lib/emitted-release.mjs';
import { canonicalize } from '../../deploy/lib/release.mjs';
import { createDarwinFirstInstallActivation } from '../../deploy/host/first-install-activation.js';
import type { GenerationEnrollment, InstalledGeneration } from '../../deploy/runtime/lifecycle-generation.js';
import { installedGenerationOrder } from '../../deploy/runtime/lifecycle-generation.js';

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

function node(path: string) {
  const info = lstatSync(path, { bigint: true });
  return { device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
}

test('first install starts roles only after the signed generation selection is confirmed', async () => {
  const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'patrick-first-install-activation-'));
  temporary.push(fixture);
  const root = join(fixture, 'installation');
  mkdirSync(root, { mode: 0o700 });
  const stores = Object.fromEntries(['releases', 'packages', 'data', 'history'].map(name => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return [name, node(path)];
  })) as GenerationEnrollment['stores'];
  const digest = 'a'.repeat(64);
  const data = join(root, 'data', 'first');
  mkdirSync(join(root, 'releases', digest), { mode: 0o700 });
  for (const name of ['credentials', 'projections', 'blobs']) mkdirSync(join(data, name), { recursive: true, mode: 0o700 });
  for (const name of ['service.sqlite', 'answers.sqlite', 'hub.sqlite']) new DatabaseSync(join(data, name)).close();
  const generation: InstalledGeneration = {
    id: 'first', schema: 1, packageSha256: digest, releaseRoot: node(join(root, 'releases', digest)), dataRoot: node(data),
    roles: Object.fromEntries(['service.sqlite', 'answers.sqlite', 'hub.sqlite', 'credentials', 'projections', 'blobs']
      .map(name => [name, node(join(data, name))])) as InstalledGeneration['roles'],
  };
  const keys = generateKeyPairSync('ed25519');
  const lock = join(fixture, 'owner.lock');
  const owner: ExclusiveRuntimeStaging = { async withExclusiveReadRoot(use) {
    const { closeSync, openSync, unlinkSync } = await import('node:fs');
    const descriptor = openSync(lock, 'wx', 0o600);
    try { return await use(root); } finally { closeSync(descriptor); unlinkSync(lock); }
  } };
  const enrollment: GenerationEnrollment = {
    root, rootNode: node(root), stores, installationId: 'install', hostId: 'mac',
    identity: { accountId: 'owner', scopeId: 'scope', deviceId: 'device', configRevision: '1', domains: ['personal'] },
    target: { os: 'darwin', arch: 'arm64' }, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    releases: [{ expected: { profile: 'deployment-complete', target: { os: 'darwin', arch: 'arm64' }, packageSha256: digest, schema: { min: 1, max: 1 } },
      policy: {} } as GenerationEnrollment['releases'][number]], generations: [generation],
  };
  const signer = { async signRecord(bytes: Uint8Array) { return sign(null, bytes, keys.privateKey).toString('base64'); } };
  const order = installedGenerationOrder(enrollment, 'select-first', null, generation.id);
  const envelope = canonicalize({ order, signature: await signer.signRecord(Buffer.from(canonicalize(order))) });
  const select = vi.fn(async () => {
    rolesSelected = true;
    return { current: { order, sha256: 'b'.repeat(64) }, pending: null, historical: null };
  });
  const selectionStore = { select };
  let rolesSelected = false;
  const started: unknown[] = [];
  const registration = {
    enrollment, owner, signer, selectionStore, operationId: 'select-first', generationId: generation.id,
    observe: async () => ({ current: rolesSelected ? { order, sha256: 'b'.repeat(64) } : null, pending: null, historical: null }),
    async startRoles(selection: { generationId: string; selectionSha256: string }) {
      started.push(selection);
      return { pids: { 'com.patrick.service': 41 } };
    },
  };
  const activation = createDarwinFirstInstallActivation(registration);
  const selected = await activation.activate();
  expect(select).toHaveBeenCalledWith(envelope);
  expect(selected).toEqual({ status: 'selected', generationId: 'first', selectionSha256: 'b'.repeat(64), roles: { pids: { 'com.patrick.service': 41 } } });
  expect(started).toEqual([{ generationId: 'first', selectionSha256: selected.selectionSha256 }]);
  await expect(activation.activate()).resolves.toEqual(selected);
  expect(select).toHaveBeenCalledTimes(1);
  expect(started).toHaveLength(1);

  select.mockReset();
  select.mockRejectedValueOnce(new Error('GENERATION_SELECTION_UNCERTAIN'));
  const blockedStart = vi.fn(async () => { throw new Error('roles must remain stopped'); });
  await expect(createDarwinFirstInstallActivation({ ...registration, startRoles: blockedStart,
    observe: async () => ({ current: null, pending: null, historical: null }) }).activate())
    .rejects.toThrow('GENERATION_SELECTION_UNCERTAIN');
  expect(blockedStart).not.toHaveBeenCalled();
});