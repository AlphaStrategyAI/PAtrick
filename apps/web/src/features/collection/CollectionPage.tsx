import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  sourceCollectResultSchema,
  sourceEntrySchema,
  sourcePreviewSchema,
  sourceReaderCapabilitiesSchema,
  sourceReceiptSchema,
} from '@patrick/contracts/resources';
import type { Snapshot } from '@patrick/contracts/envelope';
import { z } from 'zod';
import { ClientError, scopedQueryKey } from '../../api/client.js';
import { sameScope } from '../../api/events.js';
import { asClientError, useScopedSnapshot, useService } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { formatDate, type MessageKey } from '../../i18n/locale.js';
import type { Json } from '@patrick/contracts';
import { ChangeReceipt } from '../settings/SettingsGroup.js';
import { SettingsChangeWizard } from '../settings/SettingsChangeWizard.js';
import { RssHistoryPanel, RssHistoryReceiptFromUrl } from './RssHistoryPanel.js';
import { safeEnvelope } from '../settings/envelope.js';

const sourcePage = z.strictObject({ items: z.array(sourceEntrySchema), next_cursor: z.string().nullable() });
const receipts = z.strictObject({ items: z.array(sourceReceiptSchema) });
const options = ['poll', '30m', '1h', '6h', '24h'] as const;
const labels: Record<string, MessageKey> = {
  rss: 'collection.rss', webpage: 'collection.webpage', directory: 'collection.directory', github: 'collection.github',
  enabled: 'collection.enabled', paused: 'status.paused', disconnected: 'collection.disconnected', offline: 'status.offline',
  placeholder: 'collection.placeholder', enable: 'collection.enable', first_collection: 'collection.first',
  success: 'collection.success', failure: 'status.failed', pause: 'collection.pause', resume: 'collection.resume',
  disconnect: 'collection.disconnect', modify: 'collection.modify', withdraw: 'collection.withdraw',
};
type Source = z.infer<typeof sourceEntrySchema>;
type Preview = z.infer<typeof sourcePreviewSchema>;
type Edit = 'modify' | 'pause' | 'resume' | 'disconnect';
const readerLifetimeMs = 30_000;
const readerRefreshMs = 10_000;

function repositoryRelativePath(input: string): string {
  const path = input.trim();
  if (!path || path.startsWith('/') || path.includes('://')) return path;
  const parts = path.split('/').filter((part) => part && part !== '.');
  return parts.join('/') || '.';
}

/** A capability response is current only for a bounded interval from request start. */
function useDirectoryReader(enabled: boolean) {
  const { api, scope, accessGeneration } = useService();
  const generation = useRef(0);
  const instance = useRef(Symbol('directory-reader'));
  const [requiredGeneration, setRequiredGeneration] = useState(0);
  const query = useQuery({
    queryKey: scope ? [...scopedQueryKey(scope, 'getSourceReaderCapabilities', {}), accessGeneration]
      : ['patrick:locked', 'getSourceReaderCapabilities'],
    enabled: !!scope && enabled,
    retry: false,
    staleTime: 0,
    refetchInterval: readerRefreshMs,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const startedAt = Date.now();
      const startedMonotonic = performance.now();
      const requestGeneration = generation.current;
      const result = await api.read('getSourceReaderCapabilities', {}, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(readerLifetimeMs)]),
      });
      const elapsed = Date.now() - startedAt;
      const monotonicElapsed = performance.now() - startedMonotonic;
      if (elapsed < 0 || monotonicElapsed < 0 || elapsed >= readerLifetimeMs || monotonicElapsed >= readerLifetimeMs) {
        throw new ClientError('UNAVAILABLE');
      }
      return { data: sourceReaderCapabilitiesSchema.parse(result.data), startedAt, startedMonotonic,
        generation: requestGeneration, instance: instance.current };
    },
  });
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [online, setOnline] = useState(() => navigator.onLine);
  const [, checkExpiry] = useState(0);
  const refetch = query.refetch;

  useEffect(() => {
    function invalidate() {
      const next = ++generation.current;
      setRequiredGeneration(next);
    }
    function revalidate() {
      invalidate();
      if (!enabled || !navigator.onLine || document.visibilityState !== 'visible') return;
      void refetch();
    }
    function visibilityChanged() {
      const next = document.visibilityState === 'visible';
      setVisible(next);
      if (next) revalidate();
      else invalidate();
    }
    function wentOffline() { setOnline(false); invalidate(); }
    function wentOnline() { setOnline(true); revalidate(); }
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('offline', wentOffline);
    window.addEventListener('online', wentOnline);
    return () => {
      generation.current++;
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('offline', wentOffline);
      window.removeEventListener('online', wentOnline);
    };
  }, [enabled, refetch]);

  useEffect(() => {
    if (!query.data) return;
    const remaining = Math.min(readerLifetimeMs - (Date.now() - query.data.startedAt),
      readerLifetimeMs - (performance.now() - query.data.startedMonotonic));
    if (remaining <= 0) { checkExpiry((n) => n + 1); return; }
    const timer = window.setTimeout(() => checkExpiry((n) => n + 1), remaining);
    return () => window.clearTimeout(timer);
  }, [query.data]);

  const wallAge = query.data ? Date.now() - query.data.startedAt : -1;
  const monotonicAge = query.data ? performance.now() - query.data.startedMonotonic : -1;
  const fresh = visible && online && !query.error && query.data?.instance === instance.current
    && query.data.generation >= requiredGeneration && wallAge >= 0 && wallAge < readerLifetimeMs
    && monotonicAge >= 0 && monotonicAge < readerLifetimeMs;
  return { ...query, fresh };
}

export function CollectionPage() {
  const { scope, callerId, accessGeneration, scopeOperations } = useService();
  const { t } = useLocale();
  if (!scope || !callerId) return null;
  if (!scopeOperations.includes('owner') && !scopeOperations.includes('sources.read')) return <p role="status">{t('collection.restricted')}</p>;
  return <ScopedCollection key={JSON.stringify([scope, callerId, accessGeneration])} />;
}

function ScopedCollection() {
  const { t, locale } = useLocale();
  const { api, scope, callerId, scopeOperations } = useService();
  const owner = scopeOperations.includes('owner');
  const canPreview = owner || scopeOperations.includes('sources.detect');
  const [target, setTarget] = useState('');
  const [type, setType] = useState<'rss' | 'webpage' | 'github' | 'directory'>('rss');
  const [github, setGithub] = useState({ repo: '', branch: 'main', path: '' });
  const [token, setToken] = useState('');
  const [credentialRef, setCredentialRef] = useState<string>();
  const [frequency, chooseFrequency] = useState<string>('poll');
  const [editFrequency, chooseEditFrequency] = useState<string>('poll');
  const [autoTrigger, setAutoTrigger] = useState(false);
  const [editAutoTrigger, setEditAutoTrigger] = useState(false);
  const [preview, showPreview] = useState<Preview>();
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [collecting, setCollecting] = useState(false);
  const [collectNotice, setCollectNotice] = useState<string>();
  const [collectFailure, setCollectFailure] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  const [selectedId, select] = useState<string>();
  const [operation, edit] = useState<Edit>();
  const active = useRef<AbortController | null>(null);
  const attempt = useRef<{ type: string; url: string; id: string } | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  const sources = useScopedSnapshot('listSources', { cursor }, sourcePage.parse);
  const detail = useScopedSnapshot('getSource', { id: selectedId }, sourceEntrySchema.parse, { enabled: !!selectedId });
  const source = detail.data?.data;
  const hasDirectory = !!source && source.connector_type === 'directory'
    || !!sources.data?.data.items.some((item) => item.connector_type === 'directory');
  const reader = useDirectoryReader(hasDirectory);
  const log = useScopedSnapshot('getSourceReceipts', { id: source?.source_id }, receipts.parse,
    { enabled: !!source, refetchInterval: 10_000 });

  const githubRepoInput = github.repo.trim();
  const githubRepo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/iu.exec(githubRepoInput)?.[1] ?? githubRepoInput;
  const githubBranch = github.branch.trim();
  const githubPath = repositoryRelativePath(github.path);
  const githubReady = Boolean(githubRepo && githubBranch && githubPath);
  const effectiveTarget = type === 'github'
    ? (githubReady ? `github://${githubRepo}@${githubBranch}/${githubPath}` : '')
    : target.trim();

  function changeType(next: 'rss' | 'webpage' | 'github' | 'directory') {
    setType(next);
    setAutoTrigger(next === 'directory');
    clearPreview();
  }

  /** Stages the GitHub token so the secret never travels with the change. */
  async function stageToken() {
    if (!token.trim() || loading) return;
    setLoading(true);
    clearPreview();
    try {
      const staged = await api.write('putSourceCredential', {}, { token }) as { credential_ref?: string };
      if (!staged.credential_ref) throw new ClientError('INVALID_RESPONSE');
      setCredentialRef(staged.credential_ref);
      setToken('');
    } catch (error) {
      setFailure(asClientError(error).code);
    } finally {
      setLoading(false);
    }
  }
  function clearPreview() { showPreview(undefined); setFailure(undefined); attempt.current = null; }

  async function detect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!scope || !callerId || !effectiveTarget || active.current) return;
    if (type === 'github' && (!githubReady || !credentialRef)) return;
    showPreview(undefined);
    setFailure(undefined);
    setLoading(true);
    const pending = new AbortController();
    active.current = pending;
    const url = effectiveTarget;
    if (!attempt.current || attempt.current.type !== type || attempt.current.url !== url) {
      attempt.current = { type, url, id: crypto.randomUUID() };
    }
    try {
      const draft: Json = type === 'github'
        ? { type, target: url, repo: githubRepo, branch: githubBranch, path: githubPath, credential_ref: credentialRef ?? '' }
        : { type, target: url };
      const intent = await safeEnvelope({ ...draft, request_scope: { ...scope, caller_id: callerId } }, null, attempt.current.id);
      pending.signal.throwIfAborted();
      const result = await api.write('detectSources', {}, intent, { signal: pending.signal }) as Snapshot<Preview>;
      pending.signal.throwIfAborted();
      if (!sameScope(result.scope, scope)) throw new ClientError('INVALID_RESPONSE');
      attempt.current = null;
      showPreview(result.data);
    } catch (error) {
      if (!pending.signal.aborted) setFailure(asClientError(error).code);
    } finally {
      if (active.current === pending) active.current = null;
      if (!pending.signal.aborted) setLoading(false);
    }
  }

  async function collectNow() {
    if (!source || !scope || collecting) return;
    setCollecting(true);
    setCollectNotice(undefined);
    setCollectFailure(undefined);
    try {
      const result = await api.write(
        'collectSourceNow',
        { id: source.source_id },
        { domain: scope.data_domain },
      ) as Snapshot<unknown>;
      if (!sameScope(result.scope, scope)) throw new ClientError('INVALID_RESPONSE');
      const parsed = sourceCollectResultSchema.parse(result.data);
      setCollectNotice(
        parsed.collected
          ? (locale === 'zh'
            ? `立即采集完成：更新 ${parsed.object_count} 个对象`
            : `Collection completed: ${parsed.object_count} item(s) updated`)
          : (locale === 'zh'
            ? `未能完成采集：${parsed.reason ?? parsed.status}`
            : `Collection not accepted: ${parsed.reason ?? parsed.status}`),
      );
      refresh();
    } catch (error) {
      setCollectFailure(asClientError(error).code);
    } finally {
      setCollecting(false);
    }
  }

  function refresh() { void sources.refetch(); if (selectedId) void detail.refetch(); if (source) void log.refetch(); if (hasDirectory) void reader.refetch(); }
  function selectSource(nextId: string | undefined) {
    select(nextId);
    edit(undefined);
    setCollectNotice(undefined);
    setCollectFailure(undefined);
  }
  function page(next: string | undefined) { setCursor(next); selectSource(undefined); }
  function sourceLabel(row: Source) { return t(labels[row.status] ?? 'status.unknown'); }
  function directoryReaderLabel() {
    if (!reader.fresh) return t('collection.directoryReaderUnknown');
    return reader.data?.data.directory.state === 'blocked'
      ? t('collection.directoryReaderBlocked') : t('collection.directoryReaderReady');
  }
  const triggerToggleLabel = locale === 'zh'
    ? '新文件或变更自动启动工作'
    : 'Automatically start work on new or updated files';
  const triggerBadgeLabel = locale === 'zh' ? '自动触发工作' : 'Auto-trigger';

  function editOperationFor(current: Source, action: Edit): string {
    if (current.connector_type === 'directory') return 'change_work_directory';
    if (current.connector_type === 'github') return 'change_github_source';
    return action + '_http_source';
  }

  function editInputFor(current: Source, action: Edit): Json {
    if (current.connector_type === 'directory' || current.connector_type === 'github') {
      return action === 'modify'
        ? { action, frequency: editFrequency, has_trigger_rule: editAutoTrigger }
        : { action };
    }
    return action === 'modify'
      ? { frequency: editFrequency, has_trigger_rule: editAutoTrigger }
      : null;
  }

  return <>
    {canPreview && <section className="card">
      <h2>{locale === 'zh' ? '添加采集来源' : 'Add a source'}</h2>
      {(type === 'rss' || type === 'webpage') && <p>{t('collection.previewHint')}</p>}
      <form onSubmit={(event) => { void detect(event); }}>
        <label>{t('collection.type')}
          <select value={type} disabled={loading}
            onChange={(event) => changeType(event.target.value === 'webpage' ? 'webpage' : event.target.value === 'github' ? 'github'
              : event.target.value === 'directory' ? 'directory' : 'rss')}>
            <option value="rss">{t('collection.rss')}</option><option value="webpage">{t('collection.webpage')}</option>
            <option value="github">{t('collection.github')}</option><option value="directory">{t('collection.directory')}</option>
          </select>
        </label>
        {type === 'github' ? <>
          <label>{t('collection.repo')}
            <input required maxLength={200} value={github.repo} disabled={loading} placeholder="owner/repo"
              aria-describedby="github-repository-hint"
              onChange={(event) => { setGithub({ ...github, repo: event.target.value }); clearPreview(); }} />
          </label>
          <small id="github-repository-hint">{locale === 'zh'
            ? '可填写 owner/repo 或 GitHub 仓库网址。'
            : 'Enter owner/repo or a GitHub repository URL.'}</small>
          <label>{t('collection.branch')}
            <input required maxLength={200} value={github.branch} disabled={loading}
              onChange={(event) => { setGithub({ ...github, branch: event.target.value }); clearPreview(); }} />
          </label>
          <label>{locale === 'zh' ? '仓库相对路径' : 'Repository-relative path'}
            <input required maxLength={1024} value={github.path} disabled={loading} aria-describedby="github-path-hint"
              onChange={(event) => { setGithub({ ...github, path: event.target.value }); clearPreview(); }} />
          </label>
          <small id="github-path-hint">{locale === 'zh'
            ? '填写仓库内的文件或目录路径。填写 . 选择仓库根目录。'
            : 'Enter a file or folder path in the repository. Use . for the repository root.'}</small>
          <label>{t('collection.token')}
            <input type="password" maxLength={4096} value={token} disabled={loading} autoComplete="new-password"
              onChange={(event) => setToken(event.target.value)} />
          </label>
          <button type="button" disabled={loading || !token.trim()} onClick={() => { void stageToken(); }}>
            {t('collection.stageToken')}
          </button>
          {credentialRef && <p role="status">{t('collection.tokenStaged')}</p>}
        </> : <label>{t(type === 'directory' ? 'collection.path' : 'collection.url')}
          <input type={type === 'directory' ? 'text' : 'url'} required maxLength={2048} value={target} disabled={loading}
            onChange={(event) => { setTarget(event.target.value); clearPreview(); }} />
        </label>}
        <button className="primary" type="submit" disabled={loading || !effectiveTarget
          || (type === 'github' && (!githubReady || !credentialRef))}>
          {t('collection.preview')}
        </button>
      </form>
      {failure && <LocalizedError code={failure} />}
      {preview && <section className="receipt" aria-label={t('collection.preview')}>
        <h3>{t('collection.preview')}</h3>
        <p><code>{preview.target}</code></p>
        <p>{t('settings.validationExpiry')}: {formatDate(locale, preview.expires_at)}</p>
        {preview.type === 'directory' ? <p>{t('collection.directoryScope')}</p>
          : preview.type === 'github' ? <p>{locale === 'zh'
            ? '仅读取已批准仓库分支及路径范围内的对象；访问令牌不会写入数据库或回执。'
            : 'Reads only objects inside the approved repository branch and path; the token is sealed outside SQLite.'}</p>
          : <>
            <p>{t('collection.allowedScope')}</p>
            <ul>{preview.allowed_urls.map((url) => <li key={url}><code>{url}</code></li>)}</ul>
          </>}
        <p>{t('collection.samples')}: {preview.samples.length}</p>
        {preview.samples.length > 0 && <ul>{preview.samples.map(({ locator, byteLength }) =>
          <li key={locator}><code>{locator}</code> · {byteLength} bytes</li>)}</ul>}
        {preview.duplicate_source_id
          ? <p>{t('collection.duplicate')} <button type="button" onClick={() => selectSource(preview.duplicate_source_id!)}>
            {t('collection.showExisting')}
          </button></p>
          : owner && <>
            <label>{t('collection.frequency')}
              <Frequency value={frequency} onChange={chooseFrequency} />
            </label>
            <label>
              <input type="checkbox" checked={autoTrigger} onChange={(event) => setAutoTrigger(event.target.checked)} />
              {' '}{triggerToggleLabel}
            </label>
            {preview.type === 'directory' ? <SettingsChangeWizard key={[preview.preview_id, frequency, String(autoTrigger)].join(':')}
              operation="enable_work_directory"
              targets={[{
                target: preview.preview_id,
                label: preview.target,
                device: null,
                revision: 0,
                input: { frequency, has_trigger_rule: autoTrigger },
              }]}
              entryLabel="collection.enable" onChanged={() => { clearPreview(); page(undefined); refresh(); }} />
              : preview.type === 'github' && credentialRef ? <SettingsChangeWizard
                key={[preview.preview_id, credentialRef, frequency, String(autoTrigger)].join(':')}
                operation="enable_github_source"
                targets={[{
                  target: preview.target,
                  label: preview.target,
                  device: null,
                  revision: 0,
                  input: {
                    credential_ref: credentialRef,
                    repo: githubRepo,
                    branch: githubBranch,
                    path: githubPath,
                    frequency,
                    has_trigger_rule: autoTrigger,
                  },
                }]}
                entryLabel="collection.enable" onChanged={() => { clearPreview(); page(undefined); refresh(); }} />
              : <SettingsChangeWizard key={[preview.preview_id, frequency, String(autoTrigger)].join(':')} operation="enable_http_source"
                targets={[{
                  target: preview.preview_id,
                  label: preview.target,
                  device: null,
                  revision: 0,
                  input: { frequency, has_trigger_rule: autoTrigger },
                }]}
                entryLabel="collection.enable" onChanged={() => { clearPreview(); page(undefined); refresh(); }} />}
          </>}
      </section>}
    </section>}

    <section className="card">
      <h2>{t('collection.sources')}</h2>
      <button type="button" className="secondary" onClick={refresh}>{t('button.refreshStatus')}</button>
      {sources.error && <LocalizedError code={asClientError(sources.error).code} onRetry={refresh} />}
      {sources.data?.data.items.length === 0 && <p>{t('collection.empty')}</p>}
      {sources.data?.data.items.length ? <ul>{sources.data.data.items.map((row) =>
        <li key={row.source_id}>
          <button type="button" onClick={() => selectSource(row.source_id)} aria-pressed={selectedId === row.source_id}>
            {row.normalized_target}
          </button>{' · '}{t(labels[row.connector_type] ?? 'status.unknown')}{' · '}{sourceLabel(row)}
          {row.has_trigger_rule && <> · <span className="badge">{triggerBadgeLabel}</span></>}
          {row.connector_type === 'directory' && <> · <span role="status">{directoryReaderLabel()}</span></>}
        </li>)}</ul> : null}
      {!!cursor && <button type="button" onClick={() => page(undefined)}>{t('collection.firstPage')}</button>}
      {sources.data?.data.next_cursor && <button type="button" onClick={() => page(sources.data!.data.next_cursor!)}>{t('collection.nextPage')}</button>}
    </section>

    {detail.error && <LocalizedError code={asClientError(detail.error).code} onRetry={() => { void detail.refetch(); }} />}
    {source && <section className="card" aria-label={t('collection.details')}>
      <h2>{t('collection.details')}</h2>
      <p><code>{source.normalized_target}</code></p>
      <p>
        {sourceLabel(source)} · {t('collection.frequency')}: {source.frequency}
        {' · '}
        {source.has_trigger_rule
          ? <span className="badge">{triggerBadgeLabel}</span>
          : <span>{locale === 'zh' ? '仅采集（不自动触发工作）' : 'Collect only (auto-trigger off)'}</span>}
      </p>
      {source.connector_type === 'directory' && <p role="status">{directoryReaderLabel()}
        {reader.fresh && reader.data?.data.directory.state === 'blocked' && <> {t('collection.directoryReaderNext')}</>}
      </p>}
      {owner && source.status === 'enabled' && <div>
        <button type="button" className="secondary" disabled={collecting} onClick={() => { void collectNow(); }}>
          {collecting
            ? (locale === 'zh' ? '正在采集…' : 'Collecting…')
            : (locale === 'zh' ? '立即采集' : 'Collect Now')}
        </button>
      </div>}
      {collectNotice && <p role="status">{collectNotice}</p>}
      {collectFailure && <LocalizedError code={collectFailure} />}
      {owner && ['rss', 'webpage', 'directory', 'github'].includes(source.connector_type) && source.status !== 'disconnected' &&
        <div>{(['modify', source.status === 'enabled' ? 'pause' : 'resume', 'disconnect'] as const).map((action) =>
          <button key={action} type="button" onClick={() => {
            chooseEditFrequency(source.frequency);
            setEditAutoTrigger(Boolean(source.has_trigger_rule));
            edit(action);
          }}
            aria-pressed={operation === action}>{t(labels[action])}</button>)}</div>}
      {operation && source.status !== 'disconnected' && <>
        {operation === 'modify' && <>
          <label>{t('collection.frequency')}<Frequency value={editFrequency} onChange={chooseEditFrequency} /></label>
          <label>
            <input type="checkbox" checked={editAutoTrigger} onChange={(event) => setEditAutoTrigger(event.target.checked)} />
            {' '}{triggerToggleLabel}
          </label>
        </>}
        <SettingsChangeWizard key={[source.source_id, source.config_revision, operation, editFrequency, String(editAutoTrigger)].join(':')}
          operation={editOperationFor(source, operation)}
          targets={[{
            target: source.source_id,
            device: null,
            label: source.normalized_target,
            revision: source.config_revision,
            input: editInputFor(source, operation),
          }]}
          entryLabel={labels[operation]}
          onChanged={() => { edit(undefined); refresh(); }} />
      </>}
      {owner && source.connector_type === 'rss' && source.status === 'enabled' &&
        <RssHistoryPanel key={[source.source_id, source.config_revision].join(':')} sourceId={source.source_id}
          revision={source.config_revision} label={source.normalized_target} />}
      <h3>{t('collection.receipts')}</h3>
      {log.error && <LocalizedError code={asClientError(log.error).code} onRetry={() => { void log.refetch(); }} />}
      {log.data?.data.items.length === 0 && <p>{t('collection.noReceipts')}</p>}
      {!!log.data?.data.items.length && <ul>{log.data.data.items.map((item) => <li key={item.event_id}>
        {t(labels[item.kind] ?? 'status.unknown')} · {formatDate(locale, item.observed_at)}
        {item.accepted && ['first_collection', 'success'].includes(item.kind) && <> · {t('collection.objects')}: {item.object_count}</>}
        {item.reason && <> · <code>{item.reason}</code></>}
      </li>)}</ul>}
    </section>}
    <RssHistoryReceiptFromUrl />
    <ChangeReceipt />
  </>;
}

function Frequency({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useLocale();
  return <select value={value} onChange={(event) => onChange(event.target.value)}>
    {options.map((item) => <option key={item} value={item}>{item === 'poll' ? t('collection.defaultFrequency') : item}</option>)}
  </select>;
}
