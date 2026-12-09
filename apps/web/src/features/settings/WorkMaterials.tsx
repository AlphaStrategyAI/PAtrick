import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { sourceEntrySchema, vaultConnectionSchema, vaultInitResultSchema } from '@patrick/contracts/resources';
import { z } from 'zod';
import { asClientError, useScopedSnapshot, useService } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate, type MessageKey } from '../../i18n/locale.js';
import { MarkdownWorkspaceSettings } from './MarkdownWorkspaceSettings.js';
import { SettingsChangeWizard } from './SettingsChangeWizard.js';

const sourcePage = z.strictObject({ items: z.array(sourceEntrySchema), next_cursor: z.string().nullable() });
const vaultPage = z.strictObject({ items: z.array(z.strictObject({
  vault_id: z.string().min(1), status: z.string().min(1), data_domain: z.string().min(1),
})) });
const frequencies = ['poll', '30m', '1h', '6h', '24h'] as const;
const facetKeys: Record<string, MessageKey> = {
  ready: 'materials.facetReady', missing: 'materials.facetMissing', stopped: 'materials.facetStopped',
  unknown: 'status.unknown',
};
type Directory = z.infer<typeof sourceEntrySchema>;
type Vault = z.infer<typeof vaultPage>['items'][number];
type PendingVaultInit = { vaultId: string; deviceId: string; revision: number; rootPath: string };

/** The work materials of the account: the approved work directory and the Vault.
 *
 * The editor and the material are reported separately, so a missing desktop app
 * never reads as a missing library.
 */
export function WorkMaterials() {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const sources = useScopedSnapshot('listSources', {}, sourcePage.parse);
  const vaults = useScopedSnapshot('listVaults', {}, vaultPage.parse);
  const [pendingInit, setPendingInit] = useState<PendingVaultInit | null>(null);
  const directories = (sources.data?.data.items ?? []).filter((item) => item.connector_type === 'directory');
  const vault = vaults.data?.data.items[0];
  function invalidateVaultQueries() {
    void vaults.refetch();
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) => queryKey.some((item) => ['listVaults', 'getVaultConnection', 'getSettings'].includes(String(item))),
    });
  }
  return <>
    <MarkdownWorkspaceSettings />
    <section className="card" aria-label={t('materials.workDirectory')}>
      <h2>{t('materials.workDirectory')}</h2>
      {sources.error && <LocalizedError code={asClientError(sources.error).code} onRetry={() => { void sources.refetch(); }} />}
      {directories.length === 0 && <p role="status">{t('materials.noWorkDirectory')}</p>}
      {directories.map((directory) => <WorkDirectoryCard key={directory.source_id} directory={directory}
        onChanged={() => { void sources.refetch(); }} />)}
    </section>
    <section className="card" aria-label={t('materials.vault')}>
      <h2>{t('materials.vault')}</h2>
      {vaults.error && <LocalizedError code={asClientError(vaults.error).code} onRetry={() => { void vaults.refetch(); }} />}
      {!vault && <>
        <p role="status">{t('materials.noVault')}</p>
        <ConnectVaultForm onInitialized={(created) => {
          setPendingInit(created);
          invalidateVaultQueries();
        }} />
      </>}
      {vault && <VaultConnectionCard
        vault={vault}
        pendingInit={pendingInit?.vaultId === vault.vault_id ? pendingInit : null}
        onConfirmed={() => {
          setPendingInit(null);
          invalidateVaultQueries();
        }}
      />}
    </section>
  </>;
}

function ConnectVaultForm({ onInitialized }: { onInitialized: (init: PendingVaultInit) => void }) {
  const { locale } = useLocale();
  const { api, scope } = useService();
  const [rootPath, setRootPath] = useState('');
  const [initializeKit, setInitializeKit] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = rootPath.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await api.write('initVault', {}, {
        root_path: trimmed,
        initialize_kit: initializeKit,
        ...(scope ? { domain: scope.data_domain } : {}),
      }) as { data: unknown };
      const created = vaultInitResultSchema.parse(response.data);
      onInitialized({
        vaultId: created.vault_id,
        deviceId: created.device_id ?? created.capture_host,
        revision: created.config_revision,
        rootPath: trimmed,
      });
    } catch (cause) {
      setError(asClientError(cause).code);
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={(event) => { void submit(event); }} data-testid="vault-init-form">
    <p className="muted">
      {locale === 'zh'
        ? '选择一个已存在的本机目录作为资料库（Obsidian Vault 或空白文件夹）。'
        : 'Enter an existing local directory path to use as your Vault (existing Obsidian Vault or empty folder).'}
    </p>
    <label>
      {locale === 'zh' ? '资料库目录路径' : 'Vault directory path'}
      <input
        type="text"
        value={rootPath}
        disabled={busy}
        autoComplete="off"
        spellCheck={false}
        placeholder={locale === 'zh' ? '/path/to/your-vault' : '/path/to/your-vault'}
        data-testid="vault-root-path-input"
        onChange={(event) => setRootPath(event.target.value)}
      />
    </label>
    <label className="check-control">
      <input
        type="checkbox"
        checked={initializeKit}
        disabled={busy}
        data-testid="vault-init-kit-checkbox"
        onChange={(event) => setInitializeKit(event.target.checked)}
      />
      {' '}
      {locale === 'zh'
        ? '初始化 Vault 目录结构与模板（不覆盖已有文件）'
        : 'Initialize Vault kit directories and templates (preserves existing files)'}
    </label>
    {error && <LocalizedError code={error} />}
    <div className="actions">
      <button type="submit" className="primary" disabled={busy || !rootPath.trim()} data-testid="vault-init-submit">
        {busy
          ? (locale === 'zh' ? '正在初始化资料库…' : 'Initializing Vault…')
          : (locale === 'zh' ? '接通资料库目录' : 'Connect Vault Directory')}
      </button>
    </div>
  </form>;
}

function WorkDirectoryCard({ directory, onChanged }: { directory: Directory; onChanged: () => void }) {
  const { locale, t } = useLocale();
  const [frequency, setFrequency] = useState(directory.frequency);
  const [action, setAction] = useState<'modify' | 'pause' | 'resume' | 'disconnect'>();
  const disconnected = directory.status === 'disconnected';
  return <>
    <p><code>{directory.normalized_target}</code></p>
    <p>{t('collection.frequency')}: {directory.frequency} · {t(directory.status === 'enabled' ? 'collection.enabled'
      : directory.status === 'paused' ? 'status.paused' : 'collection.disconnected')}</p>
    <details>
      <summary>{t('materials.directoryDetails')}</summary>
      <p>{t('materials.sourceId')}: <code>{directory.source_id}</code></p>
      <p>{t('settings.snapshotAsOf')}: <time dateTime={directory.updated_at}>{formatDate(locale, directory.updated_at)}</time></p>
    </details>
    {!disconnected && <div className="actions">
      {(['modify', directory.status === 'enabled' ? 'pause' : 'resume', 'disconnect'] as const).map((next) =>
        <button key={next} type="button" aria-pressed={action === next}
          onClick={() => { setFrequency(directory.frequency); setAction(next); }}>
          {t(next === 'modify' ? 'collection.modify' : next === 'pause' ? 'collection.pause'
            : next === 'resume' ? 'collection.resume' : 'collection.disconnect')}
        </button>)}
    </div>}
    {action === 'modify' && <label>{t('collection.frequency')}
      <select value={frequency} onChange={(event) => setFrequency(event.target.value)}>
        {frequencies.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>}
    {action && <SettingsChangeWizard key={[directory.source_id, directory.config_revision, action, frequency].join(':')}
      operation="change_work_directory"
      targets={[{ target: directory.source_id, device: null, label: directory.normalized_target,
        revision: directory.config_revision,
        input: action === 'modify' ? { action, frequency } : { action } }]}
      entryLabel={action === 'modify' ? 'collection.modify' : action === 'pause' ? 'collection.pause'
        : action === 'resume' ? 'collection.resume' : 'collection.disconnect'}
      onChanged={() => { setAction(undefined); onChanged(); }} />}
  </>;
}

function VaultConnectionCard({ vault, pendingInit, onConfirmed }: {
  vault: Vault;
  pendingInit: PendingVaultInit | null;
  onConfirmed: () => void;
}) {
  const { locale, t } = useLocale();
  const connection = useScopedSnapshot('getVaultConnection', { id: vault.vault_id }, vaultConnectionSchema.parse);
  const state = connection.data?.data;
  const effectiveStatus = state?.status ?? vault.status;
  const deviceId = pendingInit?.deviceId ?? state?.capture_host ?? null;
  const revision = pendingInit?.revision ?? state?.config_revision ?? 1;
  return <>
    <p><code>{t('materials.vault')}: {vault.vault_id}</code></p>
    {connection.error && <LocalizedError code={asClientError(connection.error).code}
      onRetry={() => { void connection.refetch(); }} />}
    {state && <>
      <p>{t('materials.editor')}: {t(facetKeys[state.editor_status] ?? 'status.unknown')}</p>
      <p>{t('materials.material')}: {t(facetKeys[state.collection_status] ?? 'status.unknown')}</p>
      <p>{t('materials.writeBack')}: {t(facetKeys[state.projection_status] ?? 'status.unknown')}</p>
    </>}
    {effectiveStatus === 'awaiting_confirmation' && deviceId && <>
      <p role="status">
        {locale === 'zh'
          ? '资料库目录已初始化并等待确认，请完成下方核验与确认。'
          : 'Vault directory initialized and awaiting confirmation. Complete validation and confirmation below.'}
      </p>
      <SettingsChangeWizard
        key={`${vault.vault_id}:${revision}:${deviceId}`}
        operation="connect_vault"
        targets={[{
          target: vault.vault_id,
          device: deviceId,
          label: pendingInit?.rootPath ? `${vault.vault_id} (${pendingInit.rootPath})` : vault.vault_id,
          revision,
        }]}
        entryLabel="settings.connectVault"
        onChanged={() => {
          void connection.refetch();
          onConfirmed();
        }}
      />
    </>}
  </>;
}
