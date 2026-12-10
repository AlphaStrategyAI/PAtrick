import { arch, platform } from 'node:os';
import { probeExecutorReadiness, type ExecutorReadinessProbe } from '@patrick/executor/readiness';
import type { SqliteDatabase } from '@patrick/storage';
import type { Principal } from '../auth.js';

export type InspectionRecord = { target: string; observed: string };

export type InspectionOptions = {
  db: SqliteDatabase;
  principal: Principal;
  domain: string;
  networkTargets?: (principal: Principal, domain: string) => readonly unknown[];
  recoveryTargets?: (principal: Principal, domain: string, operation: string) => readonly unknown[];
  executorProbes?: ExecutorReadinessProbe;
  /** Live checks of services the desk depends on (Hub liveness, delivery repository reachability, ...). */
  liveChecks?: readonly InspectionLiveCheck[];
};

/** One live check. It returns what it observed, or throws when it could not observe the thing. */
export type InspectionLiveCheck = {
  target: string;
  run(signal: AbortSignal, scope: Parameters<ExecutorReadinessProbe>[0]): Promise<string> | string;
};

const LIVE_CHECK_TIMEOUT_MS = 8_000;

function clip(text: string): string {
  return (text.trim() || 'unknown').slice(0, 2048);
}

/** Runs the checks the Settings and System pages show, and records what was seen.
 *
 * Every record names the thing that was inspected and what the service actually
 * observed. A check that could not run says so; it never reports a ready state
 * it did not verify.
 */
export async function runSettingsInspections(options: InspectionOptions): Promise<{ records: InspectionRecord[] }> {
  const records: InspectionRecord[] = [];
  records.push({
    target: 'host',
    observed: `${platform()}-${arch()} node ${process.version} uid ${typeof process.getuid === 'function' ? process.getuid() : 'unknown'}`,
  });

  const executors: ExecutorReadinessProbe = options.executorProbes ?? probeExecutorReadiness;
  const scope = { accountId: options.principal.account_id, dataDomain: options.domain };
  const readinessRecords = await executors(scope);
  for (const readiness of readinessRecords) {
    const summary = readiness.status === 'verified'
      ? `ready ${readiness.version ?? ''}`.trim()
      : `blocked ${readiness.reason ?? 'unknown'}`;
    const operations = readiness.operations?.map(operation =>
      `${operation.operation}/${operation.mode}: ${operation.status === 'verified' ? 'ready' : operation.reason}`).join(', ');
    records.push({
      target: `executor:${readiness.backend}`,
      observed: operations ? `${summary} (${operations})`.slice(0, 2048) : summary,
    });
  }

  const verified = readinessRecords.filter((readiness) => readiness.status === 'verified');
  records.push({
    target: 'model',
    observed: verified.length
      ? `route ready via ${verified.map((readiness) => `${readiness.backend}${readiness.version ? ` ${readiness.version}` : ''}`).join(', ')}`
      : 'no verified model route; PAtrick cannot run AI judgments until one is ready',
  });

  const network = options.networkTargets?.(options.principal, options.domain) ?? [];
  records.push({ target: 'network', observed: network.length ? `${network.length} registered target(s)` : 'no registered target' });

  const backup = options.recoveryTargets?.(options.principal, options.domain, 'start_backup') ?? [];
  const restore = options.recoveryTargets?.(options.principal, options.domain, 'start_restore') ?? [];
  records.push({
    target: 'backup',
    observed: `${backup.length} backup target(s), ${restore.length} restore target(s)`,
  });

  const sources = options.db.prepare(`SELECT status, COUNT(*) AS n FROM source_configs
    WHERE account_id=? AND data_domain=? GROUP BY status`).all(options.principal.account_id, options.domain) as
    Array<{ status: string; n: number }>;
  records.push({
    target: 'sources',
    observed: sources.length
      ? sources.map((row) => `${row.status} ${row.n}`).join(', ')
      : 'no source configured',
  });

  const vaults = options.db.prepare(`SELECT status, COUNT(*) AS n FROM vaults
    WHERE account_id=? AND data_domain=? GROUP BY status`).all(options.principal.account_id, options.domain) as
    Array<{ status: string; n: number }>;
  records.push({
    target: 'vault',
    observed: vaults.length ? vaults.map((row) => `${row.status} ${row.n}`).join(', ') : 'no vault connected',
  });

  const delivery = options.db.prepare(`SELECT repo_owner, repo_name, base_ref, write_policy, status FROM delivery_targets
    WHERE account_id=? AND data_domain=? AND provider='github'`).get(options.principal.account_id, options.domain) as
    { repo_owner: string; repo_name: string; base_ref: string; write_policy: string; status: string } | undefined;
  records.push({
    target: 'delivery',
    observed: delivery
      ? `${delivery.status} github:${delivery.repo_owner}/${delivery.repo_name}@${delivery.base_ref} (${delivery.write_policy})`
      : 'no delivery repository configured',
  });

  for (const check of options.liveChecks ?? []) {
    const signal = AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS);
    try {
      records.push({ target: check.target, observed: clip(await check.run(signal, scope)) });
    } catch (error) {
      const code = error instanceof Error ? error.message.replace(/[^A-Za-z0-9_:. -]/gu, '').slice(0, 160) : 'failed';
      records.push({ target: check.target, observed: clip(`unavailable ${code || 'failed'}`) });
    }
  }

  const recovery = options.db.prepare(`SELECT COUNT(*) AS n FROM recovery_domain_gates
    WHERE data_domain=? AND status<>'open'`).get(options.domain) as { n: number };
  records.push({ target: 'recovery', observed: recovery.n ? `${recovery.n} domain(s) closed` : 'no domain closed' });

  return { records };
}
