import type { Json } from '@patrick/contracts/envelope';
import { editDraftSchema, editIntentRequestSchema, editReceiptSchema } from '@patrick/contracts/resources';
import { useEffect, useRef, useState } from 'react';
import { ClientError } from '../../api/client.js';
import { asClientError, useScopedSnapshot, useService } from '../../api/query.js';
import { Dialog, LocalizedError } from '../../components/shared.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { EvaluationEvidence } from '../standards/EvaluationEvidence.js';
import { EditProgress } from './EditProgress.js';
import { integer, record, string } from './support.js';

export type EditRequest = ReturnType<typeof editIntentRequestSchema.parse>;
export type EditTarget = {
  vault_id: string; document_id: string; observed_seq: number; relative_path: string; obsidian_uri?: string;
};

export function parseEditTarget(value: unknown): EditTarget {
  const row = record(value);
  const path = string(row.relative_path);
  if (/[:\\\p{Cc}]/u.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new ClientError('INVALID_RESPONSE');
  }
  let uri: string | undefined;
  // Obsidian 1.15.1 interprets decoded # as a subpath instead of a filename.
  if (!path.includes('#') && typeof row.obsidian_uri === 'string') {
    const target = URL.parse(row.obsidian_uri);
    const vault = target?.searchParams.get('vault');
    if (target?.protocol === 'obsidian:' && target.host === 'open' && !target.pathname && !target.username && !target.password && !target.hash &&
      vault && !/[/\\:\p{Cc}]/u.test(vault) && target.searchParams.get('file') === path &&
      [...target.searchParams].length === 2) uri = target.href;
  }
  return { vault_id: string(row.vault_id), document_id: string(row.document_id), observed_seq: integer(row.observed_seq), relative_path: path, obsidian_uri: uri };
}

export function EditDialog({ operation, payload, target, onClose, onCandidateCreated }: {
  operation: EditRequest['operation'];
  payload: EditRequest | null;
  target?: EditTarget;
  onClose: () => void;
  onCandidateCreated?: (standardId: string) => void;
}) {
  const { locale, t } = useLocale();
  const { api, scope } = useService();
  const [editId, setEditId] = useState('');
  const [error, setError] = useState<ClientError>();
  const [busy, setBusy] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [draftHash, setDraftHash] = useState<string | null>(null);
  const [draftDirty, setDraftDirty] = useState(false);
  const [draftSavedNotice, setDraftSavedNotice] = useState(false);
  const [candidateStandardId, setCandidateStandardId] = useState<string>();
  const locked = useRef(false);
  const request = useRef<{ id: string; payload: EditRequest } | null>(null);
  const receipt = useScopedSnapshot('getEdit', { id: editId }, editReceiptSchema.parse, { enabled: !!editId });
  const destination = useScopedSnapshot('getEditDestination', { id: editId }, parseEditTarget, { enabled: !!editId });
  const draft = useScopedSnapshot('getEditDraft', { id: editId }, editDraftSchema.parse, { enabled: !!editId && editorOpen });
  const location = destination.data?.data ?? target;
  const read = receipt.data?.data;
  const retryRequest = useRef<{ id: string; revision: number; intentId: string; projectionRevision: number } | undefined>(undefined);
  const candidateRequest = useRef<{ id: string; draftKey: string } | undefined>(undefined);
  const canRetry = read?.edit_id === editId && read?.business.state === 'adopted' && read.projection.state === 'failed' &&
    read.projection.intent_id !== null && read.projection.projection_revision !== null;
  const canEditInBrowser = Boolean(editId && location && read && read.edit_id === editId &&
    (read.file.state === 'awaiting_save' || read.file.state === 'invalid' || read.file.state === 'collected'));
  const isStandardOperation = operation === 'create_standard' || operation === 'revise_standard';
  const draftKey = payload && 'draft_key' in payload ? payload.draft_key : undefined;
  const canOpenCandidate = Boolean(isStandardOperation && draftKey && read && read.edit_id === editId &&
    read.file.state === 'collected' && read.business.state !== 'adopted' && !candidateStandardId);

  useEffect(() => {
    const loaded = draft.data?.data;
    if (!loaded || draftDirty) return;
    setDraftContent(loaded.content);
    setDraftHash(loaded.content_hash ?? null);
  }, [draft.data, draftDirty]);

  async function retry() {
    if (!canRetry || locked.current || !read || read.projection.intent_id === null || read.projection.projection_revision === null) return;
    const revision = read.receipt_revision;
    const intentId = read.projection.intent_id;
    const projectionRevision = read.projection.projection_revision;
    if (!retryRequest.current || retryRequest.current.revision !== revision || retryRequest.current.intentId !== intentId ||
      retryRequest.current.projectionRevision !== projectionRevision) retryRequest.current = {
      id: crypto.randomUUID(), revision, intentId, projectionRevision,
    };
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.command('retryEditProjection', { id: editId }, {
        client_request_id: retryRequest.current.id, expected_revision: revision,
        payload: { expected_revision: revision, intent_id: intentId, projection_revision: projectionRevision },
      });
      if (result.receipt_url !== `/api/v1/edits/${editId}`) throw new ClientError('INVALID_RESPONSE');
      await receipt.refetch();
      retryRequest.current = undefined;
    } catch (cause) { setError(asClientError(cause)); }
    finally { locked.current = false; setBusy(false); }
  }

  const checkRequest = useRef<{ id: string; revision: number } | undefined>(undefined);
  async function check() {
    if (!read || read.edit_id !== editId || locked.current) return;
    if (!checkRequest.current || checkRequest.current.revision !== read.receipt_revision) {
      checkRequest.current = { id: crypto.randomUUID(), revision: read.receipt_revision };
    }
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.command('checkEdit', { id: editId }, {
        client_request_id: checkRequest.current.id, expected_revision: checkRequest.current.revision, payload: {},
      });
      if (result.receipt_url !== `/api/v1/edits/${editId}`) throw new ClientError('INVALID_RESPONSE');
      await receipt.refetch();
      checkRequest.current = undefined;
    } catch (cause) { setError(asClientError(cause)); }
    finally { locked.current = false; setBusy(false); }
  }

  async function saveDraft(andCheck: boolean) {
    if (!editId || !read || read.edit_id !== editId || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    setDraftSavedNotice(false);
    try {
      const response = await api.write('saveEditDraft', { id: editId }, {
        content: draftContent,
        ...(draftHash ? { expected_content_hash: draftHash } : {}),
        ...(scope ? { domain: scope.data_domain } : {}),
      }) as { data: unknown };
      const saved = editDraftSchema.parse(response.data);
      setDraftHash(saved.content_hash ?? null);
      setDraftDirty(false);
      setDraftSavedNotice(true);
      if (andCheck) {
        const result = await api.command('checkEdit', { id: editId }, {
          client_request_id: crypto.randomUUID(), expected_revision: read.receipt_revision, payload: {},
        });
        if (result.receipt_url !== `/api/v1/edits/${editId}`) throw new ClientError('INVALID_RESPONSE');
        await receipt.refetch();
      }
    } catch (cause) { setError(asClientError(cause)); }
    finally { locked.current = false; setBusy(false); }
  }

  async function openCandidate() {
    if (!canOpenCandidate || !draftKey || locked.current) return;
    if (!candidateRequest.current || candidateRequest.current.draftKey !== draftKey) {
      candidateRequest.current = { id: crypto.randomUUID(), draftKey };
    }
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const standardId = operation === 'revise_standard' && payload && 'standard_id' in payload
        ? payload.standard_id
        : null;
      const result = await api.command('createStandardCandidate', {}, {
        client_request_id: candidateRequest.current.id,
        expected_revision: null,
        payload: { standard_id: standardId, draft_key: draftKey },
      });
      const match = /^\/api\/v1\/standards\/([^/]+)\/versions$/.exec(result.receipt_url);
      if (!match?.[1]) throw new ClientError('INVALID_RESPONSE');
      const createdStandardId = decodeURIComponent(match[1]);
      setCandidateStandardId(createdStandardId);
      candidateRequest.current = undefined;
      onCandidateCreated?.(createdStandardId);
    } catch (cause) { setError(asClientError(cause)); }
    finally { locked.current = false; setBusy(false); }
  }

  async function register() {
    if (!payload || editId || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    const submitted = request.current ??= { id: crypto.randomUUID(), payload };
    try {
      const result = await api.command('createEdit', {}, {
        client_request_id: submitted.id, expected_revision: null, payload: submitted.payload as Json,
      });
      const match = /^\/api\/v1\/edits\/([A-Za-z0-9_-]+)$/.exec(result.receipt_url);
      if (!match) throw new ClientError('INVALID_RESPONSE');
      setEditId(match[1]);
    } catch (cause) { setError(asClientError(cause)); }
    finally { locked.current = false; setBusy(false); }
  }

  const actionPending = editId ? receipt.isFetching : busy;
  return <Dialog title={t(`edits.operation.${operation}`)} onClose={() => { if (!locked.current) onClose(); }}>
    <p>{t(`edits.preview.${operation}`)}</p>
    {location ? <p><code>{location.relative_path}</code></p> : <p className="muted">{t('edits.targetUnavailable')}</p>}
    {payload && <ScopeDetails request={payload} />}
    {error && <LocalizedError code={error.code} />}
    {receipt.error && <LocalizedError code={asClientError(receipt.error).code} />}
    {read && read.edit_id === editId && <>
      <EditProgress receipt={read} />
      {(operation === 'create_standard' || operation === 'revise_standard') && read.business.candidate_id && read.business.result_ref &&
        (read.business.state === 'adopted' || read.business.state === 'not_adopted') &&
        <EvaluationEvidence id={read.business.result_ref} candidate={read.business.candidate_id} />}
      {location?.obsidian_uri && !location.relative_path.includes('#') && read.file.state === 'awaiting_save' &&
        <a className="primary" href={location.obsidian_uri}>{t('edits.openObsidian')}</a>}
      {canEditInBrowser && <div className="actions">
        <button type="button" disabled={busy} data-testid="toggle-browser-draft-editor" onClick={() => {
          setEditorOpen((open) => !open);
          setDraftSavedNotice(false);
        }}>
          {editorOpen
            ? (locale === 'zh' ? '收起浏览器草稿编辑' : 'Hide in-browser draft editor')
            : (locale === 'zh' ? '浏览器内编辑草稿' : 'Edit draft in browser')}
        </button>
      </div>}
      {editorOpen && canEditInBrowser && <section data-testid="in-browser-draft-editor">
        <p className="muted">
          {locale === 'zh'
            ? '仅读写此编辑意图登记的 Markdown 文件，无需安装 Obsidian 即可直接编辑并核验收录。'
            : 'Edits only the registered Markdown file for this edit intent, allowing authoring without Obsidian.'}
        </p>
        {draft.error && <LocalizedError code={asClientError(draft.error).code} onRetry={() => { void draft.refetch(); }} />}
        {draft.isFetching && !draft.data && <p role="status">{t('status.loading')}</p>}
        <label>
          {locale === 'zh' ? 'Markdown 草稿正文' : 'Markdown draft content'}
          <textarea
            rows={14}
            value={draftContent}
            disabled={busy || (draft.isFetching && !draft.data)}
            spellCheck={false}
            data-testid="draft-editor-textarea"
            style={{ width: '100%', fontFamily: 'monospace' }}
            onChange={(event) => {
              setDraftContent(event.target.value);
              setDraftDirty(true);
              setDraftSavedNotice(false);
            }}
          />
        </label>
        {draftSavedNotice && <p role="status">
          {locale === 'zh' ? '草稿已写入 Vault 文件。' : 'Draft saved to Vault file.'}
        </p>}
        <div className="actions">
          <button type="button" className="primary" disabled={busy} data-testid="save-and-check-draft"
            onClick={() => { void saveDraft(true); }}>
            {locale === 'zh' ? '保存草稿并检查收录' : 'Save draft & check'}
          </button>
          <button type="button" disabled={busy} data-testid="save-draft-only"
            onClick={() => { void saveDraft(false); }}>
            {locale === 'zh' ? '仅保存草稿' : 'Save draft'}
          </button>
        </div>
      </section>}
      {canOpenCandidate && <div className="actions">
        <button type="button" className="primary" disabled={busy} data-testid="open-standard-candidate"
          onClick={() => { void openCandidate(); }}>
          {locale === 'zh' ? '生成标准候选' : 'Open Standard Candidate'}
        </button>
      </div>}
      {candidateStandardId && <p role="status" data-testid="candidate-created-notice">
        {locale === 'zh'
          ? `已为标准 ${candidateStandardId} 生成候选版本，请在标准页选择数据集运行评测并采纳。`
          : `Opened candidate for standard ${candidateStandardId}. Select a dataset on the Standards page to evaluate and adopt.`}
      </p>}
      {canRetry
        ? <button type="button" disabled={busy} onClick={() => { void retry(); }}>{t('edits.retryProjection')}</button>
        : read.business.state === 'adopted' && read.projection.state === 'failed' && <p>{t('edits.retryUnavailable')}</p>}
      {read.business.state === 'stale' && <p>{t('edits.staleAction')}</p>}
      {read.file.state === 'conflict' && <p>{t('edits.conflictAction')}</p>}
      {location && (read.file.state === 'awaiting_save' || read.file.state === 'invalid') &&
        <button type="button" onClick={() => { void check(); }} disabled={busy}>{t('edits.check')}</button>}
      <p className="muted">{t('edits.receiptId')} <code>{read.edit_id}</code></p>
    </>}
    <div className="actions">
      {/* Keep the same focusable action while registration becomes a receipt read. */}
      {(editId || payload) && <button type="button" className={editId ? undefined : 'primary'}
        disabled={!editId && error?.code === 'CONFLICT'} aria-disabled={actionPending || undefined}
        style={actionPending ? { opacity: 0.6, cursor: 'default' } : undefined}
        onClick={() => {
          if (actionPending) return;
          if (editId) void receipt.refetch();
          else void register();
        }}>{t(editId ? 'edits.refresh' : 'edits.register')}</button>}
      <button type="button" disabled={busy} onClick={onClose}>{t('button.cancel')}</button>
    </div>
  </Dialog>;
}

function ScopeDetails({ request }: { request: EditRequest }) {
  const { t } = useLocale();
  return <dl className="edit-progress">
    {'knowledge_id' in request && <div><dt>{t('nav.knowledge')}</dt><dd>{request.knowledge_id}</dd></div>}
    {'document_id' in request && <div><dt>{t('learning.document')}</dt><dd>{request.document_id}</dd></div>}
    {'standard_id' in request && <div><dt>{t('nav.standards')}</dt><dd>{request.standard_id}</dd></div>}
    {'base_version' in request && <div><dt>{t('learning.revision')}</dt><dd>{request.base_version}</dd></div>}
    {'expected_knowledge_revision' in request && <div><dt>{t('learning.revision')}</dt><dd>{request.expected_knowledge_revision}</dd></div>}
    {'expected_source_revision' in request && <div><dt>{t('learning.revision')}</dt><dd>{request.expected_source_revision}</dd></div>}
  </dl>;
}
