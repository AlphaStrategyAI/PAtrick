import { createHash } from 'node:crypto';
import { canonicalPayload } from '@patrick/contracts';
import { createRecoveryRuntimeGate, recoveryWriteAllowed, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { createDelegationApi } from '../../../packages/domain/src/delegation.js';
import { createStandardsApi } from '../../../packages/domain/src/standards.js';
import { GITHUB_ENV_CREDENTIAL_REF } from '@patrick/host';
import { resolveGithubRepoId } from '../../../packages/integrations/publisher/github.js';
import type { RecoveryRuntimeConfiguration } from './recovery-runtime.js';
import {
  parseGithubRepoSlug,
  readDeliveryTarget,
  saveDeliveryTarget,
  syncDefaultMandateTypeDeliveryResource,
} from './settings/delivery.js';

export const DEFAULT_LOCAL_ACCOUNT = 'owner';
export const DEFAULT_LOCAL_DOMAIN = 'personal';
export const DEFAULT_LOCAL_MANDATE_TYPE = 'default-work';
export const DEFAULT_LOCAL_MANDATE_ID = 'mandate-local-default';
export const DEFAULT_LOCAL_CAPABILITY_ID = 'cap-local-default';
export const DEFAULT_LOCAL_BUDGET_MICROS = 50_000_000;
export const LOCAL_RECOVERY_ADMISSION = Object.freeze({
  writerEpoch: 'local-v1',
  activationId: 'local-bootstrap',
  witnessRevision: '1',
});
const LOCAL_HISTORY_START = '1970-01-01T00:00:00.000Z';
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

const LOCAL_STATS_PRODUCERS = [
  ['owner_decision', 'answer_gate'],
  ['automatic_decision', 'decision_commit'],
  ['delivered_work', 'pr_delivery'],
] as const;

const LOCAL_CALLER_SCOPES: ReadonlyArray<readonly [callerId: string, permissions: readonly string[]]> = [
  ['web', ['owner', 'commands.read']],
  ['patrick-native-work', ['work.execute', 'publish_pr', 'work.read', 'standards.read', 'knowledge.read', 'sources.read']],
  ['patrick-consultation', ['consultations.read', 'consultations.write', 'knowledge.read', 'work.read']],
  ['source-work', ['standards.freeze', 'sources.read', 'work.execute']],
];

export type LocalBootstrapOptions = {
  accountId?: string;
  domain?: string;
  now?: () => Date;
  extraResources?: readonly string[];
  budgetMicros?: number;
};

export type LocalBootstrapResult = {
  accountId: string;
  domain: string;
  seededDataset: boolean;
  mandateId: string | null;
  capabilityProfileId: string | null;
  coverageSynced: boolean;
};

export type LocalStatsCoverageOptions = {
  accountId: string;
  domain: string;
  now?: () => Date;
  availableSince?: string;
};

function hasOpenLocalGate(db: SqliteDatabase, domain: string): boolean {
  const row = db.prepare(`SELECT writer_epoch, status, activation_id, witness_revision
    FROM recovery_domain_gates WHERE data_domain = ?`).get(domain) as {
    writer_epoch: string;
    status: string;
    activation_id: string | null;
    witness_revision: string | null;
  } | undefined;
  if (!row || row.status !== 'open'
    || row.writer_epoch !== LOCAL_RECOVERY_ADMISSION.writerEpoch
    || row.activation_id !== LOCAL_RECOVERY_ADMISSION.activationId
    || row.witness_revision !== LOCAL_RECOVERY_ADMISSION.witnessRevision) {
    return false;
  }
  return !db.prepare('SELECT 1 FROM recovery_withdrawal_pending WHERE data_domain = ? LIMIT 1').get(domain);
}

/** Admits the local bootstrap recovery gate on this SQLite handle when the persisted gate is open
 * and matches the local bootstrap record with no pending withdrawals. */
export function admitLocalRecoveryGate(db: SqliteDatabase, domain: string = DEFAULT_LOCAL_DOMAIN): boolean {
  if (!hasOpenLocalGate(db, domain)) return false;
  createRecoveryRuntimeGate(db).admit({
    domain,
    writerEpoch: LOCAL_RECOVERY_ADMISSION.writerEpoch,
    activationId: LOCAL_RECOVERY_ADMISSION.activationId,
    witnessRevision: LOCAL_RECOVERY_ADMISSION.witnessRevision,
  });
  return true;
}

/** Returns true when this database contains any locally bootstrapped recovery gate row. */
export function hasLocalBootstrapGate(db: SqliteDatabase): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM recovery_domain_gates
    WHERE writer_epoch = ? AND activation_id = ? AND witness_revision = ? LIMIT 1`).get(
    LOCAL_RECOVERY_ADMISSION.writerEpoch,
    LOCAL_RECOVERY_ADMISSION.activationId,
    LOCAL_RECOVERY_ADMISSION.witnessRevision,
  ));
}

/** Creates a local RecoveryRuntimeConfiguration that admits locally bootstrapped open domains
 * while leaving blocked or withdrawal-pending domains closed. */
export function createLocalRecoveryRuntime(domains?: readonly string[]): RecoveryRuntimeConfiguration {
  return Object.freeze({
    attach({ database, admission }) {
      const targets = domains ?? (database.prepare(`SELECT data_domain FROM recovery_domain_gates
        WHERE writer_epoch = ? AND activation_id = ? AND witness_revision = ?`).all(
        LOCAL_RECOVERY_ADMISSION.writerEpoch,
        LOCAL_RECOVERY_ADMISSION.activationId,
        LOCAL_RECOVERY_ADMISSION.witnessRevision,
      ) as Array<{ data_domain: string }>).map((row) => row.data_domain);
      for (const domain of targets) {
        if (!hasOpenLocalGate(database, domain)) continue;
        admission.admit({
          domain,
          writerEpoch: LOCAL_RECOVERY_ADMISSION.writerEpoch,
          activationId: LOCAL_RECOVERY_ADMISSION.activationId,
          witnessRevision: LOCAL_RECOVERY_ADMISSION.witnessRevision,
        });
      }
    },
  });
}

/** Idempotently ensures a fresh local SQLite database has the baseline owner account,
 * caller scopes, open recovery gate, product evaluation policy/dataset, capability
 * profile, starter L1 mandate (no external PR effects pre-delegated), and stats
 * producer coverage so the local workbench is immediately operable on first boot. */
export async function ensureLocalBootstrap(
  db: SqliteDatabase,
  options: LocalBootstrapOptions = {},
): Promise<LocalBootstrapResult> {
  const accountId = options.accountId ?? DEFAULT_LOCAL_ACCOUNT;
  const domain = options.domain ?? DEFAULT_LOCAL_DOMAIN;
  const now = options.now ?? (() => new Date());
  const budgetMicros = options.budgetMicros ?? DEFAULT_LOCAL_BUDGET_MICROS;
  const stamped = now().toISOString();

  const authEpoch = withImmediateTransaction(db, () => {
    db.prepare(`INSERT INTO accounts (account_id, auth_epoch, policy_revision, created_at)
      VALUES (?, 1, 0, ?)
      ON CONFLICT(account_id) DO NOTHING`).run(accountId, stamped);

    const insertScope = db.prepare(`INSERT INTO caller_scopes (account_id, caller_id, data_domain, permission, revoked_at)
      VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(account_id, caller_id, data_domain, permission) DO NOTHING`);
    for (const [callerId, permissions] of LOCAL_CALLER_SCOPES) {
      for (const permission of permissions) {
        insertScope.run(accountId, callerId, domain, permission);
      }
    }

    db.prepare(`INSERT OR IGNORE INTO recovery_domain_gates (
      data_domain, writer_epoch, status, activation_id, witness_revision, reason, updated_at
    ) VALUES (?, ?, 'open', ?, ?, 'local_bootstrap', ?)`).run(
      domain,
      LOCAL_RECOVERY_ADMISSION.writerEpoch,
      LOCAL_RECOVERY_ADMISSION.activationId,
      LOCAL_RECOVERY_ADMISSION.witnessRevision,
      stamped,
    );

    const account = db.prepare('SELECT auth_epoch FROM accounts WHERE account_id = ?').get(accountId) as { auth_epoch: number };
    return account.auth_epoch;
  });

  admitLocalRecoveryGate(db, domain);

  const ownerPrincipal = {
    account_id: accountId,
    caller_id: 'web',
    auth_epoch: authEpoch,
    domains: [domain],
    operations: ['owner', 'commands.read'],
  };

  let seededDataset = false;
  let mandateId: string | null;
  let capabilityProfileId: string | null;

  if (recoveryWriteAllowed(db, domain)) {
    const hasPolicy = db.prepare('SELECT 1 FROM evaluation_policies WHERE data_domain = ? LIMIT 1').get(domain);
    if (!hasPolicy) {
      await createStandardsApi(db, ownerPrincipal, { domain, now }).seedProductDataset();
      seededDataset = true;
    }

    const delegation = createDelegationApi(db, ownerPrincipal, { domain, now });
    const existingCapability = db.prepare('SELECT profile_id FROM capability_profiles WHERE account_id = ? AND data_domain = ? LIMIT 1')
      .get(accountId, domain) as { profile_id: string } | undefined;
    if (existingCapability) {
      capabilityProfileId = existingCapability.profile_id;
    } else {
      await delegation.setCapability({
        profile_id: DEFAULT_LOCAL_CAPABILITY_ID,
        level: 'L2',
        actions: ['judge', 'collect', 'publish_pr'],
        report_id: 'local-bootstrap',
        report_version: 1,
        config_version: 1,
      });
      capabilityProfileId = DEFAULT_LOCAL_CAPABILITY_ID;
    }

    const existingType = db.prepare('SELECT 1 FROM mandate_types WHERE type_id = ? LIMIT 1').get(DEFAULT_LOCAL_MANDATE_TYPE);
    const typeResources = [...new Set(['*', ...(options.extraResources ?? [])])];
    if (!existingType) {
      await delegation.registerMandateType({
        type_id: DEFAULT_LOCAL_MANDATE_TYPE,
        actions: ['judge', 'collect', 'publish_pr'],
        resources: typeResources,
        effects: ['publish_pr'],
        domains: [domain],
        risk: 'low',
        level: 'L2',
        budget_micros: budgetMicros,
        config_version: 1,
      });
    }

    const existingMandate = db.prepare('SELECT mandate_id FROM mandates WHERE account_id = ? AND data_domain = ? ORDER BY mandate_id LIMIT 1')
      .get(accountId, domain) as { mandate_id: string } | undefined;
    if (existingMandate) {
      mandateId = existingMandate.mandate_id;
    } else {
      const opened = await delegation.openMandate({
        mandate_id: DEFAULT_LOCAL_MANDATE_ID,
        type_id: DEFAULT_LOCAL_MANDATE_TYPE,
        actions: ['judge', 'collect', 'publish_pr'],
        resources: ['*'],
        effects: [],
        domains: [domain],
        risk: 'low',
        level: 'L1',
        budget_micros: budgetMicros,
        expires_at: new Date(now().getTime() + NINETY_DAYS_MS).toISOString(),
      });
      mandateId = opened.mandate_id;
    }
  } else {
    const existingCapability = db.prepare('SELECT profile_id FROM capability_profiles WHERE account_id = ? AND data_domain = ? LIMIT 1')
      .get(accountId, domain) as { profile_id: string } | undefined;
    capabilityProfileId = existingCapability?.profile_id ?? null;
    const existingMandate = db.prepare('SELECT mandate_id FROM mandates WHERE account_id = ? AND data_domain = ? ORDER BY mandate_id LIMIT 1')
      .get(accountId, domain) as { mandate_id: string } | undefined;
    mandateId = existingMandate?.mandate_id ?? null;
  }

  const coverageSynced = syncLocalStatsCoverage(db, { accountId, domain, now });

  return {
    accountId,
    domain,
    seededDataset,
    mandateId,
    capabilityProfileId,
    coverageSynced,
  };
}

/** Registers or refreshes local stats_producer_coverage for the current work projection
 * checkpoint so local activity metrics report verified counts instead of unknown dashes. */
export function syncLocalStatsCoverage(db: SqliteDatabase, options: LocalStatsCoverageOptions): boolean {
  const { accountId, domain } = options;
  const now = options.now ?? (() => new Date());
  const checkpoint = db.prepare(`SELECT epoch, hub_seq, domain_seq, trusted_as_of, freshness
    FROM product_view_checkpoints WHERE account_id = ? AND data_domain = ?`).get(accountId, domain) as {
    epoch: number;
    hub_seq: number;
    domain_seq: number;
    trusted_as_of: string | null;
    freshness: string;
  } | undefined;

  let workEpoch = 1;
  let domainSeq = 0;
  let hubSeq = 0;
  let verifiedThrough = now().toISOString();

  if (checkpoint?.freshness === 'fresh' && checkpoint.trusted_as_of) {
    workEpoch = checkpoint.epoch;
    domainSeq = checkpoint.domain_seq;
    hubSeq = checkpoint.hub_seq;
    verifiedThrough = checkpoint.trusted_as_of;
  } else {
    const localCursor = db.prepare("SELECT domain_seq FROM projection_cursors WHERE name = 'local'")
      .get() as { domain_seq: number } | undefined;
    const hubSnap = db.prepare("SELECT hub_seq FROM hub_snapshots WHERE cursor_name = 'hub_observer'")
      .get() as { hub_seq: number } | undefined;
    domainSeq = localCursor?.domain_seq ?? 0;
    hubSeq = hubSnap?.hub_seq ?? 0;
  }

  const requestedSince = options.availableSince ?? LOCAL_HISTORY_START;
  const availableSince = requestedSince <= verifiedThrough ? requestedSince : verifiedThrough;

  const existing = db.prepare(`SELECT kind, domain_seq, hub_seq, available_since, verified_through, complete_history
    FROM stats_producer_coverage WHERE account_id = ? AND data_domain = ? AND work_epoch = ?`)
    .all(accountId, domain, workEpoch) as Array<{
    kind: string;
    domain_seq: number;
    hub_seq: number;
    available_since: string;
    verified_through: string;
    complete_history: number;
  }>;

  const alreadyCurrent = LOCAL_STATS_PRODUCERS.every(([kind]) => {
    const row = existing.find((entry) => entry.kind === kind);
    return row
      && row.domain_seq === domainSeq
      && row.hub_seq === hubSeq
      && row.available_since === availableSince
      && row.verified_through === verifiedThrough
      && row.complete_history === 1;
  });
  if (alreadyCurrent) return false;

  withImmediateTransaction(db, () => {
    const upsert = db.prepare(`INSERT INTO stats_producer_coverage (
      account_id, data_domain, kind, producer, work_epoch, domain_seq, hub_seq,
      available_since, verified_through, complete_history, evidence_sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(account_id, data_domain, kind, work_epoch) DO UPDATE SET
      producer = excluded.producer,
      domain_seq = excluded.domain_seq,
      hub_seq = excluded.hub_seq,
      available_since = excluded.available_since,
      verified_through = excluded.verified_through,
      complete_history = excluded.complete_history,
      evidence_sha256 = excluded.evidence_sha256`);
    for (const [kind, producer] of LOCAL_STATS_PRODUCERS) {
      const evidenceSha = createHash('sha256')
        .update(canonicalPayload({
          account_id: accountId,
          data_domain: domain,
          kind,
          producer,
          work_epoch: workEpoch,
          domain_seq: domainSeq,
          hub_seq: hubSeq,
          available_since: availableSince,
          verified_through: verifiedThrough,
        }))
        .digest('hex');
      upsert.run(accountId, domain, kind, producer, workEpoch, domainSeq, hubSeq, availableSince, verifiedThrough, evidenceSha);
    }
  });
  return true;
}

export type EnvDeliveryTargetOptions = {
  accountId: string;
  domain: string;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  fetch?: typeof fetch;
};

export type EnvDeliveryTargetResult =
  | { status: 'not_configured' | 'exists' }
  | { status: 'created'; owner: string; repo: string; repoId: string }
  | { status: 'failed'; reason: string };

/** Seeds the single GitHub delivery repository from PATRICK_GITHUB_DELIVERY_REPO (owner/repo) and
 * PATRICK_GITHUB_DELIVERY_BASE (default main) when the Settings database has none yet.
 *
 * The token stays in `GITHUB_TOKEN`; only the opaque `env:GITHUB_TOKEN` reference is stored. The
 * personal-desk `pat-single-branch` policy is used because a PAT cannot satisfy a GitHub App ruleset.
 * A repository the owner already configured in Settings is never overwritten. */
export async function ensureEnvDeliveryTarget(
  db: SqliteDatabase,
  options: EnvDeliveryTargetOptions,
): Promise<EnvDeliveryTargetResult> {
  const slug = options.env.PATRICK_GITHUB_DELIVERY_REPO?.trim();
  if (!slug) return { status: 'not_configured' };
  const existing = readDeliveryTarget(db, options.accountId, options.domain, 'github');
  if (existing) {
    if (existing.status === 'enabled') {
      syncDefaultMandateTypeDeliveryResource(db, options.accountId, options.domain, existing.repo_id);
    }
    return { status: 'exists' };
  }
  const token = options.env.GITHUB_TOKEN?.trim();
  if (!token) return { status: 'failed', reason: 'GITHUB_TOKEN_REQUIRED' };
  try {
    const { owner, repo } = parseGithubRepoSlug(slug);
    const repoId = await resolveGithubRepoId({ fetch: options.fetch, token }, owner, repo);
    saveDeliveryTarget(db, {
      accountId: options.accountId,
      domain: options.domain,
      owner,
      repo,
      repoId,
      baseRef: options.env.PATRICK_GITHUB_DELIVERY_BASE?.trim() || 'main',
      writePolicy: 'pat-single-branch',
      credentialRef: GITHUB_ENV_CREDENTIAL_REF,
      status: 'enabled',
      now: options.now,
    });
    return { status: 'created', owner, repo, repoId };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : 'DELIVERY_TARGET_FAILED' };
  }
}
