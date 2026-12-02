import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createDarwinRoleLifecycleEnrollment } from '../../deploy/host/role-lifecycle.js';
import { createFirstInstallCli } from '../../deploy/runtime/composition.js';
import type { GenerationEnrollment } from '../../deploy/runtime/lifecycle-generation.js';
import type { LifecycleEvidenceSubject, LifecycleRegistration } from '../../deploy/runtime/lifecycle-journal.js';
import { canonical, digest } from '../../packages/host/src/recovery/files.js';

const temporary: string[] = [];
const native = vi.hoisted(() => ({
  createSystemLaunchdJobs: vi.fn(), withConfirmedGeneration: vi.fn(), withStoppedGenerationWriters: vi.fn(),
}));
vi.mock('../../deploy/host/launchd.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../deploy/host/launchd.js')>(),
  createSystemLaunchdJobs: native.createSystemLaunchdJobs,
}));
vi.mock('../../deploy/runtime/lifecycle-generation.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../deploy/runtime/lifecycle-generation.js')>(),
  withConfirmedGeneration: native.withConfirmedGeneration,
  withStoppedGenerationWriters: native.withStoppedGenerationWriters,
}));
afterEach(async () => {
  vi.useRealTimers();
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
  vi.resetAllMocks();
});

async function fixture(command: 'start' | 'stop') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'patrick-role-lifecycle-'));
  temporary.push(root);
  const launchRoot = join(root, 'LaunchDaemons');
  const journalRoot = join(root, 'journal');
  await Promise.all([launchRoot, journalRoot].map(path => mkdir(path, { mode: 0o700 })));
  const launchDaemons = await locate(launchRoot);
  const labels = ['com.patrick.service', 'com.patrick.service-supervisor', 'com.patrick.autoloop-hub',
    'com.patrick.autoloop-hub-supervisor', 'com.patrick.autoloop-worker'];
  const jobs = await Promise.all(labels.map(async label => {
    const path = join(launchRoot, label + '.plist');
    await writeFile(path, label);
    const { device, inode } = await locate(path);
    return { label, device, inode, sha256: digest(label) };
  }));
  const identity = { accountId: 'owner', scopeId: 'scope', deviceId: 'mac', configRevision: 'revision', domains: ['personal'] };
  const installationId = 'installation';
  const selectionSha256 = digest('selected generation');
  const generation = 'current';
  const operationId = command + '-one';
  const keys = generateKeyPairSync('ed25519');
  const signer = { sign: vi.fn(async (bytes: Uint8Array) => sign(null, bytes, keys.privateKey).toString('base64')) };
  const evidencePath = join(journalRoot, 'role-evidence.json');
  const journal: LifecycleRegistration = {
    root: await locate(journalRoot), identity: { ...identity, installationId },
    plan: {
      command, targetId: installationId, expectedGeneration: generation, nextGeneration: null, releaseSha256: null,
      planSha256: digest(canonical({ protocol: 'patrick-role-lifecycle-v1', command,
        identity: { ...identity, installationId }, generation, selectionSha256, launchDaemons,
        jobs: [...jobs].sort((left, right) => left.label.localeCompare(right.label, 'en')) })),
    },
    authority: { keyId: 'journal', async verify(bytes, signature, keyId) {
      return keyId === 'journal' && verify(null, bytes, keys.publicKey, Buffer.from(signature, 'base64'));
    } },
    evidence: { version: 'fixture-role-observation-v1', async observe(subject, evidenceId) {
      const bytes = await readFile(evidencePath);
      if (bytes.toString() !== canonical({ subject, id: evidenceId })) throw new Error('Unexpected evidence');
      return { evidenceId, claimSha256: subject.claimSha256, evidenceSha256: digest(bytes) };
    } },
  };
  const apply = vi.fn(async (subject: LifecycleEvidenceSubject, evidenceId: string, checkClaim: () => Promise<void>) => {
    await checkClaim();
    expect((await readdir(journalRoot)).some(name => name.endsWith('.claim.json'))).toBe(true);
    await writeFile(evidencePath, canonical({ subject, id: evidenceId }), { flag: 'wx', mode: 0o600 });
  });
  const enrollment = { operationId, journal, selectionSha256, launchDaemons, jobs, signer, controller: { apply } };
  const registration = { identity, captureHost: hostname(), serviceUid: process.geteuid!(),
    profile: 'test', dataRoot: root, minimumFreeBytes: 0, roleLifecycleOperations: { [operationId]: enrollment } };
  const run = (action: 'preview' | 'execute' | 'readback', requested = command, selected = operationId) =>
    createFirstInstallCli(registration).run([requested, '--' + action, '--operation', selected]);
  return { run, apply, signer, launchRoot, journalRoot, operationId, registration, enrollment };
}

async function locate(path: string) {
  const { dev, ino } = await stat(path);
  return { path, device: dev, inode: ino };
}

test.each(['start', 'stop'] as const)('the registered host can %s and read its signed result without repeating the effect', async command => {
  const { run, apply, launchRoot, journalRoot } = await fixture(command);
  const before = await readdir(launchRoot);
  expect(await run('preview')).toMatchObject({ status: 'preview' });
  expect(await readdir(journalRoot)).toEqual([]);
  expect(apply).not.toHaveBeenCalled();

  const completed = await run('execute');
  expect(completed).toMatchObject({ status: 'completed', code: 'LIFECYCLE_COMPLETED' });
  expect(await run('readback')).toMatchObject({ status: 'completed', lifecycleReceipt: completed.lifecycleReceipt });
  expect(await run('execute')).toMatchObject({ status: 'completed', lifecycleReceipt: completed.lifecycleReceipt });
  expect(apply).toHaveBeenCalledTimes(1);
  expect(await readdir(launchRoot)).toEqual(before);
});

test('the command and operation must match enrollment before a role effect is claimed', async () => {
  const { run, apply, journalRoot } = await fixture('stop');
  expect(await run('execute', 'start')).toMatchObject({ status: 'blocked' });
  expect(await run('execute', 'stop', 'different')).toMatchObject({ code: 'STOP_RUNTIME_REQUIRED' });
  expect(await readdir(journalRoot)).toEqual([]);
  expect(apply).not.toHaveBeenCalled();
});

test('a claimed role operation without readback remains uncertain across controller restarts', async () => {
  const { run, apply } = await fixture('stop');
  apply.mockRejectedValueOnce(new Error('private drain failure'));
  for (const action of ['execute', 'readback', 'execute'] as const) {
    const result = await run(action);
    expect(result).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
    expect(JSON.stringify(result)).not.toContain('private drain failure');
  }
  expect(apply).toHaveBeenCalledTimes(1);
});

test('stop waits for the service writer to drain and does not sign while the writer is busy', async () => {
  const fx = await darwinFixture('stop');
  let drainPending = true;
  native.withStoppedGenerationWriters.mockImplementation(async (_generation, use) => {
    expect(fx.generationHeld()).toBe(false);
    if (drainPending) throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
    return use(() => {});
  });
  const running = fx.run('execute', fx.register());
  await vi.waitFor(() => expect(native.withStoppedGenerationWriters).toHaveBeenCalled(), { timeout: 1000, interval: 10 });
  expect(fx.loaded).toEqual(new Set(['com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor']));
  expect((await readdir(fx.journalRoot)).some(name => name.endsWith('.terminal.json'))).toBe(false);
  drainPending = false;
  await expect(running).resolves.toMatchObject({ status: 'completed' });
  expect(native.withStoppedGenerationWriters.mock.calls.length).toBeGreaterThan(1);
  expect(fx.loaded.size).toBe(0);
});

test('start rechecks the selected generation before loading each role', async () => {
  const fx = await darwinFixture('start');
  let generation = 'current';
  native.withConfirmedGeneration.mockImplementation(async (_generation, _owner, use) => use({
    order: { generation: { id: generation } }, sha256: fx.enrollment.selectionSha256,
  }, undefined, () => { if (generation !== 'current') throw new Error('INSTALLED_ROLE_SELECTION_REQUIRED'); }));
  const loaded: string[] = [];
  native.createSystemLaunchdJobs.mockReturnValue({
    inspect() { return undefined; },
    load(label: string) {
      loaded.push(label);
      generation = 'next';
    },
    unload() {},
  });
  await expect(fx.run('execute', fx.register(async () => true)))
    .resolves.toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
  expect(loaded).toEqual(['com.patrick.autoloop-hub-supervisor']);
});

test('a persisted role observation can finish an interrupted signature without repeating the effect', async () => {
  const { run, apply, signer } = await fixture('start');
  const record = apply.getMockImplementation()!;
  apply.mockImplementationOnce(async (...args) => {
    await record(...args);
    signer.sign.mockRejectedValueOnce(new Error('terminal signature unavailable'));
  });
  expect(await run('execute')).toMatchObject({ status: 'uncertain' });
  expect(await run('execute')).toMatchObject({ status: 'completed' });
  expect(apply).toHaveBeenCalledTimes(1);
});

async function darwinFixture(command: 'start' | 'stop') {
  const fx = await fixture(command);
  const { installationId } = fx.enrollment.journal.identity;
  const node = { device: '1', inode: '1', birthtimeNs: '1' };
  const generation: GenerationEnrollment = {
    root: '/installation', rootNode: node, stores: { releases: node, packages: node, data: node, history: node },
    serviceRole: { uid: 403, gid: 403, rootNode: node, writerNode: node, controllerOwned: true },
    hubRole: { rootNode: node, lockNode: node, writerNode: node },
    identity: fx.registration.identity, installationId, hostId: 'mac', target: { os: 'darwin', arch: 'arm64' },
    publicKey: 'fixture', releases: [], generations: [],
  };
  const selection = {
    order: { generation: { id: fx.enrollment.journal.plan.expectedGeneration } },
    sha256: fx.enrollment.selectionSha256,
  };
  let held = false;
  native.withConfirmedGeneration.mockImplementation(async (_generation, _owner, use) => {
    expect(held).toBe(false);
    held = true;
    try { return await use(selection, undefined, () => expect(held).toBe(true)); }
    finally { held = false; }
  });
  const enrolledJobs = fx.enrollment.jobs;
  const loaded = new Set(command === 'stop' ? enrolledJobs.map(job => job.label) : []);
  const pids = new Map(command === 'stop' ? enrolledJobs.map((job, index) => [job.label, 500 + index]) : []);
  const load = vi.fn((label: string) => {
    expect(held).toBe(true);
    loaded.add(label);
    pids.set(label, 500 + enrolledJobs.findIndex(job => job.label === label));
  });
  const unload = vi.fn((label: string) => {
    expect(held).toBe(true);
    loaded.delete(label);
    pids.delete(label);
  });
  native.createSystemLaunchdJobs.mockReturnValue({
    inspect(label: string) { return loaded.has(label) ? { loaded: true, ...(pids.has(label) ? { pid: pids.get(label) } : {}) } : undefined; },
    load, unload,
  });
  const {
    root, identity, plan, authority,
  } = fx.enrollment.journal;
  const register = (readReady?: Parameters<typeof createDarwinRoleLifecycleEnrollment>[3]) =>
    createDarwinRoleLifecycleEnrollment({ ...fx.enrollment, journal: { root, identity, plan, authority } }, generation, undefined, readReady);
  const run = (action: 'execute' | 'readback', enrollment: ReturnType<typeof register>) =>
    createFirstInstallCli({ ...fx.registration, roleLifecycleOperations: { [fx.operationId]: enrollment } })
      .run([command, '--' + action, '--operation', fx.operationId]);
  return { ...fx, run, register, pids, loaded, load, unload, selection, generationHeld: () => held };
}

test('Darwin bootstraps the supervised roles in dependency order and reads readiness after releasing the installation lease', async () => {
  const fx = await darwinFixture('start');
  const readReady = vi.fn(async ({ generationId, selectionSha256, pids }) => {
    expect(fx.generationHeld()).toBe(false);
    expect({ generationId, selectionSha256, pids }).toEqual({
      generationId: 'current', selectionSha256: fx.selection.sha256,
      pids: { 'com.patrick.service': 500, 'com.patrick.autoloop-hub': 502, 'com.patrick.autoloop-worker': 504 },
    });
    return true;
  });
  const result = await fx.run('execute', fx.register(readReady));
  expect(result.status).toBe('completed');
  expect(fx.load.mock.calls.flat()).toEqual([
    'com.patrick.autoloop-hub-supervisor', 'com.patrick.service-supervisor', 'com.patrick.autoloop-hub',
    'com.patrick.service', 'com.patrick.autoloop-worker',
  ]);
  expect(readReady).toHaveBeenCalledTimes(1);
  expect(native.withConfirmedGeneration).toHaveBeenCalledTimes(2);
});

test('a busy installation lease leaves start reserved so the same operation can safely retry', async () => {
  const fx = await darwinFixture('start');
  const enrollment = fx.register(async () => true);
  native.withConfirmedGeneration.mockRejectedValueOnce(new Error('INSTALLED_ROOT_OWNER_BUSY'));

  await expect(fx.run('execute', enrollment)).resolves.toMatchObject({ status: 'reserved', code: 'LIFECYCLE_RESERVED' });
  await expect(fx.run('readback', enrollment)).resolves.toMatchObject({ status: 'reserved' });
  expect(await readdir(fx.journalRoot)).toEqual([`lifecycle-v1.${fx.operationId}.reservation.json`]);
  expect(fx.load).not.toHaveBeenCalled();

  await expect(fx.run('execute', fx.register(async () => true))).resolves.toMatchObject({ status: 'completed' });
  expect(fx.load).toHaveBeenCalledTimes(fx.enrollment.jobs.length);
});

test('Darwin reconciles a signed startup claim from its persisted launch observation without bootstrapping twice', async () => {
  const fx = await darwinFixture('start');
  const readReady = vi.fn(async () => {
    fx.signer.sign.mockRejectedValueOnce(new Error('terminal signature unavailable'));
    return true;
  });
  await expect(fx.run('execute', fx.register(readReady))).resolves.toMatchObject({ status: 'uncertain' });
  expect((await readdir(fx.journalRoot)).some(name => /^start-[a-f0-9]{64}\.json$/.test(name))).toBe(true);

  await expect(fx.run('execute', fx.register(readReady))).resolves.toMatchObject({ status: 'completed' });
  expect(readReady).toHaveBeenCalledTimes(1);
  expect(fx.load).toHaveBeenCalledTimes(fx.enrollment.jobs.length);
});

test('Darwin refuses to record a stopped generation while its service session remains active', async () => {
  vi.useFakeTimers();
  const fx = await darwinFixture('stop');
  let attempts = 0;
  native.withStoppedGenerationWriters.mockImplementation(async () => {
    attempts++;
    throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
  });
  const running = fx.run('execute', fx.register());
  await vi.advanceTimersByTimeAsync(61_000);
  await expect(running).resolves.toMatchObject({ status: 'uncertain' });
  expect(attempts).toBeGreaterThan(1);
  expect(fx.loaded).toEqual(new Set(['com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor']));
  expect((await readdir(fx.journalRoot)).some(name => /^stop-[a-f0-9]{64}\.json$|\.terminal\.json$/.test(name))).toBe(false);
});

test('the signed stop retires a prior-boot Service session after unloading all jobs under the writer fences', async () => {
  const fixture = await darwinFixture('stop');
  let writersHeld = false;
  const retire = vi.fn((assertStopped: () => void) => {
    assertStopped();
    expect(writersHeld).toBe(true);
    expect(fixture.generationHeld()).toBe(true);
    expect(fixture.loaded.size).toBe(0);
  });
  native.withStoppedGenerationWriters.mockImplementation(async (_generation, use) => {
    writersHeld = true;
    try { await use(() => expect(writersHeld).toBe(true), retire); }
    finally { writersHeld = false; }
  });
  const enrollment = fixture.register();
  expect(await fixture.run('execute', enrollment)).toMatchObject({ status: 'completed' });
  expect(native.withStoppedGenerationWriters.mock.calls[0]?.[3]).toBe(fixture.selection.sha256);
  expect(retire).toHaveBeenCalledTimes(1);
  expect(await fixture.run('readback', enrollment)).toMatchObject({ status: 'completed' });
  expect(retire).toHaveBeenCalledTimes(1);
});

test('a role replacement between the readiness probe and its confirmation cannot complete start', async () => {
  const fx = await darwinFixture('start');
  const enrollment = fx.register(async () => {
    fx.pids.set('com.patrick.service', 601);
    return true;
  });
  expect(await fx.run('execute', enrollment)).toMatchObject({ status: 'uncertain' });
  expect(await fx.run('execute', enrollment)).toMatchObject({ status: 'uncertain' });
  expect(fx.load).toHaveBeenCalledTimes(fx.enrollment.jobs.length);
});

test('Darwin unloads the registered roles before persisting a stop observation under both writer fences', async () => {
  const fx = await darwinFixture('stop');
  native.withStoppedGenerationWriters.mockImplementationOnce(async () => { throw new Error('INSTALLED_ROOT_OWNER_BUSY'); });
  native.withStoppedGenerationWriters.mockImplementationOnce(async (_generation, use) => {
    expect(fx.loaded).toEqual(new Set(['com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor']));
    expect(fx.generationHeld()).toBe(false);
    await use(() => expect(fx.generationHeld()).toBe(true));
    expect(fx.loaded.size).toBe(0);
    const files = await readdir(fx.journalRoot);
    expect(files.some(name => /^stop-[a-f0-9]{64}\.json$/.test(name))).toBe(true);
    expect(files.some(name => name.endsWith('.terminal.json'))).toBe(false);
  });
  expect(await fx.run('execute', fx.register())).toMatchObject({ status: 'completed' });
  expect(fx.unload.mock.calls.flat()).toEqual([
    'com.patrick.autoloop-worker', 'com.patrick.service', 'com.patrick.autoloop-hub',
    'com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor',
  ]);
  expect(native.withStoppedGenerationWriters).toHaveBeenCalledTimes(2);
});

test('Darwin unloads a loaded job that temporarily has no process ID', async () => {
  const fx = await darwinFixture('stop');
  fx.pids.delete('com.patrick.service');
  native.withStoppedGenerationWriters.mockImplementation(async (_generation, use) => {
    expect(fx.loaded.has('com.patrick.service')).toBe(false);
    await use(() => {});
  });
  expect(await fx.run('execute', fx.register())).toMatchObject({ status: 'completed' });
  expect(fx.unload).toHaveBeenCalledWith('com.patrick.service');
});

test('Darwin leaves a concurrent start alone when a role is reloaded during the drain', async () => {
  const fx = await darwinFixture('stop');
  const service = 'com.patrick.service';
  native.withStoppedGenerationWriters.mockImplementation(async (_generation, use) => {
    fx.loaded.add(service);
    fx.pids.set(service, 900);
    await use(() => {});
  });
  expect(await fx.run('execute', fx.register())).toMatchObject({ status: 'uncertain' });
  expect(fx.loaded).toEqual(new Set([service, 'com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor']));
  expect((await readdir(fx.journalRoot)).some(name => /^stop-[a-f0-9]{64}\.json$/.test(name))).toBe(false);
});

test('Darwin refuses to boot a selection that changed after the operation was enrolled', async () => {
  const fx = await darwinFixture('start');
  const readReady = vi.fn(async () => true);
  const enrollment = fx.register(readReady);
  fx.selection.sha256 = digest('successor selection');
  expect(await fx.run('execute', enrollment)).toMatchObject({ status: 'blocked', code: 'ROLE_LIFECYCLE_ADMISSION_FAILED' });
  expect(await fx.run('readback', enrollment)).toMatchObject({ status: 'reserved' });
  expect(fx.load).not.toHaveBeenCalled();
  expect(readReady).not.toHaveBeenCalled();
});
