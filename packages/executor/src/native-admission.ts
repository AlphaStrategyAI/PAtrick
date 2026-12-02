import { createPublicKey, verify } from 'node:crypto';
import type { ExecutionGrant } from '../../domain/src/delegation.js';
import type { ExecutorRuntime } from './admission.js';
import { canonicalJson } from './hash.js';
import type { BackendId } from './types.js';
import type { FrozenRun, RunReceipt } from './wrapper.js';

/** The controller binds desktopUid from the independently enrolled host identity. */
export type NativeExecutorSelection = Readonly<{
  os: 'darwin';
  arch: 'arm64' | 'x64';
  hostId: string;
  installationId: string;
  identitySha256: string;
  generationId: string;
  selectionSha256: string;
  packageSha256: string;
  serviceUid: number;
  desktopUid: number;
}>;

export type NativeExecutorAdmissionRequest = Readonly<{
  backend: BackendId;
  operation: string;
  mode: 'start' | 'resume';
  dataDomain: string;
  authRouteSha256: string;
  fileScopeSha256: string;
  destinationScopeSha256: string;
}>;

export type NativeWorkDispatch = Readonly<{
  request: NativeExecutorAdmissionRequest;
  snapshot: FrozenRun;
  grant: ExecutionGrant;
  signal: AbortSignal;
}>;

export type NativeWorkRunner = (input: NativeWorkDispatch, runtime: ExecutorRuntime) => Promise<RunReceipt | undefined>;

/** The installed controller measures the effective invocation, IDs and administrator membership of the dedicated account. */
export type NativeExecutorReadback = Readonly<{
  selection: NativeExecutorSelection;
  invocation: NativeExecutorAdmissionRequest;
  uid: number;
  gid: number;
  administrator: boolean;
  version: string;
  binarySha256: string;
  profileSha256: string;
  configSha256: string;
  policySha256: string;
}>;

/** The controller issues this capability after verifying the preserved observation for the invocation. */
export type NativeExecutorCapability = Readonly<{
  format: 'patrick-native-executor-capability-v1';
  runtime: NativeExecutorReadback;
  evidenceSha256: string;
  observedAt: string;
  expiresAt: string;
}>;

export type SignedNativeExecutorCapability = Readonly<{
  capability: NativeExecutorCapability;
  signature: string;
}>;

/** The enrolled controller supplies the public key and reads its live, fenced selection. */
export type NativeExecutorAuthority = Readonly<{
  publicKey: string;
  readCurrentSelection: () => NativeExecutorSelection | null | undefined;
}>;

/** The trusted caller supplies the approved request, fresh host readback and clock. The receipt is untrusted JSON data. */
export type NativeExecutorAdmissionInput = Readonly<{
  request: NativeExecutorAdmissionRequest;
  receipt?: unknown;
  current?: NativeExecutorReadback | null;
  authority?: NativeExecutorAuthority | null;
  now: () => Date;
}>;

type BlockReason = 'authority_unavailable' | 'receipt_missing' | 'receipt_invalid' | 'signature_invalid'
  | 'current_unavailable' | 'request_invalid' | 'request_mismatch' | 'runtime_mismatch' | 'account_not_admitted'
  | 'selection_unavailable' | 'selection_changed' | 'clock_unavailable' | 'not_yet_valid' | 'expired';

export type NativeExecutorAdmission =
  | Readonly<{ status: 'verified'; evidenceSha256: string; observedAt: string; expiresAt: string }>
  | Readonly<{ status: 'blocked'; reason: BlockReason }>;

export function nativeExecutorCapabilityBytes(capability: NativeExecutorCapability): Buffer {
  if (!isCapability(capability)) throw new Error('NATIVE_EXECUTOR_CAPABILITY_INVALID');
  return Buffer.from(canonicalJson(capability));
}

/**
 * Verifies capability evidence for one invocation. Use the decision within the same controller fence.
 * The host and launcher enforce the OS file, outbound and process-tree boundaries.
 */
export function verifyNativeExecutorAdmission(input: NativeExecutorAdmissionInput): NativeExecutorAdmission {
  const { authority, receipt, request, current, now } = input;
  if (!authority || typeof authority.readCurrentSelection !== 'function') return blocked('authority_unavailable');
  const key = registeredKey(authority.publicKey);
  if (!key) return blocked('authority_unavailable');
  if (receipt === undefined || receipt === null) return blocked('receipt_missing');
  if (!isSignedCapability(receipt)) return blocked('receipt_invalid');
  const { capability, signature } = receipt;
  if (signature.length !== 88) return blocked('signature_invalid');
  const signatureBytes = Buffer.from(signature, 'base64');
  if (signatureBytes.length !== 64 || signatureBytes.toString('base64') !== signature) return blocked('signature_invalid');
  try {
    if (!verify(null, nativeExecutorCapabilityBytes(capability), key, signatureBytes)) return blocked('signature_invalid');
  } catch {
    return blocked('signature_invalid');
  }
  const { observedAt, expiresAt, evidenceSha256 } = capability;

  if (!isReadback(current)) return blocked('current_unavailable');
  if (!isRequest(request)) return blocked('request_invalid');
  const { selection, invocation, uid, gid, administrator } = current;
  const selected = canonicalJson(selection);
  if (selected !== canonicalJson(capability.runtime.selection)) return blocked('selection_changed');
  if (uid === 0 || gid === 0 || administrator || uid === selection.serviceUid || uid === selection.desktopUid) {
    return blocked('account_not_admitted');
  }
  const approved = canonicalJson(request);
  if (approved !== canonicalJson(capability.runtime.invocation) || approved !== canonicalJson(invocation)) {
    return blocked('request_mismatch');
  }
  if (canonicalJson(current) !== canonicalJson(capability.runtime)) return blocked('runtime_mismatch');

  try {
    const live = authority.readCurrentSelection();
    if (!isSelection(live)) return blocked('selection_unavailable');
    if (selected !== canonicalJson(live)) return blocked('selection_changed');
  } catch {
    return blocked('selection_unavailable');
  }

  let time: number;
  try {
    time = now().getTime();
  } catch {
    return blocked('clock_unavailable');
  }
  if (!Number.isFinite(time)) return blocked('clock_unavailable');
  if (time < Date.parse(observedAt)) return blocked('not_yet_valid');
  if (time >= Date.parse(expiresAt)) return blocked('expired');
  return { status: 'verified', evidenceSha256, observedAt, expiresAt };
}

function blocked(reason: BlockReason): NativeExecutorAdmission {
  return { status: 'blocked', reason };
}

function registeredKey(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('-----BEGIN PUBLIC KEY-----')) return undefined;
  try {
    const key = createPublicKey(value);
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    return undefined;
  }
}

function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === names.length && names.every((name) => {
      const property = Object.getOwnPropertyDescriptor(value, name);
      return property?.enumerable === true && 'value' in property;
    });
}

const digest = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value);
const label = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && value.trim() === value && !/\p{Cc}/u.test(value);
const accountId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isSelection(value: unknown): value is NativeExecutorSelection {
  return fields(value, [
    'os', 'arch', 'hostId', 'installationId', 'identitySha256', 'generationId', 'selectionSha256', 'packageSha256', 'serviceUid',
    'desktopUid',
  ]) && value.os === 'darwin' && (value.arch === 'arm64' || value.arch === 'x64')
    && identifier(value.hostId) && identifier(value.installationId) && identifier(value.generationId)
    && digest(value.identitySha256) && digest(value.selectionSha256) && digest(value.packageSha256)
    && accountId(value.serviceUid) && value.serviceUid > 0
    && accountId(value.desktopUid) && value.desktopUid > 0 && value.desktopUid !== value.serviceUid;
}

function isRequest(value: unknown): value is NativeExecutorAdmissionRequest {
  return fields(value, ['backend', 'operation', 'mode', 'dataDomain', 'authRouteSha256', 'fileScopeSha256', 'destinationScopeSha256'])
    && (value.backend === 'codex' || value.backend === 'grok' || value.backend === 'dsh')
    && (value.mode === 'start' || value.mode === 'resume') && label(value.operation) && label(value.dataDomain)
    && digest(value.authRouteSha256) && digest(value.fileScopeSha256) && digest(value.destinationScopeSha256);
}

function isReadback(value: unknown): value is NativeExecutorReadback {
  return fields(value, [
    'selection', 'invocation', 'uid', 'gid', 'administrator', 'version', 'binarySha256', 'profileSha256', 'configSha256', 'policySha256',
  ]) && isSelection(value.selection) && isRequest(value.invocation) && accountId(value.uid) && accountId(value.gid)
    && typeof value.administrator === 'boolean' && label(value.version) && digest(value.binarySha256)
    && digest(value.profileSha256) && digest(value.configSha256) && digest(value.policySha256);
}

function isCapability(value: unknown): value is NativeExecutorCapability {
  return fields(value, ['format', 'runtime', 'evidenceSha256', 'observedAt', 'expiresAt'])
    && value.format === 'patrick-native-executor-capability-v1'
    && isReadback(value.runtime) && digest(value.evidenceSha256) && isTimestamp(value.observedAt)
    && isTimestamp(value.expiresAt) && value.observedAt < value.expiresAt;
}

function isSignedCapability(value: unknown): value is SignedNativeExecutorCapability {
  return fields(value, ['capability', 'signature']) && typeof value.signature === 'string' && isCapability(value.capability);
}
