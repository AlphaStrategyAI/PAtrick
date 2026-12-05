import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { Json } from '@patrick/contracts/envelope';
import { settingsControlSchema, settingsRecoveryReceiptSchema, settingsValidationSchema } from '@patrick/contracts/resources';
import { isRecentAuthError } from '../../api/client.js';
import { asClientError, useService } from '../../api/query.js';
import { ConnectionWizard, LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate, type MessageKey } from '../../i18n/locale.js';
import { safeEnvelope } from './envelope.js';

type Target = { target: string; device: string | null; label?: string; status?: string; revision: number; input?: Json };
type Proof = ReturnType<typeof settingsValidationSchema.parse>;
type Proposal = ReturnType<typeof settingsControlSchema.parse> & { challengeId: string };
type ReauthPhase = 'prepare' | 'confirm';
type PasskeyError = Extract<MessageKey, 'session.passkeyUnavailable' | 'session.passkeySignInFailed'>;
const steps = ['settings.stepTarget', 'settings.stepValidation', 'settings.stepConfirmation'] as const satisfies readonly MessageKey[];

export function SettingsChangeWizard({ operation, targets, entryLabel, onChanged, receiptQuery, recoveryChangeId }: {
  operation: string; targets: Target[]; entryLabel: MessageKey; onChanged: () => void; receiptQuery?: Readonly<Record<string, string>>;
  recoveryChangeId?: string;
}) {
  const { api, scope, callerId, localConfirmAvailable = false, accessGeneration } = useService();
  const { t, locale } = useLocale();
  const zh = locale === 'zh';
  const [, setSearch] = useSearchParams();
  const queries = useQueryClient();
  const [step, setStep] = useState(0);
  const [selectedId, setSelectedId] = useState('');
  const [proof, setProof] = useState<Proof>();
  const [proposal, setProposal] = useState<Proposal>();
  const [error, setError] = useState<string>();
  const [reauthPhase, setReauthPhase] = useState<ReauthPhase | null>(null);
  const [passkeyError, setPasskeyError] = useState<PasskeyError>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const finalIds = useRef<{ confirm: string; apply: string } | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, [accessGeneration]);
  const selected = targets.find((target) => targetKey(target) === selectedId);
  const draft = selected && scope ? { operation, domain: scope.data_domain, target: selected.target,
    input: selected.input !== undefined ? selected.input : selected.device ? { device_id: selected.device } : null } : undefined;

  function reset(next = 0) {
    if (running.current) return;
    setStep(next);
    setProposal(undefined);
    setError(undefined);
    setReauthPhase(null);
    setPasskeyError(undefined);
    finalIds.current = undefined;
    if (!next) setProof(undefined);
  }

  async function run(action: (signal: AbortSignal) => Promise<void>, phase?: ReauthPhase) {
    const signal = lifetime.current?.signal;
    if (running.current || !signal || signal.aborted) return;
    running.current = true;
    setError(undefined);
    setPasskeyError(undefined);
    setBusy(true);
    try { await action(signal); }
    catch (cause: unknown) {
      if (!signal.aborted) {
        const failure = asClientError(cause);
        if (phase && isRecentAuthError(failure)) {
          setReauthPhase(phase);
        } else {
          setError(failure.code);
        }
      }
    } finally {
      running.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function validate(signal: AbortSignal): Promise<Proof | undefined> {
    if (!draft || !selected) return undefined;
    const payload = await safeEnvelope(draft, selected.revision);
    const data = await api.write('validateSettings', {}, payload, { signal }) as { data: Proof };
    signal.throwIfAborted();
    setProof(data.data);
    setStep(1);
    return data.data;
  }

  async function prepareWithProof(activeProof: Proof | undefined, signal: AbortSignal): Promise<Proposal | undefined> {
    if (!activeProof?.valid || !draft) return undefined;
    const auth = await api.write('createAuthChallenge', {}, { rp_id: window.location.hostname }, { signal }) as { challenge_id: string };
    const payload = await safeEnvelope({ draft, validation_id: activeProof.validation_id, challenge_id: auth.challenge_id }, activeProof.base_revision);
    const prepared = await api.write('prepareSettingsControl', {}, payload, { signal }) as { data: ReturnType<typeof settingsControlSchema.parse> };
    signal.throwIfAborted();
    finalIds.current = { confirm: crypto.randomUUID(), apply: crypto.randomUUID() };
    const nextProposal: Proposal = { ...prepared.data, challengeId: auth.challenge_id };
    setProposal(nextProposal);
    setStep(2);
    return nextProposal;
  }

  async function prepare(signal: AbortSignal) {
    await prepareWithProof(proof, signal);
  }

  async function confirmWith(activeProof: Proof | undefined, activeProposal: Proposal | undefined, signal: AbortSignal) {
    const ids = finalIds.current;
    if (!activeProposal || !activeProof || !draft || !ids) return;
    const accepted = await api.command('confirmControlProposal', { id: activeProposal.proposal_id }, {
      client_request_id: ids.confirm, expected_revision: activeProposal.base_revision,
      payload: { proposal_hash: activeProposal.proposal_hash, challenge_id: activeProposal.challengeId },
    }, { signal });
    const confirmation = await api.read('getCommand', { id: accepted.command_id }, { signal });
    const receiptId = confirmation.data && typeof confirmation.data === 'object' && 'control_receipt_id' in confirmation.data
      ? confirmation.data.control_receipt_id : undefined;
    if (typeof receiptId !== 'string') throw new Error('Malformed control receipt');
    const changePayload = { draft, validation_id: activeProof.validation_id, control_receipt_id: receiptId };
    let changeId: string;
    if (recoveryChangeId) {
      const recovered = await api.write('recoverSettingsChange', { id: recoveryChangeId },
        await safeEnvelope(changePayload, activeProposal.object_revision, ids.apply), { signal }) as { data: unknown };
      changeId = settingsRecoveryReceiptSchema.parse(recovered.data).receipt.change_id;
    } else {
      const change = await api.command('applySettingsChanges', {}, {
        client_request_id: ids.apply, expected_revision: activeProposal.object_revision, payload: changePayload,
      }, { signal });
      changeId = change.command_id;
    }
    signal.throwIfAborted();
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(receiptQuery ?? {})) next.set(key, value);
      next.set('change', changeId);
      return next;
    });
    finalIds.current = undefined;
    setReauthPhase(null);
    setStep(0);
    setSelectedId('');
    setProof(undefined);
    setProposal(undefined);
    void queries.invalidateQueries({ predicate: ({ queryKey }) =>
      queryKey.some((item) => ['getSettings', 'getSettingsChange', 'getSystemIncident', 'getSettingsRecovery'].includes(String(item))) });
    onChanged();
  }

  async function confirm(signal: AbortSignal) {
    await confirmWith(proof, proposal, signal);
  }

  async function resumeAfterReauth(phase: ReauthPhase, signal: AbortSignal) {
    setReauthPhase(null);
    const activeProof = proof && proof.valid && proof.expires_at > new Date().toISOString()
      ? proof
      : await validate(signal);
    if (!activeProof?.valid) return;
    const freshProposal = await prepareWithProof(activeProof, signal);
    if (phase === 'confirm' && freshProposal) {
      await confirmWith(activeProof, freshProposal, signal);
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

  return <ConnectionWizard steps={steps} current={step} canContinue={!busy && !reauthPhase && (step === 0 ? !!selected : !!proof?.valid && !!selected)}
    onStep={(next) => {
      if (next < step) reset(next);
      else if (!step) void run(async (signal) => { await validate(signal); });
      else if (step === 1) void run(prepare, 'prepare');
    }}>
    <h3>{t(entryLabel)}</h3>
    {error && <LocalizedError code={error} />}
    {reauthPhase && (localConfirmAvailable ? <div aria-busy={busy} data-testid="local-confirm-prompt">
      <p role="alert">{zh ? '此设置变更需要确认本机所有者身份，确认后将继续执行。' : 'Confirm as Local Owner to continue this settings change.'}</p>
      <div className="actions">
        <button type="button" className="primary" data-testid="local-owner-confirm" disabled={busy}
          onClick={() => { void run((signal) => confirmLocally(reauthPhase, signal), reauthPhase); }}>
          {zh ? '以本机所有者身份确认' : 'Confirm as Local Owner'}
        </button>
        <button type="button" disabled={busy} onClick={() => setReauthPhase(null)}>{t('button.cancel')}</button>
      </div>
    </div> : <div aria-busy={busy}>
      <p role="alert">{zh ? '请使用通行密钥重新验证以继续此设置变更。' : 'Sign in again with a passkey to continue this settings change.'}</p>
      {passkeyError && <p role="alert">{t(passkeyError)}</p>}
      {busy && <p role="status">{t('session.passkeyPending')}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy}
          onClick={() => { void run((signal) => reauthenticatePasskey(reauthPhase, signal), reauthPhase); }}>
          {t('session.passkeySignIn')}
        </button>
        <button type="button" disabled={busy} onClick={() => setReauthPhase(null)}>{t('button.cancel')}</button>
      </div>
    </div>)}
    {!step && <label>{t('settings.selectTarget')}
      <select value={selectedId} onChange={(event) => setSelectedId(event.target.value)} disabled={busy}>
        <option value="">{t('settings.chooseTarget')}</option>
        {targets.map((target) => <option key={targetKey(target)} value={targetKey(target)}>
          {target.label ?? target.target}{target.device ? ' · ' + target.device : ''}
        </option>)}
      </select>
    </label>}
    {step > 0 && proof && <>
      <p>{t('settings.selectTarget')}: <code>{selected?.label ?? selected?.target}</code></p>
      <p>{t(proof.valid ? 'settings.validationPassed' : 'settings.validationFailed')}</p>
      <p>{t('settings.validationExpiry')}: {formatDate(locale, proof.expires_at)}</p>
    </>}
    {step === 2 && proposal && !reauthPhase && <>
      <p>{t('settings.reviewExactChange')}</p>
      <p><code>{proposal.proposal_hash}</code></p>
      <button type="button" className="primary" disabled={busy || !selected} onClick={() => { void run(confirm, 'confirm'); }}>
        {t(recoveryChangeId ? 'network.confirmRecovery' : 'settings.confirmApply')}
      </button>
    </>}
  </ConnectionWizard>;
}

const targetKey = ({ target, device, input }: Target) =>
  JSON.stringify(input === undefined ? [target, device] : [target, device, input]);
