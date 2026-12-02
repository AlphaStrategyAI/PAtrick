import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { bindNativeExecutor, type NativeExecutorRegistration } from '../../deploy/runtime/native-executor.js';
import {
  nativeExecutorCapabilityBytes, type NativeExecutorAdmissionRequest, type NativeExecutorCapability,
} from '../../packages/executor/src/native-admission.js';

const key = generateKeyPairSync('ed25519');
const publicKey = key.publicKey.export({ type: 'spki', format: 'pem' });
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const scope = { accountId: 'owner', dataDomain: 'personal' };
const operation: NativeExecutorAdmissionRequest = {
  backend: 'codex', operation: 'publish_pr', mode: 'start', dataDomain: scope.dataDomain,
  authRouteSha256: digest('route'), fileScopeSha256: digest('files'), destinationScopeSha256: digest('destinations'),
};
const selection = {
  os: 'darwin', arch: 'arm64', hostId: 'mac', installationId: 'install', generationId: 'generation',
  identitySha256: digest('identity'), selectionSha256: digest('selection'), packageSha256: digest('package'), serviceUid: 420,
} as const;
const capability: NativeExecutorCapability = {
  format: 'patrick-native-executor-capability-v1', evidenceSha256: digest('observations'),
  observedAt: '2026-12-02T12:00:00.000Z', expiresAt: '2026-12-02T13:00:00.000Z',
  runtime: {
    selection: { ...selection, desktopUid: 501 }, invocation: operation, uid: 421, gid: 421, administrator: false,
    version: 'codex-cli 1.2.3', binarySha256: digest('codex'), profileSha256: digest('profile'),
    configSha256: digest('config'), policySha256: digest('policy'),
  },
};

function fixture(assertCurrent = vi.fn(), now = () => new Date('2026-12-02T12:30:00.000Z')) {
  const receipt = { capability, signature: sign(null, nativeExecutorCapabilityBytes(capability), key.privateKey).toString('base64') };
  const read = vi.fn<NativeExecutorRegistration['read']>(async () => ({ current: capability.runtime, receipt }));
  const registration: NativeExecutorRegistration = { desktopUid: 501, requests: [operation], read };
  const bound = bindNativeExecutor({
    registration: () => registration, identity: { accountId: scope.accountId, domains: ['personal', 'business'] },
    selection, publicKey, assertCurrent, now,
  });
  return { bound, assertCurrent, read };
}

test('reads the registered operation only for its authenticated account and domain', async () => {
  const { bound, read } = fixture();
  for (const unrelated of [{ ...scope, accountId: 'other' }, { ...scope, dataDomain: 'business' }]) {
    expect((await bound.inspect(unrelated)).every(item => item.status === 'blocked')).toBe(true);
  }
  expect(read).not.toHaveBeenCalled();
  expect(await bound.inspect(scope)).toEqual(expect.arrayContaining([
    expect.objectContaining({ backend: 'codex', status: 'verified', version: 'codex-cli 1.2.3', operations: [
      { operation: 'publish_pr', mode: 'start', status: 'verified', reason: null },
    ] }),
    expect.objectContaining({ backend: 'grok', status: 'blocked' }),
  ]));
  expect(read).toHaveBeenCalledExactlyOnceWith(operation, expect.any(AbortSignal));
});

test('requires a separate operation, mode and scope binding at dispatch', async () => {
  const { bound, read } = fixture();
  for (const input of [
    { ...operation, mode: 'resume' as const }, { ...operation, operation: 'consult' },
    { ...operation, destinationScopeSha256: digest('new destination') },
  ]) {
    expect(await bound.check(input)).toMatchObject({ status: 'blocked' });
  }
  expect(read).not.toHaveBeenCalled();
  expect(await bound.check(operation)).toMatchObject({ status: 'verified' });
});

test('keeps an expired receipt or superseded generation blocked in both outputs', async () => {
  const expired = fixture(vi.fn(), () => new Date(capability.expiresAt)).bound;
  expect(await expired.check(operation)).toMatchObject({ status: 'blocked', reason: 'expired' });
  expect(await expired.inspect(scope)).toEqual(expect.arrayContaining([
    expect.objectContaining({ backend: 'codex', status: 'blocked', operations: [
      { operation: 'publish_pr', mode: 'start', status: 'blocked', reason: 'expired' },
    ] }),
  ]));
  const { bound } = fixture(vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('changed'); }));
  expect(await bound.check(operation)).toMatchObject({ status: 'blocked', reason: 'selection_unavailable' });
});
