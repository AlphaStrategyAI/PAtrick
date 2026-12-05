import { useEffect, useRef, useState } from 'react';
import { delegationProposalSchema } from '@patrick/contracts/resources';
import { ClientError, isRecentAuthError } from '../../api/client.js';
import { asClientError, useService } from '../../api/query.js';
import { Dialog, LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate, type MessageKey } from '../../i18n/locale.js';
import { record, string } from '../edits/support.js';

type Status = 'active' | 'paused' | 'stopped';
export type Preview = { id: string; revision: number; status: Status; requested: Status };
type Prepared = ReturnType<typeof delegationProposalSchema.parse>;
type ReauthPhase = 'stage' | 'confirm';
type PasskeyError = Extract<MessageKey, 'session.passkeyUnavailable' | 'session.passkeySignInFailed'>;
const actions = { active: 'resume', paused: 'pause', stopped: 'stop' } as const;
const statusKeys = { active: 'delegations.active', paused: 'delegations.paused', stopped: 'delegations.stopped' } as const;

export function ControlPreview({ preview, onClose, onApplied }: { preview: Preview; onClose: () => void; onApplied: () => void }) {
  const { api, callerId, localConfirmAvailable = false } = useService();
  const { t, locale } = useLocale();
  const zh = locale === 'zh';
  const [prepared, setPrepared] = useState<Prepared>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reauthPhase, setReauthPhase] = useState<ReauthPhase | null>(null);
  const [passkeyError, setPasskeyError] = useState<PasskeyError>();
  const pending = useRef(false);
  const exact = useRef<{ challenge?: string; stage?: string; confirm?: string; apply?: string }>({});
  const abort = useRef<AbortController>(null);
  useEffect(() => {
    const lifecycle = new AbortController();
    abort.current = lifecycle;
    return () => lifecycle.abort();
  }, []);

  async function explicitly(action: (signal: AbortSignal) => Promise<void>, phase?: ReauthPhase) {
    const signal = abort.current?.signal;
    if (!signal || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    setPasskeyError(undefined);
    try { await action(signal); } catch (cause) {
      if (!signal.aborted) {
        const failure = asClientError(cause);
        if (phase && isRecentAuthError(failure)) {
          setReauthPhase(phase);
        } else {
          setError(failure.code);
        }
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function read(id: string, signal: AbortSignal) {
    const response = await api.read('getDelegationProposal', { id }, { signal });
    const result = delegationProposalSchema.parse(response.data);
    if (result.proposal_id !== id || result.mandate_id !== preview.id || result.mandate_revision !== preview.revision ||
        result.before !== preview.status || result.change.action !== actions[preview.requested]) {
      throw new ClientError('INVALID_RESPONSE');
    }
    return result;
  }

  async function stage(signal: AbortSignal): Promise<Prepared> {
    const keys = exact.current;
    if (!keys.challenge) keys.challenge = string(record(await api.write('createAuthChallenge', {}, { rp_id: window.location.hostname }, { signal })).challenge_id);
    const accepted = await api.command('controlDelegation', { id: preview.id }, {
      client_request_id: keys.stage ??= crypto.randomUUID(), expected_revision: preview.revision,
      payload: { type: actions[preview.requested], challenge_id: keys.challenge },
    }, { signal });
    const path = /^\/api\/v1\/delegation-proposals\/(dprop_[0-9a-f-]+)$/u.exec(accepted.receipt_url);
    if (!path) throw new ClientError('INVALID_RESPONSE');
    const staged = await read(path[1], signal);
    signal.throwIfAborted();
    setPrepared(staged);
    return staged;
  }

  async function confirmProposal(target: Prepared, signal: AbortSignal) {
    const keys = exact.current;
    const challenge = keys.challenge;
    if (!challenge || target.state !== 'staged') return;
    const accepted = await api.command('confirmControlProposal', { id: target.proposal_id }, {
      client_request_id: keys.confirm ??= crypto.randomUUID(), expected_revision: target.base_revision,
      payload: { proposal_hash: target.proposal_hash, challenge_id: challenge },
    }, { signal });
    const confirmation = record((await api.read('getCommand', { id: accepted.command_id }, { signal })).data);
    const controlReceiptId = string(confirmation.control_receipt_id);
    if (confirmation.command_id !== accepted.command_id || confirmation.resource_id !== target.proposal_id ||
        confirmation.operation !== 'confirmControlProposal') throw new ClientError('INVALID_RESPONSE');
    await api.command('applyDelegationProposal', { id: target.proposal_id }, {
      client_request_id: keys.apply ??= crypto.randomUUID(), expected_revision: preview.revision,
      payload: { control_receipt_id: controlReceiptId },
    }, { signal });
    const applied = await read(target.proposal_id, signal);
    if (applied.state !== 'applied' || applied.result?.control_receipt_id !== controlReceiptId || applied.result.status !== preview.requested) {
      throw new ClientError('INVALID_RESPONSE');
    }
    signal.throwIfAborted();
    setPrepared(applied);
    onApplied();
  }

  async function confirmAndApply(signal: AbortSignal) {
    if (!prepared) return;
    await confirmProposal(prepared, signal);
  }

  async function resumeAfterReauth(phase: ReauthPhase, signal: AbortSignal) {
    setReauthPhase(null);
    exact.current = {};
    setPrepared(undefined);
    const staged = await stage(signal);
    if (phase === 'confirm' && staged.state === 'staged') {
      await confirmProposal(staged, signal);
    }
  }

  async function confirmLocally(phase: ReauthPhase, signal: AbortSignal) {
    await api.confirmLocalSession({ signal });
    await resumeAfterReauth(phase, signal);
  }

  async function reauthenticatePasskey(phase: ReauthPhase, signal: AbortSignal) {
    if (!callerId) {
      setPasskeyError('session.passkeySignInFailed');
      return;
    }
    try {
      await api.reauthenticateWithPasskey(callerId, { signal });
    } catch (cause) {
      if (!signal.aborted) {
        setPasskeyError(asClientError(cause).code === 'PASSKEY_UNAVAILABLE'
          ? 'session.passkeyUnavailable' : 'session.passkeySignInFailed');
      }
      return;
    }
    await resumeAfterReauth(phase, signal);
  }

  return <Dialog title={t('delegations.preview')} onClose={() => { if (!pending.current) onClose(); }}>
    <p><code>{preview.id}</code> · {t('learning.revision')} {preview.revision}</p>
    <p>{t(statusKeys[preview.status])} → {t(statusKeys[preview.requested])}</p>
    {error && <LocalizedError code={error} />}
    {reauthPhase && (localConfirmAvailable ? <div aria-busy={busy} data-testid="local-confirm-prompt">
      <p role="alert">{zh ? '变更委托状态需要确认本机所有者身份，确认后将自动继续。' : 'Confirm as Local Owner to continue this delegation control.'}</p>
      <div className="actions">
        <button type="button" className="primary" data-testid="local-owner-confirm" disabled={busy}
          onClick={() => { void explicitly((signal) => confirmLocally(reauthPhase, signal), reauthPhase); }}>
          {zh ? '以本机所有者身份确认' : 'Confirm as Local Owner'}
        </button>
        <button type="button" disabled={busy} onClick={() => setReauthPhase(null)}>{t('button.cancel')}</button>
      </div>
    </div> : <div aria-busy={busy}>
      <p role="alert">{zh ? '请使用通行密钥重新验证以继续变更委托状态。' : 'Sign in again with a passkey to continue this delegation control.'}</p>
      {passkeyError && <p role="alert">{t(passkeyError)}</p>}
      {busy && <p role="status">{t('session.passkeyPending')}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy}
          onClick={() => { void explicitly((signal) => reauthenticatePasskey(reauthPhase, signal), reauthPhase); }}>
          {t('session.passkeySignIn')}
        </button>
        <button type="button" disabled={busy} onClick={() => setReauthPhase(null)}>{t('button.cancel')}</button>
      </div>
    </div>)}
    {!prepared && <p>{t('delegations.confirmationUnavailable')}</p>}
    {prepared && <>
      <p>{t('delegations.exactProposal')} <code data-testid="delegation-proposal-hash">{prepared.proposal_hash}</code></p>
      <p>{t('delegations.expires')} <time dateTime={prepared.expires_at}>{formatDate(locale, prepared.expires_at)}</time></p>
      {prepared.state === 'expired' && <p role="status">{t('delegations.expired')}</p>}
      {prepared.result && <>
        <p role="status">{t('delegations.applied')}{t(statusKeys[prepared.result.status])}</p>
        <p>{t('delegations.controlReceipt')} <code data-testid="delegation-control-receipt">{prepared.result.control_receipt_id}</code></p>
      </>}
    </>}
    <div className="actions">
      {!prepared && !reauthPhase && <button type="button" className="primary" disabled={busy}
        onClick={() => { void explicitly(async (signal) => { await stage(signal); }, 'stage'); }}>{t('delegations.stage')}</button>}
      {prepared?.state === 'staged' && !reauthPhase && <button type="button" className="primary" disabled={busy}
        onClick={() => { void explicitly(confirmAndApply, 'confirm'); }}>{t('delegations.confirmApply')}</button>}
      <button type="button" disabled={busy} onClick={onClose}>{t('button.cancel')}</button>
    </div>
  </Dialog>;
}
