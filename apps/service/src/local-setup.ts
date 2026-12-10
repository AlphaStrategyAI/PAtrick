import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { Api } from '@earendil-works/pi-ai';
import { runCommand } from '@patrick/executor/command';
import {
  buildHttpLlmHeaders,
  chatOutputLimitField,
  httpLlmConfigFromEnv,
  resolveHttpLlmEndpoint,
  type HttpLlmConfig,
  type HttpLlmProtocol,
} from '@patrick/executor/http-llm';
import { detectLocalCli, envWithManagedToolsPath } from '@patrick/executor/local-cli';
import { piAgentConfigFromEnv, probePiAgent, resolvePiAgentModel, type PiAgentConfig } from '@patrick/executor/pi-agent';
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
  piCatalogApi?: Api;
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
  credential_source?: 'input' | 'saved' | 'env' | 'none';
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
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('INVALID_AI_CONFIG: base_url must omit credentials, query, and fragment');
  }
  return parsed.href.replace(/\/+$/, '');
}

function normalizeHttpProtocol(raw: string | null | undefined, provider: string): HttpLlmProtocol {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'anthropic' || normalized === 'anthropic-messages' || normalized === 'messages') return 'anthropic';
  if (normalized === 'openai-responses' || normalized === 'responses') return 'openai-responses';
  if (normalized === 'openai-chat' || normalized === 'openai-completions' || normalized === 'openai') return 'openai-chat';
  return provider.toLowerCase() === 'anthropic' ? 'anthropic' : 'openai-chat';
}

function toPiApi(protocol: HttpLlmProtocol): Api {
  if (protocol === 'anthropic') return 'anthropic-messages';
  if (protocol === 'openai-responses') return 'openai-responses';
  return 'openai-completions';
}

function piProtocolName(api: Api): string {
  return api === 'openai-completions' ? 'openai-chat' : api;
}

function providerPreset(provider: string): AiProviderPreset | undefined {
  return AI_PROVIDER_PRESETS.find((preset) => preset.id !== 'custom'
    && preset.provider === (provider === 'gemini' ? 'google' : provider));
}

function normalizeApiBase(raw: string | null | undefined, protocol: HttpLlmProtocol): string | null {
  const url = normalizeHttpUrl(raw);
  if (!url) return null;
  const { origin, pathname } = new URL(url);
  const suffix = protocol === 'anthropic' ? '/messages' : protocol === 'openai-responses' ? '/responses' : '/chat/completions';
  const path = pathname.endsWith(suffix) ? pathname.slice(0, -suffix.length) : pathname;
  // A full endpoint at the root is different from an origin with no API path.
  return pathname === suffix ? url : `${origin}${path === '/' ? '/v1' : path}`;
}

function resolveCommand(input: Partial<SetupSaveAiInput>, backend: StoredAiBackendKind, existing: StoredAiBackendConfig | null): string | null {
  if (!CLI_BACKENDS.has(backend)) return null;
  const prior = existing?.backend === backend ? existing.command : null;
  const fallback = backend === 'acp' ? '' : backend === 'pi-rpc' ? 'pi' : backend;
  const command = (input.command === undefined ? prior : input.command)?.trim() || fallback;
  if (!command || /\p{Cc}/u.test(command) || (!isAbsolute(command) && !/^[\w.-]+$/u.test(command))) {
    throw new Error('INVALID_AI_CONFIG: use one command name or an absolute executable path');
  }
  return command;
}

function resolveAiMetadata(
  input: SetupSaveAiInput,
  existing: StoredAiBackendConfig | null,
  catalogRoute?: { api: Api; baseUrl: string },
): Omit<StoredAiBackendConfig, 'credentialRef' | 'updatedAt'> {
  const { backend } = input;
  const preset = AI_PROVIDER_PRESETS.find((candidate) => candidate.id === input.preset_id);
  const provider = (input.provider?.trim() || preset?.provider || existing?.provider || 'openai').toLowerCase();
  const prior = existing?.provider.toLowerCase() === provider ? existing : null;
  const defaults = providerPreset(provider);
  const requestedProtocol = input.protocol ?? preset?.protocol ?? prior?.protocol ?? defaults?.protocol;
  const protocol = normalizeHttpProtocol(requestedProtocol, provider);
  const command = resolveCommand(input, backend, existing);
  const isCli = CLI_BACKENDS.has(backend);
  const requestedBase = input.base_url !== undefined ? input.base_url : preset?.base_url ?? prior?.baseUrl ?? defaults?.base_url;
  const retainedCatalogApi = backend === 'pi' && prior?.piCatalogApi && requestedProtocol === prior.protocol
    && (requestedBase === prior.baseUrl || toPiApi(protocol) !== prior.piCatalogApi) ? prior.piCatalogApi : undefined;
  const piCatalogApi = catalogRoute?.api ?? retainedCatalogApi;
  const baseUrl = isCli ? prior?.baseUrl ?? null : piCatalogApi
    ? normalizeHttpUrl(catalogRoute?.baseUrl ?? requestedBase)
    : normalizeApiBase(requestedBase, protocol);
  const modelId = input.model_id?.trim() ?? preset?.default_model ?? prior?.modelId ?? defaults?.default_model ?? '';
  if (!isCli && (!modelId || !baseUrl)) {
    throw new Error('INVALID_AI_CONFIG: base_url and model_id are required');
  }
  return {
    backend, provider, modelId, baseUrl, command,
    presetId: input.preset_id !== undefined ? input.preset_id : prior?.presetId ?? null,
    protocol: piCatalogApi ? piProtocolName(piCatalogApi) : protocol === 'anthropic' ? 'anthropic-messages' : protocol,
    ...(piCatalogApi ? { piCatalogApi } : {}),
    args: input.args ?? (existing?.backend === backend ? existing.args : []),
  };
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
    ...(typeof parsed.piCatalogApi === 'string' && parsed.piCatalogApi ? { piCatalogApi: parsed.piCatalogApi } : {}),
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
  env: NodeJS.ProcessEnv = process.env,
  catalogRoute?: { api: Api; baseUrl: string },
): StoredAiBackendConfig {
  if (!VALID_BACKENDS.has(input.backend)) {
    throw new Error(`INVALID_AI_CONFIG: unsupported backend ${String(input.backend)}`);
  }

  const existing = readStoredAiConfig(db);
  const metadata = resolveAiMetadata(input, existing, catalogRoute);
  const key = input.api_key?.trim();
  const retainedRef = existing && !input.clear_api_key && sameApiBase(existing, metadata) ? existing.credentialRef : null;
  if (!CLI_BACKENDS.has(input.backend) && !key && !input.clear_api_key && !credentialText(retainedRef, credentials)
    && !readEnvironmentApiKey(metadata, env) && !isLoopbackHttpUrl(metadata.baseUrl)) {
    throw new Error('INVALID_AI_CONFIG: an API key is required for this service address');
  }
  const stamped = now().toISOString();
  const prevOnboarding = readOnboardingState(db);
  const nextOnboarding: StoredOnboardingState = {
    completedAt: stamped,
    dismissedAt: prevOnboarding.dismissedAt,
  };
  const newRef = key ? credentials.putPersistent(`${AI_CREDENTIAL_KEY}:${randomUUID()}`, Buffer.from(key, 'utf8')) : null;
  const stored = { ...metadata, credentialRef: newRef ?? retainedRef, updatedAt: stamped };
  try {
    withImmediateTransaction(db, () => {
      const stmt = db.prepare(`INSERT INTO local_runtime_settings (setting_key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`);
      stmt.run(SETTING_KEY_AI, JSON.stringify(stored), stamped);
      stmt.run(SETTING_KEY_ONBOARDING, JSON.stringify(nextOnboarding), stamped);
    });
  } catch (error) {
    if (newRef) credentials.delete(newRef);
    throw error;
  }
  if (existing?.credentialRef && existing.credentialRef !== stored.credentialRef) credentials.delete(existing.credentialRef);
  return stored;
}

export function clearStoredAiConfig(db: SqliteDatabase, credentials: ConnectorCredentialStore): boolean {
  const existing = readStoredAiConfig(db);
  const res = withImmediateTransaction(db, () =>
    db.prepare('DELETE FROM local_runtime_settings WHERE setting_key = ?').run(SETTING_KEY_AI));
  if (existing?.credentialRef) {
    credentials.delete(existing.credentialRef);
  }
  credentials.deleteByKey(AI_CREDENTIAL_KEY);
  return res.changes > 0;
}

type ApiDestination = Pick<StoredAiBackendConfig, 'provider' | 'baseUrl' | 'protocol' | 'piCatalogApi'>;

function credentialScopeBase(config: ApiDestination, provider: string, fallback: string | undefined): string | null {
  return config.piCatalogApi
    ? normalizeHttpUrl(config.baseUrl)
    : normalizeApiBase(config.baseUrl ?? fallback, normalizeHttpProtocol(config.protocol, provider));
}

function sameApiBase(previous: ApiDestination, current: ApiDestination): boolean {
  const provider = current.provider.toLowerCase();
  if (previous.provider.toLowerCase() !== provider) return false;
  try {
    const fallback = providerPreset(provider)?.base_url;
    return credentialScopeBase(previous, provider, fallback) === credentialScopeBase(current, provider, fallback);
  } catch {
    return false;
  }
}

function credentialText(reference: string | null, credentials?: CredentialStore): string | undefined {
  if (!reference) return undefined;
  const secret = credentials?.resolve(reference);
  return secret ? Buffer.from(secret).toString('utf8').trim() || undefined : undefined;
}

function readEnvironmentApiKey(destination: ApiDestination, env: NodeJS.ProcessEnv): string | undefined {
  const provider = destination.provider.toLowerCase();
  const declaredProvider = (env.PATRICK_PI_PROVIDER ?? env.PATRICK_MODEL_PROVIDER)?.trim().toLowerCase();
  const envProvider = declaredProvider === 'gemini' ? 'google' : declaredProvider;
  const routeToken = env[env.PATRICK_MODEL_TOKEN_ENV?.trim() || 'PATRICK_MODEL_TOKEN']?.trim();
  const routeBase = env.PATRICK_MODEL_BASE_URL?.trim();
  const { piCatalogApi } = destination;
  if (routeToken && routeBase && (!envProvider || envProvider === provider)) {
    const routeProtocol = env.PATRICK_MODEL_API ?? env.PATRICK_MODEL_PROTOCOL ?? httpLlmConfigFromEnv(env)?.protocol ?? null;
    if (sameApiBase({ provider, baseUrl: routeBase, protocol: routeProtocol, piCatalogApi }, destination)) return routeToken;
  }

  let key: string | undefined;
  let providerBase: string | undefined;
  switch (provider) {
    case 'openai': key = env.OPENAI_API_KEY; providerBase = env.OPENAI_BASE_URL; break;
    case 'anthropic': key = env.ANTHROPIC_API_KEY; providerBase = env.ANTHROPIC_BASE_URL; break;
    case 'deepseek': key = env.DEEPSEEK_API_KEY; break;
    case 'gemini':
    case 'google': key = env.GEMINI_API_KEY; break;
    default: return undefined;
  }
  const preset = providerPreset(provider);
  const baseUrl = providerBase?.trim() || preset?.base_url || null;
  const protocol = preset?.protocol ?? null;
  if (!sameApiBase({ provider, baseUrl, protocol, piCatalogApi }, destination)) return undefined;
  return key?.trim() || (!routeBase && (envProvider ?? 'openai') === provider ? routeToken : undefined);
}

function readStoredApiKey(stored: StoredAiBackendConfig, credentials: CredentialStore | undefined, env: NodeJS.ProcessEnv): string | undefined {
  return credentialText(stored.credentialRef, credentials) ?? readEnvironmentApiKey(stored, env);
}

function isLoopbackHttpUrl(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

function apiHttpConfig(destination: ApiDestination & { backend: StoredAiBackendKind; modelId: string }, apiKey: string): HttpLlmConfig | null {
  const protocol = normalizeHttpProtocol(destination.protocol, destination.provider);
  let baseUrl = normalizeApiBase(destination.baseUrl ?? providerPreset(destination.provider)?.base_url, protocol);
  if (!baseUrl) return null;
  if (destination.backend === 'pi' && protocol === 'anthropic') {
    baseUrl = `${baseUrl.replace(/\/messages$/, '').replace(/\/v1$/, '')}/v1`;
  }
  return { protocol, baseUrl, model: destination.modelId, apiKey };
}

function localCliBackend(backend: BackendId, env: NodeJS.ProcessEnv, command?: string | null): LocalWorkBackendConfig {
  return { kind: 'local-cli', backend, executorOptions: { env, ...(command ? { commands: { [backend]: command } } : {}) } };
}

function catalogPiConfig(settings: ApiDestination & { modelId: string }, apiKey: string): PiAgentConfig {
  const config = { provider: settings.provider, modelId: settings.modelId, baseUrl: settings.baseUrl ?? undefined, apiKey };
  const api = settings.piCatalogApi;
  return api && api !== resolvePiAgentModel(config).api ? { ...config, api } : config;
}

export function storedAiToWorkBackend(
  stored: StoredAiBackendConfig,
  credentials: CredentialStore | ConnectorCredentialStore | undefined,
  env: NodeJS.ProcessEnv,
): LocalWorkBackendConfig | null {
  if (stored.backend === 'codex' || stored.backend === 'grok' || stored.backend === 'dsh') {
    return localCliBackend(stored.backend, env, stored.command);
  }
  if (stored.backend === 'pi-rpc' || stored.backend === 'acp') {
    const cmd = stored.command || (stored.backend === 'pi-rpc' ? 'pi' : '');
    if (!cmd) return null;
    return {
      kind: 'acp-rpc',
      mode: stored.backend,
      command: cmd,
      args: stored.args.length ? stored.args : undefined,
      env: envWithManagedToolsPath(env),
      provider: stored.backend,
    };
  }
  if (!stored.modelId) return null;
  const apiKey = readStoredApiKey(stored, credentials, env) || (isLoopbackHttpUrl(stored.baseUrl) ? 'local' : undefined);
  if (!apiKey) return null;
  try {
    if (stored.backend === 'pi' && stored.piCatalogApi) return { kind: 'pi-agent', config: catalogPiConfig(stored, apiKey) };
    const config = apiHttpConfig(stored, apiKey);
    if (stored.backend === 'http-llm') return config ? { kind: 'http-llm', config } : null;
    // The SDK adds its protocol path. The probe instead sends directly to the same endpoint.
    const baseUrl = config && resolveHttpLlmEndpoint(config).replace(/\/(?:chat\/completions|responses|v1\/messages)$/, '');
    const piConfig: PiAgentConfig = {
      provider: stored.provider,
      modelId: stored.modelId,
      apiKey,
      ...(baseUrl && config ? { baseUrl, api: toPiApi(config.protocol) } : {}),
    };
    return { kind: 'pi-agent', config: piConfig };
  } catch {
    return null;
  }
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
      env: envWithManagedToolsPath(effectiveEnv),
      provider: 'pi-rpc',
    };
  }
  if (rawPreferred === 'acp') {
    const command = effectiveEnv.PATRICK_ACP_CMD?.trim();
    return command
      ? { kind: 'acp-rpc', mode: 'acp', command, args: parseAcpArgsEnv(effectiveEnv.PATRICK_ACP_ARGS), env: envWithManagedToolsPath(effectiveEnv), provider: 'acp' }
      : null;
  }
  if (rawPreferred === 'codex' || rawPreferred === 'grok' || rawPreferred === 'dsh') {
    return localCliBackend(rawPreferred, effectiveEnv);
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

async function probeBinaryOnEnv(cmd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const result = await runCommand(cmd, ['--version'], 5_000, {
    env: envWithManagedToolsPath(env),
    signal,
  });
  const installed = result.exitCode === 0 && !result.error;
  const version = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/)[0]?.trim() || null;
  return { installed, version: installed ? version : null, error: result.error };
}

export async function detectLocalEnvironment(
  env: NodeJS.ProcessEnv,
  dataDir?: string,
  cliProbes?: () => Promise<SetupDetectedCli[]> | SetupDetectedCli[],
  stored?: StoredAiBackendConfig | null,
): Promise<SetupEnvironmentDetection> {
  let clis: SetupDetectedCli[];
  if (cliProbes) {
    clis = await cliProbes();
  } else {
    const probeEnv = dataDir ? { ...env, PATRICK_DATA_DIR: dataDir } : env;
    const command = (backend: BackendId) => stored?.backend === backend ? stored.command ?? undefined : undefined;
    const piCommand = env.PATRICK_PI_RPC_CMD?.trim() || 'pi';
    const [codex, grok, dsh, piProbe] = await Promise.all([
      detectLocalCli('codex', { env: probeEnv, command: command('codex') }),
      detectLocalCli('grok', { env: probeEnv, command: command('grok') }),
      detectLocalCli('dsh', { env: probeEnv, command: command('dsh') }),
      probeBinaryOnEnv(piCommand, probeEnv),
    ]);
    clis = [
      { id: 'codex', installed: codex.installed, version: codex.version, command: codex.command },
      { id: 'grok', installed: grok.installed, version: grok.version, command: grok.command },
      { id: 'dsh', installed: dsh.installed, version: dsh.version, command: dsh.command },
      { id: 'pi', installed: piProbe.installed, version: piProbe.version, command: piCommand },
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
    const catalogRoute = piCfg.api ? undefined : resolvePiAgentModel(piCfg);
    return saveStoredAiConfig(db, credentials, {
      backend: 'pi',
      preset_id: providerPreset(piCfg.provider)?.id,
      provider: piCfg.provider,
      model_id: piCfg.modelId,
      base_url: piCfg.baseUrl,
      protocol: piCfg.api ?? null,
      api_key: piCfg.apiKey ?? null,
    }, now, env, catalogRoute);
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
  const detected = await detectLocalEnvironment(env, dataDir, input.cliProbes, stored);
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

function probeResponseMatches(protocol: HttpLlmProtocol, body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const payload = body as Record<string, unknown>;
  if (payload.error) return false;
  if (protocol === 'anthropic') return Array.isArray(payload.content);
  if (protocol === 'openai-responses') return Array.isArray(payload.output) && payload.status !== 'failed';
  return Array.isArray(payload.choices);
}

function probeHttpFailure(status: number, text: string, provider: string): [TestAiConnectionResult['status'], string] {
  const quota = classifyQuotaError({ statusCode: status, message: text, provider });
  if (isQuotaExceededError(quota) || status === 402) {
    return ['quota_exceeded', `API quota exceeded (HTTP ${status})`];
  }
  if (status === 401 || status === 403) {
    return ['invalid_key', `Authentication rejected (HTTP ${status}). Check the API key, endpoint, and permissions.`];
  }
  if (status === 429) return ['unreachable', 'API rate limit reached (HTTP 429). Try again later.'];
  if (status >= 400 && status < 500) {
    const upstream = parseJsonSafe<Record<string, unknown>>(text)?.error;
    if (upstream && typeof upstream === 'object' && 'param' in upstream
      && (upstream.param === 'max_tokens' || upstream.param === 'max_completion_tokens' || upstream.param === 'max_output_tokens')) {
      return ['invalid_config', `The API rejected ${upstream.param} (HTTP ${status}). Check model and protocol compatibility.`];
    }
    return ['invalid_config', `API request rejected (HTTP ${status}). Check the base URL, protocol, and model id.`];
  }
  return ['unreachable', `API endpoint unavailable (HTTP ${status})`];
}

function cliProbeFailure(error: string | null): string {
  if (error === 'aborted') return 'Connection test cancelled';
  if (error?.startsWith('timeout ')) return 'CLI version check timed out';
  if (error?.includes('ENOENT')) return 'CLI executable not found. Enter its absolute path or check the service PATH.';
  if (error?.includes('EACCES')) return 'CLI executable cannot be started. Check its permissions.';
  return 'CLI version command failed. Check the configured executable.';
}

function connectionFailure(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
  if (code === 'ECONNREFUSED') return 'Connection refused (ECONNREFUSED). Check the base URL and service port.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Could not resolve the API host. Check the base URL and DNS.';
  if (code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'CERT_HAS_EXPIRED' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return 'TLS certificate verification failed. Check the API host certificate.';
  }
  return 'Could not reach the API endpoint. Check the base URL, network connection, and redirects.';
}

export async function testAiBackendConnection(
  input: Partial<SetupSaveAiInput>,
  options: {
    db: SqliteDatabase;
    credentials: ConnectorCredentialStore;
    env: NodeJS.ProcessEnv;
    dataDir?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<TestAiConnectionResult> {
  const start = Date.now();
  const stored = readStoredAiConfig(options.db);
  const backend = input.backend ?? stored?.backend ?? 'pi';
  let provider: string = backend;
  let model = '';
  const result = (status: TestAiConnectionResult['status'], detail: string): TestAiConnectionResult => ({
    ok: status === 'ok', status, provider, model, latency_ms: Date.now() - start, detail,
  });

  if (CLI_BACKENDS.has(backend)) {
    try {
      model = resolveCommand(input, backend, stored) ?? '';
    } catch {
      return result('invalid_config', 'Use one command name or an absolute executable path');
    }
    const env = options.dataDir ? { ...options.env, PATRICK_DATA_DIR: options.dataDir } : options.env;
    const detected = backend === 'codex' || backend === 'grok' || backend === 'dsh'
      ? await detectLocalCli(backend, { command: model, env, signal: options.signal })
      : await probeBinaryOnEnv(model, env, options.signal);
    return detected.installed
      ? result('ok', 'CLI executable passed the version check. Login is verified when running the CLI.')
      : result('unreachable', cliProbeFailure(detected.error));
  }

  let metadata: ReturnType<typeof resolveAiMetadata>;
  try {
    metadata = resolveAiMetadata({ ...input, backend }, stored);
  } catch (error) {
    return result('invalid_config', error instanceof Error ? error.message : 'Invalid AI configuration');
  }
  ({ provider, modelId: model } = metadata);
  const providedKey = input.api_key?.trim();
  const savedKey = !input.clear_api_key && stored && sameApiBase(stored, metadata)
    ? credentialText(stored.credentialRef, options.credentials) : undefined;
  const envKey = readEnvironmentApiKey(metadata, options.env);
  const credentialSource = providedKey ? 'input' : savedKey ? 'saved' : envKey ? 'env' : 'none';
  const apiResult = (status: TestAiConnectionResult['status'], detail: string): TestAiConnectionResult => ({
    ...result(status, detail), credential_source: credentialSource,
  });
  const key = providedKey || savedKey || envKey || (isLoopbackHttpUrl(metadata.baseUrl) ? 'local' : undefined);
  if (!key) return apiResult('invalid_config', 'Base URL, model id, and API key are required for connection test');
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    if (metadata.piCatalogApi) {
      let httpStatus: number | undefined;
      const completion = await probePiAgent(catalogPiConfig(metadata, key), async (request, init) => {
        const response = await fetchImpl(request, { ...init, signal, redirect: 'error' });
        httpStatus = response.status;
        return response;
      }, signal);
      signal.throwIfAborted();
      if (completion.stopReason !== 'error' && completion.stopReason !== 'aborted') {
        return apiResult('ok', httpStatus === undefined ? 'Connected' : `Connected (HTTP ${httpStatus})`);
      }
      if (httpStatus !== undefined && httpStatus >= 400) {
        return apiResult(...probeHttpFailure(httpStatus, completion.errorMessage ?? '', provider));
      }
      if (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300) {
        return apiResult('invalid_config', 'The endpoint returned an unexpected response. Check the base URL and protocol.');
      }
      return apiResult('unreachable', connectionFailure(null));
    }

    const config = apiHttpConfig(metadata, key);
    if (!config) return apiResult('invalid_config', 'Base URL, model id, and API key are required for connection test');
    const prompt = 'Reply with OK.';
    const messages = [{ role: 'user', content: prompt }];
    const payload = config.protocol === 'anthropic'
      ? { model, max_tokens: 64, messages }
      : config.protocol === 'openai-responses'
        ? { model, input: prompt, max_output_tokens: 64 }
        : { model, [chatOutputLimitField(config.baseUrl)]: 64, messages };
    const response = await fetchImpl(resolveHttpLlmEndpoint(config), {
      method: 'POST',
      headers: buildHttpLlmHeaders(config),
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
    });
    const text = await response.text();
    if (response.ok) {
      return probeResponseMatches(config.protocol, parseJsonSafe(text))
        ? apiResult('ok', `Connected (HTTP ${response.status})`)
        : apiResult('invalid_config', 'The endpoint returned an unexpected response. Check the base URL and protocol.');
    }
    return apiResult(...probeHttpFailure(response.status, text, provider));
  } catch (error) {
    if (options.signal?.aborted) return apiResult('unreachable', 'Connection test cancelled');
    if (timeout.aborted) return apiResult('unreachable', 'API connection test timed out after 15 seconds');
    return apiResult('unreachable', connectionFailure(error));
  }
}
