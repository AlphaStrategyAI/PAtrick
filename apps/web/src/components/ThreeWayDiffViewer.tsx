import type { ThreeWayDiffHunkDto, ThreeWayDiffResultDto } from '../api/client.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import './workspace.css';

export interface ThreeWayDiffViewerProps {
  diff: ThreeWayDiffResultDto;
  onApplyMerged?: (merged: string) => void;
  onResolveWithSide?: (side: 'current' | 'incoming', hunkIndex: number) => void;
}

const LABELS = {
  zh: {
    conflictStatus: (n: number) => `检测到 ${n} 处合并冲突`,
    cleanStatus: '无冲突，可直接合并',
    unchanged: '未变更',
    incomingOnly: '外部新增/更新',
    localOnly: '本地修改',
    conflicts: '冲突块',
    base: '共同基线 (Base)',
    current: '当前磁盘版本 (Current)',
    incoming: '待并入版本 (Incoming)',
    applyMerged: '采用无冲突合并结果',
    useCurrent: '保留本地',
    useIncoming: '采用外部',
    hunkKind: {
      unchanged: '未变更',
      incoming_only: '外部变更',
      local_only: '本地变更',
      conflict: '三方冲突',
    },
  },
  en: {
    conflictStatus: (n: number) => `${n} merge conflict(s) detected`,
    cleanStatus: 'Clean three-way merge ready',
    unchanged: 'Unchanged',
    incomingOnly: 'Incoming',
    localOnly: 'Local',
    conflicts: 'Conflicts',
    base: 'Base',
    current: 'Current (Disk)',
    incoming: 'Incoming',
    applyMerged: 'Apply Merged Result',
    useCurrent: 'Keep Local',
    useIncoming: 'Accept Incoming',
    hunkKind: {
      unchanged: 'Unchanged',
      incoming_only: 'Incoming Only',
      local_only: 'Local Only',
      conflict: 'Conflict',
    },
  },
} as const;

function linesText(lines: string[]): string {
  return lines.length > 0 ? lines.join('\n') : '(empty)';
}

function HunkBlock({
  hunk,
  index,
  locale,
  onResolveWithSide,
}: {
  hunk: ThreeWayDiffHunkDto;
  index: number;
  locale: 'zh' | 'en';
  onResolveWithSide?: (side: 'current' | 'incoming', hunkIndex: number) => void;
}) {
  const copy = LABELS[locale];
  return (
    <div className={`diff-hunk diff-hunk-${hunk.kind}`} data-testid={`diff-hunk-${hunk.kind}`}>
      <div className="diff-hunk-header">
        <span>#{index + 1} · {copy.hunkKind[hunk.kind]}</span>
        {hunk.kind === 'conflict' && onResolveWithSide && (
          <div className="actions">
            <button type="button" onClick={() => onResolveWithSide('current', index)}>{copy.useCurrent}</button>
            <button type="button" onClick={() => onResolveWithSide('incoming', index)}>{copy.useIncoming}</button>
          </div>
        )}
      </div>
      {hunk.kind === 'conflict' ? (
        <div className="diff-conflict-grid">
          <div className="diff-conflict-pane">
            <h5>{copy.base}</h5>
            <pre>{linesText(hunk.base)}</pre>
          </div>
          <div className="diff-conflict-pane">
            <h5>{copy.current}</h5>
            <pre>{linesText(hunk.current)}</pre>
          </div>
          <div className="diff-conflict-pane">
            <h5>{copy.incoming}</h5>
            <pre>{linesText(hunk.incoming)}</pre>
          </div>
        </div>
      ) : (
        <pre>
          {hunk.kind === 'incoming_only'
            ? linesText(hunk.incoming)
            : linesText(hunk.current)}
        </pre>
      )}
    </div>
  );
}

export function ThreeWayDiffViewer({ diff, onApplyMerged, onResolveWithSide }: ThreeWayDiffViewerProps) {
  const { locale } = useLocale();
  const copy = LABELS[locale];

  return (
    <div className="diff-viewer" data-testid="three-way-diff-viewer">
      <div className="workspace-toolbar">
        <strong data-testid="three-way-diff-status">
          {diff.has_conflicts ? copy.conflictStatus(diff.stats.conflicts) : copy.cleanStatus}
        </strong>
        {diff.path && <code>{diff.path}</code>}
        {!diff.has_conflicts && diff.merged !== null && onApplyMerged && (
          <button
            type="button"
            data-testid="apply-merged-diff"
            onClick={() => onApplyMerged(diff.merged ?? '')}
          >
            {copy.applyMerged}
          </button>
        )}
      </div>

      <div className="diff-stats" data-testid="three-way-diff-stats">
        <span>{copy.unchanged}: {diff.stats.unchanged}</span>
        <span>{copy.incomingOnly}: {diff.stats.incoming_only}</span>
        <span>{copy.localOnly}: {diff.stats.local_only}</span>
        <span>{copy.conflicts}: {diff.stats.conflicts}</span>
      </div>

      {diff.hunks.map((hunk, index) => (
        <HunkBlock
          key={`${hunk.kind}-${index}`}
          hunk={hunk}
          index={index}
          locale={locale}
          onResolveWithSide={onResolveWithSide}
        />
      ))}
    </div>
  );
}
