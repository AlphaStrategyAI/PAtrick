import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import type { SetupSaveAiInputDto, SetupStatusDto, SetupTestAiResultDto } from '../../apps/web/src/api/client.js';
import { AiSetupCard, runTestAndSaveAi } from '../../apps/web/src/components/AiSetupCard.js';
import { SetupOnboardingBanner } from '../../apps/web/src/components/SetupOnboardingBanner.js';
import { LocaleProvider } from '../../apps/web/src/i18n/LocaleProvider.js';

vi.mock('../../apps/web/src/api/query.js', () => ({
  useScopedSnapshot: () => ({ data: undefined }),
  useService: () => ({
    scope: { account_id: 'owner', data_domain: 'personal' },
    api: {
      readSetupStatus: vi.fn(),
      testSetupAi: vi.fn(),
      saveSetupAi: vi.fn(),
      clearSetupAi: vi.fn(),
      dismissSetup: vi.fn(),
      adoptEnvSetup: vi.fn(),
    },
  }),
}));

function renderLocalized(language: string, initialEntries: string[], node: ReturnType<typeof createElement>): string {
  vi.stubGlobal('navigator', { languages: [language] });
  try {
    return renderToStaticMarkup(createElement(
      MemoryRouter,
      { initialEntries },
      createElement(LocaleProvider, { account: null, children: node }),
    ));
  } finally {
    vi.unstubAllGlobals();
  }
}

const unconfiguredStatus: SetupStatusDto = {
  needs_setup: true,
  dismissed: false,
  active_source: 'none',
  onboarding: { completed_at: null, dismissed_at: null },
  ai: {
    backend: null,
    preset_id: null,
    provider: null,
    model_id: null,
    base_url: null,
    protocol: null,
    command: null,
    args: [],
    has_api_key: false,
    updated_at: null,
  },
  detected: {
    has_any_env_ai: true,
    preferred_backend_env: 'pi',
    has_model_token: false,
    has_openai_key: true,
    has_anthropic_key: false,
    has_deepseek_key: false,
    has_gemini_key: false,
    model_base_url: 'https://api.openai.com/v1',
    model_id: 'gpt-4o-mini',
    clis: [
      { id: 'codex', installed: true, version: 'codex 1.0.0', command: 'codex' },
      { id: 'grok', installed: false, version: null, command: 'grok' },
      { id: 'dsh', installed: false, version: null, command: 'dsh' },
      { id: 'pi', installed: false, version: null, command: 'pi' },
    ],
  },
  presets: [
    {
      id: 'openai',
      label: 'OpenAI',
      backend: 'pi',
      provider: 'openai',
      protocol: 'openai-chat',
      base_url: 'https://api.openai.com/v1',
      default_model: 'gpt-4o-mini',
      requires_api_key: true,
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      backend: 'pi',
      provider: 'deepseek',
      protocol: 'openai-chat',
      base_url: 'https://api.deepseek.com/v1',
      default_model: 'deepseek-chat',
      requires_api_key: true,
    },
    {
      id: 'custom',
      label: 'Custom OpenAI-Compatible API',
      backend: 'http-llm',
      provider: 'openai',
      protocol: 'openai-chat',
      base_url: '',
      default_model: 'gpt-4o-mini',
      requires_api_key: true,
    },
  ],
  optional_integrations: {
    workspace_dir: '/tmp/workspace',
    workspace_doc_count: 2,
    github_delivery_configured: false,
    feishu_configured: false,
  },
};

describe.each([
  {
    language: 'en-US',
    onboardingHeading: 'Step 1 (Only Required Config)',
    settingsHeading: 'AI Model &amp; Execution Backend (Hot-Reload)',
    adoptLabel: 'Use Detected Config',
    skipLabel: 'Skip for Now (Open Workspace)',
    bannerTitle: 'AI Model Not Configured Yet',
    testAndStartLabel: 'Test &amp; Start',
  },
  {
    language: 'zh-CN',
    onboardingHeading: '第 1 步（唯一必要配置）',
    settingsHeading: 'AI 执行模型与后端配置（热生效）',
    adoptLabel: '一键沿用环境配置',
    skipLabel: '暂时跳过，先使用工作区',
    bannerTitle: '尚未配置 AI 执行模型',
    testAndStartLabel: '测试并开始使用',
  },
] as const)('setup onboarding Web UI in $language', (copy) => {
  test('AiSetupCard renders onboarding & settings modes with detected env and presets', () => {
    const onboardingHtml = renderLocalized(
      copy.language,
      ['/setup'],
      createElement(AiSetupCard, { mode: 'onboarding', initialStatus: unconfiguredStatus }),
    );
    expect(onboardingHtml).toContain('data-testid="ai-setup-card"');
    expect(onboardingHtml).toContain(copy.onboardingHeading);
    expect(onboardingHtml).toContain('data-testid="setup-detected-env"');
    expect(onboardingHtml).toContain(copy.adoptLabel);
    expect(onboardingHtml).toContain(copy.skipLabel);
    expect(onboardingHtml).toContain('DeepSeek');

    const webConfiguredStatus: SetupStatusDto = {
      ...unconfiguredStatus,
      needs_setup: false,
      active_source: 'web',
      ai: {
        backend: 'pi',
        preset_id: 'openai',
        provider: 'openai',
        model_id: 'gpt-4o-mini',
        base_url: 'https://api.openai.com/v1',
        protocol: 'openai-chat',
        command: null,
        args: [],
        has_api_key: true,
        updated_at: '2026-12-07T00:00:00.000Z',
      },
    };
    const settingsHtml = renderLocalized(
      copy.language,
      ['/settings/execution'],
      createElement(AiSetupCard, { mode: 'settings', initialStatus: webConfiguredStatus }),
    );
    expect(settingsHtml).toContain(copy.settingsHeading);
    expect(settingsHtml).not.toContain(copy.skipLabel);
  });

  test.each([
    { mode: 'onboarding', presetId: 'openai', open: false },
    { mode: 'onboarding', presetId: 'custom', open: true },
    { mode: 'settings', presetId: 'openai', open: true },
  ] as const)('AiSetupCard defaults advanced options to open=$open in $mode with $presetId', ({ mode, presetId, open }) => {
    const html = renderLocalized(
      copy.language,
      [mode === 'onboarding' ? '/setup' : '/settings/execution'],
      createElement(AiSetupCard, {
        mode,
        initialStatus: { ...unconfiguredStatus, ai: { ...unconfiguredStatus.ai, preset_id: presetId } },
      }),
    );
    const details = html.match(/<details\b[^>]*\sdata-testid="setup-advanced-options"[^>]*>/)?.[0];
    expect(details).toBeDefined();
    expect(/\sopen(?:\s|=|>)/.test(details ?? '')).toBe(open);
    const submit = html.match(/<button\b[^>]*\sdata-testid="setup-test-and-start-btn"[^>]*>[^<]*<\/button>/)?.[0];
    expect(submit).toMatch(/\stype="submit"/);
    expect(submit).toContain(`>${copy.testAndStartLabel}</button>`);
  });

  test('SetupOnboardingBanner renders outside /setup when unconfigured and hides on /setup or dismissed', () => {
    const visibleHtml = renderLocalized(
      copy.language,
      ['/knowledge'],
      createElement(SetupOnboardingBanner, { initialStatus: unconfiguredStatus }),
    );
    expect(visibleHtml).toContain('data-testid="setup-onboarding-banner"');
    expect(visibleHtml).toContain(copy.bannerTitle);

    const onSetupPageHtml = renderLocalized(
      copy.language,
      ['/setup'],
      createElement(SetupOnboardingBanner, { initialStatus: unconfiguredStatus }),
    );
    expect(onSetupPageHtml).toBe('');

    const dismissedHtml = renderLocalized(
      copy.language,
      ['/knowledge'],
      createElement(SetupOnboardingBanner, { initialStatus: { ...unconfiguredStatus, dismissed: true } }),
    );
    expect(dismissedHtml).toBe('');
  });
});

describe('AiSetupCard Test & Start submission', () => {
  const payload: SetupSaveAiInputDto = { backend: 'pi', preset_id: 'openai', model_id: 'gpt-4o-mini' };
  const passed: SetupTestAiResultDto = {
    ok: true, status: 'ok', provider: 'openai', model: 'gpt-4o-mini', latency_ms: 10, detail: 'Connected',
  };
  const savedStatus: SetupStatusDto = { ...unconfiguredStatus, needs_setup: false, active_source: 'web' };

  test('does not save or complete when the connection test returns a failure', async () => {
    const failed: SetupTestAiResultDto = { ...passed, ok: false, status: 'invalid_key', detail: 'Invalid key' };
    const testSetupAi = vi.fn().mockResolvedValue(failed);
    const saveSetupAi = vi.fn();
    const onCompleted = vi.fn();
    const onTestResult = vi.fn();

    await runTestAndSaveAi({ payload, testSetupAi, saveSetupAi, onTestResult, onCompleted });

    expect(testSetupAi).toHaveBeenCalledExactlyOnceWith(payload);
    expect(onTestResult).toHaveBeenCalledExactlyOnceWith(failed);
    expect(saveSetupAi).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  test('does not save or complete when the connection test throws', async () => {
    const error = new Error('Connection interrupted');
    const testSetupAi = vi.fn().mockRejectedValue(error);
    const saveSetupAi = vi.fn();
    const onCompleted = vi.fn();

    await expect(runTestAndSaveAi({ payload, testSetupAi, saveSetupAi, onCompleted })).rejects.toBe(error);

    expect(testSetupAi).toHaveBeenCalledExactlyOnceWith(payload);
    expect(saveSetupAi).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  test('tests, saves the identical payload, and completes once with the saved status in order', async () => {
    const testSetupAi = vi.fn().mockResolvedValue(passed);
    const saveSetupAi = vi.fn().mockResolvedValue(savedStatus);
    const onCompleted = vi.fn();

    const submission = runTestAndSaveAi({ payload, testSetupAi, saveSetupAi, onCompleted });
    expect(saveSetupAi).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
    await submission;

    expect(testSetupAi).toHaveBeenCalledExactlyOnceWith(payload);
    expect(saveSetupAi).toHaveBeenCalledExactlyOnceWith(payload);
    expect(onCompleted).toHaveBeenCalledExactlyOnceWith(savedStatus);
    expect(testSetupAi.mock.calls[0]?.[0]).toBe(payload);
    expect(saveSetupAi.mock.calls[0]?.[0]).toBe(payload);
    expect(onCompleted.mock.calls[0]?.[0]).toBe(savedStatus);
    expect(testSetupAi).toHaveBeenCalledBefore(saveSetupAi);
    expect(saveSetupAi).toHaveBeenCalledBefore(onCompleted);
  });
});
