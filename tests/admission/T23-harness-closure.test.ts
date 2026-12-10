import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate } from '../../deploy/lib/emitted-release.mjs';
import { sha256 } from '../../deploy/lib/release.mjs';
import { offlineEmittedMaterial, offlineSignedFixture } from '../support/emitted-runtime-fixture.js';

async function harnessMaterials() {
  const root = resolve(import.meta.dirname, '../../packages/executor/harness');
  return Promise.all((await readdir(root)).map(async name => ({
    path: 'harness/' + name,
    role: name === 'manifest.json' ? 'executor-harness-manifest' : 'executor-harness-file',
    data: await readFile(join(root, name)),
  })));
}

test.each(['arm64', 'x64'] as const)('Darwin %s admits and stages the emitted executor harness', async arch => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'patrick-signed-harness-'));
  try {
    const extraFiles = await harnessMaterials();
    const { path, port, expected, policy } = await offlineSignedFixture(dir, arch, 'deployment-complete', 'complete', { extraFiles });
    const verified = await verifyEmittedRuntimeCandidate(path, { staging: port, expected, policy });
    const records = verified.materials.filter(row => row.path.startsWith('harness/'));
    expect(records).toHaveLength(extraFiles.length);
    expect(records).toEqual(expect.arrayContaining(extraFiles.map(({ path, role, data }) => ({
      path, role, mode: '100644', bytes: data.length, sha256: sha256(data),
    }))));
    const destination = join(dir, 'stage');
    await stageVerifiedEmittedRuntime(verified, { staging: port, destination });
    for (const { path, data } of extraFiles) expect(await readFile(join(destination, path))).toEqual(data);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects incomplete or expanded harnesses and a manifest with different tool entries', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'patrick-harness-closure-'));
  try {
    const materials = await harnessMaterials();
    const inspect = (name: string, extraFiles: Awaited<ReturnType<typeof harnessMaterials>>) =>
      offlineEmittedMaterial(join(dir, name), 'arm64', 'deployment-complete', 'complete', { extraFiles });
    await expect(inspect('partial', materials.filter(file => file.path !== 'harness/mcp-server.ts')))
      .rejects.toThrow('executor harness closure mismatch');
    await expect(inspect('expanded', [...materials, {
      path: 'harness/unlisted.ts', role: 'executor-harness-file', data: Buffer.from('export {};'),
    }])).rejects.toThrow('unsupported runtime path harness/unlisted.ts');
    const redirected = materials.map(file => file.path === 'harness/manifest.json' ? {
      ...file, data: Buffer.from(file.data.toString('utf8').replace('patrick-memory.ts', 'mcp-server.ts')),
    } : file);
    await expect(inspect('redirected', redirected)).rejects.toThrow('executor harness manifest mismatch');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
