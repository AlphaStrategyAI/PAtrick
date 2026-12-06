import { Link } from 'react-router';
import { asClientError, useScopedSnapshot } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { WorkWhySection } from '../../components/WorkWhySection.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate } from '../../i18n/locale.js';
import { decisionPath } from '../decisions/paths.js';
import {
  parseTimeline,
  parseWork,
  parseWorkDelivery,
  safeGithubPrUrl,
  type WorkDelivery,
  type WorkDeliveryOutcome,
} from './contracts.js';
import { useT15 } from './messages.js';
import { WorkControls } from './WorkControls.js';
import { WorkScopeApproval } from './WorkScopeApproval.js';

const activity = {
  'work.requested': 'workRequested', 'question.bound': 'questionBound', 'answer.verified': 'answerVerified',
  'evidence.ready': 'evidenceReady', 'effect.uncertain': 'effectUncertain', 'work.delivered': 'delivered',
  'outcome.observed': 'outcomeObserved',
} as const;

function isWorkDelivery(value: unknown): value is WorkDelivery {
  return Boolean(value && typeof value === 'object' && 'pr_url' in value && 'remote_number' in value);
}

function outcomeLabel(locale: string, outcome: WorkDeliveryOutcome): string {
  if (locale === 'zh') {
    switch (outcome) {
      case 'accepted': return '已接受（已合并）';
      case 'rejected': return '已拒绝（已关闭）';
      case 'rework': return '需返工（已变更）';
      case 'failure': return '失败';
      case 'unknown': return '观察中';
    }
  }
  switch (outcome) {
    case 'accepted': return 'Accepted (merged)';
    case 'rejected': return 'Rejected (closed)';
    case 'rework': return 'Rework requested';
    case 'failure': return 'Failed';
    case 'unknown': return 'Observing';
  }
}

export function WorkDetail({ workId }: { workId: string }) {
  const t = useT15();
  const { locale } = useLocale();
  const zh = locale === 'zh';
  const work = useScopedSnapshot('getWork', { id: workId }, parseWork, { projection: true, refetchInterval: 2000 });
  const current = work.data?.data;
  const matches = current?.work_id === workId;
  const timeline = useScopedSnapshot('getWorkTimeline', { id: workId }, parseTimeline, { projection: true, enabled: matches });
  const deliverySnapshot = useScopedSnapshot(
    'getWorkDelivery',
    { id: workId, generation: current?.generation ?? 0 },
    parseWorkDelivery,
    { enabled: matches, refetchInterval: 5000 },
  );
  if (work.error) return <LocalizedError code={asClientError(work.error).code} onRetry={() => void work.refetch()} />;
  if (!current) return <p role="status">{t.unknown}</p>;
  if (!matches) return <LocalizedError code="INVALID_RESPONSE" />;
  const rawDelivery = deliverySnapshot.data?.data;
  const delivery = isWorkDelivery(rawDelivery) ? rawDelivery : (current.delivery ?? null);
  const sourceLocator = delivery?.source_locator ?? current.source_locator ?? null;
  const prUrl = delivery?.pr_url ? safeGithubPrUrl(delivery.pr_url) : null;
  const prNumber = delivery?.remote_number ?? null;
  const repoSlug = delivery?.repo_owner && delivery?.repo_name
    ? `${delivery.repo_owner}/${delivery.repo_name}` : null;

  return <>
    <section className="card" aria-label={t.viewWork}>
      <h2 data-testid="work-id">{current.work_id}</h2>
      <p>{t[current.state]}</p>
      {work.data?.freshness !== 'fresh' && <p role="status">{t.snapshot}</p>}
      <dl>
        <dt>{t.generation}</dt><dd>{current.generation}</dd>
        {sourceLocator && <><dt>{zh ? '来源文件' : 'Source'}</dt><dd data-testid="work-source-locator"><code>{sourceLocator}</code></dd></>}
        {current.attempt_ids.length > 0 && <><dt>{t.attempts}</dt><dd>{current.attempt_ids.join(', ')}</dd></>}
        {current.delivery_id && <><dt>{t.delivery}</dt><dd>{current.delivery_id}</dd></>}
        {prUrl && prNumber !== null && <>
          <dt>{zh ? '拉取请求' : 'Pull Request'}</dt>
          <dd>
            <a data-testid="work-pr-link" href={prUrl} target="_blank" rel="noopener noreferrer">
              {zh ? `在 GitHub 查看 PR #${prNumber}` : `View Pull Request #${prNumber} on GitHub`}
            </a>
            {repoSlug && <> · <code>{repoSlug}</code></>}
            {delivery?.branch && <> · <code>{delivery.branch}</code></>}
          </dd>
        </>}
        {delivery?.outcome && <>
          <dt>{zh ? '观察结果' : 'Observed outcome'}</dt>
          <dd data-testid="work-pr-outcome">
            {outcomeLabel(locale, delivery.outcome)}
            {delivery.outcome_observed_at && <> · <time dateTime={delivery.outcome_observed_at}>
              {formatDate(locale, delivery.outcome_observed_at)}
            </time></>}
          </dd>
        </>}
      </dl>
      {current.state !== 'delivered' && <WorkControls workId={workId} generation={current.generation}
        refreshWork={() => { void work.refetch(); void timeline.refetch(); void deliverySnapshot.refetch?.(); }} />}
      {current.question_id && <Link to={decisionPath(current.question_id, current.work_id)}>
        {t.originalQuestion} {current.question_id}
      </Link>}
    </section>
    <WorkScopeApproval workId={workId} generation={current.generation} />
    <section className="card">
      <h2>{t.timeline}</h2>
      {timeline.error && <LocalizedError code={asClientError(timeline.error).code} onRetry={() => void timeline.refetch()} />}
      {timeline.data && (timeline.data.data.items.length > 0 ? <ol>
        {timeline.data.data.items.map((entry) => <li key={entry.event_id}>
          {Object.hasOwn(activity, entry.type) ? t[activity[entry.type as keyof typeof activity]] : t.unknownEvent}
          {' · '}<time dateTime={entry.at}>{formatDate(locale, entry.at)}</time>
        </li>)}
      </ol> : <p>{t.emptyTimeline}</p>)}
    </section>
    <WorkWhySection workId={workId} />
  </>;
}
