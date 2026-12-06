import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../packages/executor/src/hash.js';
import {
  nativeExecutorCapabilityBytes, verifyNativeExecutorAdmission,
  type NativeExecutorAdmissionInput, type NativeExecutorAdmissionRequest,
  type NativeExecutorCapability, type NativeExecutorReadback,
} from '../../packages/executor/src/native-admission.js';

const registeredKey = generateKeyPairSync('ed25519');
const otherKey = generateKeyPairSync('ed25519');
const publicKey = registeredKey.publicKey.export({ type: 'spki', format: 'pem' });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const observedAt = '2026-11-20T12:00:00.000Z';
const expiresAt = '2026-11-20T13:00:00.000Z';
const evidenceSha256 = sha256('verified host observations');

const request: NativeExecutorAdmissionRequest = {
  backend: 'codex',
  operation: 'publish_pr',
  mode: 'start',
  dataDomain: 'personal',
  authRouteSha256: sha256('selected subscription route'),
  fileScopeSha256: sha256('snapshot and output scope'),
  destinationScopeSha256: sha256('model and MCP destinations'),
};
const current: NativeExecutorReadback = {
  selection: {
    os: 'darwin',
    arch: 'arm64',
    hostId: 'registered-mac',
    installationId: 'installation-1',
    identitySha256: sha256('registered identity and config revision'),
    generationId: 'generation-1',
    selectionSha256: sha256('controller selection'),
    packageSha256: sha256('reviewed installation package'),
    serviceUid: 410,
    desktopUid: 501,
  },
  invocation: request,
  uid: 411,
  gid: 412,
  administrator: false,
  version: 'codex-cli 1.2.3',
  binarySha256: sha256('backend binary'),
  profileSha256: sha256('dedicated HOME and profile'),
  configSha256: sha256('protected configuration'),
  policySha256: sha256('enforced host policy'),
};
const capability: NativeExecutorCapability = {
  format: 'patrick-native-executor-capability-v1',
  runtime: current,
  evidenceSha256,
  observedAt,
  expiresAt,
};

function signed(value = capability, signer = registeredKey.privateKey) {
  return { capability: value, signature: sign(null, nativeExecutorCapabilityBytes(value), signer).toString('base64') };
}

function signedMalformed(value: NativeExecutorCapability) {
  return { capability: value, signature: sign(null, Buffer.from(canonicalJson(value)), registeredKey.privateKey).toString('base64') };
}

function input(overrides: Partial<NativeExecutorAdmissionInput> = {}): NativeExecutorAdmissionInput {
  return {
    request,
    receipt: signed(),
    current,
    authority: { publicKey, readCurrentSelection: () => current.selection },
    now: () => new Date(observedAt),
    ...overrides,
  };
}

describe('native executor admission', () => {
  it.each(['codex', 'grok', 'dsh'] as const)('verifies an exact, signed admission binding for %s', (backend) => {
    const invocation = { ...request, backend };
    const runtime = { ...current, invocation };
    const receipt = signed({ ...capability, runtime });
    expect(verifyNativeExecutorAdmission(input({ request: invocation, receipt, current: runtime }))).toEqual({
      status: 'verified', evidenceSha256, observedAt, expiresAt,
    });
  });

  it('verifies resume with its own observation', () => {
    const invocation = { ...request, mode: 'resume' } as const;
    const runtime = { ...current, invocation };
    expect(verifyNativeExecutorAdmission(input({
      request: invocation, receipt: signed({ ...capability, runtime }), current: runtime,
    }))).toMatchObject({ status: 'verified' });
  });

  it('requires both a registered authority and independent host readback', () => {
    expect(verifyNativeExecutorAdmission(input({ authority: undefined }))).toEqual({
      status: 'blocked', reason: 'authority_unavailable',
    });
    expect(verifyNativeExecutorAdmission(input({ current: undefined }))).toEqual({
      status: 'blocked', reason: 'current_unavailable',
    });
  });

  it('requires a usable Ed25519 pin', () => {
    const { publicKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const authority = { publicKey: ecKey.export({ type: 'spki', format: 'pem' }), readCurrentSelection: () => current.selection };
    expect(verifyNativeExecutorAdmission(input({ authority }))).toEqual({
      status: 'blocked', reason: 'authority_unavailable',
    });
  });

  it('blocks absent receipts and non-runtime evidence', () => {
    expect(verifyNativeExecutorAdmission(input({ receipt: null }))).toEqual({
      status: 'blocked', reason: 'receipt_missing',
    });
    for (const receipt of [
      { backend: 'codex', version: '1.2.3', liveTerminal: true },
      { environment: 'docker', status: 'verified', exitCode: 0 },
      { environment: 'vm-guest', status: 'verified', exitCode: 0 },
      { backends: ['blocked', 'blocked', 'blocked'], exitCode: 0 },
      { format: 'patrick-native-executor-acceptance-v1', evidenceSha256 },
    ]) {
      expect(verifyNativeExecutorAdmission(input({ receipt }))).toEqual({
        status: 'blocked', reason: 'receipt_invalid',
      });
    }
  });

  it('rejects a signature from a different key even if the receipt supplies that key', () => {
    const receipt = signed(capability, otherKey.privateKey);
    expect(verifyNativeExecutorAdmission(input({ receipt }))).toEqual({
      status: 'blocked', reason: 'signature_invalid',
    });
    expect(verifyNativeExecutorAdmission(input({
      receipt: { ...receipt, publicKey: otherKey.publicKey.export({ type: 'spki', format: 'pem' }) },
    }))).toEqual({ status: 'blocked', reason: 'receipt_invalid' });
  });

  it('rejects tampering with signed details and noncanonical signature encodings', () => {
    const receipt = signed();
    expect(verifyNativeExecutorAdmission(input({
      receipt: { ...receipt, capability: { ...capability, evidenceSha256: sha256('substituted evidence') } },
    }))).toEqual({ status: 'blocked', reason: 'signature_invalid' });
    expect(verifyNativeExecutorAdmission(input({
      receipt: { ...receipt, signature: `${receipt.signature}\n` },
    }))).toEqual({ status: 'blocked', reason: 'signature_invalid' });
  });

  it.each([
    ['hostId', 'different-mac'],
    ['arch', 'x64'],
    ['installationId', 'installation-2'],
    ['identitySha256', sha256('changed identity')],
    ['generationId', 'generation-2'],
    ['selectionSha256', sha256('changed selection')],
    ['packageSha256', sha256('changed package')],
  ] as const)('blocks a receipt for a different %s', (field, value) => {
    const selection = { ...current.selection, [field]: value };
    expect(verifyNativeExecutorAdmission(input({
      current: { ...current, selection },
      authority: { publicKey, readCurrentSelection: () => selection },
    }))).toEqual({ status: 'blocked', reason: 'selection_changed' });
  });

  it('blocks a selection switch after the host readback', () => {
    const authority = {
      publicKey,
      readCurrentSelection: () => ({ ...current.selection, selectionSha256: sha256('controller advanced') }),
    };
    expect(verifyNativeExecutorAdmission(input({ authority }))).toEqual({
      status: 'blocked', reason: 'selection_changed',
    });
  });

  it('binds the enrolled desktop identity to the live selection', () => {
    expect(verifyNativeExecutorAdmission(input({
      authority: { publicKey, readCurrentSelection: () => ({ ...current.selection, desktopUid: 502 }) },
    }))).toEqual({ status: 'blocked', reason: 'selection_changed' });
  });

  it('requires a distinct, independently enrolled desktop UID', () => {
    const missing = { ...current.selection };
    Reflect.deleteProperty(missing, 'desktopUid');
    for (const selection of [missing, { ...current.selection, desktopUid: current.selection.serviceUid }]) {
      expect(verifyNativeExecutorAdmission(input({
        authority: { publicKey, readCurrentSelection: () => selection },
      }))).toEqual({ status: 'blocked', reason: 'selection_unavailable' });
    }
  });

  it('blocks if the live controller selection cannot be established', () => {
    const authority = {
      publicKey,
      readCurrentSelection: () => { throw new Error('controller disconnected'); },
    };
    expect(verifyNativeExecutorAdmission(input({ authority }))).toEqual({
      status: 'blocked', reason: 'selection_unavailable',
    });
    expect(verifyNativeExecutorAdmission(input({
      authority: { publicKey, readCurrentSelection: () => undefined },
    }))).toEqual({ status: 'blocked', reason: 'selection_unavailable' });
  });

  it.each([
    { uid: 0 }, { gid: 0 }, { administrator: true }, { uid: current.selection.serviceUid },
  ])('blocks an ineligible executor account even when signed and observed: %j', (account) => {
    const runtime = { ...current, ...account };
    expect(verifyNativeExecutorAdmission(input({
      current: runtime, receipt: signed({ ...capability, runtime }),
    }))).toEqual({ status: 'blocked', reason: 'account_not_admitted' });
  });

  it('blocks execution as the enrolled desktop UID even when signed and observed', () => {
    const selection = { ...current.selection, desktopUid: current.uid };
    const runtime = { ...current, selection };
    expect(verifyNativeExecutorAdmission(input({
      current: runtime, receipt: signed({ ...capability, runtime }),
      authority: { publicKey, readCurrentSelection: () => selection },
    }))).toEqual({ status: 'blocked', reason: 'account_not_admitted' });
  });

  it.each([
    ['uid', 413],
    ['gid', 414],
    ['version', 'codex-cli 1.2.4'],
    ['binarySha256', sha256('replaced binary')],
    ['profileSha256', sha256('changed HOME/profile')],
    ['configSha256', sha256('changed protected configuration')],
    ['policySha256', sha256('changed host policy')],
  ] as const)('blocks a change in measured %s', (field, value) => {
    expect(verifyNativeExecutorAdmission(input({
      current: { ...current, [field]: value },
    }))).toEqual({ status: 'blocked', reason: 'runtime_mismatch' });
  });

  it('blocks missing measurement digests and invalid evidence digests', () => {
    const withoutConfig = { ...current };
    Reflect.deleteProperty(withoutConfig, 'configSha256');
    expect(verifyNativeExecutorAdmission(input({ current: withoutConfig }))).toEqual({
      status: 'blocked', reason: 'current_unavailable',
    });
    expect(verifyNativeExecutorAdmission(input({
      receipt: signedMalformed({ ...capability, evidenceSha256: 'bad-digest' }),
    }))).toEqual({ status: 'blocked', reason: 'receipt_invalid' });
  });

  it.each([
    ['operation', { invocation: { ...request, operation: 'publish\u0000pr' } }],
    ['dataDomain', { invocation: { ...request, dataDomain: 'personal\u0085notes' } }],
    ['version', { version: 'codex-cli\u007f1.2.3' }],
  ] as const)('rejects control characters in %s', (_field, patch) => {
    const runtime = { ...current, ...patch };
    const malformed = { ...capability, runtime };
    expect(verifyNativeExecutorAdmission(input({
      request: runtime.invocation, current: runtime, receipt: signedMalformed(malformed),
    }))).toEqual({ status: 'blocked', reason: 'receipt_invalid' });
    expect(() => nativeExecutorCapabilityBytes(malformed)).toThrow('NATIVE_EXECUTOR_CAPABILITY_INVALID');
  });

  it('produces stable signing bytes for valid Unicode labels and rejects unknown fields', () => {
    const invocation = { ...request, dataDomain: '个人 "资料"' };
    const runtime = { ...current, invocation };
    const value = { ...capability, runtime };
    const reordered = { expiresAt, observedAt, evidenceSha256, runtime, format: capability.format };
    expect(nativeExecutorCapabilityBytes(value)).toEqual(nativeExecutorCapabilityBytes(reordered));
    const unexpected = { ...value, ['__proto__']: { ignored: true } };
    expect(() => nativeExecutorCapabilityBytes(unexpected)).toThrow('NATIVE_EXECUTOR_CAPABILITY_INVALID');
  });

  it.each([
    ['backend', 'grok'],
    ['operation', 'consultation'],
    ['mode', 'resume'],
    ['dataDomain', 'company'],
    ['authRouteSha256', sha256('different authentication route')],
    ['fileScopeSha256', sha256('different file scope')],
    ['destinationScopeSha256', sha256('different outbound scope')],
  ] as const)('blocks a change in the requested %s', (field, value) => {
    expect(verifyNativeExecutorAdmission(input({
      request: { ...request, [field]: value },
    }))).toEqual({ status: 'blocked', reason: 'request_mismatch' });
  });

  it('blocks effective outbound scope that differs from the approved invocation', () => {
    const invocation = { ...request, destinationScopeSha256: sha256('wider effective outbound scope') };
    expect(verifyNativeExecutorAdmission(input({
      current: { ...current, invocation },
    }))).toEqual({ status: 'blocked', reason: 'request_mismatch' });
  });

  it('blocks future observations and expires at the exact upper bound', () => {
    expect(verifyNativeExecutorAdmission(input({ now: () => new Date(Date.parse(observedAt) - 1) }))).toEqual({
      status: 'blocked', reason: 'not_yet_valid',
    });
    expect(verifyNativeExecutorAdmission(input({ now: () => new Date(expiresAt) }))).toEqual({
      status: 'blocked', reason: 'expired',
    });
  });

  it('checks expiry after reading the live controller selection', () => {
    let time = new Date(observedAt);
    const authority = {
      publicKey,
      readCurrentSelection: () => {
        time = new Date(expiresAt);
        return current.selection;
      },
    };
    expect(verifyNativeExecutorAdmission(input({ authority, now: () => time }))).toEqual({
      status: 'blocked', reason: 'expired',
    });
  });

  it('blocks invalid observation windows and an invalid verification clock', () => {
    expect(verifyNativeExecutorAdmission(input({ receipt: signedMalformed({ ...capability, expiresAt: observedAt }) }))).toEqual({
      status: 'blocked', reason: 'receipt_invalid',
    });
    expect(verifyNativeExecutorAdmission(input({
      receipt: signedMalformed({ ...capability, observedAt: '2026-11-31T12:00:00.000Z' }),
    }))).toEqual({ status: 'blocked', reason: 'receipt_invalid' });
    expect(verifyNativeExecutorAdmission(input({ now: () => new Date(NaN) }))).toEqual({
      status: 'blocked', reason: 'clock_unavailable',
    });
  });
});
