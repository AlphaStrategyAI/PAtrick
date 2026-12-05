import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCredentialStore, type CredentialStore } from './credentials.js';

export const GITHUB_ENV_CREDENTIAL_REF = 'env:GITHUB_TOKEN' as const;

const DURABLE_REFERENCE_PATTERN = /^conn_[A-Za-z0-9_-]{1,128}$/;
const STAGED_REFERENCE_PATTERN = /^cred_[A-Za-z0-9_-]+$/;
const ENV_ALLOWLIST: Readonly<Record<string, string>> = {
  [GITHUB_ENV_CREDENTIAL_REF]: 'GITHUB_TOKEN',
};

const STORE_MARKER = Symbol.for('patrick.host.connector-credential-store');

type SealedRecord = {
  version: 1;
  secret: string;
};

export type ConnectorCredentialStoreOptions = {
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  allowEnvFallback?: boolean;
};

export type ConnectorCredentialStore = CredentialStore & {
  readonly [STORE_MARKER]: true;
  readonly directory: string;
  /** Computes the deterministic opaque reference for a durable connector key. */
  referenceForKey(key: string): string;
  /** Persists a secret durably outside SQLite with 0600 file permissions (no expiry). */
  putPersistent(key: string, secret: Uint8Array): string;
  /** Re-seals a short-lived staged credential into durable 0600 storage under `key`. */
  sealStagedCredential(stagedStore: CredentialStore, ref: string, key: string): string;
  /** Reads a durable (`conn_*`), staged (`cred_*`), or env (`env:GITHUB_TOKEN`) credential. */
  read(reference: string): Uint8Array | null;
  /** Reads `reference` when present, otherwise falls back to `env[envVar]` when allowed. */
  resolveWithFallback(reference: string | null | undefined, envVar?: 'GITHUB_TOKEN'): Uint8Array | null;
  /** Removes a stored durable or staged credential file. Never mutates process env. */
  delete(reference: string): boolean;
  /** Removes the durable credential stored under `key`. */
  deleteByKey(key: string): boolean;
  /** Reports whether `reference` currently resolves to a non-empty secret. */
  has(reference: string): boolean;
};

export function isConnectorCredentialStore(value: unknown): value is ConnectorCredentialStore {
  return typeof value === 'object' && value !== null && STORE_MARKER in value
    && (value as Record<symbol, unknown>)[STORE_MARKER] === true;
}

export function isDurableCredentialReference(reference: string): boolean {
  return DURABLE_REFERENCE_PATTERN.test(reference);
}

/** Persistent connector credential store kept outside SQLite with strict 0600 permissions.
 *
 * Implements `CredentialStore` so it can serve both short-lived 10-minute staged tokens
 * (`cred_*`) during source preview/setup and durable sealed connector secrets (`conn_*`)
 * across service restarts, plus optional `process.env.GITHUB_TOKEN` fallback (`env:GITHUB_TOKEN`).
 */
export function createConnectorCredentialStore(
  directory: string,
  options: ConnectorCredentialStoreOptions = {},
): ConnectorCredentialStore {
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const allowEnvFallback = options.allowEnvFallback ?? true;

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {
    // Best-effort permission tightening on platforms/filesystems that permit chmod.
  }

  const staged = createCredentialStore(directory, now);

  function referenceForKey(key: string): string {
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0')) {
      throw new Error('CREDENTIAL_KEY_INVALID');
    }
    const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
    return `conn_${digest}`;
  }

  function readEnvSecret(envVar: string): Uint8Array | null {
    if (!allowEnvFallback) return null;
    const raw = env[envVar]?.trim();
    if (!raw) return null;
    return Uint8Array.from(Buffer.from(raw, 'utf8'));
  }

  function readDurableFile(reference: string): Uint8Array | null {
    if (!DURABLE_REFERENCE_PATTERN.test(reference)) return null;
    const filePath = join(directory, reference);
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    let parsed: SealedRecord;
    try {
      parsed = JSON.parse(raw) as SealedRecord;
    } catch {
      return null;
    }
    if (parsed.version !== 1 || typeof parsed.secret !== 'string' || !parsed.secret) return null;
    return Uint8Array.from(Buffer.from(parsed.secret, 'base64url'));
  }

  function writeDurableFile(reference: string, secret: Uint8Array): void {
    if (!DURABLE_REFERENCE_PATTERN.test(reference)) throw new Error('CREDENTIAL_REFERENCE_INVALID');
    if (secret.byteLength === 0) throw new Error('CREDENTIAL_EMPTY');
    const body: SealedRecord = {
      version: 1,
      secret: Buffer.from(secret).toString('base64url'),
    };
    const tmpPath = join(directory, `.${reference}.${randomBytes(8).toString('hex')}.tmp`);
    const targetPath = join(directory, reference);
    try {
      writeFileSync(tmpPath, JSON.stringify(body), { mode: 0o600, flag: 'wx' });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, targetPath);
      chmodSync(targetPath, 0o600);
    } catch (error) {
      try { unlinkSync(tmpPath); } catch { /* Ignore cleanup failure. */ }
      throw error;
    }
  }

  function putPersistent(key: string, secret: Uint8Array): string {
    const reference = referenceForKey(key);
    writeDurableFile(reference, secret);
    return reference;
  }

  function read(reference: string): Uint8Array | null {
    if (typeof reference !== 'string' || !reference) return null;
    const mappedEnv = ENV_ALLOWLIST[reference];
    if (mappedEnv) return readEnvSecret(mappedEnv);
    if (DURABLE_REFERENCE_PATTERN.test(reference)) return readDurableFile(reference);
    if (STAGED_REFERENCE_PATTERN.test(reference)) return staged.resolve(reference);
    return null;
  }

  function resolveWithFallback(
    reference: string | null | undefined,
    envVar: 'GITHUB_TOKEN' = 'GITHUB_TOKEN',
  ): Uint8Array | null {
    if (reference) {
      const resolved = read(reference);
      if (resolved) return resolved;
    }
    return readEnvSecret(envVar);
  }

  function sealStagedCredential(stagedStore: CredentialStore, ref: string, key: string): string {
    if (typeof ref !== 'string' || !ref.trim()) throw new Error('CREDENTIAL_NOT_FOUND');
    if (ref === GITHUB_ENV_CREDENTIAL_REF) {
      const envSecret = readEnvSecret('GITHUB_TOKEN');
      if (!envSecret) throw new Error('CREDENTIAL_NOT_FOUND');
      envSecret.fill(0);
      return GITHUB_ENV_CREDENTIAL_REF;
    }
    const secret = stagedStore.resolve(ref) ?? (DURABLE_REFERENCE_PATTERN.test(ref) ? readDurableFile(ref) : null);
    if (!secret || secret.byteLength === 0) throw new Error('CREDENTIAL_NOT_FOUND');
    try {
      return putPersistent(key, secret);
    } finally {
      secret.fill(0);
    }
  }

  function remove(reference: string): boolean {
    if (!DURABLE_REFERENCE_PATTERN.test(reference) && !STAGED_REFERENCE_PATTERN.test(reference)) {
      return false;
    }
    const filePath = join(directory, reference);
    try {
      const stat = lstatSync(filePath);
      if (!stat.isFile()) return false;
      unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  function deleteByKey(key: string): boolean {
    return remove(referenceForKey(key));
  }

  function has(reference: string): boolean {
    const resolved = read(reference);
    if (!resolved) return false;
    resolved.fill(0);
    return true;
  }

  return {
    [STORE_MARKER]: true,
    directory,
    put(secret, ttlMs) {
      return staged.put(secret, ttlMs);
    },
    resolve: read,
    read,
    resolveWithFallback,
    referenceForKey,
    putPersistent,
    sealStagedCredential,
    delete: remove,
    deleteByKey,
    has,
  };
}
