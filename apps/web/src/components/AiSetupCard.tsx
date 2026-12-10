import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ClientError } from '../api/client.js';
import type {
  AiProviderPresetDto,
  SetupAiBackendKindDto,
  SetupSaveAiInputDto,
  SetupStatusDto,
  SetupTestAiResultDto,
} from '../api/client.js';
import { useService } from '../api/query.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import './setup.css';

export interface AiSetupCardProps {
  mode: 'onboarding' | 'settings';
  initialStatus?: SetupStatusDto;
  onCompleted?: (status: SetupStatusDto) => void;
  onDismissed?: () => void;
}

const DEFAULT_PRESETS: readonly AiProviderPresetDto[] = [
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
    id: 'anthropic',
    label: 'Anthropic Claude',
    backend: 'pi',
    provider: 'anthropic',
    protocol: 'anthropic-messages',
    base_url: 'https://api.anthropic.com/v1',
    default_model: 'claude-sonnet-4-5',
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
    id: 'gemini',
    label: 'Google Gemini (OpenAI Compat)',
    backend: 'pi',
    provider: 'google',
    protocol: 'openai-chat',
    base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    default_model: 'gemini-2.5-flash',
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
];

const PRESET_GUIDES: Record<string, { zh: string; en: string; url?: string }> = {
  openai: {
    zh: '想用 GPT？登录 OpenAI 的开发者平台创建 API Key。',
    en: 'Want to use GPT? Sign in to the OpenAI developer platform to create an API key.',
    url: 'https://platform.openai.com/api-keys',
  },
  anthropic: {
    zh: '想用 Claude？在 Anthropic 控制台创建 API Key。',
    en: 'Want to use Claude? Create an API key in the Anthropic console.',
    url: 'https://console.anthropic.com/settings/keys',
  },
  deepseek: {
    zh: '想直接使用 DeepSeek？登录 DeepSeek 开放平台创建 API Key。',
    en: 'Want to use DeepSeek directly? Sign in to the DeepSeek platform to create an API key.',
    url: 'https://platform.deepseek.com/api_keys',
  },
  gemini: {
    zh: '想用 Google 的 Gemini？在 Google AI Studio 创建 API Key。',
    en: 'Want to use Google Gemini? Create an API key in Google AI Studio.',
    url: 'https://aistudio.google.com/apikey',
  },
  custom: {
    zh: '连接自己运行的 AI 或硅基流动等 OpenAI 兼容服务：从服务的说明复制地址和模型名称，如需密钥请到该服务的控制台获取。',
    en: 'Connect your own local AI or an OpenAI-compatible service such as SiliconFlow. Copy the address and model name from its instructions and get a key from its console if needed.',
  },
};

const ADVANCED_FIELD = /\b(?:base[ _-]?url|model[ _-]?id|protocol|backend|execution engine|invalid model|model.{0,40}(?:not found|does not exist|not supported))\b/i;
const HTTP_PROTOCOLS = new Set(['openai-chat', 'openai-responses', 'anthropic-messages']);

function formatCliArgs(args: readonly string[]): string {
  return args[0]?.startsWith('[') || args.some((arg) => !arg || /\s/.test(arg))
    ? JSON.stringify(args) : args.join(' ');
}

const COPY = {
  zh: {
    onboardingTitle: '第 1 步（唯一必要配置）：连接 AI 模型或本地执行器',
    onboardingDesc: '不连 AI 也能先用工作台。想试 AI，就选一家服务，粘贴从官网拿到的密钥，再点「测试并开始使用」。',
    settingsTitle: 'AI 执行模型与后端配置（热生效）',
    settingsDesc: '在这里换一家 AI 服务、更新密钥，或使用电脑上已安装的 AI 工具。修改后不用重启。',
    detectedEnvTitle: '已在本机环境探测到可用模型配置',
    adoptEnvBtn: '一键沿用环境配置',
    modeApi: 'API 模型预设 / 自定义端点',
    modeCli: '本地 CLI / ACP / pi-rpc',
    backendLabel: '执行底座引擎',
    presetLabel: '快捷模型预设',
    baseUrlLabel: 'Base URL (API 地址)',
    modelIdLabel: 'Model ID (模型名称)',
    protocolLabel: '协议格式',
    apiKeyLabel: 'API Key（同一服务地址可留空以沿用密钥）',
    apiKeyPlaceholderSaved: '已安全保存密钥；如需更换请填入新 Key',
    apiKeyPlaceholderNew: '填入 sk-...（以 0600 权限文件单独保存）',
    cliSelectLabel: '本机命令 / 协议模式',
    commandLabel: '执行命令路径',
    argsLabel: '附加参数（空格分隔或 JSON 数组）',
    invalidArgs: '附加参数的 JSON 必须是字符串数组。',
    advancedOptions: '高级参数（模型 / 接口地址 / 引擎）',
    providerConsole: '打开官方控制台',
    testAndStart: '测试并开始使用',
    testBtn: '测试连接',
    testingBtn: '连接检测中...',
    saveBtn: '保存并立即生效',
    savingBtn: '保存中...',
    skipBtn: '暂时跳过，先使用工作区',
    clearBtn: '清除已保存 Web 配置',
    savedOk: '已保存并热生效到运行时（无需重启服务）。',
    statusActiveWeb: '当前生效来源：Web 工作台保存（0600 隔离存储）',
    statusActiveEnv: '当前生效来源：本机环境变量',
    statusNone: '当前尚未配置 AI 后端（仅影响模型调用，工作区完全可用）',
    cliInstalled: '已安装',
    cliMissing: '未检测到',
    cliReady: 'CLI 可执行',
    cliLoginCheck: '版本检查通过，登录状态将在运行时验证。',
    envKeyUsed: '使用环境变量中的密钥。',
    apiKeyRequired: '请提供新服务地址对应的 API Key。',
    testStatusLabels: {
      ok: '连接成功',
      invalid_key: '认证失败 / API Key 无效',
      quota_exceeded: '配额不足 (QUOTA_EXCEEDED)',
      unreachable: '端点不可达或命令不可用',
      invalid_config: '配置需要调整',
    },
  },
  en: {
    onboardingTitle: 'Step 1 (Only Required Config): Connect an AI Model or Local Agent',
    onboardingDesc: 'You can use the workspace without AI. To try AI, choose a provider, paste the key from its website, and click Test & Start.',
    settingsTitle: 'AI Model & Execution Backend (Hot-Reload)',
    settingsDesc: 'Switch AI providers, update your key, or use an AI tool already installed on your computer. No restart needed.',
    detectedEnvTitle: 'Existing AI configuration detected in your local environment',
    adoptEnvBtn: 'Use Detected Config',
    modeApi: 'API Provider / Custom Endpoint',
    modeCli: 'Local CLI / ACP / pi-rpc',
    backendLabel: 'Execution Engine',
    presetLabel: 'Provider Presets',
    baseUrlLabel: 'Base URL',
    modelIdLabel: 'Model ID',
    protocolLabel: 'Wire Protocol',
    apiKeyLabel: 'API Key (leave blank to reuse the key for the same endpoint)',
    apiKeyPlaceholderSaved: 'Saved securely in 0600 store; enter to replace',
    apiKeyPlaceholderNew: 'sk-... (sealed in mode 0600 file)',
    cliSelectLabel: 'Local Agent / Protocol Mode',
    commandLabel: 'Executable Command',
    argsLabel: 'Extra Arguments (space-separated or JSON array)',
    invalidArgs: 'Enter extra arguments as a JSON array of strings.',
    advancedOptions: 'Advanced Options',
    providerConsole: 'Open official console',
    testAndStart: 'Test & Start',
    testBtn: 'Test Connection',
    testingBtn: 'Testing...',
    saveBtn: 'Save & Activate Now',
    savingBtn: 'Saving...',
    skipBtn: 'Skip for Now (Open Workspace)',
    clearBtn: 'Reset Saved Web Config',
    savedOk: 'Saved and activated immediately in the running service (zero restart).',
    statusActiveWeb: 'Active source: Web Workbench (0600 credential store)',
    statusActiveEnv: 'Active source: Local Environment Variables',
    statusNone: 'No AI backend active yet (workspace stays usable; AI calls prompt setup)',
    cliInstalled: 'installed',
    cliMissing: 'not found',
    cliReady: 'CLI executable found',
    cliLoginCheck: 'Version check passed. Login is verified when the CLI runs.',
    envKeyUsed: 'Used the API key from the environment.',
    apiKeyRequired: 'Enter an API key for the new service address.',
    testStatusLabels: {
      ok: 'Connected',
      invalid_key: 'Invalid API Key',
      quota_exceeded: 'Quota Exceeded (QUOTA_EXCEEDED)',
      unreachable: 'Unreachable / Not Found',
      invalid_config: 'Check Configuration',
    },
  },
} as const;

export async function runTestAndSaveAi({
  payload, testSetupAi, saveSetupAi, onTestResult, onCompleted,
}: {
  payload: SetupSaveAiInputDto;
  testSetupAi: (input: SetupSaveAiInputDto) => Promise<SetupTestAiResultDto>;
  saveSetupAi: (input: SetupSaveAiInputDto) => Promise<SetupStatusDto>;
  onTestResult?: (result: SetupTestAiResultDto) => void;
  onCompleted?: (status: SetupStatusDto) => void;
}): Promise<void> {
  const result = await testSetupAi(payload);
  onTestResult?.(result);
  if (result.ok !== true) return;
  const savedStatus = await saveSetupAi(payload);
  onCompleted?.(savedStatus);
}

export function AiSetupCard({ mode, initialStatus, onCompleted, onDismissed }: AiSetupCardProps) {
  const { locale } = useLocale();
  const copy = COPY[locale];
  const service = useService() as { api?: ReturnType<typeof useService>['api'] } | null;
  const api = service?.api;
  const hasApi = Boolean(api && typeof api.saveSetupAi === 'function');

  const [status, setStatus] = useState<SetupStatusDto | null>(initialStatus ?? null);
  const presets = status?.presets ?? DEFAULT_PRESETS;

  const [tab, setTab] = useState<'api' | 'cli'>(() => {
    const b = initialStatus?.ai.backend;
    return b === 'codex' || b === 'grok' || b === 'dsh' || b === 'pi-rpc' || b === 'acp' ? 'cli' : 'api';
  });
  const [presetId, setPresetId] = useState<string>(() => initialStatus?.ai.preset_id ?? 'openai');
  const [advancedOpen, setAdvancedOpen] = useState(() => mode === 'settings' || presetId === 'custom');
  const [backendKind, setBackendKind] = useState<SetupAiBackendKindDto>(() => initialStatus?.ai.backend ?? 'pi');
  const [provider, setProvider] = useState(() => initialStatus?.ai.provider ?? 'openai');
  const [modelId, setModelId] = useState(() => initialStatus?.ai.model_id ?? 'gpt-4o-mini');
  const [baseUrl, setBaseUrl] = useState(() => initialStatus?.ai.base_url ?? 'https://api.openai.com/v1');
  const [protocol, setProtocol] = useState(() => initialStatus?.ai.protocol ?? 'openai-chat');
  const [apiKey, setApiKey] = useState('');
  const [command, setCommand] = useState(() => initialStatus?.ai.command ?? 'pi');
  const [argsText, setArgsText] = useState(() => formatCliArgs(initialStatus?.ai.args ?? []));

  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SetupTestAiResultDto | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const hydrateFromStatus = useCallback((next: SetupStatusDto, resetEmpty = false) => {
    setStatus(next);
    const { ai } = next;
    if (!ai.backend && !resetEmpty) return;
    if (ai.backend === 'codex' || ai.backend === 'grok' || ai.backend === 'dsh'
      || ai.backend === 'pi-rpc' || ai.backend === 'acp') {
      setTab('cli');
      setBackendKind(ai.backend);
      setCommand(ai.command ?? (ai.backend === 'pi-rpc' ? 'pi' : ai.backend === 'acp' ? '' : ai.backend));
      setArgsText(formatCliArgs(ai.args));
    } else {
      const preset = next.presets.find((candidate) => candidate.id === ai.preset_id)
        ?? DEFAULT_PRESETS.find((candidate) => candidate.provider === ai.provider)
        ?? DEFAULT_PRESETS[0];
      setTab('api');
      setBackendKind(ai.backend ?? preset.backend);
      setPresetId(preset.id);
      setProvider(ai.provider ?? preset.provider);
      setModelId(ai.model_id ?? preset.default_model);
      setBaseUrl(ai.base_url ?? preset.base_url);
      setProtocol(ai.protocol === 'openai-completions' ? 'openai-chat' : ai.protocol ?? preset.protocol);
    }
  }, []);

  useEffect(() => {
    if (!api || typeof api.readSetupStatus !== 'function') return;
    let active = true;
    void api.readSetupStatus()
      .then((res) => {
        if (active) hydrateFromStatus(res);
      })
      .catch(() => {
        // Optional when mocked or unauthorized.
      });
    return () => {
      active = false;
    };
  }, [api, hydrateFromStatus]);

  useEffect(() => {
    setAdvancedOpen(mode === 'settings' || presetId === 'custom');
  }, [mode, presetId, tab]);

  function selectPreset(preset: AiProviderPresetDto) {
    setTab('api');
    setPresetId(preset.id);
    setAdvancedOpen(mode === 'settings' || preset.id === 'custom');
    setBackendKind(preset.backend);
    setProvider(preset.provider);
    setBaseUrl(preset.base_url);
    setModelId(preset.default_model);
    setProtocol(preset.protocol);
    setTestResult(null);
  }

  function buildPayload(): SetupSaveAiInputDto {
    if (tab === 'cli') {
      const cliKind: SetupAiBackendKindDto = (
        backendKind === 'codex' || backendKind === 'grok' || backendKind === 'dsh' || backendKind === 'pi-rpc' || backendKind === 'acp'
      ) ? backendKind : 'pi-rpc';
      const text = argsText.trim();
      let args = text ? text.split(/\s+/) : [];
      if (text.startsWith('[')) {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { throw new Error(copy.invalidArgs); }
        if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === 'string')) throw new Error(copy.invalidArgs);
        args = parsed;
      }
      return {
        backend: cliKind,
        command: command.trim() || (cliKind === 'pi-rpc' ? 'pi' : cliKind === 'acp' ? null : cliKind),
        args,
      };
    }
    const apiBackend: SetupAiBackendKindDto = backendKind === 'http-llm' ? 'http-llm' : 'pi';
    return {
      backend: apiBackend,
      preset_id: presetId,
      provider: provider.trim() || 'openai',
      model_id: modelId.trim() || 'gpt-4o-mini',
      base_url: baseUrl.trim() || null,
      protocol: protocol.trim() || 'openai-chat',
      ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    };
  }

  function showTestResult(res: SetupTestAiResultDto, payload: SetupSaveAiInputDto) {
    setTestResult(res);
    if (tab !== 'api' || res.ok === true || res.status === 'invalid_key' || res.status === 'quota_exceeded') return;
    // The service groups missing model/address/key in one response. Don't open this for a missing key alone.
    const missingFields = res.detail === 'Base URL, model id, and API key are required for connection test';
    if (missingFields ? !payload.base_url || !modelId.trim() : ADVANCED_FIELD.test(res.detail)) {
      setAdvancedOpen(true);
    }
  }

  function showError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = error instanceof ClientError ? error.reason : undefined;
    if (reason === 'ai_key_required') {
      setErrorMessage(copy.apiKeyRequired);
      return;
    }
    if (tab === 'api' && ADVANCED_FIELD.test(reason ?? message)) setAdvancedOpen(true);
    setErrorMessage(reason ? `${message}: ${reason}` : message);
  }

  async function handleTest() {
    if (busy || testing || !api || typeof api.testSetupAi !== 'function') return;
    setTesting(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const payload = buildPayload();
      const res = await api.testSetupAi(payload);
      showTestResult(res, payload);
    } catch (error) {
      showError(error);
    } finally {
      setTesting(false);
    }
  }

  async function handleTestAndSave() {
    if (busy || testing || !api || typeof api.testSetupAi !== 'function' || typeof api.saveSetupAi !== 'function') return;
    setTesting(true);
    setErrorMessage(null);
    setTestResult(null);
    setFeedback(null);
    try {
      const payload = buildPayload();
      await runTestAndSaveAi({
        payload,
        testSetupAi: (input) => api.testSetupAi(input),
        saveSetupAi: (input) => {
          setBusy(true);
          setTesting(false);
          return api.saveSetupAi(input);
        },
        onTestResult: (result) => showTestResult(result, payload),
        onCompleted: (next) => {
          setApiKey('');
          hydrateFromStatus(next);
          setFeedback(copy.savedOk);
          onCompleted?.(next);
        },
      });
    } catch (error) {
      showError(error);
    } finally {
      setTesting(false);
      setBusy(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter instanceof HTMLButtonElement && submitter.value === 'save-only') void handleSave();
    else void handleTestAndSave();
  }

  async function handleSave() {
    if (busy || testing || !api || typeof api.saveSetupAi !== 'function') return;
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const next = await api.saveSetupAi(buildPayload());
      setApiKey('');
      hydrateFromStatus(next);
      setFeedback(copy.savedOk);
      onCompleted?.(next);
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  async function handleAdoptEnv() {
    if (!api || typeof api.adoptEnvSetup !== 'function') return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const next = await api.adoptEnvSetup();
      setApiKey('');
      setTestResult(null);
      hydrateFromStatus(next);
      setFeedback(copy.savedOk);
      onCompleted?.(next);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleDismiss() {
    if (!api || typeof api.dismissSetup !== 'function') return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const next = await api.dismissSetup();
      hydrateFromStatus(next);
      onDismissed?.();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleClear() {
    if (!api || typeof api.clearSetupAi !== 'function') return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const next = await api.clearSetupAi();
      setApiKey('');
      hydrateFromStatus(next, true);
      setFeedback(null);
      setTestResult(null);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  const guide = PRESET_GUIDES[presetId];
  const activeText = status?.active_source === 'web'
    ? copy.statusActiveWeb
    : status?.active_source === 'env'
      ? copy.statusActiveEnv
      : copy.statusNone;
  const cliProbePassed = testResult?.ok === true && ['codex', 'grok', 'dsh', 'acp', 'pi-rpc'].includes(testResult.provider);

  return (
    <section className="card setup-card" data-testid="ai-setup-card" data-mode={mode}>
      <div>
        <h2>{mode === 'onboarding' ? copy.onboardingTitle : copy.settingsTitle}</h2>
        <p>{mode === 'onboarding' ? copy.onboardingDesc : copy.settingsDesc}</p>
        <p role="status" data-testid="ai-setup-active-source"><strong>{activeText}</strong></p>
      </div>

      {status?.detected.has_any_env_ai && status.active_source !== 'web' && (
        <div className="setup-detect-box" data-testid="setup-detected-env">
          <div>
            <strong>{copy.detectedEnvTitle}</strong>
            <div>
              {status.detected.preferred_backend_env && <code>PATRICK_BACKEND={status.detected.preferred_backend_env} </code>}
              {status.detected.model_id && <code>{status.detected.model_id}</code>}
            </div>
          </div>
          {hasApi && (
            <button type="button" data-testid="setup-use-env-btn" disabled={busy || testing} onClick={() => void handleAdoptEnv()}>
              {copy.adoptEnvBtn}
            </button>
          )}
        </div>
      )}

      <div className="setup-preset-row" role="group">
        <button
          type="button"
          className="setup-preset-btn"
          aria-pressed={tab === 'api'}
          onClick={() => {
            setTab('api');
            if (backendKind !== 'pi' && backendKind !== 'http-llm') setBackendKind('pi');
          }}
        >
          {copy.modeApi}
        </button>
        <button
          type="button"
          className="setup-preset-btn"
          aria-pressed={tab === 'cli'}
          onClick={() => {
            setTab('cli');
            if (backendKind === 'pi' || backendKind === 'http-llm') {
              setBackendKind('pi-rpc');
              setCommand('pi');
              setArgsText('');
              setTestResult(null);
            }
          }}
        >
          {copy.modeCli}
        </button>
      </div>

      <form
        className="setup-form-grid"
        onSubmit={handleSubmit}
        onInvalidCapture={(event) => {
          if ((event.target as HTMLElement).closest('details')) setAdvancedOpen(true);
        }}
      >
        {tab === 'api' ? (
          <>
            <div>
              <div>{copy.presetLabel}</div>
              <div className="setup-preset-row">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="setup-preset-btn"
                    data-testid={`setup-preset-${p.id}`}
                    aria-pressed={presetId === p.id}
                    onClick={() => selectPreset(p)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {guide && (
              <p className="setup-provider-guide">
                {guide[locale]}{' '}
                {guide.url && <a href={guide.url} target="_blank" rel="noopener noreferrer">{copy.providerConsole}</a>}
              </p>
            )}

            <label>
              {copy.apiKeyLabel}
              <input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={status?.ai.has_api_key ? copy.apiKeyPlaceholderSaved : copy.apiKeyPlaceholderNew}
              />
            </label>
            <details
              data-testid="setup-advanced-options"
              open={advancedOpen}
              onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            >
              <summary>{copy.advancedOptions}</summary>
              <div className="setup-advanced-fields">
                <label>
                  {copy.backendLabel}
                  <select
                    value={backendKind === 'http-llm' ? 'http-llm' : 'pi'}
                    onChange={(e) => {
                      const next = e.target.value as SetupAiBackendKindDto;
                      setBackendKind(next);
                      if (next === 'http-llm' && !HTTP_PROTOCOLS.has(protocol)) {
                        setProtocol(presets.find((preset) => preset.id === presetId)?.protocol ?? 'openai-chat');
                      }
                    }}
                  >
                    <option value="pi">pi-agent-core (Tool-capable Multi-Model Agent)</option>
                    <option value="http-llm">http-llm (Direct HTTP Endpoint)</option>
                  </select>
                </label>

                <label>
                  {copy.protocolLabel}
                  <select value={protocol} onChange={(e) => setProtocol(e.target.value)}>
                    <option value="openai-chat">openai-chat (/chat/completions)</option>
                    <option value="openai-responses">openai-responses (/responses)</option>
                    <option value="anthropic-messages">anthropic-messages (/messages)</option>
                    {!HTTP_PROTOCOLS.has(protocol) && <option value={protocol}>{protocol}</option>}
                  </select>
                </label>

                <label>
                  {copy.baseUrlLabel}
                  <input
                    type="url"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    spellCheck={false}
                  />
                </label>

                <label>
                  {copy.modelIdLabel}
                  <input
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                    placeholder="gpt-4o-mini"
                    required
                    spellCheck={false}
                  />
                </label>
              </div>
            </details>
          </>
        ) : (
          <>
            <label>
              {copy.cliSelectLabel}
              <select
                value={backendKind}
                onChange={(e) => {
                  const nextKind = e.target.value as SetupAiBackendKindDto;
                  setBackendKind(nextKind);
                  setCommand(nextKind === 'pi-rpc' ? 'pi' : nextKind === 'acp' ? '' : nextKind);
                  setArgsText('');
                  setTestResult(null);
                }}
              >
                <option value="pi-rpc">pi-rpc (pi --mode rpc)</option>
                <option value="acp">acp (ACP stdio JSON-RPC 2.0)</option>
                <option value="codex">codex CLI</option>
                <option value="grok">grok CLI</option>
                <option value="dsh">dsh (DeepSeek Harness CLI)</option>
              </select>
            </label>

            {status?.detected.clis && status.detected.clis.length > 0 && (
              <div className="setup-preset-row" data-testid="setup-detected-clis">
                {status.detected.clis.map((cli) => (
                  <span key={cli.id}>
                    <code>{cli.id}</code>: {cli.installed ? `${copy.cliInstalled}${cli.version ? ` (${cli.version})` : ''}` : copy.cliMissing}
                  </span>
                ))}
              </div>
            )}

            <label>
              {copy.commandLabel}
              <input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="pi"
                spellCheck={false}
              />
            </label>

            {(backendKind === 'acp' || backendKind === 'pi-rpc') && (
              <label>
                {copy.argsLabel}
                <input
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="--model ..."
                  spellCheck={false}
                />
              </label>
            )}
          </>
        )}

        {errorMessage && (
          <div className="setup-test-result setup-test-error" role="alert" data-testid="ai-setup-error">
            {errorMessage}
          </div>
        )}

        {testResult && (
          <div
            className={`setup-test-result ${testResult.ok === true ? 'setup-test-ok' : 'setup-test-error'}`}
            role="status"
            data-testid="ai-setup-test-result"
          >
            <span data-testid="setup-test-result">
              <strong>{cliProbePassed ? copy.cliReady : copy.testStatusLabels[testResult.status]}</strong> ({testResult.latency_ms} ms) {' '}
              {cliProbePassed ? copy.cliLoginCheck : testResult.detail}
              {testResult.credential_source === 'env' && <> {copy.envKeyUsed}</>}
            </span>
          </div>
        )}

        {feedback && <p role="status" data-testid="ai-setup-saved">{feedback}</p>}

        <div className="actions">
          <button
            className="primary"
            data-testid="setup-test-and-start-btn"
            type="submit"
            disabled={testing || busy || !hasApi || typeof api?.testSetupAi !== 'function'}
          >
            {testing ? copy.testingBtn : busy ? copy.savingBtn : copy.testAndStart}
          </button>
          <button type="button" disabled={testing || busy || !hasApi} onClick={() => void handleTest()}>
            {testing ? copy.testingBtn : copy.testBtn}
          </button>
          <button type="submit" value="save-only" disabled={busy || testing || !hasApi}>
            {busy ? copy.savingBtn : copy.saveBtn}
          </button>
          {mode === 'onboarding' && (
            <button type="button" disabled={busy || testing || !hasApi} onClick={() => void handleDismiss()}>
              {copy.skipBtn}
            </button>
          )}
          {mode === 'settings' && status?.active_source === 'web' && (
            <button type="button" disabled={busy || testing || !hasApi} onClick={() => void handleClear()}>
              {copy.clearBtn}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
