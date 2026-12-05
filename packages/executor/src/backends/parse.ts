import type { TokenUsage } from '../types.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function jsonLines(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) events.push(parsed);
    } catch {
      // Lines that are not JSON objects are not terminal events.
    }
  }
  return events;
}

export function positiveToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function tokenUsage(
  value: unknown,
  names: { input: string; output: string; cached: readonly string[] },
): TokenUsage | null {
  if (!isRecord(value)) return null;
  let cached = 0;
  for (const name of names.cached) {
    const candidate = value[name];
    if (candidate !== undefined && candidate !== null) {
      cached = positiveToken(candidate);
      break;
    }
  }
  const input = positiveToken(value[names.input]);
  const output = positiveToken(value[names.output]);
  if (input + output + cached <= 0) return null;
  return { input, output, cached };
}

export type HttpLlmProtocol = 'openai-chat' | 'openai-responses' | 'anthropic';

export type HttpLlmConfig = {
  protocol: HttpLlmProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  anthropicVersion?: string;
  headers?: Readonly<Record<string, string>>;
};

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-20250514';
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

function normalizeProtocol(raw: string | undefined): HttpLlmProtocol | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'openai-chat' || value === 'chat_completions' || value === 'openai') return 'openai-chat';
  if (value === 'openai-responses' || value === 'responses') return 'openai-responses';
  if (value === 'anthropic' || value === 'anthropic-messages' || value === 'messages') return 'anthropic';
  return null;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Resolves direct HTTP LLM configuration from PATRICK_MODEL_* or standard provider env vars. */
export function httpLlmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HttpLlmConfig | null {
  const tokenEnv = env.PATRICK_MODEL_TOKEN_ENV?.trim() || 'PATRICK_MODEL_TOKEN';
  const explicitBaseUrl = env.PATRICK_MODEL_BASE_URL?.trim() || '';
  const explicitModel = env.PATRICK_MODEL_ID?.trim() || '';
  const explicitToken = env[tokenEnv]?.trim() || '';
  const explicitProtocol = normalizeProtocol(env.PATRICK_MODEL_API ?? env.PATRICK_MODEL_PROTOCOL);
  const openaiKey = env.OPENAI_API_KEY?.trim() || '';
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim() || '';

  const protocol: HttpLlmProtocol = explicitProtocol
    ?? (explicitBaseUrl.toLowerCase().includes('anthropic') || explicitModel.toLowerCase().startsWith('claude')
      ? 'anthropic'
      : (!explicitBaseUrl && !explicitToken && !openaiKey && anthropicKey ? 'anthropic' : 'openai-chat'));

  const apiKey = explicitToken
    || (protocol === 'anthropic' ? (anthropicKey || openaiKey) : (openaiKey || anthropicKey));
  if (!apiKey) return null;

  const baseUrlRaw = explicitBaseUrl
    || (protocol === 'anthropic'
      ? (env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL)
      : (env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL));
  let parsed: URL;
  try {
    parsed = new URL(baseUrlRaw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const model = explicitModel
    || (protocol === 'anthropic'
      ? (env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL)
      : (env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL));
  if (!model) return null;

  return {
    protocol,
    baseUrl: stripTrailingSlashes(baseUrlRaw),
    model,
    apiKey,
    ...(env.ANTHROPIC_VERSION?.trim() ? { anthropicVersion: env.ANTHROPIC_VERSION.trim() } : {}),
  };
}

function appendEndpointPath(baseUrl: string, leaf: string): string {
  const clean = stripTrailingSlashes(baseUrl);
  if (clean.endsWith(`/${leaf}`)) return clean;
  const parsed = new URL(clean);
  if (parsed.pathname === '' || parsed.pathname === '/') {
    return `${clean}/v1/${leaf}`;
  }
  return `${clean}/${leaf}`;
}

export function resolveHttpLlmEndpoint(config: Pick<HttpLlmConfig, 'protocol' | 'baseUrl'>): string {
  if (config.protocol === 'anthropic') return appendEndpointPath(config.baseUrl, 'messages');
  if (config.protocol === 'openai-responses') return appendEndpointPath(config.baseUrl, 'responses');
  return appendEndpointPath(config.baseUrl, 'chat/completions');
}

export function resolveHttpLlmModelsUrl(config: Pick<HttpLlmConfig, 'baseUrl'>): string {
  const clean = stripTrailingSlashes(config.baseUrl)
    .replace(/\/chat\/completions$/, '')
    .replace(/\/responses$/, '')
    .replace(/\/messages$/, '');
  return appendEndpointPath(clean, 'models');
}

export function buildHttpLlmHeaders(config: HttpLlmConfig): Record<string, string> {
  const headers: Record<string, string> = {
    ...(config.headers ?? {}),
    'content-type': 'application/json',
  };
  if (config.protocol === 'anthropic') {
    headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] = config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
  } else {
    headers.authorization = `Bearer ${config.apiKey}`;
  }
  return headers;
}
