import { createHash } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveVaultKit } from './kit-path.ts';
import { apfsNodeIdentity } from './root-identity.ts';

export const INDEX_PATH = '系统视图/索引.md';
export const SEED_PROOF_PATH = '系统视图/.patrick-index-seed.json';

type IndexIdentity = { dev: number; ino: number; sha256: string; mtimeMs: number; apfsIdentity?: string };
export type IndexBinding = { dev?: number; ino?: number; sha256: string; mtimeMs: number; apfsIdentity?: string };
type IndexSample = IndexIdentity & { ctimeMs: number; size: number; text: string };
type SeedVault = { vault_id: string; root_identity: string; config_revision: number; scope_hash: string };
let kitIndexHash: string | undefined;

export function indexSeedProof(vault: SeedVault, index: IndexIdentity): string {
  const physical = index.apfsIdentity ? { apfsIdentity: index.apfsIdentity } : { dev: index.dev, ino: index.ino };
  return JSON.stringify({
    format: index.apfsIdentity ? 2 : 1, vaultId: vault.vault_id, rootIdentity: vault.root_identity, configRevision: vault.config_revision,
    scopeHash: vault.scope_hash, ...physical, sha256: index.sha256, mtimeMs: index.mtimeMs,
  }) + '\n';
}

export async function readIndexFile(path: string, vaultRootIdentity?: string): Promise<IndexSample | null> {
  let observed;
  try {
    observed = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        const dir = await lstat(dirname(path));
        if (!dir.isDirectory() || (await realpath(dirname(path))).normalize('NFC') !== dirname(path).normalize('NFC')) {
          throw new Error('PROJECTION_INDEX_UNSAFE', { cause: error });
        }
      } catch (parentError) {
        if ((parentError as NodeJS.ErrnoException).code !== 'ENOENT') throw parentError;
      }
      return null;
    }
    throw error;
  }
  if (!observed.isFile() || observed.size > 64 * 1024 ||
      (await realpath(path)).normalize('NFC') !== path.normalize('NFC')) throw new Error('PROJECTION_INDEX_UNSAFE');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const found = await file.stat();
    if (!found.isFile() || found.dev !== observed.dev || found.ino !== observed.ino) throw new Error('PROJECTION_INDEX_UNSAFE');
    let apfsIdentity: string | undefined;
    if (vaultRootIdentity?.startsWith('apfs:')) {
      const node = await file.stat({ bigint: true });
      apfsIdentity = apfsNodeIdentity(file.fd, node);
      if (!apfsIdentity?.startsWith(vaultRootIdentity.split(':').slice(0, 2).join(':') + ':') ||
          Number(node.dev) !== found.dev || Number(node.ino) !== found.ino) throw new Error('PROJECTION_INDEX_UNSAFE');
    }
    const buffer = Buffer.alloc(64 * 1024 + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await file.read(buffer, length, buffer.byteLength - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await file.stat();
    if (length > 64 * 1024 || found.size !== length || found.size !== after.size || found.mtimeMs !== after.mtimeMs ||
        found.ctimeMs !== after.ctimeMs) {
      throw new Error('PROJECTION_INDEX_UNSAFE');
    }
    const bytes = buffer.subarray(0, length);
    return { dev: found.dev, ino: found.ino, mtimeMs: found.mtimeMs, ctimeMs: found.ctimeMs, size: length,
      sha256: createHash('sha256').update(bytes).digest('hex'), text: bytes.toString('utf8'),
      ...(apfsIdentity && { apfsIdentity }) };
  } finally {
    await file.close();
  }
}

/** Compare a bounded read to the file still named on disk before a synchronous commit. */
export function indexSampleIsCurrent(path: string, sample: IndexSample | null): boolean {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!sample) return current === undefined;
  return !!current?.isFile() && current.dev === sample.dev && current.ino === sample.ino && current.size === sample.size &&
    current.mtimeMs === sample.mtimeMs && current.ctimeMs === sample.ctimeMs &&
    realpathSync.native(path).normalize('NFC') === path.normalize('NFC');
}

export async function indexSeedMatches(root: string, vault: SeedVault, index: IndexIdentity): Promise<boolean> {
  const proof = await readIndexFile(join(root, SEED_PROOF_PATH), vault.root_identity);
  return proof?.text === indexSeedProof(vault, index);
}

/** A prior kit seed is portable only with its own attested inode, content and physical Vault. */
export async function readOwnedIndexSeed(root: string, vault: SeedVault, index: IndexIdentity): Promise<{ sample: IndexSample; revision: number } | null> {
  const proof = await readIndexFile(join(root, SEED_PROOF_PATH), vault.root_identity);
  if (!proof) return null;
  let revision: unknown;
  try { revision = (JSON.parse(proof.text) as { configRevision?: unknown } | null)?.configRevision; }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision > vault.config_revision) return null;
  kitIndexHash ??= createHash('sha256').update(readFileSync(join(resolveVaultKit(import.meta.url, '../../../assets/vault-kit/'), INDEX_PATH))).digest('hex');
  return index.sha256 === kitIndexHash && proof.text === indexSeedProof({ ...vault, config_revision: revision }, index)
    ? { sample: proof, revision } : null;
}
