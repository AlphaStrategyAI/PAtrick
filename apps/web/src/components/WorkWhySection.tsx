import { useEffect, useState } from 'react';
import type { WorkWhyDto } from '../api/client.js';
import { useService } from '../api/query.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import './workspace.css';

const COPY = {
  zh: {
    heading: '因果链路与模型花费 (/why)',
    quotaTitle: '模型额度已用尽 (QUOTA_EXCEEDED)',
    quotaDesc: '本次任务在调用外部大模型时收到额度不足响应。v2-lite 已移除执行前硬预算预留，可充值配额或切换备用模型/后端后重试。',
    loading: '正在加载因果链路...',
    empty: '暂无可展示的因果审计轨迹或模型花费明细。',
    causalityTitle: '因果审计轨迹',
    hubEventsTitle: '内核 Passes 因果事件',
    spendTitle: '本次任务 Spend 统计',
    calls: '调用次数',
    tokens: '总 Tokens',
    cost: '费用 ($)',
  },
  en: {
    heading: 'Causality Chain & Model Spend (/why)',
    quotaTitle: 'Model Quota Exceeded (QUOTA_EXCEEDED)',
    quotaDesc: 'Model execution hit an upstream quota limit. With pre-execution hard reservations removed, replenish quota or switch model/backend and retry.',
    loading: 'Loading causal trace...',
    empty: 'No causal trace or spend records recorded for this work item yet.',
    causalityTitle: 'Causal Trace Entries',
    hubEventsTitle: 'Engine Passes Events',
    spendTitle: 'Work Spend Summary',
    calls: 'Calls',
    tokens: 'Total Tokens',
    cost: 'Cost ($)',
  },
} as const;

function formatUsdMicros(micros: number): string {
  return (micros / 1_000_000).toFixed(4);
}

export function WorkWhySection({ workId, initialWhy }: { workId: string; initialWhy?: WorkWhyDto }) {
  const { locale } = useLocale();
  const copy = COPY[locale];
  const service = useService() as { api?: ReturnType<typeof useService>['api'] } | null;
  const api = service?.api;
  const hasApi = Boolean(api && typeof api.readWorkWhy === 'function');

  const [why, setWhy] = useState<WorkWhyDto | null>(initialWhy ?? null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!api || typeof api.readWorkWhy !== 'function') return;
    let active = true;
    setLoading(true);
    void api.readWorkWhy(workId)
      .then((res) => {
        if (active) setWhy(res);
      })
      .catch(() => {
        // Optional endpoint for environments running without embedded why data.
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, workId]);

  if (!hasApi && !initialWhy) return null;

  const quotaEntry = why?.entries.find((e) => e.detail?.code === 'QUOTA_EXCEEDED' || e.kind === 'quota_exceeded');
  const quotaSpend = why?.spend.recent.find((row) => row.status === 'quota_exceeded');
  const quotaExceeded = Boolean(
    quotaEntry
    || quotaSpend
    || (why?.spend.totals.quota_exceeded_calls ?? 0) > 0,
  );
  const quotaDetail = quotaSpend?.error_message
    ?? (typeof quotaEntry?.summary === 'string' ? quotaEntry.summary : null);

  return (
    <section className="card" data-testid="work-why-panel">
      <h3>{copy.heading}</h3>

      {quotaExceeded && (
        <div className="quota-alert" role="alert" data-testid="quota-exceeded-banner">
          <strong>{copy.quotaTitle}</strong>
          <p>{copy.quotaDesc}</p>
          {quotaDetail && <p><code>{quotaDetail}</code></p>}
        </div>
      )}

      {loading && <p>{copy.loading}</p>}

      {!loading && (!why || (why.entries.length === 0 && why.hub_events.length === 0 && why.spend.totals.calls === 0)) && (
        <p>{copy.empty}</p>
      )}

      {why && why.spend.totals.calls > 0 && (
        <div className="diff-stats" data-testid="work-why-spend">
          <span>{copy.spendTitle}:</span>
          <span>{copy.calls}: {why.spend.totals.calls}</span>
          <span>{copy.tokens}: {why.spend.totals.total_tokens}</span>
          <span>{copy.cost}: ${formatUsdMicros(why.spend.totals.cost_micros)}</span>
        </div>
      )}

      {why && why.entries.length > 0 && (
        <div>
          <h4>{copy.causalityTitle}</h4>
          <ol>
            {why.entries.map((entry) => (
              <li key={entry.trace_id}>
                <strong>{entry.kind}</strong> ({entry.actor}) · gen {entry.generation}: {entry.summary}
                {' · '}
                <time dateTime={entry.created_at}>{entry.created_at}</time>
              </li>
            ))}
          </ol>
        </div>
      )}

      {why && why.hub_events.length > 0 && (
        <div>
          <h4>{copy.hubEventsTitle}</h4>
          <ol>
            {why.hub_events.map((ev) => (
              <li key={`${ev.event_id}-${ev.hub_event}`}>
                <code>{ev.kind}</code> root={ev.root} cause={ev.cause} gen={ev.generation} hops={ev.hops}
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
