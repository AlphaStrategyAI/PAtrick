import { useState } from 'react';
import { evaluationDatasetListSchema } from '@patrick/contracts/resources';
import { ClientError } from '../../api/client.js';
import { asClientError, useScopedSnapshot, useService } from '../../api/query.js';
import { LocalizedError } from '../../components/shared.js';
import { MarkdownWorkspacePanel } from '../../components/MarkdownWorkspacePanel.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { EditDialog, parseEditTarget, type EditRequest } from '../edits/EditDialog.js';
import { integer, may, parseList, record, string, T16Access } from '../edits/support.js';
import { EvaluationEvidence } from './EvaluationEvidence.js';

function parseStandard(value: unknown) {
  const row = record(value);
  return { id: string(row.standard_id), current: row.active_version === null ? null : integer(row.active_version), degraded: row.degraded === true };
}
function parseVersion(value: unknown) {
  const row = record(value);
  return { version: integer(row.version), status: string(row.status), report: typeof row.report_id === 'string' ? row.report_id : undefined };
}
type Standard = ReturnType<typeof parseStandard>;

export function StandardsPage() {
  return <T16Access scoped permission="standards.read">{(operations) => <StandardView operations={operations} />}</T16Access>;
}

function StandardView({ operations }: { operations: readonly string[] }) {
  const { locale, t } = useLocale();
  const list = useScopedSnapshot('listStandards', {}, (value) => parseList(value, parseStandard));
  const [selected, select] = useState<string>();
  const [draft, setDraft] = useState<EditRequest>();
  const items = list.data?.data;
  const canEdit = may(operations, 'edits.write') && may(operations, 'edits.read');
  const hasActiveStandard = Boolean(items?.some((item) => item.current !== null));

  function startCreate() {
    setDraft({ operation: 'create_standard', draft_key: crypto.randomUUID(), expected_active_version: null });
  }
  function startRevision(standard: Standard) {
    if (standard.current === null) return;
    setDraft({ operation: 'revise_standard', standard_id: standard.id, base_version: standard.current, draft_key: crypto.randomUUID() });
  }
  return <>
    <section className="card">
      {list.error && <LocalizedError code={asClientError(list.error).code} onRetry={() => { void list.refetch(); }} />}
      {items?.length === 0 && <p>{t('empty.standards')}</p>}
      {items && !hasActiveStandard && canEdit &&
        <button type="button" onClick={startCreate}>
          {t('edits.operation.create_standard')}
        </button>}
      {items && hasActiveStandard && canEdit &&
        <button type="button" data-testid="create-additional-standard" onClick={startCreate}>
          {locale === 'zh' ? '新增标准' : 'New standard'}
        </button>}
      {items && <ul>{items.map((item) => <li key={item.id}>
        <button type="button" aria-pressed={selected === item.id} onClick={() => select(item.id)}>{item.id}</button>
        <p>{item.current === null ? t('standards.candidate') : <>{t(item.degraded ? 'standards.degraded' : 'standards.current')} {item.current}</>}</p>
        {item.current !== null && canEdit &&
          <button type="button" onClick={() => startRevision(item)}>{t('edits.operation.revise_standard')}</button>}
      </li>)}</ul>}
    </section>
    {selected && <VersionComparison key={selected} id={selected} operations={operations} onAdopted={() => { void list.refetch(); }} />}
    {draft && <StandardDraft
      draft={draft}
      onCandidateCreated={(standardId) => {
        select(standardId);
        void list.refetch();
      }}
      onClose={() => {
        setDraft(undefined);
        void list.refetch();
      }}
    />}
    <MarkdownWorkspacePanel defaultKind="standard" enableThreeWayDiff />
  </>;
}

function StandardDraft({ draft, onCandidateCreated, onClose }: {
  draft: EditRequest;
  onCandidateCreated: (standardId: string) => void;
  onClose: () => void;
}) {
  const id = draft.operation === 'revise_standard' ? draft.standard_id : '';
  const target = useScopedSnapshot('getStandardEditTarget', { id }, parseEditTarget, { enabled: !!id });
  const base = target.data?.data;
  return <EditDialog operation={draft.operation} payload={base ? { ...draft, vault_id: base.vault_id } : draft}
    target={base ? { ...base, obsidian_uri: undefined } : undefined} onCandidateCreated={onCandidateCreated} onClose={onClose} />;
}

function VersionComparison({ id, operations, onAdopted }: {
  id: string;
  operations: readonly string[];
  onAdopted: () => void;
}) {
  const { locale, t } = useLocale();
  const { api } = useService();
  const versions = useScopedSnapshot('listStandardVersions', { id }, (value) => ({
    items: parseList(value, parseVersion),
    candidates: parseList({ items: record(value).candidates }, (input) => {
      const candidate = record(input);
      return {
        id: string(candidate.candidate_id),
        status: string(candidate.status),
        report: typeof candidate.report_id === 'string' ? candidate.report_id : undefined,
        reportDecision: typeof candidate.report_decision === 'string' ? candidate.report_decision : undefined,
        pointerRevision: typeof candidate.pointer_revision === 'number' ? integer(candidate.pointer_revision) : 0,
      };
    }),
  }));
  const datasets = useScopedSnapshot('listEvaluationDatasets', {}, evaluationDatasetListSchema.parse, {
    enabled: may(operations, 'standards.read'),
  });
  const [reportId, selectReport] = useState('');
  const [selectedDataset, setSelectedDataset] = useState('');
  const [busyCandidate, setBusyCandidate] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [adoptedNotice, setAdoptedNotice] = useState(false);

  const datasetItems = datasets.data?.data.items ?? [];
  const effectiveDatasetId = selectedDataset || datasetItems[0]?.dataset_id || '';
  const canEvaluate = may(operations, 'standards.write');
  const canAdopt = may(operations, 'owner');

  async function evaluateCandidate(candidateId: string, pointerRevision: number) {
    if (!effectiveDatasetId || busyCandidate) return;
    setBusyCandidate(candidateId);
    setActionError(undefined);
    setAdoptedNotice(false);
    try {
      const result = await api.command('evaluateStandardCandidate', { id: candidateId }, {
        client_request_id: crypto.randomUUID(),
        expected_revision: pointerRevision,
        payload: { dataset_id: effectiveDatasetId },
      });
      const match = /^\/api\/v1\/evaluations\/([^/]+)$/.exec(result.receipt_url);
      if (!match?.[1]) throw new ClientError('INVALID_RESPONSE');
      selectReport(decodeURIComponent(match[1]));
      await versions.refetch();
    } catch (cause) {
      setActionError(asClientError(cause).code);
    } finally {
      setBusyCandidate(undefined);
    }
  }

  async function adoptCandidate(candidateId: string, pointerRevision: number, candidateReportId: string) {
    if (busyCandidate) return;
    setBusyCandidate(candidateId);
    setActionError(undefined);
    setAdoptedNotice(false);
    try {
      await api.command('adoptStandardCandidate', { id: candidateId }, {
        client_request_id: crypto.randomUUID(),
        expected_revision: pointerRevision,
        payload: { report_id: candidateReportId },
      });
      setAdoptedNotice(true);
      selectReport(candidateReportId);
      await versions.refetch();
      onAdopted();
    } catch (cause) {
      setActionError(asClientError(cause).code);
    } finally {
      setBusyCandidate(undefined);
    }
  }

  return <section className="card">
    <h2>{t('standards.versions')}</h2>
    {versions.error && <LocalizedError code={asClientError(versions.error).code} />}
    {actionError && <LocalizedError code={actionError} />}
    {adoptedNotice && <p role="status" data-testid="adoption-success-notice">
      {locale === 'zh'
        ? '标准已采纳并激活，生效版本与 Vault 系统视图导回状态已刷新。'
        : 'Standard adopted and activated. Active version and Vault write-back status refreshed.'}
    </p>}
    <ul>{versions.data?.data.items.map((version) => <li key={version.version}>
      {t('learning.revision')} {version.version} · {version.status === 'active' ? t('standards.current')
        : version.status === 'candidate' ? t('standards.candidate')
          : version.status === 'withdrawn' ? t('learning.withdrawn') : t('standards.historical')}
      {version.report && <button type="button" onClick={() => selectReport(version.report!)}>{t('standards.evaluation')}</button>}
    </li>)}</ul>
    {versions.data?.data.candidates.length ? <ul>{versions.data.data.candidates.map((candidate) => <li key={candidate.id}>
      {t('standards.candidate')} <code>{candidate.id}</code> · {t(candidate.status === 'stale' ? 'edits.business.stale'
        : candidate.status === 'not_adopted' ? 'edits.business.not_adopted' : 'edits.business.pending')}
      {candidate.report && <button type="button" onClick={() => selectReport(candidate.report!)}>{t('standards.evaluation')}</button>}
      {candidate.status === 'open' && canEvaluate && <div className="actions">
        <label>
          {t('standards.dataset')}
          <select
            value={effectiveDatasetId}
            disabled={!!busyCandidate || datasetItems.length === 0}
            data-testid={`dataset-select-${candidate.id}`}
            onChange={(event) => setSelectedDataset(event.target.value)}
          >
            {datasetItems.length === 0 && <option value="">
              {locale === 'zh' ? '暂无可用评测数据集' : 'No evaluation datasets'}
            </option>}
            {datasetItems.map((dataset) => <option key={dataset.dataset_id} value={dataset.dataset_id}>
              {dataset.dataset_id} ({dataset.training_count ?? dataset.case_count}/{dataset.holdout_count ?? 0})
            </option>)}
          </select>
        </label>
        <button
          type="button"
          disabled={!effectiveDatasetId || !!busyCandidate}
          data-testid={`evaluate-candidate-${candidate.id}`}
          onClick={() => { void evaluateCandidate(candidate.id, candidate.pointerRevision); }}
        >
          {busyCandidate === candidate.id
            ? (locale === 'zh' ? '正在评测…' : 'Evaluating…')
            : (locale === 'zh' ? '运行评测' : 'Evaluate Candidate')}
        </button>
        {canAdopt && candidate.report && candidate.reportDecision === 'pass' && <button
          type="button"
          className="primary"
          disabled={!!busyCandidate}
          data-testid={`adopt-candidate-${candidate.id}`}
          onClick={() => { void adoptCandidate(candidate.id, candidate.pointerRevision, candidate.report!); }}
        >
          {locale === 'zh' ? '采纳标准' : 'Adopt Standard'}
        </button>}
      </div>}
    </li>)}</ul> : null}
    {reportId && <EvaluationEvidence id={reportId} />}
    {versions.data?.data.items.every((version) => !version.report) && versions.data.data.candidates.every((candidate) => !candidate.report) &&
      <p className="muted">{t('standards.evidenceUnavailable')}</p>}
  </section>;
}
