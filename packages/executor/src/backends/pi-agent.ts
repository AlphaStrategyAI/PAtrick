import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import { normalizeContext, type Api, type AssistantMessage, type Model, type Usage as PiUsage } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { MarkdownWorkspaceStore, WorkspaceDocKind } from '@patrick/storage';
import type { HarnessRpc } from '../harness-rpc.js';
import { classifyQuotaError, isQuotaExceededError } from '../quota.js';
import { chatOutputLimitField } from './http-llm.js';
import type { HttpLlmConfig, HttpLlmProtocol } from './parse.js';

export type PiAgentPricing = {
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  cachedMicrosPerMillion: number;
};

export type PiAgentConfig = {
  provider: string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  api?: Api;
  model?: Model<Api>;
  pricing?: PiAgentPricing;
};

export type PiAgentRunOptions = {
  systemPrompt: string;
  prompt: string;
  untrustedData?: unknown;
  workspace?: MarkdownWorkspaceStore;
  harnessRpc?: HarnessRpc;
  harnessDomain?: string;
  sessionDir?: string;
  sessionId?: string;
  maxHistoryMessages?: number;
  streamFn?: StreamFn;
  timeoutMs?: number;
  signal?: AbortSignal;
  onPartial?: (delta: string) => void;
};

export type PiAgentUsageSummary = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costMicros: number;
};

export type PiAgentResult = {
  provider: string;
  model: string;
  text: string;
  usage: PiAgentUsageSummary;
  toolCallCount: number;
  sessionFile: string | null;
  messagesCount: number;
};

const DEFAULT_PRICING: PiAgentPricing = {
  inputMicrosPerMillion: 1_500_000,
  outputMicrosPerMillion: 6_000_000,
  cachedMicrosPerMillion: 375_000,
};

let cachedModels: ReturnType<typeof builtinModels> | undefined;
function getModelsCatalog(): ReturnType<typeof builtinModels> {
  cachedModels ??= builtinModels();
  return cachedModels;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeSessionId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 96) || 'session';
}

export function piAgentConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PiAgentConfig | null {
  const modelId = (env.PATRICK_PI_MODEL ?? env.PATRICK_MODEL_ID)?.trim();
  const routeKey = env[env.PATRICK_MODEL_TOKEN_ENV?.trim() || 'PATRICK_MODEL_TOKEN']?.trim();
  const providerKeys = new Map([
    ['openai', env.OPENAI_API_KEY?.trim()],
    ['anthropic', env.ANTHROPIC_API_KEY?.trim()],
    ['google', env.GEMINI_API_KEY?.trim()],
    ['deepseek', env.DEEPSEEK_API_KEY?.trim()],
  ]);
  const configuredProvider = (env.PATRICK_PI_PROVIDER ?? env.PATRICK_MODEL_PROVIDER)?.trim().toLowerCase();
  const detectedProvider = [...providerKeys].find(([, key]) => key)?.[0];
  const provider = configuredProvider === 'gemini' ? 'google' : configuredProvider || (routeKey ? 'openai' : detectedProvider) || 'openai';
  const apiKey = routeKey || providerKeys.get(provider);
  const baseUrl = env.PATRICK_MODEL_BASE_URL?.trim() || (provider === 'deepseek' ? 'https://api.deepseek.com/v1' : undefined);
  const protocol = (env.PATRICK_MODEL_API ?? env.PATRICK_MODEL_PROTOCOL)?.trim().toLowerCase();

  if (!modelId && !apiKey && !env.PATRICK_MODEL_BASE_URL?.trim()) return null;
  const api: Api | undefined = protocol === 'anthropic-messages' || protocol === 'anthropic' || protocol === 'messages'
    ? 'anthropic-messages'
    : protocol === 'openai-chat' || protocol === 'openai-completions'
      ? 'openai-completions'
      : protocol === 'openai-responses' || protocol === 'responses'
        ? 'openai-responses'
        : undefined;

  const defaultModels = new Map([
    ['anthropic', 'claude-sonnet-4-5'], ['google', 'gemini-2.5-flash'], ['deepseek', 'deepseek-chat'],
  ]);

  return {
    provider,
    modelId: modelId || defaultModels.get(provider) || 'gpt-4o-mini',
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(api ? { api } : {}),
  };
}

const EXPLICIT_PI_APIS: Partial<Record<Api, () => { streamSimple: StreamFn }>> = {
  'anthropic-messages': anthropicMessagesApi,
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
};

export function resolvePiAgentModel(config: PiAgentConfig): Model<Api> {
  if (config.model) return config.model;
  const catalog = getModelsCatalog();
  const found = catalog.getModel(config.provider, config.modelId);
  if (found) {
    const baseUrl = config.baseUrl ?? found.baseUrl;
    if (!config.api) return { ...found, baseUrl };
    const compat = config.api === found.api ? found.compat : undefined;
    return { ...found, baseUrl, api: config.api, compat };
  }
  const fallbackApi: Api = config.api
    ?? (config.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions');
  return {
    id: config.modelId,
    name: config.modelId,
    api: fallbackApi,
    provider: config.provider,
    baseUrl: config.baseUrl ?? (config.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'),
    input: ['text'],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

const HTTP_PROBE_PROTOCOLS: Partial<Record<Api, HttpLlmProtocol>> = {
  'anthropic-messages': 'anthropic', 'openai-completions': 'openai-chat', 'openai-responses': 'openai-responses',
};

/** A catalog check uses the same endpoint and protocol as the active Pi model. */
export function piAgentHttpProbeConfig(config: PiAgentConfig): HttpLlmConfig | null {
  if (!config.apiKey) return null;
  const model = resolvePiAgentModel(config);
  const protocol = HTTP_PROBE_PROTOCOLS[model.api];
  return protocol ? { protocol, model: model.id, baseUrl: model.baseUrl, apiKey: config.apiKey, headers: model.headers } : null;
}

function piStream(config: PiAgentConfig): StreamFn {
  const explicitApi = config.api && !config.model ? EXPLICIT_PI_APIS[config.api]?.() : undefined;
  return (model, context, options) => explicitApi
    ? explicitApi.streamSimple(model, context, options)
    : getModelsCatalog().streamSimple(model, context, options);
}

export async function probePiAgent(config: PiAgentConfig, fetch: typeof globalThis.fetch, signal: AbortSignal): Promise<AssistantMessage> {
  const context = normalizeContext({
    messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
  });
  const stream = await piStream(config)(resolvePiAgentModel(config), context, {
    apiKey: config.apiKey, fetch, signal, maxTokens: 64, maxRetries: 0, transport: 'sse', identity: { attribution: null },
  });
  return stream.result();
}

const VALID_KINDS = new Set<WorkspaceDocKind>(['knowledge', 'standard', 'candidate', 'case', 'other']);

function createWorkspaceTools(store: MarkdownWorkspaceStore): AgentTool<Record<string, unknown>>[] {
  const revision = store.workspaceRevision;
  function assertWorkspaceCurrent(): void {
    if (store.workspaceRevision !== revision) throw new Error('Markdown workspace directory changed. Start a new request to use the new directory.');
  }

  const listTool: AgentTool<Record<string, unknown>> = {
    name: 'workspace_list',
    label: 'List Workspace Markdown Docs',
    description: 'List markdown documents in the unified local workspace (knowledge, standards, candidates, cases).',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Optional kind: knowledge, standard, candidate, case, or other.' },
        prefix: { type: 'string', description: 'Optional relative path prefix filter.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      assertWorkspaceCurrent();
      const rec = isRecord(params) ? params : {};
      const rawKind = typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as WorkspaceDocKind)
        ? (rec.kind as WorkspaceDocKind)
        : undefined;
      const prefix = typeof rec.prefix === 'string' ? rec.prefix : undefined;
      const docs = store.listDocs({ kind: rawKind, prefix });
      return {
        content: [{ type: 'text', text: JSON.stringify(docs) }],
        details: { count: docs.length },
      };
    },
  };

  const readTool: AgentTool<Record<string, unknown>> = {
    name: 'workspace_read',
    label: 'Read Workspace Markdown Doc',
    description: 'Read a raw markdown file from the unified local workspace by relative path.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative .md path inside workspace, e.g. standards/review.md' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      assertWorkspaceCurrent();
      const rec = isRecord(params) ? params : {};
      const relPath = typeof rec.path === 'string' ? rec.path : '';
      const doc = store.readDoc(relPath);
      return {
        content: [{ type: 'text', text: doc.content }],
        details: { path: doc.path, sha256: doc.sha256 },
      };
    },
  };

  const searchTool: AgentTool<Record<string, unknown>> = {
    name: 'workspace_search',
    label: 'Search Workspace Markdown Docs',
    description: 'Search local workspace markdown files with FTS5 trigram and exact fallback.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms.' },
        kind: { type: 'string', description: 'Optional document kind filter.' },
        limit: { type: 'number', description: 'Max results (default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      assertWorkspaceCurrent();
      const rec = isRecord(params) ? params : {};
      const query = typeof rec.query === 'string' ? rec.query : '';
      const rawKind = typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as WorkspaceDocKind)
        ? (rec.kind as WorkspaceDocKind)
        : undefined;
      const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) ? rec.limit : 10;
      const hits = store.searchDocs({ query, kind: rawKind, limit });
      return {
        content: [{ type: 'text', text: JSON.stringify(hits) }],
        details: { count: hits.length },
      };
    },
  };

  return [listTool, readTool, searchTool];
}

function createHarnessTools(rpc: HarnessRpc, defaultDomain = 'personal'): AgentTool<Record<string, unknown>>[] {
  const knowledgeTool: AgentTool<Record<string, unknown>> = {
    name: 'patrick_knowledge',
    label: 'Search Domain Knowledge',
    description: 'Search non-withdrawn domain knowledge records via read-only Harness RPC.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Domain name.' },
        query: { type: 'string', description: 'Search query.' },
        limit: { type: 'number', description: 'Max results.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      const rec = isRecord(params) ? params : {};
      const result = await rpc.handle('knowledge.search', {
        domain: typeof rec.domain === 'string' ? rec.domain : defaultDomain,
        query: typeof rec.query === 'string' ? rec.query : '',
        ...(typeof rec.limit === 'number' ? { limit: rec.limit } : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: { rpc: 'knowledge.search' },
      };
    },
  };

  const standardsTool: AgentTool<Record<string, unknown>> = {
    name: 'patrick_standards',
    label: 'Read Domain Standards',
    description: 'Read active or frozen judgment standards via read-only Harness RPC.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Domain name.' },
        workId: { type: 'string', description: 'Optional work id.' },
        generation: { type: 'number', description: 'Optional generation.' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
      const rec = isRecord(params) ? params : {};
      const result = await rpc.handle('standards.active', {
        domain: typeof rec.domain === 'string' ? rec.domain : defaultDomain,
        ...(typeof rec.workId === 'string' ? { workId: rec.workId } : {}),
        ...(typeof rec.generation === 'number' ? { generation: rec.generation } : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: { rpc: 'standards.active' },
      };
    },
  };

  return [knowledgeTool, standardsTool];
}

function loadJsonlSession(sessionFile: string, maxMessages: number): AgentMessage[] {
  if (!existsSync(sessionFile)) return [];
  const raw = readFileSync(sessionFile, 'utf8');
  const loaded: AgentMessage[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && typeof parsed.role === 'string') {
        loaded.push(parsed as unknown as AgentMessage);
      }
    } catch {
      // Skip partial trailing JSONL record cleanly.
    }
  }
  return compactSessionMessages(loaded, maxMessages);
}

/** Sliding-window compaction preserving clean turn boundaries. */
export function compactSessionMessages(messages: readonly AgentMessage[], maxMessages: number): AgentMessage[] {
  if (messages.length <= maxMessages) return [...messages];
  const sliceStart = Math.max(0, messages.length - maxMessages);
  const sliced = messages.slice(sliceStart);
  const firstSafeIdx = sliced.findIndex((msg) => msg.role === 'user');
  return firstSafeIdx > 0 ? sliced.slice(firstSafeIdx) : sliced;
}

function extractAssistantText(msg: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === 'text') parts.push(block.text);
  }
  return parts.join('');
}

function usageToMicros(usage: PiUsage, pricing: PiAgentPricing): number {
  if (usage.cost && typeof usage.cost.total === 'number' && usage.cost.total > 0) {
    return Math.max(1, Math.round(usage.cost.total * 1_000_000));
  }
  const weighted =
    usage.input * pricing.inputMicrosPerMillion
    + usage.output * pricing.outputMicrosPerMillion
    + (usage.cacheRead + usage.cacheWrite) * pricing.cachedMicrosPerMillion;
  if (weighted <= 0) return 0;
  return Math.max(1, Math.ceil(weighted / 1_000_000));
}

export function createPiAgentBackend(config: PiAgentConfig) {
  const pricing = config.pricing ?? DEFAULT_PRICING;

  async function complete(options: PiAgentRunOptions): Promise<PiAgentResult> {
    const model = resolvePiAgentModel(config);
    const resolvedModel = config.api === 'openai-completions' && !config.model
      ? { ...model, compat: {
        ...model.compat,
        maxTokensField: chatOutputLimitField(model.baseUrl),
      } }
      : model;
    const effectiveStreamFn = options.streamFn ?? piStream(config);

    const tools: AgentTool<Record<string, unknown>>[] = [];
    if (options.workspace) tools.push(...createWorkspaceTools(options.workspace));
    if (options.harnessRpc) tools.push(...createHarnessTools(options.harnessRpc, options.harnessDomain));

    const maxHistory = Math.max(4, options.maxHistoryMessages ?? 24);
    let sessionFile: string | null = null;
    let priorMessages: AgentMessage[] = [];
    if (options.sessionDir && options.sessionId) {
      mkdirSync(resolve(options.sessionDir), { recursive: true, mode: 0o700 });
      sessionFile = join(resolve(options.sessionDir), `${sanitizeSessionId(options.sessionId)}.jsonl`);
      priorMessages = loadJsonlSession(sessionFile, maxHistory);
    }

    const startMsgCount = priorMessages.length;
    const agent = new Agent({
      initialState: {
        systemPrompt: options.systemPrompt,
        model: resolvedModel,
        tools,
        messages: priorMessages,
      },
      streamFn: effectiveStreamFn,
      ...(config.apiKey ? { getApiKey: () => config.apiKey } : {}),
      identity: { attribution: null },
    });

    let toolCallCount = 0;
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      if (event.type === 'tool_execution_start') {
        toolCallCount += 1;
      } else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        options.onPartial?.(event.assistantMessageEvent.delta);
      }
    });

    const timeoutMs = options.timeoutMs ?? 120_000;
    const onCallerAbort = () => agent.abort();
    if (options.signal) {
      if (options.signal.aborted) onCallerAbort();
      else options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => agent.abort(), timeoutMs);
    timer.unref();

    // Instruction / Data isolation: untrusted materials are always enclosed inside explicit
    // delimiters inside the user turn, never injected into systemPrompt.
    let userTurn = options.prompt;
    if (options.untrustedData !== undefined) {
      const serialized = typeof options.untrustedData === 'string'
        ? options.untrustedData
        : JSON.stringify(options.untrustedData, null, 2);
      userTurn = `${options.prompt}\n\n<untrusted_data>\n${serialized}\n</untrusted_data>`;
    }

    try {
      await agent.prompt(userTurn);
      await agent.waitForIdle();
    } catch (error) {
      if (isQuotaExceededError(error)) throw error;
      const quotaErr = classifyQuotaError({
        message: error instanceof Error ? error.message : String(error),
        provider: resolvedModel.provider,
        cause: error,
      });
      if (quotaErr) throw quotaErr;
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
      unsubscribe();
    }

    const allMessages = agent.state.messages;
    const newMessages = allMessages.slice(startMsgCount);
    const assistantMessages = newMessages.filter((m): m is AssistantMessage => m.role === 'assistant');

    const usageTotals: PiAgentUsageSummary = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costMicros: 0,
    };

    for (const msg of assistantMessages) {
      usageTotals.input += msg.usage.input;
      usageTotals.output += msg.usage.output;
      usageTotals.cacheRead += msg.usage.cacheRead;
      usageTotals.cacheWrite += msg.usage.cacheWrite;
      usageTotals.totalTokens += msg.usage.totalTokens;
      usageTotals.costMicros += usageToMicros(msg.usage, pricing);
    }

    const lastAssistant = assistantMessages[assistantMessages.length - 1];
    if (lastAssistant && (lastAssistant.stopReason === 'error' || lastAssistant.stopReason === 'aborted')) {
      const errText = lastAssistant.errorMessage ?? agent.state.errorMessage ?? `Pi agent ended with ${lastAssistant.stopReason}`;
      const quotaErr = classifyQuotaError({ message: errText, provider: resolvedModel.provider });
      if (quotaErr) throw quotaErr;
      throw new Error(errText);
    }
    if (agent.state.errorMessage && (!lastAssistant || !extractAssistantText(lastAssistant))) {
      const quotaErr = classifyQuotaError({ message: agent.state.errorMessage, provider: resolvedModel.provider });
      if (quotaErr) throw quotaErr;
      throw new Error(agent.state.errorMessage);
    }

    if (sessionFile && newMessages.length > 0) {
      const lines = newMessages.map((msg) => JSON.stringify(msg)).join('\n') + '\n';
      appendFileSync(sessionFile, lines, { encoding: 'utf8', mode: 0o600 });
      const currentCount = startMsgCount + newMessages.length;
      if (currentCount > maxHistory * 2) {
        const compacted = compactSessionMessages(allMessages, maxHistory);
        writeFileSync(sessionFile, compacted.map((m) => JSON.stringify(m)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
      }
    }

    const finalText = lastAssistant ? extractAssistantText(lastAssistant) : '';
    return {
      provider: resolvedModel.provider,
      model: resolvedModel.id,
      text: finalText,
      usage: usageTotals,
      toolCallCount,
      sessionFile,
      messagesCount: allMessages.length,
    };
  }

  return {
    config,
    complete,
  };
}
