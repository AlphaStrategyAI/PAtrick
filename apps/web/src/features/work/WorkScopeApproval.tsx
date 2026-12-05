import { useEffect, useRef, useState } from 'react';
import { workScopeProposalSchema, workScopeViewSchema, type workScopeReviewSchema } from '@patrick/contracts/resources';
import { ClientError, isRecentAuthError, type ApiClient } from '../../api/client.js';
import { asClientError, useScopedSnapshot, useService } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate, type MessageKey } from '../../i18n/locale.js';
import { record, string } from '../edits/support.js';

const en = {
  heading: 'Approval for this action', awaiting_approval: 'PR publication is waiting for approval.',
  approved: 'Approval applied. Publication is pending.', rejected: 'This action was rejected.',
  expired: 'Approval expired.', stale: 'The action changed. This preview is out of date.',
  blocked: 'This action is blocked.', delivered: 'Publication verified.',
  capability_insufficient: 'Current capability does not cover this action.',
  scope_unavailable: 'This target is outside the registered project scope.', dispatch_denied: 'Current delivery permissions or evidence do not allow this action.',
  action: 'Action', publishPr: 'Publish pull request', target: 'Repository and base branch', branch: 'Publication branch',
  project: 'Project', domain: 'Data domain', source: 'Source scope and revision', revisions: 'Base and proposed revisions',
  file: 'Proposed file change', add: 'New file', content: 'Review proposed PR and file contents', budget: 'Additional budget',
  once: 'Approve once', projectDecision: 'Delegate for this project', reject: 'Reject action', expiry: 'Project delegation expires',
  onceExpiry: 'One-time approval expires', confirmationExpiry: 'Confirm before', confirm: 'Confirm and apply',
  receipt: 'Control receipt', mandate: 'Project mandate', receiptExpiry: 'Authorization expires',
  signInAgain: 'Sign in again to continue this approval.',
  localConfirmPrompt: 'Confirm as Local Owner to continue this approval.',
  localConfirmAction: 'Confirm as Local Owner',
} as const;
const zh: Record<keyof typeof en, string> = {
  heading: '审批此操作', awaiting_approval: '发布拉取请求正在等待审批。', approved: '审批已生效，等待发布。',
  rejected: '此操作已拒绝。', expired: '审批已过期。', stale: '操作已变化，此预览已失效。',
  blocked: '此操作受阻。', delivered: '发布已核验。', capability_insufficient: '当前能力未覆盖此操作。',
  scope_unavailable: '此目标超出已登记的项目范围。', dispatch_denied: '当前交付权限或证据不允许此操作。',
  action: '操作', publishPr: '发布拉取请求', target: '仓库及目标分支', branch: '发布分支', project: '项目',
  domain: '资料域', source: '来源范围及修订', revisions: '基线和拟提交版本', file: '拟变更文件', add: '新文件',
  content: '核对拉取请求及文件内容', budget: '新增预算', once: '仅批准本次', projectDecision: '授予此项目委托',
  reject: '拒绝操作', expiry: '项目委托有效期', onceExpiry: '一次许可有效期', confirmationExpiry: '确认截止时间',
  confirm: '确认并应用', receipt: '可信控制回执', mandate: '项目委托', receiptExpiry: '授权有效期',
  signInAgain: '请重新登录以继续本次审批。',
  localConfirmPrompt: '需要确认本机所有者身份以继续本次审批。',
  localConfirmAction: '以本机所有者身份确认',
};
type Review = ReturnType<typeof workScopeReviewSchema.parse>;
type Proposal = ReturnType<typeof workScopeProposalSchema.parse>;
type ScopeView = ReturnType<typeof workScopeViewSchema.parse>;
type Selection = { decision: 'once' | 'reject' } | { decision: 'project'; expires_at: string };
type Attempt = { selection: Selection; challenge?: string; stage?: string; confirm?: string; apply?: string };
type PasskeyError = Extract<MessageKey, 'session.passkeyUnavailable' | 'session.passkeySignInFailed'>;

async function readProposal(api: ApiClient, review: Review, id: string, selection: Selection, signal: AbortSignal) {
  const next = workScopeProposalSchema.parse((await api.read('getWorkScopeProposal', { id }, { signal })).data);
  if (next.proposal_id !== id || next.work_id !== review.work_id || next.generation !== review.generation
    || next.preview_hash !== review.preview_hash || next.decision !== selection.decision
    || (selection.decision === 'project' && next.authorization_expires_at !== selection.expires_at)) {
    throw new ClientError('INVALID_RESPONSE');
  }
  return next;
}

export async function stageScopeApproval(api: ApiClient, review: Review, attempt: Attempt, signal: AbortSignal) {
  if (!attempt.challenge) attempt.challenge = string(record(await api.write('createAuthChallenge', {},
    { rp_id: globalThis.location.hostname }, { signal })).challenge_id);
  const accepted = await api.command('stageWorkScopeApproval', { id: review.work_id }, {
    client_request_id: attempt.stage ??= crypto.randomUUID(), expected_revision: review.work_revision,
    payload: { ...attempt.selection, generation: review.generation, preview_hash: review.preview_hash, challenge_id: attempt.challenge },
  }, { signal });
  const id = /^\/api\/v1\/work-scope-proposals\/(wsp_[0-9a-f-]+)$/.exec(accepted.receipt_url)?.[1];
  if (!id) throw new ClientError('INVALID_RESPONSE');
  return readProposal(api, review, id, attempt.selection, signal);
}

export function ScopeApprovalSignIn({ busy, error, localConfirmAvailable = false, onLocalConfirm, onSignIn, onCancel }: {
  busy: boolean;
  error?: PasskeyError;
  localConfirmAvailable?: boolean;
  onLocalConfirm?: () => void;
  onSignIn: () => void;
  onCancel: () => void;
}) {
  const { locale, t } = useLocale();
  const copy = locale === 'zh' ? zh : en;
  if (localConfirmAvailable && onLocalConfirm) {
    return <div aria-busy={busy} data-testid="local-confirm-prompt">
      <p role="alert">{copy.localConfirmPrompt}</p>
      <div className="actions">
        <button type="button" className="primary" data-testid="local-owner-confirm" disabled={busy} onClick={onLocalConfirm}>
          {copy.localConfirmAction}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>{t('button.cancel')}</button>
      </div>
    </div>;
  }
  return <div aria-busy={busy}>
    <p role="alert">{copy.signInAgain}</p>
    {error && <p role="alert">{t(error)}</p>}
    {busy && <p role="status">{t('session.passkeyPending')}</p>}
    <div className="actions">
      <button type="button" className="primary" disabled={busy} onClick={onSignIn}>{t('session.passkeySignIn')}</button>
      <button type="button" disabled={busy} onClick={onCancel}>{t('button.cancel')}</button>
    </div>
  </div>;
}

export function WorkScopeApproval({ workId, generation }: { workId: string; generation: number }) {
  const { scopeOperations } = useService();
  const { locale } = useLocale();
  const copy = locale === 'zh' ? zh : en;
  const owner = scopeOperations.includes('owner');
  const access = useScopedSnapshot('getWorkScopeApproval', { id: workId, generation }, workScopeViewSchema.parse,
    { enabled: owner, refetchInterval: 5000 });
  const current = access.data?.data;
  if (!owner) return null;
  if (access.error) return <LocalizedError code={asClientError(access.error).code} onRetry={() => void access.refetch()} />;
  if (!current || current.state === 'none' || current.state === 'authorized' || (current.state === 'delivered' && !current.result)) return null;
  const { review, result } = current;
  const needsDecision = current.state === 'awaiting_approval' || current.state === 'expired';
  return <section className="card" aria-label={copy.heading}>
    <h2>{copy.heading}</h2>
    <p role="status">{current.reason ? copy[current.reason] : copy[current.state]}</p>
    {result && <dl>
      <dt>{copy.receipt}</dt><dd><code>{result.control_receipt_id}</code></dd>
      {result.mandate_id && <><dt>{copy.mandate}</dt><dd><code>{result.mandate_id}</code></dd></>}
      {result.authorization_expires_at && <><dt>{copy.receiptExpiry}</dt><dd><time dateTime={result.authorization_expires_at}>
        {formatDate(locale, result.authorization_expires_at)}</time></dd></>}
    </dl>}
    {needsDecision && review && review.work_id === workId && review.generation === generation && <>
      <dl className="work-scope-diff">
        <dt>{copy.action}</dt><dd>{copy.publishPr}</dd>
        <dt>{copy.project}</dt><dd><code>{review.project_id}</code></dd>
        <dt>{copy.domain}</dt><dd>{review.data_domain}</dd>
        <dt>{copy.source}</dt><dd><code>{review.source_target}</code> · <code>{review.source_revision}</code></dd>
        <dt>{copy.target}</dt><dd><code>{review.target.owner}/{review.target.repo} · {review.target.base_ref}</code></dd>
        <dt>{copy.branch}</dt><dd><code>{review.target.branch}</code></dd>
        <dt>{copy.revisions}</dt><dd><code>{review.base_revision} → {review.head_revision}</code></dd>
        <dt>{copy.file}</dt><dd><code>{review.path}</code> · {review.before ?? copy.add} → <code>{review.after}</code></dd>
        <dt>{copy.budget}</dt><dd>{review.additional_budget_micros}</dd>
        <dt>{copy.onceExpiry}</dt><dd><time dateTime={review.authorization_expires_at}>
          {formatDate(locale, review.authorization_expires_at)}</time></dd>
      </dl>
      <details>
        <summary>{copy.content}</summary>
        <p><strong>{review.title}</strong></p>
        <p>{review.body}</p>
        <pre className="work-scope-content">{review.content}</pre>
      </details>
      <ScopeDecisionForm key={review.preview_hash} review={review} observedAt={access.data?.as_of}
        refresh={async () => (await access.refetch({ throwOnError: true })).data?.data} />
    </>}
  </section>;
}

function ScopeDecisionForm({ review, observedAt, refresh }: {
  review: Review; observedAt?: string; refresh: () => Promise<ScopeView | undefined>;
}) {
  const { api, callerId, localConfirmAvailable = false } = useService();
  const { locale, t } = useLocale();
  const copy = locale === 'zh' ? zh : en;
  const [expiry, setExpiry] = useState('');
  const [prepared, setPrepared] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [signInRequired, setSignInRequired] = useState(false);
  const [passkeyError, setPasskeyError] = useState<PasskeyError>();
  const running = useRef(false);
  const lifecycle = useRef<AbortController>(null);
  const keys = useRef<Attempt | null>(null);
  const retryPhase = useRef<'stage' | 'confirm'>('stage');
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    return () => controller.abort();
  }, []);

  async function send(run: (signal: AbortSignal) => Promise<void>) {
    const signal = lifecycle.current?.signal;
    if (!signal || running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try { await run(signal); }
    catch (cause) {
      if (signal.aborted) return;
      const failure = asClientError(cause);
      if (isRecentAuthError(failure)) {
        setSignInRequired(true);
      } else setError(failure.code);
    }
    finally {
      running.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function stage(selection: Selection, signal: AbortSignal): Promise<Proposal> {
    retryPhase.current = 'stage';
    if (JSON.stringify(keys.current?.selection) !== JSON.stringify(selection)) keys.current = { selection };
    const next = await stageScopeApproval(api, review, keys.current!, signal);
    signal.throwIfAborted();
    setPrepared(next);
    if (next.state === 'applied') await refresh();
    return next;
  }

  async function confirmProposal(target: Proposal, signal: AbortSignal) {
    retryPhase.current = 'confirm';
    const attempt = keys.current;
    if (target.state !== 'staged' || !attempt?.challenge) return;
    const id = target.proposal_id;
    const current = await readProposal(api, review, id, attempt.selection, signal);
    signal.throwIfAborted();
    if (current.state !== 'staged') {
      setPrepared(current);
      if (current.state === 'applied') await refresh();
      return;
    }
    const accepted = await api.command('confirmControlProposal', { id }, {
      client_request_id: attempt.confirm ??= crypto.randomUUID(), expected_revision: current.base_revision,
      payload: { proposal_hash: current.proposal_hash, challenge_id: attempt.challenge },
    }, { signal });
    const confirmation = record((await api.read('getCommand', { id: accepted.command_id }, { signal })).data);
    const receipt = string(confirmation.control_receipt_id);
    if (confirmation.command_id !== accepted.command_id || confirmation.resource_id !== id || confirmation.operation !== 'confirmControlProposal') {
      throw new ClientError('INVALID_RESPONSE');
    }
    const applied = await api.command('applyWorkScopeApproval', { id }, {
      client_request_id: attempt.apply ??= crypto.randomUUID(), expected_revision: review.work_revision,
      payload: { control_receipt_id: receipt },
    }, { signal });
    if (applied.receipt_url !== '/api/v1/work-scope-proposals/' + id) throw new ClientError('INVALID_RESPONSE');
    const observed = await readProposal(api, review, id, attempt.selection, signal);
    if (observed.state !== 'applied' || observed.result?.control_receipt_id !== receipt || observed.result.decision !== target.decision) {
      throw new ClientError('INVALID_RESPONSE');
    }
    signal.throwIfAborted();
    setPrepared(observed);
    await refresh();
  }

  async function confirm(signal: AbortSignal) {
    if (!prepared) return;
    await confirmProposal(prepared, signal);
  }

  function clearDecision() {
    keys.current = null;
    retryPhase.current = 'stage';
    setPrepared(undefined);
    setError(undefined);
    setSignInRequired(false);
    setPasskeyError(undefined);
  }

  async function continueAfterReauth(selection: Selection, phase: 'stage' | 'confirm', signal: AbortSignal) {
    const latest = await refresh();
    signal.throwIfAborted();
    clearDecision();
    if ((latest?.state !== 'awaiting_approval' && latest?.state !== 'expired')
      || latest.review?.preview_hash !== review.preview_hash || latest.review.work_revision !== review.work_revision) {
      throw new ClientError('VALIDATION_STALE');
    }
    const staged = await stage(selection, signal);
    if (phase === 'confirm' && staged.state === 'staged') {
      await confirmProposal(staged, signal);
    }
  }

  async function confirmLocally(signal: AbortSignal) {
    const selection = keys.current?.selection;
    const phase = retryPhase.current;
    if (!selection) throw new ClientError('INVALID_RESPONSE');
    await api.confirmLocalSession({ signal });
    await continueAfterReauth(selection, phase, signal);
  }

  async function signInAgain(signal: AbortSignal) {
    const selection = keys.current?.selection;
    const phase = retryPhase.current;
    if (!selection || !callerId) throw new ClientError('INVALID_RESPONSE');
    setPasskeyError(undefined);
    try {
      await api.reauthenticateWithPasskey(callerId, { signal });
    } catch (cause) {
      if (!signal.aborted) setPasskeyError(asClientError(cause).code === 'PASSKEY_UNAVAILABLE'
        ? 'session.passkeyUnavailable' : 'session.passkeySignInFailed');
      return;
    }
    await continueAfterReauth(selection, phase, signal);
  }

  const choices = { once: copy.once, project: copy.projectDecision, reject: copy.reject };
  const expired = prepared?.state === 'expired' ||
    (prepared?.state === 'staged' && observedAt !== undefined && prepared.expires_at <= observedAt);
  const confirmable = prepared?.state === 'staged' && !expired;
  return <>
    {error && <LocalizedError code={error} />}
    {signInRequired ? <ScopeApprovalSignIn busy={busy} error={passkeyError}
      localConfirmAvailable={localConfirmAvailable}
      onLocalConfirm={localConfirmAvailable ? () => { void send(confirmLocally); } : undefined}
      onSignIn={() => { void send(signInAgain); }} onCancel={clearDecision} /> : !prepared ? <>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => { void send((signal) => stage({ decision: 'once' }, signal).then(() => {})); }}>{copy.once}</button>
        <button type="button" disabled={busy} onClick={() => { void send((signal) => stage({ decision: 'reject' }, signal).then(() => {})); }}>{copy.reject}</button>
      </div>
      <form className="actions" onSubmit={(event) => {
        event.preventDefault();
        const date = new Date(expiry);
        if (Number.isFinite(date.getTime())) void send((signal) => stage({ decision: 'project', expires_at: date.toISOString() }, signal).then(() => {}));
      }}>
        <label>{copy.expiry} <input type="datetime-local" required value={expiry} disabled={busy} onChange={(event) => setExpiry(event.target.value)} /></label>
        <button type="submit" disabled={busy}>{copy.projectDecision}</button>
      </form>
    </> : <>
      <p><strong>{choices[prepared.decision]}</strong>{prepared.authorization_expires_at && <> · <time dateTime={prepared.authorization_expires_at}>
        {formatDate(locale, prepared.authorization_expires_at)}</time></>}</p>
      {expired && <p role="status">{copy.expired}</p>}
      {confirmable && <p>{copy.confirmationExpiry} <time dateTime={prepared.expires_at}>{formatDate(locale, prepared.expires_at)}</time></p>}
      <div className="actions">
        {confirmable && <button type="button" className="primary" disabled={busy}
          onClick={() => { void send(confirm); }}>{copy.confirm}</button>}
        <button type="button" disabled={busy} onClick={clearDecision}>
          {t('button.cancel')}</button>
      </div>
    </>}
  </>;
}
