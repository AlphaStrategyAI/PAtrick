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

const splitRuntime = {
  'runtime/cli.mjs': 'import {\n  fake\n} from "./chunk-TEST.mjs";\nimport "./chunk-SETUP.mjs";\nimport { resolve } from "node:path";',
  'runtime/chunk-TEST.mjs': 'export const fake = () => import("./chunk-LAZY.mjs");\nthrow Error("offline fixture was executed");',
  'runtime/chunk-SETUP.mjs': 'import "./chunk-STATIC.mjs";',
  'runtime/chunk-STATIC.mjs': 'export {};',
  'runtime/chunk-LAZY.mjs': 'export const service = () => import("./service.mjs");',
};

test('verifies a signed runtime with one shared root and reachable static and lazy chunks', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'patrick-signed-graph-'));
  try {
    const { path, port, expected, policy } = await offlineSignedFixture(dir, 'arm64', 'deployment-complete', 'complete', {
      runtimeModules: splitRuntime,
    });
    const verified = await verifyEmittedRuntimeCandidate(path, { staging: port, expected, policy });
    expect(verified.materials.filter(row => row.role === 'runtime-shared-chunk').map(row => row.path)).toEqual(
      Object.keys(splitRuntime).filter(path => path.startsWith('runtime/chunk-')).sort(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([
  ['missing static chunk', { 'runtime/chunk-SETUP.mjs': 'import "./chunk-MISSING.mjs";' }, 'runtime chunk graph mismatch'],
  ['missing lazy chunk', { 'runtime/chunk-LAZY.mjs': 'import("./chunk-MISSING.mjs");' }, 'runtime chunk graph mismatch'],
  ['unreachable chunk', {
    'runtime/chunk-ORPHAN.mjs': 'export {};',
    'runtime/chunk-STATIC.mjs': 'export const example = `import("./chunk-ORPHAN.mjs")`;',
  }, 'unreachable runtime chunk'],
  ['different shared root', { 'runtime/worker.mjs': 'import { fake } from "./chunk-SETUP.mjs";' }, 'runtime entry graph mismatch'],
  ['unexpected wrapper import', { 'runtime/cli.mjs': splitRuntime['runtime/cli.mjs'] + '\nimport("./chunk-LAZY.mjs");' }, 'unsupported runtime entry graph'],
] as const)('rejects a split runtime with %s', async (_name, overrides, message) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'patrick-runtime-graph-'));
  try {
    await expect(offlineEmittedMaterial(dir, 'arm64', 'deployment-complete', 'complete', {
      runtimeModules: { ...splitRuntime, ...overrides },
    })).rejects.toThrow(message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
