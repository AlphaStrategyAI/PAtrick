import { useId, useState } from 'react';
import type { Json } from '@patrick/contracts/envelope';
import { ClientError } from '../../api/client.js';
import { asClientError, useService } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { SettingsChangeWizard } from './SettingsChangeWizard.js';

type Target = { target: string; device: string | null; label?: string; status: string; revision: number; input?: Json };

export function GithubDeliverySettings({ target, disableTarget, onChanged }: {
  target: Target;
  disableTarget?: Target;
  onChanged: () => void;
}) {
  const { t } = useLocale();
  const { api } = useService();
  const title = useId();
  const saved = target.input && typeof target.input === 'object' && !Array.isArray(target.input) ? target.input : {};
  const savedRepo = typeof saved.repo === 'string' ? saved.repo : '';
  const [repo, setRepo] = useState(savedRepo);
  const [branch, setBranch] = useState(typeof saved.base_ref === 'string' ? saved.base_ref : 'main');
  const [token, setToken] = useState('');
  const [staged, setStaged] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [action, setAction] = useState<'configure' | 'disable' | null>(target.revision === 0 ? 'configure' : null);
  const repository = repo.trim();
  const base = branch.trim();
  const sameRepo = repository.toLowerCase() === savedRepo.toLowerCase();
  const input: Json = {
    repo: repository,
    base_ref: base,
    status: 'enabled',
    write_policy: saved.write_policy ?? 'pat-single-branch',
    ...(sameRepo && typeof saved.repo_id === 'string' ? { repo_id: saved.repo_id } : {}),
    ...(typeof saved.ruleset_id === 'number' ? { ruleset_id: saved.ruleset_id } : {}),
    ...(typeof saved.app_id === 'number' ? { app_id: saved.app_id } : {}),
    credential_ref: staged ?? (sameRepo ? saved.credential_ref ?? null : null),
  };
  async function stageToken() {
    if (busy || !token.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.write('putSourceCredential', {}, { token: token.trim() }) as { credential_ref?: string };
      if (!result.credential_ref) throw new ClientError('INVALID_RESPONSE');
      setStaged(result.credential_ref);
      setToken('');
      setAction('configure');
    } catch (cause) {
      setError(asClientError(cause).code);
    } finally {
      setBusy(false);
    }
  }
  function finish() {
    setAction(null);
    setStaged(undefined);
    onChanged();
  }

  return <section className="receipt" aria-labelledby={title}>
    <h2 id={title}>{t('settings.githubDelivery')}</h2>
    <p role="status">{t(target.status === 'enabled' ? 'collection.enabled'
      : target.status === 'disabled' ? 'settings.githubDisabled' : 'settings.githubNotConfigured')}</p>
    <label>{t('collection.repo')}
      <input value={repo} placeholder="owner/repo" autoComplete="off" spellCheck={false}
        onChange={(event) => { setRepo(event.target.value); setAction('configure'); }} />
    </label>
    <label>{t('settings.githubBaseBranch')}
      <input value={branch} autoComplete="off" spellCheck={false}
        onChange={(event) => { setBranch(event.target.value); setAction('configure'); }} />
    </label>
    <label>{t('settings.githubPat')}
      <input type="password" value={token} maxLength={4096} autoComplete="new-password" disabled={busy}
        onChange={(event) => { setToken(event.target.value); setStaged(undefined); }} />
    </label>
    <div className="actions">
      <button type="button" disabled={busy || !token.trim()} onClick={() => { void stageToken(); }}>{t('collection.stageToken')}</button>
      {target.revision > 0 && action !== 'configure' && <button type="button" onClick={() => setAction('configure')}>
        {t('settings.githubConfigure')}
      </button>}
      {disableTarget && action !== 'disable' && <button type="button" disabled={busy} onClick={() => setAction('disable')}>
        {t('settings.githubDisable')}
      </button>}
    </div>
    {staged && <p role="status">{t('settings.githubTokenStaged')}</p>}
    {error && <LocalizedError code={error} />}
    {action === 'configure' && repository && base && !busy && !token.trim() &&
      <SettingsChangeWizard key={JSON.stringify(input)} operation="configure_github_delivery"
        targets={[{ ...target, label: `${repository} (${base})`, input }]} entryLabel="settings.githubConfigure" onChanged={finish} />}
    {action === 'disable' && disableTarget && <SettingsChangeWizard operation="disable_github_delivery"
      targets={[disableTarget]} entryLabel="settings.githubDisable" onChanged={finish} />}
  </section>;
}
