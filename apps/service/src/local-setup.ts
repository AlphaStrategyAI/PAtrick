import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Api } from '@earendil-works/pi-ai';
import {
  buildHttpLlmHeaders,
  httpLlmConfigFromEnv,
  resolveHttpLlmEndpoint,
  type HttpLlmConfig,
  type HttpLlmProtocol,
} from '@patrick/executor/http-llm';
import { detectLocalCli } from '@patrick/executor/local-cli';
import { piAgentConfigFromEnv, type PiAgentConfig } from '@patrick/executor/pi-agent';
import { classifyQuotaError, isQuotaExceededError } from '@patrick/executor/quota';
import type { BackendId } from '@patrick/executor/types';
import type { ConnectorCredentialStore, CredentialStore } from '@patrick/host';
import { withImmediateTransaction, type MarkdownWorkspaceStore, type SqliteDatabase } from '@patrick/storage';
import type { LocalConsultationMode } from './local-consultation-backend.js';
import { readActiveDeliveryTarget } from './settings/delivery.js';
import type { LocalWorkBackendConfig } from './work-orchestrator.js';

export type StoredAiBackendKind = 'pi' | 'http-llm' | 'pi-rpc' | 'acp' | 'codex' | 'grok' | 'dsh';

export type AiProviderPresetId = 'openai' | 'anthropic' | 'deepseek' | 'gemini' | 'custom';

export type AiProviderPreset = Readonly<{
  id: AiProviderPresetId;
  label: string;
  backend: 'pi' | 'http-llm';
  provider: string;
  protocol: 'openai-chat' | 'anthropic-messages';
  base_url: string;
  default_model: string;
  requires_api_key: boolean;
}>;

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = Object.freeze([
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
]);

export type StoredAiBackendConfig = {
  backend: StoredAiBackendKind;
  presetId: string | null;
  provider: string;
  modelId: string;
  baseUrl: string | null;
  protocol: string | null;
  command: string | null;
  args: string[];
  /** Opaque `conn_*` reference into ConnectorCredentialStore (0600 file). Never holds plaintext secret. */
  credentialRef: string | null;
  updatedAt: string;
};

export type StoredOnboardingState = {
  completedAt: string | null;
  dismissedAt: string | null;
};

export type SetupSaveAiInput = {
  backend: StoredAiBackendKind;
  preset_id?: string | null;
  provider?: string;
  model_id?: string;
  base_url?: string | null;
  protocol?: string | null;
  command?: string | null;
  args?: string[];
  api_key?: string | null;
  clear_api_key?: boolean;
};

export type SetupDetectedCli = {
  id: 'codex' | 'grok' | 'dsh' | 'pi';
  installed: boolean;
  version: string | null;
  command: string;
};

export type SetupEnvironmentDetection = {
  has_any_env_ai: boolean;
  preferred_backend_env: string | null;
  has_model_token: boolean;
  has_openai_key: boolean;
  has_anthropic_key: boolean;
  has_deepseek_key: boolean;
  has_gemini_key: boolean;
  model_base_url: string | null;
  model_id: string | null;
  clis: SetupDetectedCli[];
};

export type SetupStatusSnapshot = {
  needs_setup: boolean;
  dismissed: boolean;
  active_source: 'web' | 'env' | 'explicit' | 'none';
  onboarding: {
    completed_at: string | null;
    dismissed_at: string | null;
  };
  ai: {
    backend: StoredAiBackendKind | null;
    preset_id: string | null;
    provider: string | null;
    model_id: string | null;
    base_url: string | null;
    protocol: string | null;
    command: string | null;
    args: string[];
    has_api_key: boolean;
    updated_at: string | null;
  };
  detected: SetupEnvironmentDetection;
  presets: readonly AiProviderPreset[];
  optional_integrations: {
    workspace_dir: string | null;
    workspace_doc_count: number;
    github_delivery_configured: boolean;
    feishu_configured: boolean;
  };
};

export type TestAiConnectionResult = {
  ok: boolean;
  status: 'ok' | 'invalid_key' | 'quota_exceeded' | 'unreachable' | 'invalid_config';
  provider: string;
  model: string;
  latency_ms: number;
  detail: string;
};

const SETTING_KEY_AI = 'ai_backend';
const SETTING_KEY_ONBOARDING = 'onboarding';
const AI_CREDENTIAL_KEY = 'ai-backend:default';
const VALID_BACKENDS = new Set<StoredAiBackendKind>(['pi', 'http-llm', 'pi-rpc', 'acp', 'codex', 'grok', 'dsh']);
const CLI_BACKENDS = new Set<StoredAiBackendKind>(['codex', 'grok', 'dsh', 'pi-rpc', 'acp']);

function parseJsonSafe<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function hasLocalSettingsTable(db: SqliteDatabase): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_runtime_settings'").get());
  } catch {
    return false;
  }
}

function normalizeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('INVALID_AI_CONFIG: base_url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_AI_CONFIG: base_url protocol must be http or https');
  }
  return trimmed.replace(/\/+$/, '');
}

function normalizeHttpProtocol(raw: string | null | undefined, provider: string): HttpLlmProtocol {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'anthropic' || normalized === 'anthropic-messages' || normalized === 'messages') return 'anthropic';
  if (normalized === 'openai-responses' || normalized === 'responses') return 'openai-responses';
  if (normalized === 'openai-chat' || normalized === 'openai-completions' || normalized === 'openai') return 'openai-chat';
  return provider.toLowerCase() === 'anthropic' ? 'anthropic' : 'openai-chat';
}

function toPiApi(raw: string | null | undefined, provider: string): Api {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'anthropic' || normalized === 'anthropic-messages') return 'anthropic-messages';
  if (normalized === 'openai-responses') return 'openai-responses';
  if (provider.toLowerCase() === 'anthropic') return 'anthropic-messages';
  return 'openai-completions';
}

function parseAcpArgsEnv(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* fall through */ }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

export function readStoredAiConfig(db: SqliteDatabase): StoredAiBackendConfig | null {
  if (!hasLocalSettingsTable(db)) return null;
  const row = db.prepare('SELECT value_json, updated_at FROM local_runtime_settings WHERE setting_key = ?')
    .get(SETTING_KEY_AI) as { value_json: string; updated_at: string } | undefined;
  if (!row) return null;
  const parsed = parseJsonSafe<Partial<StoredAiBackendConfig>>(row.value_json);
  if (!parsed || !parsed.backend || !VALID_BACKENDS.has(parsed.backend)) return null;
  return {
    backend: parsed.backend,
    presetId: typeof parsed.presetId === 'string' ? parsed.presetId : null,
    provider: typeof parsed.provider === 'string' && parsed.provider ? parsed.provider : 'openai',
    modelId: typeof parsed.modelId === 'string' ? parsed.modelId : '',
    baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl ? parsed.baseUrl : null,
    protocol: typeof parsed.protocol === 'string' && parsed.protocol ? parsed.protocol : null,
    command: typeof parsed.command === 'string' && parsed.command ? parsed.command : null,
    args: Array.isArray(parsed.args) ? parsed.args.filter((v): v is string => typeof v === 'string') : [],
    credentialRef: typeof parsed.credentialRef === 'string' && parsed.credentialRef ? parsed.credentialRef : null,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : row.updated_at,
  };
}

export function readOnboardingState(db: SqliteDatabase): StoredOnboardingState {
  if (!hasLocalSettingsTable(db)) return { completedAt: null, dismissedAt: null };
  const row = db.prepare('SELECT value_json FROM local_runtime_settings WHERE setting_key = ?')
    .get(SETTING_KEY_ONBOARDING) as { value_json: string } | undefined;
  const parsed = parseJsonSafe<Partial<StoredOnboardingState>>(row?.value_json);
  return {
    completedAt: typeof parsed?.completedAt === 'string' ? parsed.completedAt : null,
    dismissedAt: typeof parsed?.dismissedAt === 'string' ? parsed.dismissedAt : null,
  };
}

export function dismissOnboarding(db: SqliteDatabase, now: () => Date = () => new Date()): StoredOnboardingState {
  const stamped = now().toISOString();
  const current = readOnboardingState(db);
  const next: StoredOnboardingState = {
    completedAt: current.completedAt,
    dismissedAt: stamped,
  };
  withImmediateTransaction(db, () => {
    db.prepare(`INSERT INTO local_runtime_settings (setting_key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(SETTING_KEY_ONBOARDING, JSON.stringify(next), stamped);
  });
  return next;
}

export function saveStoredAiConfig(
  db: SqliteDatabase,
  credentials: ConnectorCredentialStore,
  input: SetupSaveAiInput,
  now: () => Date = () => new Date(),
): StoredAiBackendConfig {
  if (!VALID_BACKENDS.has(input.backend)) {
    throw new Error(`INVALID_AI_CONFIG: unsupported backend ${String(input.backend)}`);
  }

  const preset = input.preset_id
    ? AI_PROVIDER_PRESETS.find((p) => p.id === input.preset_id)
    : undefined;
  const existing = readStoredAiConfig(db);
  const stamped = now().toISOString();
  const provider = (input.provider?.trim() || preset?.provider || existing?.provider || 'openai');
  const modelId = input.model_id?.trim() ?? preset?.default_model ?? existing?.modelId ?? '';
  const baseUrl = normalizeHttpUrl(input.base_url !== undefined ? input.base_url : (preset?.base_url ?? existing?.baseUrl));
  const protocol = (input.protocol?.trim() || preset?.protocol || existing?.protocol || (provider === 'anthropic' ? 'anthropic-messages' : 'openai-chat'));
  const command = input.command !== undefined
    ? (input.command?.trim() || null)
    : (input.backend === 'pi-rpc' ? 'pi' : (CLI_BACKENDS.has(input.backend) ? input.backend : null));
  const args = Array.isArray(input.args) ? input.args.map((a) => String(a)) : [];

  if (input.backend === 'http-llm' && (!baseUrl || !modelId)) {
    throw new Error('INVALID_AI_CONFIG: http-llm requires base_url and model_id');
  }
  if (input.backend === 'pi' && !modelId) {
    throw new Error('INVALID_AI_CONFIG: pi backend requires model_id');
  }
  if (input.backend === 'acp' && !command) {
    throw new Error('INVALID_AI_CONFIG: acp backend requires command');
  }

  let credentialRef: string | null = existing?.credentialRef ?? null;
  const trimmedKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  if (trimmedKey) {
    credentialRef = credentials.putPersistent(AI_CREDENTIAL_KEY, Buffer.from(trimmedKey, 'utf8'));
  } else if (input.clear_api_key) {
    if (credentialRef) credentials.delete(credentialRef);
    credentials.deleteByKey(AI_CREDENTIAL_KEY);
    credentialRef = null;
  }

  const stored: StoredAiBackendConfig = {
    backend: input.backend,
    presetId: preset?.id ?? (input.preset_id ?? null),
    provider,
    modelId,
    baseUrl,
    protocol,
    command,
    args,
    credentialRef,
    updatedAt: stamped,
  };

  const prevOnboarding = readOnboardingState(db);
  const nextOnboarding: StoredOnboardingState = {
    completedAt: stamped,
    dismissedAt: prevOnboarding.dismissedAt,
  };

  withImmediateTransaction(db, () => {
    const stmt = db.prepare(`INSERT INTO local_runtime_settings (setting_key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`);
    stmt.run(SETTING_KEY_AI, JSON.stringify(stored), stamped);
    stmt.run(SETTING_KEY_ONBOARDING, JSON.stringify(nextOnboarding), stamped);
  });

  return stored;
}

export function clearStoredAiConfig(db: SqliteDatabase, credentials: ConnectorCredentialStore): boolean {
  const existing = readStoredAiConfig(db);
  if (existing?.credentialRef) {
    credentials.delete(existing.credentialRef);
  }
  credentials.deleteByKey(AI_CREDENTIAL_KEY);
  const res = withImmediateTransaction(db, () =>
    db.prepare('DELETE FROM local_runtime_settings WHERE setting_key = ?').run(SETTING_KEY_AI));
  return res.changes > 0;
}

function readStoredApiKey(
  stored: StoredAiBackendConfig,
  credentials: CredentialStore | ConnectorCredentialStore | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (stored.credentialRef && credentials) {
    if ('read' in credentials && typeof credentials.read === 'function') {
      const secret = credentials.read(stored.credentialRef);
      if (secret) {
        const text = Buffer.from(secret).toString('utf8').trim();
        if (text) return text;
      }
    }
    const secret = credentials.resolve(stored.credentialRef);
    if (secret) {
      const text = Buffer.from(secret).toString('utf8').trim();
      if (text) return text;
    }
  }
  const providerLower = stored.provider.toLowerCase();
  const envKey = providerLower === 'anthropic'
    ? (env.ANTHROPIC_API_KEY ?? env.PATRICK_MODEL_TOKEN)
    : providerLower === 'deepseek'
      ? (env.DEEPSEEK_API_KEY ?? env.PATRICK_MODEL_TOKEN)
      : providerLower === 'google' || providerLower === 'gemini'
        ? (env.GEMINI_API_KEY ?? env.PATRICK_MODEL_TOKEN)
        : (env.PATRICK_MODEL_TOKEN ?? env.OPENAI_API_KEY);
  return envKey?.trim() || undefined;
}

function isLoopbackHttpUrl(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

export function storedAiToWorkBackend(
  stored: StoredAiBackendConfig,
  credentials: CredentialStore | ConnectorCredentialStore | undefined,
  env: NodeJS.ProcessEnv,
): LocalWorkBackendConfig | null {
  if (stored.backend === 'codex' || stored.backend === 'grok' || stored.backend === 'dsh') {
    return { kind: 'local-cli', backend: stored.backend as BackendId };
  }
  if (stored.backend === 'pi-rpc' || stored.backend === 'acp') {
    const cmd = stored.command || (stored.backend === 'pi-rpc' ? 'pi' : '');
    if (!cmd) return null;
    return {
      kind: 'acp-rpc',
      mode: stored.backend,
      command: cmd,
      args: stored.args,
      provider: stored.backend,
    };
  }
  const apiKey = readStoredApiKey(stored, credentials, env);
  if (stored.backend === 'http-llm') {
    const effectiveKey = apiKey || (isLoopbackHttpUrl(stored.baseUrl) ? 'local' : undefined);
    if (!stored.baseUrl || !stored.modelId || !effectiveKey) return null;
    const config: HttpLlmConfig = {
      protocol: normalizeHttpProtocol(stored.protocol, stored.provider),
      baseUrl: stored.baseUrl,
      model: stored.modelId,
      apiKey: effectiveKey,
    };
    return { kind: 'http-llm', config };
  }
  if (!stored.modelId) return null;
  const effectiveKey = apiKey || (isLoopbackHttpUrl(stored.baseUrl) ? 'local' : undefined);
  if (!effectiveKey && !stored.baseUrl) return null;
  const piConfig: PiAgentConfig = {
    provider: stored.provider,
    modelId: stored.modelId,
    ...(effectiveKey ? { apiKey: effectiveKey } : {}),
    ...(stored.baseUrl ? { baseUrl: stored.baseUrl } : {}),
    api: toPiApi(stored.protocol, stored.provider),
  };
  return { kind: 'pi-agent', config: piConfig };
}

export function resolveEffectiveWorkBackend(
  db: SqliteDatabase,
  credentials: CredentialStore | ConnectorCredentialStore | undefined,
  env: NodeJS.ProcessEnv,
  explicitBackend?: LocalWorkBackendConfig,
): LocalWorkBackendConfig | null {
  if (explicitBackend && explicitBackend.kind !== 'auto') {
    return explicitBackend;
  }
  const effectiveEnv = explicitBackend?.kind === 'auto' && explicitBackend.env ? explicitBackend.env : env;
  const stored = readStoredAiConfig(db);
  if (stored) {
    const resolved = storedAiToWorkBackend(stored, credentials, effectiveEnv);
    if (resolved) return resolved;
  }

  const rawPreferred = (explicitBackend?.kind === 'auto' && explicitBackend.preferredBackend)
    || effectiveEnv.PATRICK_BACKEND?.trim().toLowerCase();
  if (rawPreferred === 'pi' || rawPreferred === 'pi-agent') {
    const piCfg = piAgentConfigFromEnv(effectiveEnv);
    return piCfg ? { kind: 'pi-agent', config: piCfg } : null;
  }
  if (rawPreferred === 'pi-rpc') {
    return {
      kind: 'acp-rpc',
      mode: 'pi-rpc',
      command: effectiveEnv.PATRICK_PI_RPC_CMD?.trim() || 'pi',
      provider: 'pi-rpc',
    };
  }
  if (rawPreferred === 'acp') {
    const command = effectiveEnv.PATRICK_ACP_CMD?.trim();
    return command
      ? { kind: 'acp-rpc', mode: 'acp', command, args: parseAcpArgsEnv(effectiveEnv.PATRICK_ACP_ARGS), provider: 'acp' }
      : null;
  }
  if (rawPreferred === 'codex' || rawPreferred === 'grok' || rawPreferred === 'dsh') {
    return { kind: 'local-cli', backend: rawPreferred };
  }
  if (rawPreferred === 'http-llm') {
    const cfg = httpLlmConfigFromEnv(effectiveEnv);
    return cfg ? { kind: 'http-llm', config: cfg } : null;
  }
  const httpCfg = httpLlmConfigFromEnv(effectiveEnv);
  if (httpCfg) {
    const httpOpts = explicitBackend?.kind === 'auto' ? explicitBackend.httpOptions : undefined;
    return { kind: 'http-llm', config: httpCfg, ...(httpOpts ?? {}) };
  }
  const piCfg = piAgentConfigFromEnv(effectiveEnv);
  if (piCfg) {
    return { kind: 'pi-agent', config: piCfg };
  }
  return null;
}

export function resolveEffectiveConsultationMode(
  db: SqliteDatabase,
  credentials: CredentialStore | ConnectorCredentialStore | undefined,
  env: NodeJS.ProcessEnv,
  explicitBackend?: LocalWorkBackendConfig,
): LocalConsultationMode | null {
  const resolved = resolveEffectiveWorkBackend(db, credentials, env, explicitBackend);
  if (!resolved || resolved.kind === 'auto') return null;
  return resolved;
}

function probeBinaryOnEnv(cmd: string, env: NodeJS.ProcessEnv, dataDir?: string): { installed: boolean; version: string | null } {
  const toolsBin = dataDir ? join(dataDir, 'tools', 'node_modules', '.bin') : null;
  const searchEnv = toolsBin && existsSync(toolsBin)
    ? { ...env, PATH: `${env.PATH ?? ''}${delimiter}${toolsBin}` }
    : env;
  const res = spawnSync(cmd, ['--version'], {
    env: searchEnv,
    encoding: 'utf8',
    timeout: 1500,
    shell: false,
  });
  if (res.error || res.status !== 0) return { installed: false, version: null };
  const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0]?.trim() || null;
  return { installed: true, version: line };
}

export async function detectLocalEnvironment(
  env: NodeJS.ProcessEnv,
  dataDir?: string,
  cliProbes?: () => Promise<SetupDetectedCli[]> | SetupDetectedCli[],
): Promise<SetupEnvironmentDetection> {
  let clis: SetupDetectedCli[];
  if (cliProbes) {
    clis = await cliProbes();
  } else {
    const probeEnv = dataDir ? { ...env, PATRICK_DATA_DIR: dataDir } : env;
    const [codex, grok, dsh] = await Promise.all([
      detectLocalCli('codex', { env: probeEnv, timeoutMs: 1500 }),
      detectLocalCli('grok', { env: probeEnv, timeoutMs: 1500 }),
      detectLocalCli('dsh', { env: probeEnv, timeoutMs: 1500 }),
    ]);
    const piProbe = probeBinaryOnEnv(env.PATRICK_PI_RPC_CMD?.trim() || 'pi', env, dataDir);
    clis = [
      { id: 'codex', installed: codex.installed, version: codex.version, command: codex.command },
      { id: 'grok', installed: grok.installed, version: grok.version, command: grok.command },
      { id: 'dsh', installed: dsh.installed, version: dsh.version, command: dsh.command },
      { id: 'pi', installed: piProbe.installed, version: piProbe.version, command: env.PATRICK_PI_RPC_CMD?.trim() || 'pi' },
    ];
  }

  const preferred = env.PATRICK_BACKEND?.trim() || null;
  const hasModelToken = Boolean(env.PATRICK_MODEL_TOKEN?.trim());
  const hasOpenAiKey = Boolean(env.OPENAI_API_KEY?.trim());
  const hasAnthropicKey = Boolean(env.ANTHROPIC_API_KEY?.trim());
  const hasDeepseekKey = Boolean(env.DEEPSEEK_API_KEY?.trim());
  const hasGeminiKey = Boolean(env.GEMINI_API_KEY?.trim());

  const hasAnyEnvAi = Boolean(
    httpLlmConfigFromEnv(env)
    || piAgentConfigFromEnv(env)
    || preferred,
  );

  return {
    has_any_env_ai: hasAnyEnvAi,
    preferred_backend_env: preferred,
    has_model_token: hasModelToken,
    has_openai_key: hasOpenAiKey,
    has_anthropic_key: hasAnthropicKey,
    has_deepseek_key: hasDeepseekKey,
    has_gemini_key: hasGeminiKey,
    model_base_url: env.PATRICK_MODEL_BASE_URL?.trim() || null,
    model_id: env.PATRICK_MODEL_ID?.trim() || null,
    clis,
  };
}

export async function adoptDetectedEnvConfig(
  db: SqliteDatabase,
  credentials: ConnectorCredentialStore,
  env: NodeJS.ProcessEnv,
  now: () => Date = () => new Date(),
): Promise<StoredAiBackendConfig> {
  const preferred = env.PATRICK_BACKEND?.trim().toLowerCase();
  if (preferred === 'codex' || preferred === 'grok' || preferred === 'dsh') {
    return saveStoredAiConfig(db, credentials, { backend: preferred, command: preferred }, now);
  }
  if (preferred === 'pi-rpc') {
    return saveStoredAiConfig(db, credentials, {
      backend: 'pi-rpc',
      command: env.PATRICK_PI_RPC_CMD?.trim() || 'pi',
    }, now);
  }
  if (preferred === 'acp' && env.PATRICK_ACP_CMD?.trim()) {
    return saveStoredAiConfig(db, credentials, {
      backend: 'acp',
      command: env.PATRICK_ACP_CMD.trim(),
      args: parseAcpArgsEnv(env.PATRICK_ACP_ARGS),
    }, now);
  }
  const piCfg = piAgentConfigFromEnv(env);
  if (piCfg && (preferred === 'pi' || preferred === 'pi-agent' || !httpLlmConfigFromEnv(env))) {
    return saveStoredAiConfig(db, credentials, {
      backend: 'pi',
      provider: piCfg.provider,
      model_id: piCfg.modelId,
      base_url: piCfg.baseUrl ?? null,
      protocol: piCfg.api ?? null,
      api_key: piCfg.apiKey ?? null,
    }, now);
  }
  const httpCfg = httpLlmConfigFromEnv(env);
  if (httpCfg) {
    return saveStoredAiConfig(db, credentials, {
      backend: 'http-llm',
      provider: httpCfg.protocol === 'anthropic' ? 'anthropic' : 'openai',
      model_id: httpCfg.model,
      base_url: httpCfg.baseUrl,
      protocol: httpCfg.protocol,
      api_key: httpCfg.apiKey,
    }, now);
  }
  throw new Error('NO_ENV_AI_DETECTED');
}

function hasFeishuConfigured(db: SqliteDatabase, accountId: string, domain: string): boolean {
  try {
    return Boolean(db.prepare(
      "SELECT 1 FROM channel_connections WHERE account_id = ? AND data_domain = ? AND status != 'disabled' LIMIT 1",
    ).get(accountId, domain));
  } catch {
    return false;
  }
}

export async function buildSetupStatus(input: {
  db: SqliteDatabase;
  credentials: CredentialStore | ConnectorCredentialStore | undefined;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  workspaceDir?: string;
  workspace?: MarkdownWorkspaceStore;
  accountId: string;
  domain: string;
  explicitBackend?: LocalWorkBackendConfig;
  cliProbes?: () => Promise<SetupDetectedCli[]> | SetupDetectedCli[];
}): Promise<SetupStatusSnapshot> {
  const { db, credentials, env, dataDir, accountId, domain } = input;
  const stored = readStoredAiConfig(db);
  const onboarding = readOnboardingState(db);
  const detected = await detectLocalEnvironment(env, dataDir, input.cliProbes);
  const effective = resolveEffectiveWorkBackend(db, credentials, env, input.explicitBackend);

  let activeSource: SetupStatusSnapshot['active_source'] = 'none';
  if (input.explicitBackend && input.explicitBackend.kind !== 'auto') activeSource = 'explicit';
  else if (stored && storedAiToWorkBackend(stored, credentials, env)) activeSource = 'web';
  else if (effective) activeSource = 'env';

  let aiSummary: SetupStatusSnapshot['ai'] = {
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
  };

  if (stored) {
    aiSummary = {
      backend: stored.backend,
      preset_id: stored.presetId,
      provider: stored.provider,
      model_id: stored.modelId || null,
      base_url: stored.baseUrl,
      protocol: stored.protocol,
      command: stored.command,
      args: stored.args,
      has_api_key: Boolean(readStoredApiKey(stored, credentials, env)),
      updated_at: stored.updatedAt,
    };
  } else if (effective && effective.kind !== 'auto') {
    if (effective.kind === 'pi-agent') {
      aiSummary = {
        backend: 'pi',
        preset_id: null,
        provider: effective.config.provider,
        model_id: effective.config.modelId,
        base_url: effective.config.baseUrl ?? null,
        protocol: effective.config.api ?? null,
        command: null,
        args: [],
        has_api_key: Boolean(effective.config.apiKey),
        updated_at: null,
      };
    } else if (effective.kind === 'http-llm') {
      aiSummary = {
        backend: 'http-llm',
        preset_id: null,
        provider: effective.config.protocol === 'anthropic' ? 'anthropic' : 'openai',
        model_id: effective.config.model,
        base_url: effective.config.baseUrl,
        protocol: effective.config.protocol,
        command: null,
        args: [],
        has_api_key: Boolean(effective.config.apiKey),
        updated_at: null,
      };
    } else if (effective.kind === 'acp-rpc') {
      aiSummary = {
        backend: effective.mode === 'pi-rpc' ? 'pi-rpc' : 'acp',
        preset_id: null,
        provider: effective.provider ?? effective.mode,
        model_id: null,
        base_url: null,
        protocol: null,
        command: effective.command,
        args: [...(effective.args ?? [])],
        has_api_key: false,
        updated_at: null,
      };
    } else if (effective.kind === 'local-cli') {
      aiSummary = {
        backend: effective.backend,
        preset_id: null,
        provider: effective.backend,
        model_id: null,
        base_url: null,
        protocol: null,
        command: effective.backend,
        args: [],
        has_api_key: false,
        updated_at: null,
      };
    }
  }

  let workspaceDocCount: number;
  try {
    workspaceDocCount = input.workspace ? input.workspace.listDocs().length : 0;
  } catch {
    workspaceDocCount = 0;
  }

  let githubConfigured: boolean;
  try {
    githubConfigured = readActiveDeliveryTarget(db, accountId, domain, 'github') !== null;
  } catch {
    githubConfigured = false;
  }

  return {
    needs_setup: activeSource === 'none',
    dismissed: Boolean(onboarding.dismissedAt) && activeSource === 'none',
    active_source: activeSource,
    onboarding: {
      completed_at: onboarding.completedAt,
      dismissed_at: onboarding.dismissedAt,
    },
    ai: aiSummary,
    detected,
    presets: AI_PROVIDER_PRESETS,
    optional_integrations: {
      workspace_dir: input.workspace?.workspaceDir ?? input.workspaceDir ?? null,
      workspace_doc_count: workspaceDocCount,
      github_delivery_configured: githubConfigured,
      feishu_configured: hasFeishuConfigured(db, accountId, domain),
    },
  };
}

export async function testAiBackendConnection(
  input: Partial<SetupSaveAiInput>,
  options: {
    db: SqliteDatabase;
    credentials: ConnectorCredentialStore;
    env: NodeJS.ProcessEnv;
    dataDir?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<TestAiConnectionResult> {
  const start = Date.now();
  const stored = readStoredAiConfig(options.db);
  const backend = input.backend ?? stored?.backend ?? 'pi';
  const preset = input.preset_id ? AI_PROVIDER_PRESETS.find((p) => p.id === input.preset_id) : undefined;
  const provider = input.provider?.trim() || preset?.provider || stored?.provider || 'openai';
  const model = input.model_id?.trim() || preset?.default_model || stored?.modelId || 'gpt-4o-mini';

  if (backend === 'codex' || backend === 'grok' || backend === 'dsh') {
    const detected = await detectLocalCli(backend, {
      env: options.dataDir ? { ...options.env, PATRICK_DATA_DIR: options.dataDir } : options.env,
      timeoutMs: 2500,
    });
    return {
      ok: detected.installed,
      status: detected.installed ? 'ok' : 'unreachable',
      provider: backend,
      model: detected.command,
      latency_ms: Date.now() - start,
      detail: detected.installed
        ? `${backend} CLI ready (${detected.version ?? 'installed'})`
        : (detected.error ?? detected.installGuide),
    };
  }

  if (backend === 'pi-rpc' || backend === 'acp') {
    const cmd = input.command?.trim() || stored?.command || (backend === 'pi-rpc' ? 'pi' : '');
    if (!cmd) {
      return {
        ok: false,
        status: 'invalid_config',
        provider: backend,
        model: '(missing command)',
        latency_ms: Date.now() - start,
        detail: `${backend} requires an executable command`,
      };
    }
    const probe = probeBinaryOnEnv(cmd, options.env, options.dataDir);
    return {
      ok: probe.installed,
      status: probe.installed ? 'ok' : 'unreachable',
      provider: backend,
      model: cmd,
      latency_ms: Date.now() - start,
      detail: probe.installed
        ? `${cmd} executable ready (${probe.version ?? 'ok'})`
        : `Command '${cmd}' not found on PATH`,
    };
  }

  let baseUrl: string | null;
  try {
    baseUrl = normalizeHttpUrl(
      input.base_url !== undefined
        ? input.base_url
        : (preset?.base_url ?? stored?.baseUrl ?? (provider === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1')),
    );
  } catch (error) {
    return {
      ok: false,
      status: 'invalid_config',
      provider,
      model,
      latency_ms: Date.now() - start,
      detail: error instanceof Error ? error.message : 'Invalid base URL',
    };
  }

  const providedKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  const resolvedKey = providedKey
    || (stored ? readStoredApiKey(stored, options.credentials, options.env) : undefined)
    || (isLoopbackHttpUrl(baseUrl) ? 'local' : undefined);

  if (!baseUrl || !model || !resolvedKey) {
    return {
      ok: false,
      status: 'invalid_config',
      provider,
      model,
      latency_ms: Date.now() - start,
      detail: 'Base URL, model id, and API key are required for connection test',
    };
  }

  const protocol = normalizeHttpProtocol(input.protocol ?? preset?.protocol ?? stored?.protocol, provider);
  const config: HttpLlmConfig = {
    protocol,
    baseUrl,
    model,
    apiKey: resolvedKey,
  };
  const endpoint = resolveHttpLlmEndpoint(config);
  const headers = buildHttpLlmHeaders(config);
  const payload = protocol === 'anthropic'
    ? { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
    : protocol === 'openai-responses'
      ? { model, input: 'ping', max_output_tokens: 1 }
      : { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text().catch(() => '');
    const latency = Date.now() - start;
    if (response.ok) {
      return {
        ok: true,
        status: 'ok',
        provider,
        model,
        latency_ms: latency,
        detail: `Connected to ${provider}/${model} (${response.status})`,
      };
    }
    const quotaErr = classifyQuotaError({ statusCode: response.status, message: text, provider });
    if (isQuotaExceededError(quotaErr) || response.status === 402) {
      return {
        ok: false,
        status: 'quota_exceeded',
        provider,
        model,
        latency_ms: latency,
        detail: quotaErr?.message || `HTTP ${response.status} quota exceeded`,
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: 'invalid_key',
        provider,
        model,
        latency_ms: latency,
        detail: `Authentication rejected (HTTP ${response.status})`,
      };
    }
    return {
      ok: false,
      status: response.status >= 400 && response.status < 500 ? 'invalid_config' : 'unreachable',
      provider,
      model,
      latency_ms: latency,
      detail: `HTTP ${response.status}: ${text.slice(0, 200) || response.statusText}`,
    };
  } catch (error) {
    return {
      ok: false,
      status: 'unreachable',
      provider,
      model,
      latency_ms: Date.now() - start,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
