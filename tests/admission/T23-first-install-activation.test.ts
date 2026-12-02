import { generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { canonicalize, sha256 } from '../../deploy/lib/release.mjs';
import { activateDarwinFirstInstall, type FirstInstallActivationRegistration } from '../../deploy/runtime/cli.js';
import type { GenerationOrder, InstalledGeneration } from '../../deploy/runtime/lifecycle-generation.js';

const steps = vi.hoisted(() => ({
  admit: vi.fn(), store: vi.fn(), prepare: vi.fn(), register: vi.fn(), enrollStart: vi.fn(), start: vi.fn(),
}));
vi.mock('../../deploy/runtime/install-preview.js', async load => ({
  ...await load<typeof import('../../deploy/runtime/install-preview.js')>(),
  admitFirstInstallRoleRegistration: steps.admit,
  prepareFirstInstallGeneration: steps.prepare,
  registerFirstInstallRoleJobs: steps.register,
}));
vi.mock('../../deploy/runtime/lifecycle-generation.js', async load => ({
  ...await load<typeof import('../../deploy/runtime/lifecycle-generation.js')>(),
  createGenerationStore: steps.store,
}));
vi.mock('../../deploy/host/role-lifecycle.js', async load => ({
  ...await load<typeof import('../../deploy/host/role-lifecycle.js')>(),
  createDarwinRoleLifecycleEnrollment: steps.enrollStart,
  runRoleLifecycle: steps.start,
}));
let historyPath: string;
beforeEach(() => {
  vi.resetAllMocks();
  historyPath = mkdtempSync(join(realpathSync.native(tmpdir()), 'patrick-first-start-'));
});
afterEach(() => rmSync(historyPath, { recursive: true, force: true }));

function fixture(selectionOperationId = 'selection-1') {
  const keys = generateKeyPairSync('ed25519');
  const signRecord = vi.fn(async (bytes: Uint8Array) => sign(null, bytes, keys.privateKey).toString('base64'));
  const generation = { id: 'first', packageSha256: 'a'.repeat(64), schema: 1 } as InstalledGeneration;
  const order: GenerationOrder = {
    format: 'patrick-installed-selection-v1', installationSha256: 'b'.repeat(64),
    operationId: selectionOperationId, previous: null, generation,
  };
  const orderBytes = Buffer.from(canonicalize(order));
  const signature = sign(null, orderBytes, keys.privateKey).toString('base64');
  const selectionSha256 = sha256(orderBytes);
  const chosen = { current: { order, sha256: selectionSha256 }, pending: null };
  const identity = { accountId: 'owner', scopeId: 'scope', deviceId: 'mac', configRevision: 'first', domains: ['personal'] };
  const roles = {
    install: { installationId: 'installation', releaseId: 'release', firstGenerationId: generation.id, identity },
    generation: { root: '/installation', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    operation: { generation: { id: generation.id } }, operationId: 'install-1', selectionSha256,
  } as FirstInstallActivationRegistration['roles'];
  const readReady = vi.fn(async () => true);
  const startSigner = { sign: signRecord };
  const history = lstatSync(historyPath);
  const registration: FirstInstallActivationRegistration = {
    roles, selection: { authorization: { order, signature }, signer: { signRecord } },
    start: { operationId: 'start-1', root: { path: historyPath, device: history.dev, inode: history.ino },
      authority: { keyId: 'start', async verify() { return true; } }, signer: startSigner, readReady },
  };
  const observation = vi.fn().mockResolvedValue({ current: null, pending: null });
  const select = vi.fn().mockResolvedValue(chosen);
  steps.store.mockReturnValue({ order: () => order, observe: observation, select });
  steps.prepare.mockResolvedValue(generation);
  const jobs = { launchDaemons: { path: '/Library/LaunchDaemons', device: 1, inode: 3 },
    jobs: [{ label: 'com.patrick.service', device: 1, inode: 4, sha256: 'c'.repeat(64) }] };
  steps.register.mockResolvedValue(jobs);
  steps.enrollStart.mockImplementation(enrollment => enrollment);
  const startup = { status: 'completed', receipt: { evidenceId: 'start' } };
  steps.start.mockResolvedValue(startup);
  return { registration, chosen, observation, select, jobs, startup, readReady, envelope: canonicalize({ order, signature }) };
}

test('prepares and confirms the exact signed first selection before registering and starting jobs', async () => {
  const { registration, select, jobs, startup, readReady, envelope } = fixture();
  await expect(activateDarwinFirstInstall(registration)).resolves.toMatchObject({ generationId: 'first', startup });
  expect(select).toHaveBeenCalledWith(envelope);
  expect(steps.prepare.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]!);
  expect(select.mock.invocationCallOrder[0]).toBeLessThan(steps.register.mock.invocationCallOrder[0]!);
  expect(steps.enrollStart).toHaveBeenCalledWith(expect.objectContaining({
    ...jobs, operationId: registration.start.operationId, selectionSha256: registration.roles.selectionSha256,
    journal: expect.objectContaining({ plan: expect.objectContaining({ command: 'start', expectedGeneration: 'first' }) }),
  }), registration.roles.generation, undefined, readReady);
  expect(steps.start).toHaveBeenCalledWith(expect.anything(), registration.roles.install.identity, 'start', 'start-1', 'execute',
    expect.any(Function));
});

test('a fresh controller resumes the same selected generation through the persisted start operation', async () => {
  const { registration, observation, chosen, select } = fixture();
  observation.mockResolvedValue(chosen);
  steps.start.mockResolvedValueOnce({ status: 'running_or_uncertain' });
  await expect(activateDarwinFirstInstall(registration)).resolves.toMatchObject({ startup: { status: 'running_or_uncertain' } });
  await expect(activateDarwinFirstInstall(registration)).resolves.toMatchObject({ startup: { status: 'completed' } });
  expect(steps.prepare).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(steps.start.mock.calls[0]?.[0]).toEqual(steps.start.mock.calls[1]?.[0]);
});

test.each(['install-1', 'start-1'])('rejects selection sharing the %s operation ID before preparing a generation', async operationId => {
  const { registration, select } = fixture(operationId);
  await expect(activateDarwinFirstInstall(registration)).rejects.toThrow('FIRST_INSTALL_ACTIVATION_FAILED');
  expect(steps.prepare).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(steps.register).not.toHaveBeenCalled();
});

test('requires a pinned independent startup journal before changing an APFS-enrolled installation', async () => {
  const { registration, select } = fixture();
  registration.roles.generation.volume = {
    apfsUuid: 'be821089-3c52-4b97-98bf-7728d3ccbbce', controllerPath: '/controller', controllerSha256: 'a'.repeat(64),
  };
  await expect(activateDarwinFirstInstall(registration)).rejects.toThrow('FIRST_INSTALL_ACTIVATION_FAILED');
  expect(steps.prepare).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(steps.register).not.toHaveBeenCalled();
});

test.each(['signature', 'pending', 'prepared', 'selection', 'start journal'] as const)('does not register jobs when %s cannot be verified', async failure => {
  const { registration, chosen, observation, select } = fixture();
  if (failure === 'signature') registration.selection.authorization.signature = Buffer.alloc(64).toString('base64');
  if (failure === 'pending') observation.mockResolvedValue({ ...chosen, pending: chosen.current });
  if (failure === 'prepared') steps.prepare.mockResolvedValue({ ...chosen.current.order.generation, schema: 2 });
  if (failure === 'selection') select.mockRejectedValue(new Error('GENERATION_SELECTION_UNCERTAIN'));
  if (failure === 'start journal') chmodSync(historyPath, 0o755);
  await expect(activateDarwinFirstInstall(registration)).rejects.toThrow();
  if (failure !== 'selection') expect(select).not.toHaveBeenCalled();
  expect(steps.register).not.toHaveBeenCalled();
  expect(steps.start).not.toHaveBeenCalled();
});
