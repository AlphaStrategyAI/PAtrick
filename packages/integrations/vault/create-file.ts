import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { VaultRecord } from './connection.js';

type VaultRoot = Pick<VaultRecord, 'physical_root'>;
const draftPublications = new Map<string, number>();

export function vaultDraftPublicationInFlight(vault: VaultRoot): boolean {
  return draftPublications.has(vault.physical_root);
}

/** Keep the root bound until placement and the corresponding receipt have settled. */
export async function withVaultDraftPublication<T>(vault: VaultRoot, publish: () => Promise<T>): Promise<T> {
  const root = vault.physical_root;
  draftPublications.set(root, (draftPublications.get(root) ?? 0) + 1);
  try {
    return await publish();
  } finally {
    const remaining = (draftPublications.get(root) ?? 1) - 1;
    if (remaining > 0) draftPublications.set(root, remaining);
    else draftPublications.delete(root);
  }
}

export async function publishCreateOnly(stagedPath: string, destination: string, beforePublish?: () => void): Promise<'created' | 'exists'> {
  beforePublish?.();
  const bytes = await readFile(stagedPath);
  beforePublish?.();
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const staging = join(parent, '.patrick-staging');
  await mkdir(staging, { recursive: true });
  await syncDirectory(parent);
  const temporary = join(staging, `${randomUUID()}.tmp`);
  const handle = await open(temporary, 'w', 0o644);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    beforePublish?.();
    await link(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    if (errorCode(error) === 'EEXIST') return 'exists';
    throw error;
  }
  await syncDirectory(parent);
  await rm(temporary, { force: true });
  await syncDirectory(staging);
  return 'created';
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) return String((error as { code: unknown }).code);
  return undefined;
}
