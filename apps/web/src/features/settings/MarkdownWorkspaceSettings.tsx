import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { scopedQueryKey, type ClientError, type WorkspaceSettingsDto } from '../../api/client.js';
import { asClientError, useService } from '../../api/query.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import '../../components/setup.css';

const COPY = {
  zh: {
    title: 'Markdown 保存目录',
    current: '当前目录',
    available: '目录可用',
    unavailable: '目录当前不可用。请恢复目录访问。',
    managed: '目录修改由启动配置或所有者权限控制。',
    path: '目录绝对路径',
    help: '请选择本机已有的可读写目录。',
    save: '保存目录',
    restore: '恢复默认目录',
    saving: '正在保存…',
    saved: 'Markdown 目录已保存。',
    restored: '已恢复默认 Markdown 目录。',
    loadFailed: '无法读取 Markdown 目录设置。',
    saveFailed: '无法保存 Markdown 目录设置，请重试。',
    invalid: '请选择可访问的现有目录，填写绝对路径并确认读写权限。',
    protected: '此路径受保护。请选择其他目录或恢复默认目录。',
  },
  en: {
    title: 'Markdown Save Directory',
    current: 'Current directory',
    available: 'Directory available',
    unavailable: 'The directory is unavailable. Restore access to use the workspace.',
    managed: 'Directory changes are controlled by startup configuration or owner permissions.',
    path: 'Absolute directory path',
    help: 'Choose an existing local directory with read and write access.',
    save: 'Save Directory',
    restore: 'Restore Default Directory',
    saving: 'Saving…',
    saved: 'Markdown directory saved.',
    restored: 'Default Markdown directory restored.',
    loadFailed: 'Could not load the Markdown directory settings.',
    saveFailed: 'Could not save the Markdown directory settings. Try again.',
    invalid: 'Enter the absolute path of an existing directory and check its read and write permissions.',
    protected: 'This path is protected. Choose another directory or restore the default.',
  },
} as const;

export function MarkdownWorkspaceSettings() {
  const { locale, t } = useLocale();
  const copy = COPY[locale];
  const { api, scope, accessGeneration } = useService();
  const queryClient = useQueryClient();
  const queryKey = scope
    ? [...scopedQueryKey(scope, 'readWorkspaceSettings'), accessGeneration]
    : ['patrick:locked', 'readWorkspaceSettings'];
  const workspace = useQuery({
    queryKey,
    enabled: !!scope,
    retry: false,
    queryFn: async ({ signal }): Promise<WorkspaceSettingsDto | null> => {
      try {
        return await api.readWorkspaceSettings({ signal });
      } catch (cause) {
        if (asClientError(cause).status === 404) return null;
        throw cause;
      }
    },
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<ClientError>();
  const [feedback, setFeedback] = useState<'saved' | 'restored'>();
  const settings = workspace.data;
  const directory = draft ?? settings?.directory ?? '';
  const invalidDirectory = saveError?.status === 400 || saveError?.status === 422;
  const saveErrorMessage = saveError?.reason === 'directory_protected' ? copy.protected
    : saveError?.reason === 'directory_managed_by_startup' ? copy.managed
    : invalidDirectory ? copy.invalid : copy.saveFailed;

  async function save(directory: string | null) {
    if (!settings?.editable || busy) return;
    setBusy(true);
    setSaveError(undefined);
    setFeedback(undefined);
    try {
      const updated = await api.saveWorkspaceSettings({ directory });
      await queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData(queryKey, updated);
      setDraft(null);
      setFeedback(directory === null ? 'restored' : 'saved');
    } catch (cause) {
      const error = asClientError(cause);
      setSaveError(error);
      if (error.status === 404 || error.status === 409) void workspace.refetch();
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (directory.trim()) void save(directory);
  }

  if (!scope || settings === null || (!settings && !workspace.isError)) return null;

  return <section className="card setup-card" aria-label={copy.title} data-testid="markdown-workspace-settings">
    <h2>{copy.title}</h2>
    {workspace.isError && <div className="actions">
      <p role="alert">{copy.loadFailed}</p>
      <button type="button" onClick={() => { void workspace.refetch(); }}>{t('button.retry')}</button>
    </div>}
    {settings && <>
      <p>{copy.current} <code>{settings.directory}</code></p>
      <p role="status">{settings.available ? copy.available : copy.unavailable}</p>
      {settings.editable ? <form className="setup-form-grid" onSubmit={submit}>
        <p className="muted">{copy.help}</p>
        <label>
          {copy.path}
          <input type="text" value={directory} required disabled={busy} autoComplete="off" spellCheck={false}
            aria-invalid={invalidDirectory} onChange={(event) => {
              setDraft(event.target.value);
              setSaveError(undefined);
              setFeedback(undefined);
            }} />
        </label>
        {saveError && <p className="setup-test-result setup-test-error" role="alert">
          {saveErrorMessage}
        </p>}
        <div className="actions">
          <button type="submit" className="primary" disabled={busy || !directory.trim() || directory === settings.directory}>
            {busy ? copy.saving : copy.save}
          </button>
          <button type="button" disabled={busy || settings.configured_directory === null}
            onClick={() => { void save(null); }}>{copy.restore}</button>
        </div>
      </form> : <p className="muted">{copy.managed}</p>}
      {feedback && <p role="status">{copy[feedback]}</p>}
    </>}
  </section>;
}
