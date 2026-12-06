import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { SpendSummaryDto, ThreeWayDiffResultDto, WorkWhyDto } from '../../apps/web/src/api/client.js';
import { MarkdownWorkspacePanel } from '../../apps/web/src/components/MarkdownWorkspacePanel.js';
import { SpendSummaryCard } from '../../apps/web/src/components/SpendSummaryCard.js';
import { ThreeWayDiffViewer } from '../../apps/web/src/components/ThreeWayDiffViewer.js';
import { WorkWhySection } from '../../apps/web/src/components/WorkWhySection.js';
import { LocaleProvider } from '../../apps/web/src/i18n/LocaleProvider.js';

vi.mock('../../apps/web/src/api/query.js', () => ({
  useService: () => ({
    api: {
      listWorkspaceDocs: vi.fn(),
      readWorkWhy: vi.fn(),
      readSpendSummary: vi.fn(),
    },
  }),
}));

function renderLocalized(language: string, node: ReturnType<typeof createElement>): string {
  vi.stubGlobal('navigator', { languages: [language] });
  try {
    return renderToStaticMarkup(createElement(LocaleProvider, { account: null, children: node }));
  } finally {
    vi.unstubAllGlobals();
  }
}

describe.each([
  {
    language: 'en-US',
    cleanLabel: 'Clean three-way merge ready',
    applyLabel: 'Apply Merged Result',
    conflictLabel: '1 merge conflict(s) detected',
    workspaceHeading: 'Unified Markdown Workspace',
    syncLabel: 'Sync Index',
    newDocLabel: 'New .md File',
    quotaLabel: 'Model Quota Exceeded (QUOTA_EXCEEDED)',
    spendHeading: 'Post-Hoc Model Spend Logs (spend_logs)',
  },
  {
    language: 'zh-CN',
    cleanLabel: '无冲突，可直接合并',
    applyLabel: '采用无冲突合并结果',
    conflictLabel: '检测到 1 处合并冲突',
    workspaceHeading: '统一 Markdown 原稿工作区',
    syncLabel: '重建索引',
    newDocLabel: '新建 .md 原稿',
    quotaLabel: '模型额度已用尽 (QUOTA_EXCEEDED)',
    spendHeading: '后验模型消耗明细 (spend_logs)',
  },
] as const)('v2-lite web workbench UI components in $language', (copy) => {
  test('ThreeWayDiffViewer renders clean merges and conflict panes', () => {
    const cleanDiff: ThreeWayDiffResultDto = {
      path: 'standards/api-guideline.md',
      has_conflicts: false,
      merged: '# Standard\n\nMerged rule',
      hunks: [
        { kind: 'unchanged', base: ['# Standard'], current: ['# Standard'], incoming: ['# Standard'] },
        { kind: 'incoming_only', base: [], current: [], incoming: ['Merged rule'] },
      ],
      stats: { unchanged: 1, incoming_only: 1, local_only: 0, conflicts: 0 },
    };

    const cleanHtml = renderLocalized(copy.language, createElement(ThreeWayDiffViewer, {
      diff: cleanDiff,
      onApplyMerged: () => {},
    }));
    expect(cleanHtml).toContain('data-testid="three-way-diff-viewer"');
    expect(cleanHtml).toContain(copy.cleanLabel);
    expect(cleanHtml).toContain('data-testid="apply-merged-diff"');
    expect(cleanHtml).toContain(copy.applyLabel);

    const conflictDiff: ThreeWayDiffResultDto = {
      path: 'standards/api-guideline.md',
      has_conflicts: true,
      merged: null,
      hunks: [
        {
          kind: 'conflict',
          base: ['Rule A'],
          current: ['Rule A (local edit)'],
          incoming: ['Rule A (incoming edit)'],
        },
      ],
      stats: { unchanged: 0, incoming_only: 0, local_only: 0, conflicts: 1 },
    };

    const conflictHtml = renderLocalized(copy.language, createElement(ThreeWayDiffViewer, {
      diff: conflictDiff,
    }));
    expect(conflictHtml).toContain(copy.conflictLabel);
    expect(conflictHtml).toContain('data-testid="diff-hunk-conflict"');
    expect(conflictHtml).toContain('Rule A (local edit)');
    expect(conflictHtml).toContain('Rule A (incoming edit)');
    expect(conflictHtml).not.toContain('data-testid="apply-merged-diff"');
  });

  test('MarkdownWorkspacePanel renders unified workspace controls and filters', () => {
    const html = renderLocalized(copy.language, createElement(MarkdownWorkspacePanel, {
      defaultKind: 'standard',
      enableThreeWayDiff: true,
    }));
    expect(html).toContain('data-testid="markdown-workspace-panel"');
    expect(html).toContain(copy.workspaceHeading);
    expect(html).toContain(copy.syncLabel);
    expect(html).toContain(copy.newDocLabel);
    expect(html).toContain('FTS5');
  });

  test('WorkWhySection surfaces causal trace and prominent QUOTA_EXCEEDED alert', () => {
    const why: WorkWhyDto = {
      work_id: 'work-v2-1',
      entries: [
        {
          trace_id: 1,
          work_id: 'work-v2-1',
          generation: 1,
          run_id: 7,
          parent_trace_id: null,
          kind: 'quota_exceeded',
          actor: 'pi-agent',
          summary: 'Upstream provider returned insufficient quota',
          detail: { code: 'QUOTA_EXCEEDED' },
          created_at: '2026-12-06T12:00:00.000Z',
        },
      ],
      hub_events: [
        {
          event_id: 'evt-1',
          root: 'work-v2-1',
          cause: 'user_submit',
          generation: 1,
          hops: 1,
          kind: 'work.executed',
          request_id: 'req-1',
          stage_key: 'execute',
          hub_event: 42,
          created_at: '2026-12-06T12:00:00.000Z',
        },
      ],
      spend: {
        totals: {
          calls: 1,
          ok_calls: 0,
          quota_exceeded_calls: 1,
          error_calls: 0,
          input_tokens: 1200,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          total_tokens: 1200,
          cost_micros: 12500,
        },
        recent: [
          {
            spend_id: 9,
            work_id: 'work-v2-1',
            consultation_id: null,
            run_id: 7,
            backend: 'pi-agent',
            provider: 'openai',
            model: 'gpt-4o-mini',
            input_tokens: 1200,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_micros: 12500,
            status: 'quota_exceeded',
            error_code: 'QUOTA_EXCEEDED',
            error_message: 'HTTP 429 insufficient_quota',
            created_at: '2026-12-06T12:00:00.000Z',
          },
        ],
      },
    };

    const html = renderLocalized(copy.language, createElement(WorkWhySection, {
      workId: 'work-v2-1',
      initialWhy: why,
    }));
    expect(html).toContain('data-testid="work-why-panel"');
    expect(html).toContain('data-testid="quota-exceeded-banner"');
    expect(html).toContain(copy.quotaLabel);
    expect(html).toContain('HTTP 429 insufficient_quota');
    expect(html).toContain('pi-agent');
    expect(html).toContain('work.executed');
    expect(html).toContain('$0.0125');
  });

  test('SpendSummaryCard renders post-hoc spend totals and recent rows', () => {
    const summary: SpendSummaryDto = {
      totals: {
        calls: 2,
        ok_calls: 1,
        quota_exceeded_calls: 1,
        error_calls: 0,
        input_tokens: 3000,
        output_tokens: 500,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 3500,
        cost_micros: 45000,
      },
      recent: [
        {
          spend_id: 11,
          work_id: 'work-v2-2',
          consultation_id: null,
          run_id: 3,
          backend: 'pi-agent',
          provider: 'openai',
          model: 'gpt-4o-mini',
          input_tokens: 3000,
          output_tokens: 500,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_micros: 45000,
          status: 'quota_exceeded',
          error_code: 'QUOTA_EXCEEDED',
          error_message: 'Balance exhausted',
          created_at: '2026-12-06T12:10:00.000Z',
        },
      ],
    };

    const html = renderLocalized(copy.language, createElement(SpendSummaryCard, {
      initialSummary: summary,
    }));
    expect(html).toContain('data-testid="stats-spend-summary"');
    expect(html).toContain(copy.spendHeading);
    expect(html).toContain('pi-agent');
    expect(html).toContain('openai/gpt-4o-mini');
    expect(html).toContain('QUOTA_EXCEEDED');
    expect(html).toContain('$0.0450');
  });
});
