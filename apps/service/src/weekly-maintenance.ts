import { hubScheduleSlots, WEEKLY_MAINTENANCE_RULE, WEEKLY_MAINTENANCE_WORKER, type HubClient } from '@patrick/integrations/autoloop/client';
import { withDeferredTransaction, type SqliteDatabase } from '@patrick/storage';
import { createTaskLifetime } from './lifecycle.js';

type UpgradeCandidate = { packageSha256: string; currentSchema: number; targetSchema: number; activationAuthorized: false };
export type WeeklyMaintenanceOptions = {
  hub: Pick<HubClient, 'claim' | 'heartbeat' | 'result'>;
  scope: { accountId: string; domains: readonly string[]; deviceId: string };
  upgrades?: {
    packageSha256s: readonly string[];
    preview(packageSha256: string): Promise<UpgradeCandidate | undefined>;
  };
  assertCurrent?: () => void;
  signal?: AbortSignal;
};

type Week = { account: string; domains: string; device: string; start: string; end: string };
type StandardDifference = {
  fact_id: string; base_version: number | null; active_version: number;
  holdout_correct: number | null; holdout_total: number | null; baseline_correct: number | null; total: number;
};
type SettingsCounts = { operation: string; verified: number; repaired: number; unverified: number; pending: number };
const weekMs = 7 * 24 * 60 * 60_000;
const packageDigest = /^[a-f0-9]{64}$/u;
const unknown = 'unknown';
const summaryLimit = 500;

function readWeek(db: SqliteDatabase, week: Week) {
  return withDeferredTransaction(db, () => {
    const adoption = db.prepare(`SELECT a.fact_id,v.base_version,a.active_version,
      r.holdout_correct,r.holdout_total,r.baseline_correct,COUNT(*) OVER () AS total
      FROM adoption_facts a
      JOIN standards s ON s.standard_id=a.standard_id AND s.data_domain=a.data_domain
      LEFT JOIN standard_versions v ON v.standard_id=a.standard_id AND v.data_domain=a.data_domain AND v.version=a.active_version
      LEFT JOIN evaluation_reports r ON r.report_id=a.report_id AND r.candidate_id=a.candidate_id
        AND r.account_id=s.account_id AND r.data_domain=s.data_domain AND r.standard_id=s.standard_id
      WHERE s.account_id=@account AND s.data_domain IN (SELECT value FROM json_each(@domains))
        AND a.created_at>=@start AND a.created_at<@end
      ORDER BY ABS(r.holdout_correct-r.baseline_correct)*1.0/NULLIF(r.holdout_total,0) DESC,
        a.created_at DESC,a.fact_id
      LIMIT 1`).get(week) as StandardDifference | undefined;
    const candidates = db.prepare(`SELECT COUNT(*) AS count FROM standard_candidates
      WHERE account_id=@account AND data_domain IN (SELECT value FROM json_each(@domains))
        AND status='open' AND created_at>=@start AND created_at<@end`).get(week) as { count: number };
    const delegation = db.prepare(`SELECT
      COUNT(*) FILTER (WHERE json_extract(change_json,'$.action')='create') AS created,
      COUNT(*) FILTER (WHERE json_extract(change_json,'$.action')='pause') AS paused,
      COUNT(*) FILTER (WHERE json_extract(change_json,'$.action')='resume') AS resumed,
      COUNT(*) FILTER (WHERE json_extract(change_json,'$.action')='stop') AS stopped
      FROM delegation_control_proposals
      WHERE account_id=@account AND data_domain IN (SELECT value FROM json_each(@domains))
        AND applied_at>=@start AND applied_at<@end`).get(week) as { created: number; paused: number; resumed: number; stopped: number };
    const sources = db.prepare(`SELECT
      COUNT(*) FILTER (WHERE c.kind IN ('first_collection','success') AND c.accepted=1) AS successes,
      COUNT(*) FILTER (WHERE c.kind='failure' AND COALESCE(c.reason,'') NOT IN ('DISCONNECTED','PLACEHOLDER')) AS failures
      FROM collection_receipts c JOIN source_configs s ON s.source_id=c.source_id
      WHERE s.account_id=@account AND s.data_domain IN (SELECT value FROM json_each(@domains))
        AND c.observed_at>=@start AND c.observed_at<@end`).get(week) as { successes: number; failures: number };
    const settings = db.prepare(`WITH observations AS (
      SELECT s.operation, CASE
        WHEN s.updated_at>=@end OR s.phase<>'observed' THEN 'pending'
        WHEN json_type(s.receipt,'$.verified')='false' THEN 'unverified'
        WHEN json_type(s.receipt,'$.verified')='true' THEN CASE
          WHEN s.operation='repair_network' AND EXISTS (
            SELECT 1 FROM json_each(s.receipt,'$.effects')
            WHERE json_extract(CASE WHEN type='object' THEN value ELSE '{}' END,'$.item')='network:repaired'
          ) THEN 'repaired' ELSE 'verified' END
        ELSE 'pending' END AS outcome
      FROM settings_changes s JOIN settings_validations v ON v.validation_id=s.validation_id
        AND v.account_id=s.account_id AND v.data_domain=s.data_domain AND v.operation=s.operation AND v.target_id=s.target_id
      WHERE s.account_id=@account AND s.data_domain IN (SELECT value FROM json_each(@domains))
        AND v.device_id=@device AND (s.operation='start_backup' OR (s.operation='repair_network' AND s.target_id=@device))
        AND s.updated_at>=@start AND s.created_at<@end
    ) SELECT operation,COUNT(*) FILTER (WHERE outcome='verified') AS verified,
      COUNT(*) FILTER (WHERE outcome='repaired') AS repaired,COUNT(*) FILTER (WHERE outcome='unverified') AS unverified,
      COUNT(*) FILTER (WHERE outcome='pending') AS pending
      FROM observations GROUP BY operation`).all(week) as SettingsCounts[];
    return { adoption, candidates, delegation, sources, settings };
  });
}

async function readUpgrades(upgrades: WeeklyMaintenanceOptions['upgrades'], signal: AbortSignal) {
  const verified: UpgradeCandidate[] = [];
  if (!upgrades) return { registered: 0, verified };
  const registered = [...new Set(upgrades.packageSha256s)].sort();
  for (const digest of registered.slice(0, 2)) {
    signal.throwIfAborted();
    if (!packageDigest.test(digest)) continue;
    const candidate = await upgrades.preview(digest).catch(() => undefined);
    if (candidate?.packageSha256 === digest && candidate.activationAuthorized === false &&
        [candidate.currentSchema, candidate.targetSchema].every((schema) => Number.isSafeInteger(schema) && schema >= 0)) {
      verified.push(candidate);
    }
  }
  return { registered: registered.length, verified };
}

function report(week: Week, coalesced: number, facts: ReturnType<typeof readWeek>, upgrades: Awaited<ReturnType<typeof readUpgrades>>) {
  const { adoption, candidates, delegation, sources, settings } = facts;
  function checks(operation: string) {
    const count = settings.find((row) => row.operation === operation);
    if (!count) return unknown;
    return `已核验 ${count.verified}${operation === 'repair_network' ? `，已修复 ${count.repaired}` : ''}，复核未过 ${count.unverified}，待核验 ${count.pending}`;
  }
  const lines = [
    `周维护 ${week.start.slice(0, 10)} 至 ${week.end.slice(0, 10)}（UTC 截止 ${week.end.slice(11, 16)}）${coalesced ? `，另有 ${coalesced} 个合并时点` : ''}`,
    `升级候选：${upgrades.registered ? `已验签 ${upgrades.verified.length}，待核验 ${upgrades.registered - upgrades.verified.length}` : unknown}`,
    `标准：采纳 ${adoption?.total ?? 0}，新增待复核候选 ${candidates.count}`,
    `委托：新增 ${delegation.created}，暂停 ${delegation.paused}，恢复 ${delegation.resumed}，停止 ${delegation.stopped}`,
    `来源：${sources.successes || sources.failures ? `成功 ${sources.successes}，异常 ${sources.failures}` : unknown}`,
    `网络：${checks('repair_network')}`,
    `备份：${checks('start_backup')}`,
  ];
  let summary = lines.join('\n');
  function include(detail: string) {
    if (summary.length + detail.length + 1 <= summaryLimit) summary += `\n${detail}`;
  }
  if (adoption) {
    const reference = /^fact_[a-f0-9]{24}$/u.test(adoption.fact_id) ? ` ${adoption.fact_id}` : '';
    const score = adoption.holdout_total && adoption.holdout_correct !== null
      ? `${adoption.holdout_correct}/${adoption.holdout_total}` : unknown;
    include(`重点标准${reference}，版本 ${adoption.base_version ?? unknown} → ${adoption.active_version}，留出 ${score}，基准 ${adoption.baseline_correct ?? unknown}`);
  }
  for (const candidate of upgrades.verified) {
    include(`${candidate.packageSha256}（schema ${candidate.currentSchema} → ${candidate.targetSchema}）`);
  }
  return summary;
}

export function createWeeklyMaintenance(db: SqliteDatabase, now: () => Date, options: WeeklyMaintenanceOptions) {
  const lifetime = createTaskLifetime(options.signal);
  const { signal, run, stop, join, errors } = lifetime;
  const scope = { account: options.scope.accountId, domains: JSON.stringify(options.scope.domains), device: options.scope.deviceId };
  const bounded = () => AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const { hub } = options;
  let started = false;
  let timer: NodeJS.Timeout | undefined;
  async function tick() {
    if (signal.aborted) return;
    const job = await hub.claim(WEEKLY_MAINTENANCE_WORKER, bounded());
    if (!job || signal.aborted) return;
    if (job.rule.name !== WEEKLY_MAINTENANCE_RULE || !Number.isSafeInteger(job.run) || job.run < 1 || !job.token) {
      throw new Error('WEEKLY_MAINTENANCE_JOB_INVALID');
    }
    const { run: id, token } = job;
    async function finish(result: Parameters<typeof hub.result>[2]) {
      for (const attempt of [1, 2]) {
        if (signal.aborted) return;
        options.assertCurrent?.();
        try {
          await hub.result(id, token, result, bounded());
          return;
        } catch (error) {
          if (attempt === 2 && !signal.aborted) throw error;
        }
      }
    }
    const slots = [...new Set(hubScheduleSlots(job) ?? [])].sort();
    const end = slots.at(-1);
    if (!end || Date.parse(end) > +now()) return finish({ outcome: 'nothing', summary: 'invalid weekly schedule' });
    if (job.cancelled || (await hub.heartbeat(WEEKLY_MAINTENANCE_WORKER, id, bounded())).includes(id)) {
      return finish({ outcome: 'cancelled' });
    }
    if (signal.aborted) return;
    options.assertCurrent?.();
    const week = { ...scope, start: new Date(Date.parse(end) - weekMs).toISOString(), end };
    let summary: string;
    try {
      const upgrades = await readUpgrades(options.upgrades, signal);
      if (signal.aborted) return;
      options.assertCurrent?.();
      summary = report(week, slots.length - 1, readWeek(db, week), upgrades);
    } catch (error) {
      if (signal.aborted) return;
      await finish({ outcome: 'failed', error: 'WEEKLY_MAINTENANCE_READ_FAILED' });
      throw error;
    }
    if (signal.aborted) return;
    const cancelled = (await hub.heartbeat(WEEKLY_MAINTENANCE_WORKER, id, bounded())).includes(id);
    await finish(cancelled ? { outcome: 'cancelled' } : { outcome: 'done', summary });
  }
  async function pollOnce() {
    try { await tick(); }
    catch (error) { if (!signal.aborted) throw error; }
  }
  function start() {
    if (started || signal.aborted) return;
    started = true;
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    function poll(wait: number) {
      if (signal.aborted) return;
      timer = setTimeout(() => {
        void run(pollOnce).catch(() => {}).finally(() => poll(5000));
      }, wait);
      timer.unref();
    }
    poll(0);
  }
  return { start, stop, join, errors, get active() { return lifetime.active; } };
}
