import { useEffect, useState } from 'react';
import type { SpendSummaryDto } from '../api/client.js';
import { useService } from '../api/query.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import './workspace.css';

const COPY = {
  zh: {
    heading: '后验模型消耗明细 (spend_logs)',
    subtitle: 'v2-lite 采用直接执行与后验对账模式；额度不足时即时报错 QUOTA_EXCEEDED。',
    calls: '总调用数',
    okCalls: '成功',
    quotaCalls: '额度不足 (QUOTA_EXCEEDED)',
    tokens: '总 Tokens',
    cost: '累计费用 (USD)',
    colTime: '时间',
    colBackend: '后端 / 模型',
    colTokens: 'Tokens (In/Out)',
    colStatus: '状态',
    colCost: '费用 ($)',
    empty: '暂无 spend_logs 调用记录。',
  },
  en: {
    heading: 'Post-Hoc Model Spend Logs (spend_logs)',
    subtitle: 'v2-lite executes directly and records spend post-hoc; upstream quota exhaustion surfaces immediately as QUOTA_EXCEEDED.',
    calls: 'Calls',
    okCalls: 'OK',
    quotaCalls: 'Quota Exceeded',
    tokens: 'Total Tokens',
    cost: 'Total Cost (USD)',
    colTime: 'Time',
    colBackend: 'Backend / Model',
    colTokens: 'Tokens (In/Out)',
    colStatus: 'Status',
    colCost: 'Cost ($)',
    empty: 'No spend_logs entries recorded yet.',
  },
} as const;

export function SpendSummaryCard({ limit = 25, initialSummary }: { limit?: number; initialSummary?: SpendSummaryDto }) {
  const { locale } = useLocale();
  const copy = COPY[locale];
  const service = useService() as { api?: ReturnType<typeof useService>['api'] } | null;
  const api = service?.api;
  const hasApi = Boolean(api && typeof api.readSpendSummary === 'function');

  const [summary, setSummary] = useState<SpendSummaryDto | null>(initialSummary ?? null);

  useEffect(() => {
    if (!api || typeof api.readSpendSummary !== 'function') return;
    let active = true;
    void api.readSpendSummary({ limit })
      .then((res) => {
        if (active) setSummary(res);
      })
      .catch(() => {
        // Optional spend stats card; keep dashboard functional if unavailable.
      });
    return () => {
      active = false;
    };
  }, [api, limit]);

  if (!hasApi && !initialSummary) return null;

  return (
    <section className="card" data-testid="stats-spend-summary">
      <h3>{copy.heading}</h3>
      <p>{copy.subtitle}</p>

      {!summary || summary.totals.calls === 0 ? (
        <p>{copy.empty}</p>
      ) : (
        <>
          <div className="diff-stats">
            <span>{copy.calls}: {summary.totals.calls}</span>
            <span>{copy.okCalls}: {summary.totals.ok_calls}</span>
            <span>{copy.quotaCalls}: {summary.totals.quota_exceeded_calls}</span>
            <span>{copy.tokens}: {summary.totals.total_tokens}</span>
            <span>{copy.cost}: ${(summary.totals.cost_micros / 1_000_000).toFixed(4)}</span>
          </div>

          {summary.recent.length > 0 && (
            <table className="spend-table">
              <thead>
                <tr>
                  <th>{copy.colTime}</th>
                  <th>{copy.colBackend}</th>
                  <th>{copy.colTokens}</th>
                  <th>{copy.colStatus}</th>
                  <th>{copy.colCost}</th>
                </tr>
              </thead>
              <tbody>
                {summary.recent.map((row) => (
                  <tr key={row.spend_id}>
                    <td>{row.created_at}</td>
                    <td><code>{row.backend}</code> · {row.provider}/{row.model}</td>
                    <td>{row.input_tokens} / {row.output_tokens}</td>
                    <td>{row.error_code ?? row.status}</td>
                    <td>${(row.cost_micros / 1_000_000).toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
