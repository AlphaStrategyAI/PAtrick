import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createTaskLifetime } from './lifecycle.js';
import { assertBusinessWrite, recoveryWriteCredential } from './recovery-runtime.js';
import type { BlobStore, SqliteDatabase } from '@patrick/storage';
import { buildWorkspace, createPrBuildVerifier } from '@patrick/integrations/publisher/build';
import {
  createGitHubClient,
  createPrPublisher,
  type BranchWriteAuthority,
  type GitHubWritePolicy,
} from '@patrick/integrations/publisher/github';
import { createOutcomeObserver } from '@patrick/integrations/publisher/outcomes';
import { createEffectRepository, type ApprovedPrTarget, type BuildCandidate } from '../../../packages/domain/src/effects.js';
import type { ExecutionGrant } from '../../../packages/domain/src/delegation.js';
import { planLimit } from '../../../packages/executor/src/delivery-artifact.js';
import { readExactFile } from '../../../packages/executor/src/ledger.js';
import {
  readActiveDeliveryTarget,
  toApprovedPrTarget,
  toBranchWriteAuthority,
} from './settings/delivery.js';

type Credential = () => string | Promise<string>;

export type PrDeliveryOptions = {
  accountId: string;
  callerId: string;
  domain: string;
  /** Static delivery target; when omitted, the active enabled row in delivery_targets is used. */
  target?: ApprovedPrTarget;
  artifactsRoot: string;
  receiptsRoot: string;
  nativeLedgerRoot?: string;
  blobs: BlobStore;
  authorization?: Credential;
  writeAuthorization?: Credential;
  /** Resolves a delivery_targets.credential_ref secret when target is loaded from SQLite. */
  resolveCredential?: (credentialRef: string) => string | Promise<string>;
  liveWrites?: boolean;
  branchAuthority?: BranchWriteAuthority;
  /** Default 'ruleset' preserves strict GitHub App + ruleset verification; 'pat-single-branch' opts into personal PAT delivery. */
  writePolicy?: GitHubWritePolicy;
  /** Parse PR title & summary from sealed plan.md (defaults to true for pat-single-branch or delivery_targets mode). */
  deriveMetadataFromPlan?: boolean;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  pollMs?: number;
  reportError?: (error: unknown) => void;
};

type ResolvedDeliveryConfig = {
  cacheKey: string;
  target: ApprovedPrTarget;
  writePolicy: GitHubWritePolicy;
  branchAuthority?: BranchWriteAuthority;
  authorization?: Credential;
  writeAuthorization?: Credential;
  deriveMetadataFromPlan: boolean;
};

const batchSize = 12;
const DEFAULT_PR_TITLE = 'Plan for review';
const DEFAULT_PR_BODY = 'Plan generated from the admitted source revision.';
const MAX_PR_TITLE_CHARS = 120;
const MAX_PR_BODY_CHARS = 1500;

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += value[i];
    } else {
      out += ' ';
    }
  }
  return out;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const slice = value.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  return `${slice}…`;
}

function sanitizePrTitle(raw: string): string {
  const withoutTags = stripControlChars(raw)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<[^>]*>/gu, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/[*_`~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return truncateText(withoutTags, MAX_PR_TITLE_CHARS);
}

function sanitizeBodyLine(raw: string): string {
  return stripControlChars(raw)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<[^>]*>/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Extracts a sanitized PR title (from the first H1) and concise summary body from a sealed plan.md. */
export function extractPlanPrMetadata(markdown: string): { title: string; body: string } {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  let inFence = false;
  let titleLineIndex = -1;
  let rawTitle = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#\s+(.+?)\s*#*$/u.exec(line.trim());
    if (match) {
      titleLineIndex = i;
      rawTitle = match[1]!;
      break;
    }
  }

  const title = sanitizePrTitle(rawTitle) || DEFAULT_PR_TITLE;

  const bodyLines: string[] = [];
  let bodyFence = false;
  let hasSummaryProse = false;
  for (let i = titleLineIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/u.test(line)) {
      bodyFence = !bodyFence;
      continue;
    }
    if (bodyFence) continue;
    const cleaned = sanitizeBodyLine(line);
    if (!cleaned) {
      if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] !== '') {
        bodyLines.push('');
      }
      continue;
    }
    if (/^#{2,6}\s+/u.test(cleaned)) {
      if (hasSummaryProse) break;
      continue;
    }
    if (!/^Source revision:/iu.test(cleaned)) {
      hasSummaryProse = true;
    }
    bodyLines.push(cleaned);
    if (bodyLines.join('\n').length >= MAX_PR_BODY_CHARS) break;
  }

  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') {
    bodyLines.pop();
  }
  const body = truncateText(bodyLines.join('\n').trim(), MAX_PR_BODY_CHARS) || DEFAULT_PR_BODY;
  return { title, body };
}

export function createPrDeliveryService(db: SqliteDatabase, now: () => Date, options: PrDeliveryOptions) {
  if (!options.accountId || !options.callerId || !options.domain || !options.artifactsRoot.trim() || !options.receiptsRoot.trim()) {
    throw new Error('PUBLISHER_SCOPE_REQUIRED');
  }
  const lifetime = createTaskLifetime(options.signal);
  options = { ...options, signal: lifetime.signal };
  const allowWrites = options.liveWrites === true;
  const configuredWritePolicy: GitHubWritePolicy = options.writePolicy ?? 'ruleset';
  if (configuredWritePolicy !== 'ruleset' && configuredWritePolicy !== 'pat-single-branch') {
    throw new Error('PUBLISHER_WRITE_POLICY_INVALID');
  }
  if (options.target) {
    if (allowWrites && (!options.writeAuthorization || (!options.authorization && !options.fetch))) {
      throw new Error('PUBLISHER_SCOPED_CREDENTIALS_REQUIRED');
    }
    if (allowWrites && configuredWritePolicy === 'ruleset'
      && (!options.branchAuthority || options.branchAuthority.repoId !== options.target.repoId)) {
      throw new Error('PUBLISHER_SINGLE_WRITER_REQUIRED');
    }
  } else if (allowWrites && !options.writeAuthorization && !options.resolveCredential) {
    throw new Error('PUBLISHER_SCOPED_CREDENTIALS_REQUIRED');
  }

  const { accountId, callerId, domain, signal, reportError } = options;
  const staticTarget = options.target ? { ...options.target } : null;

  function resolveConfig(): ResolvedDeliveryConfig | null {
    if (staticTarget) {
      return {
        cacheKey: `static:${staticTarget.owner}/${staticTarget.repo}@${staticTarget.baseRef}:${staticTarget.repoId}:${configuredWritePolicy}`,
        target: staticTarget,
        writePolicy: configuredWritePolicy,
        branchAuthority: allowWrites && configuredWritePolicy === 'ruleset' ? options.branchAuthority : undefined,
        authorization: options.authorization,
        writeAuthorization: options.writeAuthorization,
        deriveMetadataFromPlan: options.deriveMetadataFromPlan ?? (configuredWritePolicy === 'pat-single-branch'),
      };
    }
    const stored = readActiveDeliveryTarget(db, accountId, domain, 'github');
    if (!stored) return null;
    const target = toApprovedPrTarget(stored);
    const writePolicy = stored.write_policy;
    const branchAuthority = toBranchWriteAuthority(stored);
    if (allowWrites && writePolicy === 'ruleset' && (!branchAuthority || branchAuthority.repoId !== target.repoId)) {
      return null;
    }
    const resolvedCred: Credential | undefined = stored.credential_ref && options.resolveCredential
      ? () => options.resolveCredential!(stored.credential_ref!)
      : undefined;
    const writeAuthorization = resolvedCred ?? options.writeAuthorization;
    const authorization = resolvedCred ?? options.authorization;
    if (allowWrites && (!writeAuthorization || (!authorization && !options.fetch))) {
      return null;
    }
    return {
      cacheKey: `db:${stored.target_id}:${stored.config_revision}`,
      target,
      writePolicy,
      branchAuthority: allowWrites && writePolicy === 'ruleset' ? branchAuthority : undefined,
      authorization,
      writeAuthorization,
      deriveMetadataFromPlan: options.deriveMetadataFromPlan ?? true,
    };
  }

  let cachedBundle: {
    cacheKey: string;
    config: ResolvedDeliveryConfig;
    github: ReturnType<typeof createGitHubClient>;
    verifyBuild: ReturnType<typeof createPrBuildVerifier>;
  } | null = null;

  function activeBundle() {
    const config = resolveConfig();
    if (!config) return null;
    if (cachedBundle && cachedBundle.cacheKey === config.cacheKey) return cachedBundle;
    const github = createGitHubClient({
      fetch: (input, init) => {
        lifetime.signal.throwIfAborted();
        const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const combinedSignal = requestSignal ? AbortSignal.any([lifetime.signal, requestSignal]) : lifetime.signal;
        return (options.fetch ?? globalThis.fetch)(input, { ...init, signal: combinedSignal });
      },
      authorization: config.authorization,
      writeAuthorization: allowWrites && config.writeAuthorization
        ? recoveryWriteCredential(db, options.domain, config.writeAuthorization) : undefined,
      assertWriteAllowed: () => { lifetime.signal.throwIfAborted(); assertBusinessWrite(db, options.domain); },
      branchAuthority: config.branchAuthority,
      writePolicy: config.writePolicy,
    });
    const verifyBuild = createPrBuildVerifier(github, {
      artifactsRoot: options.artifactsRoot,
      receiptsRoot: options.receiptsRoot,
      nativeLedgerRoot: options.nativeLedgerRoot,
      blobs: options.blobs,
    });
    cachedBundle = { cacheKey: config.cacheKey, config, github, verifyBuild };
    return cachedBundle;
  }

  // Eagerly construct the bundle for static targets so startup invariants match existing behavior.
  if (staticTarget) activeBundle();

  let stageCursor = '';
  let cursor = '';
  let watchCursor = '';
  let polling: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopped = () => lifetime.signal.aborted;

  function report(error: unknown) {
    lifetime.recordError();
    try { reportError?.(error); } catch { /* A reporter cannot escape the worker lifetime. */ }
  }

  function scopedRepository() {
    const bundle = activeBundle();
    if (!bundle) return null;
    const account = db.prepare('SELECT auth_epoch FROM accounts WHERE account_id = ?').get(accountId) as { auth_epoch: number } | undefined;
    if (!account) return null;
    return {
      bundle,
      repository: createEffectRepository(db, {
        account_id: accountId, caller_id: callerId, auth_epoch: account.auth_epoch, domains: [domain], operations: ['publish_pr'],
      }, { domain, now, target: bundle.config.target, verifyBuild: bundle.verifyBuild }),
    };
  }

  async function readPlanMetadata(grant: ExecutionGrant): Promise<{ title: string; body: string }> {
    const outputs = await realpath(resolve(options.artifactsRoot));
    const workspace = buildWorkspace(outputs, {
      workId: grant.work_id,
      generation: grant.generation,
      attemptId: grant.attempt_id,
    });
    const bytes = readExactFile(join(workspace, 'plan.md'), planLimit, 'plan');
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return extractPlanPrMetadata(markdown);
  }

  async function stage(
    repository: NonNullable<ReturnType<typeof scopedRepository>>['repository'],
    grant: ExecutionGrant,
    resolveArtifact: () => BuildCandidate | Promise<BuildCandidate>,
  ) {
    const input = { workId: grant.work_id, generation: grant.generation, grant };
    // If the process died between recording the proof and freezing the intent, resume that exact proof first.
    try {
      return repository.freezePr(input);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'BUILD_PROOF_REQUIRED') throw error;
    }
    const { baseSha, title, body } = await resolveArtifact();
    await repository.prepareBuild({ ...input, artifact: { ...(baseSha ? { baseSha } : {}), title, body } });
    return repository.freezePr(input);
  }

  async function poll() {
    if (stopped()) return;
    const scoped = scopedRepository();
    if (!scoped) return;
    const { repository, bundle } = scoped;
    if (allowWrites) {
      for (const grant of repository.buildCandidatesAfter(stageCursor, batchSize)) {
        if (stopped()) return;
        try {
          await stage(repository, grant, () => (
            bundle.config.deriveMetadataFromPlan
              ? readPlanMetadata(grant)
              : { title: DEFAULT_PR_TITLE, body: DEFAULT_PR_BODY }
          ));
        } catch (error) {
          const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
          if (code !== 'ENOENT') report(error);
        }
        stageCursor = grant.grant_id;
      }
      if (repository.buildCandidatesAfter(stageCursor, 1).length === 0) stageCursor = '';
    }
    const publisher = createPrPublisher(repository, bundle.github, { allowWrites, blobs: options.blobs });
    const observer = createOutcomeObserver(repository, bundle.github);
    for (const item of repository.pendingAfter(cursor, batchSize)) {
      if (stopped()) return;
      try {
        if (allowWrites && !repository.awaitingScope(item.intent_id)) await publisher.publishPr(item.intent_id);
        else await publisher.reconcilePr(item.intent_id);
      } catch (error) {
        report(error);
      }
      cursor = item.intent_id;
    }
    if (repository.pendingAfter(cursor, 1).length === 0) cursor = '';

    for (const watch of repository.watchesAfter(watchCursor, batchSize)) {
      if (stopped()) return;
      try {
        await observer.observeOutcome(watch.case_id, watch.remote_ref);
      } catch (error) {
        report(error);
      }
      watchCursor = watch.intent_id;
    }
    if (repository.watchesAfter(watchCursor, 1).length === 0) watchCursor = '';
  }

  function pollOnce(): Promise<void> {
    polling ??= lifetime.run(poll).finally(() => { polling = undefined; });
    return polling;
  }

  function close() {
    signal?.removeEventListener('abort', close);
    lifetime.stop();
    clearInterval(timer);
  }

  return {
    scopeRepository(account: string, requestedDomain: string) {
      if (!allowWrites || stopped() || account !== accountId || requestedDomain !== domain) return null;
      const scoped = scopedRepository();
      return scoped ? { repository: scoped.repository, readBlob: (hash: string) => options.blobs.readBlob(hash) } : null;
    },

    // Private composition port for the supervisor; no model or HTTP route can stage a PR.
    async stageCompletedBuild(grant: ExecutionGrant, artifact: Pick<BuildCandidate, 'baseSha' | 'title' | 'body'>) {
      const scoped = stopped() ? null : scopedRepository();
      if (!scoped) throw new Error('PUBLISHER_SCOPE_UNAVAILABLE');
      return lifetime.run(() => stage(scoped.repository, grant, () => artifact));
    },

    pollOnce,
    stop: close, join: lifetime.join, errors: lifetime.errors, get active() { return lifetime.active; },

    start() {
      if (timer || stopped()) return close;
      const interval = options.pollMs ?? 30_000;
      if (!Number.isSafeInteger(interval) || interval < 250) throw new Error('PUBLISHER_INTERVAL_INVALID');
      signal?.addEventListener('abort', close, { once: true });
      const run = () => { void pollOnce().catch((error) => report(error)); };
      timer = setInterval(run, interval);
      timer.unref();
      run();
      return close;
    },
  };
}
