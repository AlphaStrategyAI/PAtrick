import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ClientError,
  type ThreeWayDiffResultDto,
  type WorkspaceDocDto,
  type WorkspaceDocKindDto,
  type WorkspaceDocMetaDto,
  type WorkspaceSearchHitDto,
} from '../api/client.js';
import { useService } from '../api/query.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import { SafeMarkdown } from './shared.js';
import { ThreeWayDiffViewer } from './ThreeWayDiffViewer.js';
import './workspace.css';

export interface MarkdownWorkspacePanelProps {
  defaultKind?: WorkspaceDocKindDto;
  enableThreeWayDiff?: boolean;
  title?: string;
}

const KINDS: Array<'all' | WorkspaceDocKindDto> = ['all', 'knowledge', 'standard', 'candidate', 'case', 'other'];

const COPY = {
  zh: {
    heading: '统一 Markdown 原稿工作区',
    subtitle: '以本地 Markdown 文件为唯一真源，支持 FTS5 全文检索、原文编辑、Preview 渲染与三方 Diff 比对。',
    kinds: {
      all: '全部',
      knowledge: '知识 (Knowledge)',
      standard: '标准 (Standard)',
      candidate: '候选 (Candidate)',
      case: '案例 (Case)',
      other: '其他',
    },
    searchPlaceholder: '搜索标题、标签、正文 (FTS5 Trigram)...',
    searchBtn: '搜索',
    clearSearch: '重置',
    syncBtn: '重建索引',
    newDocBtn: '新建 .md 原稿',
    pathLabel: '相对路径 (例如 knowledge/note.md)',
    docTitleLabel: '文档标题',
    createBtn: '创建并保存',
    cancelBtn: '取消',
    loading: '加载工作区文档中...',
    empty: '暂无匹配的 Markdown 原稿。可直接创建，或将 .md 文件放入工作区目录。',
    editMode: '编辑原文',
    previewMode: 'Markdown 预览',
    saveBtn: '保存原稿',
    reloadBtn: '重新读取',
    deleteBtn: '删除',
    compareBtn: '三方 Diff 比对',
    runDiffBtn: '计算三方 Diff',
    baseInput: '基线版本 (Base Markdown)',
    incomingInput: '外部待合并版本 (Incoming Markdown)',
    conflictBanner: '保存失败：磁盘文件已被外部修改（SHA-256 冲突），请先查看三方 Diff 或重新读取磁盘版本。',
    savedNotice: '已写入本地 Markdown 原稿并同步 SQLite 索引。',
    syncedNotice: (n: number, r: number, t: number) => `索引已同步：更新 ${n}，移除 ${r}，共 ${t} 篇文档。`,
    noService: '本地工作区服务尚未挂载。',
  },
  en: {
    heading: 'Unified Markdown Workspace',
    subtitle: 'File-first Markdown source of truth with local SQLite FTS5 trigram search, raw editing, preview, and 3-way diff.',
    kinds: {
      all: 'All',
      knowledge: 'Knowledge',
      standard: 'Standards',
      candidate: 'Candidates',
      case: 'Cases',
      other: 'Other',
    },
    searchPlaceholder: 'Search titles, tags, or Markdown body (FTS5)...',
    searchBtn: 'Search',
    clearSearch: 'Reset',
    syncBtn: 'Sync Index',
    newDocBtn: 'New .md File',
    pathLabel: 'Relative Path (e.g. knowledge/note.md)',
    docTitleLabel: 'Document Title',
    createBtn: 'Create & Save',
    cancelBtn: 'Cancel',
    loading: 'Loading workspace Markdown files...',
    empty: 'No Markdown files found in this filter. Create one or place .md files inside your workspace folder.',
    editMode: 'Edit Raw .md',
    previewMode: 'Markdown Preview',
    saveBtn: 'Save .md',
    reloadBtn: 'Reload Disk',
    deleteBtn: 'Delete',
    compareBtn: '3-Way Diff',
    runDiffBtn: 'Compute 3-Way Diff',
    baseInput: 'Base Markdown',
    incomingInput: 'Incoming Markdown',
    conflictBanner: 'Save conflicted with external disk changes (SHA-256 mismatch). Review 3-way diff or reload.',
    savedNotice: 'Saved Markdown file to disk and updated SQLite FTS5 index.',
    syncedNotice: (n: number, r: number, t: number) => `Index synced: ${n} updated, ${r} removed, ${t} total.`,
    noService: 'Workspace API is not attached in this view.',
  },
} as const;

function defaultFolderFor(kind: 'all' | WorkspaceDocKindDto): string {
  if (kind === 'standard') return 'standards/new-standard.md';
  if (kind === 'candidate') return 'candidates/new-candidate.md';
  if (kind === 'case') return 'cases/new-case.md';
  return 'knowledge/new-note.md';
}

function buildStarterMarkdown(title: string, kind: 'all' | WorkspaceDocKindDto): string {
  const safeKind = kind === 'all' ? 'knowledge' : kind;
  return `---\ntitle: ${title || 'Untitled Note'}\nkind: ${safeKind}\ntags: []\n---\n\n# ${title || 'Untitled Note'}\n\n`;
}

export function MarkdownWorkspacePanel({
  defaultKind = 'knowledge',
  enableThreeWayDiff = false,
  title,
}: MarkdownWorkspacePanelProps) {
  const { locale } = useLocale();
  const copy = COPY[locale];
  const service = useService() as { api?: ReturnType<typeof useService>['api'] } | null;
  const api = service?.api;
  const hasApi = Boolean(api && typeof api.listWorkspaceDocs === 'function');

  const [kindFilter, setKindFilter] = useState<'all' | WorkspaceDocKindDto>(defaultKind);
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [docs, setDocs] = useState<WorkspaceDocMetaDto[]>([]);
  const [searchText, setSearchText] = useState('');
  const [searchHits, setSearchHits] = useState<WorkspaceSearchHitDto[] | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedDoc, setSelectedDoc] = useState<WorkspaceDocDto | null>(null);
  const [draftContent, setDraftContent] = useState('');
  const [previewMode, setPreviewMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictActive, setConflictActive] = useState(false);

  const [creatingNew, setCreatingNew] = useState(false);
  const [newPath, setNewPath] = useState(() => defaultFolderFor(defaultKind));
  const [newTitle, setNewTitle] = useState('');

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffBase, setDiffBase] = useState('');
  const [diffIncoming, setDiffIncoming] = useState('');
  const [diffResult, setDiffResult] = useState<ThreeWayDiffResultDto | null>(null);

  const loadList = useCallback(async (activeKind: 'all' | WorkspaceDocKindDto) => {
    if (!api || typeof api.listWorkspaceDocs !== 'function') return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const result = await api.listWorkspaceDocs(activeKind === 'all' ? {} : { kind: activeKind });
      setWorkspaceDir(result.workspace_dir);
      setDocs(result.docs);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [api]);

  const openDocument = useCallback(async (docPath: string) => {
    if (!api || typeof api.readWorkspaceDoc !== 'function') return;
    setErrorMessage(null);
    setConflictActive(false);
    try {
      const doc = await api.readWorkspaceDoc(docPath);
      setSelectedPath(doc.path);
      setSelectedDoc(doc);
      setDraftContent(doc.content);
      setDiffBase(doc.content);
      setDiffResult(null);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, [api]);

  useEffect(() => {
    if (!hasApi) return;
    void loadList(kindFilter);
  }, [hasApi, kindFilter, loadList]);

  async function handleSearch(event: FormEvent) {
    event.preventDefault();
    if (!api || typeof api.searchWorkspaceDocs !== 'function') return;
    const trimmed = searchText.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    setErrorMessage(null);
    try {
      const response = await api.searchWorkspaceDocs(trimmed, {
        kind: kindFilter === 'all' ? undefined : kindFilter,
        limit: 40,
      });
      setSearchHits(response.results);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleSync() {
    if (!api || typeof api.syncWorkspaceDocs !== 'function') return;
    setErrorMessage(null);
    try {
      const res = await api.syncWorkspaceDocs();
      setStatusMessage(copy.syncedNotice(res.synced, res.removed, res.total));
      await loadList(kindFilter);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleCreateDoc(event: FormEvent) {
    event.preventDefault();
    if (!api || typeof api.saveWorkspaceDoc !== 'function') return;
    const targetPath = newPath.trim();
    if (!targetPath) return;
    setErrorMessage(null);
    try {
      const saved = await api.saveWorkspaceDoc({
        path: targetPath,
        content: buildStarterMarkdown(newTitle.trim() || targetPath, kindFilter),
      });
      setCreatingNew(false);
      setNewTitle('');
      setSelectedPath(saved.path);
      setSelectedDoc(saved);
      setDraftContent(saved.content);
      setDiffBase(saved.content);
      setStatusMessage(copy.savedNotice);
      await loadList(kindFilter);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleSave() {
    if (!api || typeof api.saveWorkspaceDoc !== 'function' || !selectedPath) return;
    setErrorMessage(null);
    setConflictActive(false);
    setStatusMessage(null);
    try {
      const saved = await api.saveWorkspaceDoc({
        path: selectedPath,
        content: draftContent,
        expected_sha256: selectedDoc?.sha256,
      });
      setSelectedDoc(saved);
      setDraftContent(saved.content);
      setDiffBase(saved.content);
      setStatusMessage(copy.savedNotice);
      await loadList(kindFilter);
    } catch (error) {
      if (error instanceof ClientError && (error.code === 'WORKSPACE_DOC_CONFLICT' || error.status === 409)) {
        setConflictActive(true);
        setErrorMessage(copy.conflictBanner);
        if (enableThreeWayDiff && selectedDoc) {
          setDiffOpen(true);
          setDiffBase(selectedDoc.content);
          setDiffIncoming(draftContent);
        }
        return;
      }
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDelete() {
    if (!api || typeof api.deleteWorkspaceDoc !== 'function' || !selectedPath) return;
    setErrorMessage(null);
    try {
      await api.deleteWorkspaceDoc(selectedPath, selectedDoc?.sha256);
      setSelectedPath(null);
      setSelectedDoc(null);
      setDraftContent('');
      await loadList(kindFilter);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleComputeDiff() {
    if (!api || typeof api.diffWorkspaceDoc !== 'function') return;
    setErrorMessage(null);
    try {
      const res = await api.diffWorkspaceDoc({
        path: selectedPath ?? undefined,
        base: diffBase,
        current: selectedPath ? undefined : draftContent,
        incoming: diffIncoming,
      });
      setDiffResult(res);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  const displayedItems = searchHits
    ? searchHits.map((hit) => ({
      path: hit.path,
      kind: hit.kind,
      title: hit.title,
      tags: hit.tags,
      snippet: hit.snippet,
    }))
    : docs.map((doc) => ({
      path: doc.path,
      kind: doc.kind,
      title: doc.title,
      tags: doc.tags,
      snippet: doc.summary,
    }));

  return (
    <section className="card workspace-panel" data-testid="markdown-workspace-panel">
      <div className="workspace-toolbar">
        <div>
          <h3>{title ?? copy.heading}</h3>
          <p>{copy.subtitle}</p>
          {workspaceDir && <p className="workspace-doc-meta"><code>{workspaceDir}</code></p>}
        </div>
        {hasApi && (
          <div className="actions">
            <button type="button" onClick={() => void handleSync()}>{copy.syncBtn}</button>
            <button
              type="button"
              onClick={() => {
                setNewPath(defaultFolderFor(kindFilter));
                setCreatingNew((v) => !v);
              }}
            >
              {copy.newDocBtn}
            </button>
          </div>
        )}
      </div>

      {!hasApi && <p>{copy.noService}</p>}

      {hasApi && (
        <>
          <div className="workspace-tabs" role="group">
            {KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                className="workspace-tab"
                aria-pressed={kindFilter === kind}
                onClick={() => {
                  setKindFilter(kind);
                  setSearchHits(null);
                }}
              >
                {copy.kinds[kind]}
              </button>
            ))}
          </div>

          <form className="workspace-toolbar" onSubmit={(e) => void handleSearch(e)}>
            <div className="workspace-search-form">
              <input
                aria-label={copy.searchPlaceholder}
                placeholder={copy.searchPlaceholder}
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
              <button type="submit">{copy.searchBtn}</button>
              {searchHits && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchText('');
                    setSearchHits(null);
                  }}
                >
                  {copy.clearSearch}
                </button>
              )}
            </div>
          </form>

          {creatingNew && (
            <form className="workspace-new-form" onSubmit={(e) => void handleCreateDoc(e)}>
              <label>
                {copy.pathLabel}
                <input value={newPath} onChange={(e) => setNewPath(e.target.value)} required />
              </label>
              <label>
                {copy.docTitleLabel}
                <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              </label>
              <div className="actions">
                <button type="submit">{copy.createBtn}</button>
                <button type="button" onClick={() => setCreatingNew(false)}>{copy.cancelBtn}</button>
              </div>
            </form>
          )}

          {errorMessage && (
            <div className="quota-alert" role="alert" data-testid="workspace-error">
              <p>{errorMessage}</p>
              {conflictActive && selectedPath && (
                <button type="button" onClick={() => void openDocument(selectedPath)}>{copy.reloadBtn}</button>
              )}
            </div>
          )}

          {statusMessage && <p data-testid="workspace-status">{statusMessage}</p>}
          {loading && <p>{copy.loading}</p>}

          <div className="workspace-split">
            <div>
              {displayedItems.length === 0 ? (
                <p>{copy.empty}</p>
              ) : (
                <ul className="workspace-doc-list">
                  {displayedItems.map((item) => (
                    <li key={item.path}>
                      <button
                        type="button"
                        className="workspace-doc-item"
                        aria-current={selectedPath === item.path ? 'true' : undefined}
                        onClick={() => void openDocument(item.path)}
                      >
                        <strong>{item.title}</strong>
                        <div className="workspace-doc-meta">
                          <code>{item.path}</code>
                          <span>[{item.kind}]</span>
                        </div>
                        {item.snippet && <div className="workspace-doc-meta">{item.snippet}</div>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              {selectedDoc && (
                <div>
                  <div className="workspace-toolbar">
                    <code>{selectedDoc.path}</code>
                    <span className="workspace-doc-meta">sha256: {selectedDoc.sha256.slice(0, 12)}</span>
                    <div className="actions">
                      <button type="button" onClick={() => setPreviewMode((p) => !p)}>
                        {previewMode ? copy.editMode : copy.previewMode}
                      </button>
                      <button type="button" onClick={() => void handleSave()}>{copy.saveBtn}</button>
                      <button type="button" onClick={() => void openDocument(selectedDoc.path)}>{copy.reloadBtn}</button>
                      <button type="button" onClick={() => void handleDelete()}>{copy.deleteBtn}</button>
                      {enableThreeWayDiff && (
                        <button type="button" onClick={() => setDiffOpen((open) => !open)}>{copy.compareBtn}</button>
                      )}
                    </div>
                  </div>

                  {previewMode ? (
                    <div className="card">
                      <SafeMarkdown>{draftContent}</SafeMarkdown>
                    </div>
                  ) : (
                    <textarea
                      aria-label={selectedDoc.path}
                      className="workspace-editor-area"
                      value={draftContent}
                      onChange={(e) => setDraftContent(e.target.value)}
                    />
                  )}
                </div>
              )}

              {enableThreeWayDiff && diffOpen && (
                <div className="workspace-new-form" data-testid="three-way-diff-drawer">
                  <label>
                    {copy.baseInput}
                    <textarea
                      rows={4}
                      className="workspace-editor-area"
                      value={diffBase}
                      onChange={(e) => setDiffBase(e.target.value)}
                    />
                  </label>
                  <label>
                    {copy.incomingInput}
                    <textarea
                      rows={4}
                      className="workspace-editor-area"
                      value={diffIncoming}
                      onChange={(e) => setDiffIncoming(e.target.value)}
                    />
                  </label>
                  <div className="actions">
                    <button type="button" onClick={() => void handleComputeDiff()}>{copy.runDiffBtn}</button>
                  </div>
                  {diffResult && (
                    <ThreeWayDiffViewer
                      diff={diffResult}
                      onApplyMerged={(merged) => {
                        setDraftContent(merged);
                        setDiffOpen(false);
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
