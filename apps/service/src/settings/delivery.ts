import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { canonicalPayload, type Json } from '@patrick/contracts';
import { isConnectorCredentialStore, type CredentialStore } from '@patrick/host';
import {
  createGitHubClient,
  type BranchWriteAuthority,
  type GitHubWritePolicy,
} from '@patrick/integrations/publisher/github';
import { withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import type { ApprovedPrTarget } from '../../../../packages/domain/src/effects.js';
import type { Principal } from '../auth.js';
import { ApiError } from '../errors.js';
import { assertSettingsControl } from './authority.js';
import { SettingsApplyBlocked, type SettingsDraft, type SettingsHandler } from './changes.js';

export type DeliveryTargetStatus = 'enabled' | 'disabled';

export type DeliveryTargetRecord = {
  target_id: string;
  account_id: string;
  data_domain: string;
  provider: 'github';
  repo_owner: string;
  repo_name: string;
  repo_id: string;
  base_ref: string;
  write_policy: GitHubWritePolicy;
  ruleset_id: number | null;
  app_id: number | null;
  credential_ref: string | null;
  config_revision: number;
  status: DeliveryTargetStatus;
  created_at: string;
  updated_at: string;
};

export type SaveDeliveryTargetInput = {
  accountId: string;
  domain: string;
  owner: string;
  repo: string;
  repoId: string;
  baseRef: string;
  writePolicy: GitHubWritePolicy;
  rulesetId?: number | null;
  appId?: number | null;
  credentialRef?: string | null;
  status?: DeliveryTargetStatus;
  expectedRevision?: number;
  now?: () => Date;
  beforeWrite?: () => string;
  /** Creates the durable reference only after the revision and write authorization are current. */
  promoteCredentialRef?: (reference: string) => string;
};

export type DeliverySettingsOptions = {
  db: SqliteDatabase;
  credentials: CredentialStore;
  now: () => Date;
  host?: string;
  /** Optional credential store holding staged GitHub PAT/App credential references (never SQLite). */
  deliveryCredentials?: CredentialStore;
  /** Optional fetch implementation used to resolve owner/repo -> numeric repoId. */
  fetch?: typeof globalThis.fetch;
  /** Optional token resolver for GitHub API validation (e.g., durable store or GITHUB_TOKEN fallback). */
  resolveToken?: (credentialRef: string | null) => string | undefined | Promise<string | undefined>;
  /** Whether personal-desk pat-single-branch policy is permitted (defaults to true). */
  allowPatSingleBranch?: boolean;
  /** Optional existing handlers map to register delivery operations into directly. */
  handlers?: Record<string, SettingsHandler>;
};

export type DeliverySettingsTarget = {
  target: string;
  device: string | null;
  label: string;
  status: DeliveryTargetStatus | 'not_configured';
  revision: number;
  input: Json;
};

type ParsedDeliveryInput = {
  owner: string;
  repo: string;
  repoId?: string;
  baseRef: string;
  writePolicy: GitHubWritePolicy;
  rulesetId: number | null;
  appId: number | null;
  credentialRef: string | null;
  status: DeliveryTargetStatus;
};

const OWNER_PATTERN = /^[A-Za-z0-9-]+$/u;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+$/u;
const REPO_ID_PATTERN = /^[1-9][0-9]*$/u;
const CREDENTIAL_REF_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/u;

const ALLOWED_INPUT_KEYS = new Set([
  'owner',
  'repo',
  'repo_id',
  'repoId',
  'base_ref',
  'baseRef',
  'write_policy',
  'writePolicy',
  'ruleset_id',
  'rulesetId',
  'app_id',
  'appId',
  'credential_ref',
  'credentialRef',
  'status',
]);

const hash = (value: Json) => createHash('sha256').update(canonicalPayload(value)).digest('hex');

function validBranch(ref: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,239}$/u.test(ref)
    && !ref.includes('..')
    && ref.split('/').every((segment) => segment && !segment.startsWith('.') && !segment.endsWith('.lock') && !segment.endsWith('.'));
}

export function parseGithubRepoSlug(slug: string): { owner: string; repo: string } {
  const trimmed = slug.trim();
  const parts = trimmed.split('/');
  if (parts.length !== 2) throw new Error('DELIVERY_REPO_INVALID');
  const [owner, repo] = parts as [string, string];
  if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo) || repo === '.' || repo === '..') {
    throw new Error('DELIVERY_REPO_INVALID');
  }
  return { owner, repo };
}

export function readDeliveryTarget(
  db: SqliteDatabase,
  accountId: string,
  domain: string,
  provider: 'github' = 'github',
): DeliveryTargetRecord | null {
  const row = db.prepare(`SELECT
      target_id, account_id, data_domain, provider, repo_owner, repo_name, repo_id,
      base_ref, write_policy, ruleset_id, app_id, credential_ref, config_revision,
      status, created_at, updated_at
    FROM delivery_targets
    WHERE account_id = ? AND data_domain = ? AND provider = ?`).get(accountId, domain, provider) as
    DeliveryTargetRecord | undefined;
  return row ?? null;
}

export function readActiveDeliveryTarget(
  db: SqliteDatabase,
  accountId: string,
  domain: string,
  provider: 'github' = 'github',
): DeliveryTargetRecord | null {
  const row = readDeliveryTarget(db, accountId, domain, provider);
  return row && row.status === 'enabled' ? row : null;
}

export function toApprovedPrTarget(record: Pick<DeliveryTargetRecord, 'repo_owner' | 'repo_name' | 'repo_id' | 'base_ref'>): ApprovedPrTarget {
  return {
    owner: record.repo_owner,
    repo: record.repo_name,
    repoId: record.repo_id,
    baseRef: record.base_ref,
  };
}

export function toBranchWriteAuthority(
  record: Pick<DeliveryTargetRecord, 'repo_id' | 'write_policy' | 'ruleset_id' | 'app_id'>,
): BranchWriteAuthority | undefined {
  if (record.write_policy !== 'ruleset') return undefined;
  if (record.ruleset_id === null || record.app_id === null) return undefined;
  return {
    repoId: record.repo_id,
    rulesetId: record.ruleset_id,
    appId: record.app_id,
  };
}

/** Ensures the starter `default-work` mandate type includes `github:<repoId>` so L1 owner
 * approvals (`WorkScopeApproval`) and PR builds can resolve the configured GitHub target. */
export function syncDefaultMandateTypeDeliveryResource(
  db: SqliteDatabase,
  accountId: string,
  domain: string,
  repoId: string,
): void {
  const row = db.prepare(`SELECT resources_json FROM mandate_types
    WHERE type_id = 'default-work' AND account_id = ? AND data_domain = ?`)
    .get(accountId, domain) as { resources_json: string } | undefined;
  if (!row) return;
  const resource = `github:${repoId}`;
  const current = JSON.parse(row.resources_json) as unknown;
  if (!Array.isArray(current) || current.includes(resource)) return;
  const next = [...current.filter((item): item is string => typeof item === 'string'), resource];
  db.prepare(`UPDATE mandate_types SET resources_json = ?
    WHERE type_id = 'default-work' AND account_id = ? AND data_domain = ?`)
    .run(JSON.stringify(next), accountId, domain);
}

export function saveDeliveryTarget(db: SqliteDatabase, input: SaveDeliveryTargetInput): DeliveryTargetRecord {
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  const repoId = input.repoId.trim();
  const baseRef = input.baseRef.trim();
  const status: DeliveryTargetStatus = input.status ?? 'enabled';
  const rulesetId = input.rulesetId ?? null;
  const appId = input.appId ?? null;
  const requestedCredentialRef = input.credentialRef ? input.credentialRef.trim() : null;

  if (!input.accountId.trim() || !input.domain.trim()) throw new Error('DELIVERY_SCOPE_INVALID');
  if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo) || repo === '.' || repo === '..') {
    throw new Error('DELIVERY_REPO_INVALID');
  }
  if (!REPO_ID_PATTERN.test(repoId)) throw new Error('DELIVERY_REPO_ID_INVALID');
  if (!validBranch(baseRef)) throw new Error('DELIVERY_BASE_REF_INVALID');
  if (input.writePolicy !== 'ruleset' && input.writePolicy !== 'pat-single-branch') {
    throw new Error('DELIVERY_WRITE_POLICY_INVALID');
  }
  if (status !== 'enabled' && status !== 'disabled') throw new Error('DELIVERY_STATUS_INVALID');
  if (rulesetId !== null && (!Number.isSafeInteger(rulesetId) || rulesetId < 1)) {
    throw new Error('DELIVERY_RULESET_INVALID');
  }
  if (appId !== null && (!Number.isSafeInteger(appId) || appId < 1)) {
    throw new Error('DELIVERY_APP_ID_INVALID');
  }
  if (status === 'enabled' && input.writePolicy === 'ruleset' && (rulesetId === null || appId === null)) {
    throw new Error('DELIVERY_RULESET_REQUIRED');
  }
  if (requestedCredentialRef !== null && !CREDENTIAL_REF_PATTERN.test(requestedCredentialRef)) {
    throw new Error('DELIVERY_CREDENTIAL_REF_INVALID');
  }

  return withImmediateTransaction(db, () => {
    const existing = readDeliveryTarget(db, input.accountId, input.domain, 'github');
    const currentRevision = existing?.config_revision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw new Error('DELIVERY_TARGET_REVISION_CONFLICT');
    }
    const stamp = input.beforeWrite ? input.beforeWrite() : (input.now ?? (() => new Date()))().toISOString();
    const credentialRef = requestedCredentialRef && input.promoteCredentialRef
      ? input.promoteCredentialRef(requestedCredentialRef) : requestedCredentialRef;
    if (!existing) {
      const targetId = `delivery_${hash([input.accountId, input.domain, 'github']).slice(0, 24)}`;
      db.prepare(`INSERT INTO delivery_targets (
          target_id, account_id, data_domain, provider, repo_owner, repo_name, repo_id,
          base_ref, write_policy, ruleset_id, app_id, credential_ref, config_revision,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, 'github', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(
        targetId,
        input.accountId,
        input.domain,
        owner,
        repo,
        repoId,
        baseRef,
        input.writePolicy,
        rulesetId,
        appId,
        credentialRef,
        status,
        stamp,
        stamp,
      );
      if (status === 'enabled') {
        syncDefaultMandateTypeDeliveryResource(db, input.accountId, input.domain, repoId);
      }
      return readDeliveryTarget(db, input.accountId, input.domain, 'github')!;
    }
    const nextRevision = existing.config_revision + 1;
    const updated = db.prepare(`UPDATE delivery_targets
      SET repo_owner = ?, repo_name = ?, repo_id = ?, base_ref = ?, write_policy = ?,
          ruleset_id = ?, app_id = ?, credential_ref = ?, config_revision = ?,
          status = ?, updated_at = ?
      WHERE target_id = ? AND config_revision = ?`).run(
      owner,
      repo,
      repoId,
      baseRef,
      input.writePolicy,
      rulesetId,
      appId,
      credentialRef,
      nextRevision,
      status,
      stamp,
      existing.target_id,
      existing.config_revision,
    );
    if (updated.changes !== 1) throw new Error('DELIVERY_TARGET_REVISION_CONFLICT');
    if (status === 'enabled') {
      syncDefaultMandateTypeDeliveryResource(db, input.accountId, input.domain, repoId);
    }
    return readDeliveryTarget(db, input.accountId, input.domain, 'github')!;
  });
}

export function registeredDeliveryTargets(
  db: SqliteDatabase,
  principal: Principal,
  domain: string,
): readonly DeliverySettingsTarget[] {
  const existing = readDeliveryTarget(db, principal.account_id, domain, 'github');
  if (!existing) {
    return [{
      target: 'github',
      device: null,
      label: 'GitHub PR delivery',
      status: 'not_configured',
      revision: 0,
      input: {
        repo: '',
        base_ref: 'main',
        write_policy: 'pat-single-branch',
        credential_ref: null,
      },
    }];
  }
  return [{
    target: existing.target_id,
    device: null,
    label: `${existing.repo_owner}/${existing.repo_name} (${existing.base_ref})`,
    status: existing.status,
    revision: existing.config_revision,
    input: {
      repo: `${existing.repo_owner}/${existing.repo_name}`,
      repo_id: existing.repo_id,
      base_ref: existing.base_ref,
      write_policy: existing.write_policy,
      ...(existing.ruleset_id !== null ? { ruleset_id: existing.ruleset_id } : {}),
      ...(existing.app_id !== null ? { app_id: existing.app_id } : {}),
      credential_ref: existing.credential_ref,
      status: existing.status,
    },
  }];
}

export function registerDeliverySettingsOperations(
  options: DeliverySettingsOptions,
): Record<string, SettingsHandler> {
  const { db, credentials, now, deliveryCredentials, fetch: fetchPort, resolveToken } = options;
  const connector = isConnectorCredentialStore(deliveryCredentials) ? deliveryCredentials : undefined;
  const allowPatSingleBranch = options.allowPatSingleBranch ?? true;
  const host = options.host ?? hostname();

  // Each staged PAT gets its own file so an existing target keeps its verified credential until commit.
  const stagedKey = (principal: Principal, draft: SettingsDraft, reference: string | null) =>
    reference?.startsWith('cred_') ? `github-delivery:${hash([principal.account_id, draft.domain, reference])}` : null;

  const authorize: SettingsHandler['authorize'] = (principal, draft, proof, receiptId) => assertSettingsControl(
    db,
    credentials,
    principal,
    now(),
    receiptId,
    {
      operation: draft.operation,
      target: draft.target,
      domain: draft.domain,
      draftHash: proof.draft_hash,
      validationId: proof.validation_id,
      objectRevision: proof.base_revision,
    },
  );

  async function resolveAuthHeader(credentialRef: string | null): Promise<(() => string | Promise<string>) | undefined> {
    if (credentialRef && deliveryCredentials) {
      const bytes = deliveryCredentials.resolve(credentialRef);
      if (!bytes) throw new Error('DELIVERY_CREDENTIAL_UNAVAILABLE');
      const token = Buffer.from(bytes).toString('utf8').trim();
      if (!token) throw new Error('DELIVERY_CREDENTIAL_UNAVAILABLE');
      return () => token;
    }
    if (resolveToken) {
      const token = await resolveToken(credentialRef);
      if (token && token.trim()) return () => token.trim();
      if (credentialRef) throw new Error('DELIVERY_CREDENTIAL_UNAVAILABLE');
    }
    return undefined;
  }

  async function verifyDeliveryTarget(input: ParsedDeliveryInput): Promise<string> {
    const authorization = await resolveAuthHeader(input.credentialRef);
    if (!authorization) throw new Error('DELIVERY_CREDENTIAL_UNAVAILABLE');
    const github = createGitHubClient({ fetch: fetchPort, authorization });
    const repoId = await github.resolveRepoId(input.owner, input.repo);
    if (input.repoId && input.repoId !== repoId) {
      throw new Error('DELIVERY_REPO_ID_MISMATCH');
    }
    const base = await github.readRef({ owner: input.owner, repo: input.repo, repoId, baseRef: input.baseRef }, input.baseRef);
    if (!base) throw new Error('DELIVERY_BASE_BRANCH_UNAVAILABLE');
    return repoId;
  }

  const configureGithubDelivery: SettingsHandler = {
    binding(principal, draft) {
      const input = parseDeliveryInput(draft, allowPatSingleBranch);
      const existing = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      return {
        revision: existing?.config_revision ?? 0,
        deviceId: host,
        identityId: existing?.target_id ?? `${input.owner}/${input.repo}`,
        scopeHash: hash([
          principal.account_id,
          draft.domain,
          draft.target,
          input.owner,
          input.repo,
          input.baseRef,
          input.writePolicy,
          input.rulesetId,
          input.appId,
          input.credentialRef,
          input.status,
          existing?.config_revision ?? 0,
          existing?.status ?? 'not_configured',
        ]),
      };
    },

    async validate(_principal, draft) {
      const input = parseDeliveryInput(draft, allowPatSingleBranch);
      try {
        if (input.status === 'disabled' && input.repoId) {
          return { valid: true };
        }
        await verifyDeliveryTarget(input);
        return { valid: true };
      } catch {
        return { valid: false };
      }
    },

    authorize,

    async apply(principal, draft, proof, beforeWrite) {
      const input = parseDeliveryInput(draft, allowPatSingleBranch);
      const existing = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      if ((existing?.config_revision ?? 0) !== proof.base_revision) {
        throw new SettingsApplyBlocked('confirmation_changed');
      }
      let repoId: string;
      try {
        repoId = input.status === 'disabled' && input.repoId
          ? input.repoId
          : await verifyDeliveryTarget(input);
      } catch {
        throw new SettingsApplyBlocked('delivery_target_unavailable');
      }
      try {
        const key = stagedKey(principal, draft, input.credentialRef);
        const saved = saveDeliveryTarget(db, {
          accountId: principal.account_id,
          domain: draft.domain,
          owner: input.owner,
          repo: input.repo,
          repoId,
          baseRef: input.baseRef,
          writePolicy: input.writePolicy,
          rulesetId: input.rulesetId,
          appId: input.appId,
          credentialRef: input.credentialRef,
          status: input.status,
          expectedRevision: proof.base_revision,
          now,
          beforeWrite,
          promoteCredentialRef: connector && key ? (reference) => connector.sealStagedCredential(connector, reference, key) : undefined,
        });
        return {
          revision: saved.config_revision,
          effects: [{ item: 'delivery_target', outcome: 'applied', revision: saved.config_revision }],
        };
      } catch (error) {
        if (error instanceof SettingsApplyBlocked) throw error;
        throw new SettingsApplyBlocked('confirmation_changed');
      }
    },

    async recheck(principal, draft, applied) {
      const input = parseDeliveryInput(draft, allowPatSingleBranch);
      const key = stagedKey(principal, draft, input.credentialRef);
      const credentialRef = connector && key ? connector.referenceForKey(key) : input.credentialRef;
      const row = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      const verified = Boolean(
        row
        && row.config_revision === applied.revision
        && row.repo_owner === input.owner
        && row.repo_name === input.repo
        && row.base_ref === input.baseRef
        && row.write_policy === input.writePolicy
        && row.credential_ref === credentialRef
        && row.status === input.status,
      );
      return { verified, ...(!verified ? { issue: 'delivery_target_recheck' } : {}) };
    },
  };

  const disableGithubDelivery: SettingsHandler = {
    binding(principal, draft) {
      if (draft.input !== null) invalid();
      const existing = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      if (!existing || (draft.target !== 'github' && draft.target !== existing.target_id)) {
        throw new ApiError(403, 'FORBIDDEN', { reason: 'settings_target' });
      }
      return {
        revision: existing.config_revision,
        deviceId: host,
        identityId: existing.target_id,
        scopeHash: hash([existing.target_id, existing.repo_id, existing.status, existing.config_revision]),
      };
    },

    async validate(principal, draft) {
      if (draft.input !== null) invalid();
      const existing = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      return { valid: Boolean(existing && existing.status === 'enabled') };
    },

    authorize,

    async apply(principal, draft, proof, beforeWrite) {
      if (draft.input !== null) invalid();
      const existing = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      if (!existing || existing.config_revision !== proof.base_revision || existing.status !== 'enabled') {
        throw new SettingsApplyBlocked('confirmation_changed');
      }
      try {
        const saved = saveDeliveryTarget(db, {
          accountId: principal.account_id,
          domain: draft.domain,
          owner: existing.repo_owner,
          repo: existing.repo_name,
          repoId: existing.repo_id,
          baseRef: existing.base_ref,
          writePolicy: existing.write_policy,
          rulesetId: existing.ruleset_id,
          appId: existing.app_id,
          credentialRef: existing.credential_ref,
          status: 'disabled',
          expectedRevision: proof.base_revision,
          now,
          beforeWrite,
        });
        return {
          revision: saved.config_revision,
          effects: [{ item: 'delivery_target_disable', outcome: 'applied', revision: saved.config_revision }],
        };
      } catch (error) {
        if (error instanceof SettingsApplyBlocked) throw error;
        throw new SettingsApplyBlocked('confirmation_changed');
      }
    },

    async recheck(principal, draft, applied) {
      const row = readDeliveryTarget(db, principal.account_id, draft.domain, 'github');
      const verified = Boolean(row && row.config_revision === applied.revision && row.status === 'disabled');
      return { verified, ...(!verified ? { issue: 'delivery_target_recheck' } : {}) };
    },
  };

  const operations: Record<string, SettingsHandler> = {
    configure_github_delivery: configureGithubDelivery,
    disable_github_delivery: disableGithubDelivery,
  };
  if (options.handlers) {
    Object.assign(options.handlers, operations);
  }
  return operations;
}

function parseDeliveryInput(draft: SettingsDraft, allowPatSingleBranch: boolean): ParsedDeliveryInput {
  const input = draft.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) invalid();
  }

  let owner: string;
  let repo: string;
  if (typeof rec.owner === 'string' && typeof rec.repo === 'string') {
    owner = rec.owner.trim();
    repo = rec.repo.trim();
    if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo) || repo === '.' || repo === '..') invalid();
  } else if (typeof rec.repo === 'string' && rec.owner === undefined) {
    try {
      ({ owner, repo } = parseGithubRepoSlug(rec.repo));
    } catch {
      invalid();
    }
  } else {
    invalid();
  }

  const rawBaseRef = rec.base_ref ?? rec.baseRef;
  if (typeof rawBaseRef !== 'string' || !validBranch(rawBaseRef.trim())) invalid();
  const baseRef = rawBaseRef.trim();

  const rawPolicy = rec.write_policy ?? rec.writePolicy ?? 'ruleset';
  if (rawPolicy !== 'ruleset' && rawPolicy !== 'pat-single-branch') invalid();
  if (rawPolicy === 'pat-single-branch' && !allowPatSingleBranch) invalid();
  const writePolicy: GitHubWritePolicy = rawPolicy;

  const rawStatus = rec.status ?? 'enabled';
  if (rawStatus !== 'enabled' && rawStatus !== 'disabled') invalid();
  const status: DeliveryTargetStatus = rawStatus;

  const rawRuleset = rec.ruleset_id ?? rec.rulesetId ?? null;
  const rawApp = rec.app_id ?? rec.appId ?? null;
  const rulesetId = optionalPositiveInt(rawRuleset);
  const appId = optionalPositiveInt(rawApp);
  if (status === 'enabled' && writePolicy === 'ruleset' && (rulesetId === null || appId === null)) invalid();

  const rawCred = rec.credential_ref ?? rec.credentialRef ?? null;
  let credentialRef: string | null = null;
  if (rawCred !== null && rawCred !== undefined) {
    if (typeof rawCred !== 'string' || !CREDENTIAL_REF_PATTERN.test(rawCred.trim())) invalid();
    credentialRef = rawCred.trim();
  }

  const rawRepoId = rec.repo_id ?? rec.repoId;
  let repoId: string | undefined;
  if (rawRepoId !== undefined && rawRepoId !== null) {
    if (typeof rawRepoId !== 'string' || !REPO_ID_PATTERN.test(rawRepoId.trim())) invalid();
    repoId = rawRepoId.trim();
  }

  return { owner, repo, repoId, baseRef, writePolicy, rulesetId, appId, credentialRef, status };
}

function optionalPositiveInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}

function invalid(): never {
  throw new ApiError(422, 'UNPROCESSABLE', { reason: 'delivery_settings_input' });
}
