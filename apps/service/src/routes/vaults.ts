import { randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { access, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Context, Hono } from 'hono';
import { initVaultRequestSchema } from '@patrick/contracts';
import type { SqliteDatabase } from '@patrick/storage';
import { requireVault, sourceRootTaken, vaultRootTaken } from '@patrick/integrations/vault/connection';
import type { createVaultApi } from '@patrick/integrations/vault/drafts';
import { INDEX_PATH, indexSeedProof, readIndexFile, SEED_PROOF_PATH } from '../../../../packages/integrations/vault/index-proof.js';
import { resolveVaultKit } from '../../../../packages/integrations/vault/kit-path.js';
import { pinVaultRoot } from '../../../../packages/integrations/vault/root-identity.js';
import { assertDomainPermission, snapshot } from '../auth.js';
import { ApiError } from '../errors.js';
import { assertBusinessWrite } from '../recovery-runtime.js';
import { assertWriteOrigin, handle, readJson, requirePermission, routeId } from './http.js';
import { learningDomain } from './learning-scope.js';

type VaultApi = ReturnType<typeof createVaultApi>;
type Ready = () => { db: SqliteDatabase; api: VaultApi; now: () => Date };
type KitManifest = { files: Array<{ path: string; source: string; sha256: string }> };

const VAULT_KIT_DIRS = ['知识笔记', '判断案例', '标准修订', '附件', '模板', '系统视图'] as const;

export function mountVaultRoutes(app: Hono, ready: Ready): void {
  app.get('/api/v1/vaults', (c) => handle(c, () => listVaults(c, ready)));
  app.get('/api/v1/vaults/:id/connection', (c) => handle(c, () => readConnection(c, ready)));
  app.post('/api/v1/vaults/init', (c) => handle(c, () => initVault(c, ready)));
}

async function listVaults(c: Context, ready: Ready): Promise<Response> {
  const principal = await requirePermission(c.req.raw, 'vault.read');
  const { db, now } = ready();
  const items = db.prepare(`SELECT vault_id, status, data_domain FROM vaults
    WHERE account_id = ? ORDER BY vault_id`).all(principal.account_id) as { vault_id: string; status: string; data_domain: string }[];
  return c.json(snapshot(principal, { items: items.filter((item) => principal.domains.includes(item.data_domain)) }, now(), db));
}

async function readConnection(c: Context, ready: Ready): Promise<Response> {
  const principal = await requirePermission(c.req.raw, 'vault.read');
  const { db, api, now } = ready();
  const vaultId = routeId(c.req.param('id'));
  const vault = db.prepare('SELECT account_id, data_domain FROM vaults WHERE vault_id = ?').get(vaultId) as {
    account_id: string;
    data_domain: string;
  } | undefined;
  if (!vault || vault.account_id !== principal.account_id || !principal.domains.includes(vault.data_domain)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  const client = db.prepare('SELECT device_id FROM vault_clients WHERE vault_id = ? ORDER BY mapping_revision DESC LIMIT 1').get(vaultId) as {
    device_id: string;
  } | undefined;
  const connection = await api.inspectVault(client?.device_id ?? 'unmapped', vaultId);
  return c.json(snapshot(principal, connection, now(), db));
}

async function initVault(c: Context, ready: Ready): Promise<Response> {
  assertWriteOrigin(c.req.raw);
  const principal = await requirePermission(c.req.raw, 'owner');
  const parsed = initVaultRequestSchema.safeParse(await readJson(c.req.raw));
  if (!parsed.success) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
  const { db, api, now } = ready();
  const domain = learningDomain(db, principal, 'owner', parsed.data.domain);
  assertDomainPermission(db, principal, domain, 'owner', false);
  assertBusinessWrite(db, domain);

  const rawRoot = parsed.data.root_path.trim();
  if (!rawRoot || rawRoot.includes('\0') || !isAbsolute(rawRoot)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'root_path' });
  }
  let physicalRoot: string;
  try {
    const info = await stat(rawRoot);
    if (!info.isDirectory()) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'root_not_directory' });
    physicalRoot = await realpath(rawRoot);
    await access(physicalRoot, constants.R_OK | constants.W_OK);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'root_unavailable' });
  }

  if (sourceRootTaken(db, physicalRoot) || vaultRootTaken(db, physicalRoot)) {
    throw new ApiError(409, 'CONFLICT', { reason: 'vault_root_taken' });
  }
  const existing = db.prepare('SELECT vault_id FROM vaults WHERE account_id = ? AND data_domain = ?')
    .get(principal.account_id, domain) as { vault_id: string } | undefined;
  if (existing) {
    throw new ApiError(409, 'CONFLICT', { reason: 'vault_exists' });
  }

  const deviceId = parsed.data.device_id?.trim() || hostname();
  const vaultId = `vault_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await api.connectVault({
    accountId: principal.account_id,
    deviceId,
    vaultId,
    root: physicalRoot,
    domain,
  });

  const kitInitialized = Boolean(parsed.data.initialize_kit);
  if (kitInitialized) {
    const vault = requireVault(db, vaultId);
    await installLocalVaultKit(vault);
  }

  const connection = await api.inspectVault(deviceId, vaultId);
  return c.json(snapshot({ ...principal, domains: [domain] }, {
    ...connection,
    device_id: deviceId,
    kit_initialized: kitInitialized,
  }, now(), db));
}

async function installLocalVaultKit(vault: ReturnType<typeof requireVault>): Promise<void> {
  const pin = pinVaultRoot(vault.root_path, vault.physical_root, vault.root_identity);
  if (!pin) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  const assertRootCurrent = () => {
    if (!pin.isCurrent()) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  };

  for (const dir of VAULT_KIT_DIRS) {
    assertRootCurrent();
    await ensurePhysicalDir(vault.root_path, join(vault.root_path, dir), assertRootCurrent);
  }

  const kitRoot = resolveVaultKit(import.meta.url, '../../../../assets/vault-kit/');
  const manifest = JSON.parse(await readFile(join(kitRoot, 'manifest.json'), 'utf8')) as KitManifest;
  for (const item of manifest.files) {
    assertRootCurrent();
    const parts = item.path.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[:\\\p{Cc}\0]/u.test(part))) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'kit_path' });
    }
    const destination = join(vault.root_path, ...parts);
    await ensurePhysicalDir(vault.root_path, dirname(destination), assertRootCurrent);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing) continue;
    const sourceBytes = await readFile(join(kitRoot, ...item.source.split('/')));
    const created = await writeFileIfAbsent(destination, sourceBytes, assertRootCurrent);
    if (created && item.path === INDEX_PATH) {
      const identity = await readIndexFile(destination, vault.root_identity);
      if (identity) {
        const proofPath = join(vault.root_path, SEED_PROOF_PATH);
        if (!lstatSync(proofPath, { throwIfNoEntry: false })) {
          await writeFileIfAbsent(proofPath, Buffer.from(indexSeedProof(vault, identity), 'utf8'), assertRootCurrent);
        }
      }
    }
  }
}

async function ensurePhysicalDir(root: string, target: string, assertRootCurrent: () => void): Promise<void> {
  const rel = relative(root, target);
  if (!rel) return;
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  let current = root;
  for (const part of rel.split(sep)) {
    if (!part) continue;
    assertRootCurrent();
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) {
      try {
        await mkdir(current, { mode: 0o755 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const verified = lstatSync(current, { throwIfNoEntry: false });
    if (!verified?.isDirectory() || realpathSync(current).normalize('NFC') !== current.normalize('NFC')) {
      throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
    }
  }
}

async function writeFileIfAbsent(destination: string, bytes: Uint8Array, assertRootCurrent: () => void): Promise<boolean> {
  assertRootCurrent();
  try {
    const handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      return true;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
