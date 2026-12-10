import type { Usage } from '../../../domain/src/budget.js';
import type { RouteProof } from '../../harness/patrick-bridge.js';
import type { HarnessRpc } from '../harness-rpc.js';
import { canonicalJson, evidenceSha256 } from '../hash.js';
import { classifyQuotaError, parseRetryAfterMs, QuotaExceededError } from '../quota.js';
import type { TokenUsage } from '../types.js';
import {
  buildHttpLlmHeaders,
  httpLlmConfigFromEnv,
  isRecord,
  positiveToken,
  resolveHttpLlmEndpoint,
  resolveHttpLlmModelsUrl,
  type HttpLlmConfig,
  type HttpLlmProtocol,
} from './parse.js';

export {
  buildHttpLlmHeaders,
  httpLlmConfigFromEnv,
  resolveHttpLlmEndpoint,
  resolveHttpLlmModelsUrl,
  type HttpLlmConfig,
  type HttpLlmProtocol,
};

/**
 * Budget-safe route proof for direct HTTP LLM calls:
 * zero hidden SDK retries, no implicit resends, per-HTTP accounting, max 1 send per permit.
 */
export const HTTP_LLM_ROUTE_PROOF: RouteProof = Object.freeze({
  sdkMaxRetries: 0,
  implicitResend: false,
  perHttpAccounted: true,
  verifiedMaxSends: 1,
});

export type ReadonlyHarnessToolSpec = Readonly<{
  name: string;
  rpc: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
}>;

/** Curated read-only Harness RPC tools exposed to direct HTTP LLM tool loops. */
export const READONLY_HARNESS_TOOL_SPECS: readonly ReadonlyHarnessToolSpec[] = Object.freeze([
  {
    name: 'patrick-memory',
    rpc: 'evidence.query',
    description: 'Read admitted evidence references of a knowledge item within a data domain.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Admitted data domain.' },
        knowledgeId: { type: 'string', description: 'Knowledge item identifier.' },
        withdrawalEpoch: { type: 'integer', description: 'Withdrawal epoch watermark.' },
      },
      required: ['domain', 'knowledgeId', 'withdrawalEpoch'],
      additionalProperties: false,
    },
  },
  {
    name: 'patrick-judgment',
    rpc: 'judgment.read',
    description: 'Read the frozen judgment basis of a work generation.',
    parameters: {
      type: 'object',
      properties: {
        workId: { type: 'string', description: 'Work identifier.' },
        generation: { type: 'integer', description: 'Work generation number.' },
      },
      required: ['workId', 'generation'],
      additionalProperties: false,
    },
  },
  {
    name: 'patrick-standards',
    rpc: 'standards.active',
    description: 'Read frozen judgment-basis standards or active standards in an admitted domain.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Admitted data domain.' },
        workId: { type: 'string', description: 'Optional work id to inspect frozen standards.' },
        generation: { type: 'integer', description: 'Optional work generation matching workId.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'patrick-knowledge',
    rpc: 'knowledge.search',
    description: 'Search non-withdrawn knowledge records and linked vault notes in an admitted domain.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Admitted data domain.' },
        query: { type: 'string', description: 'Keyword search query.' },
        limit: { type: 'integer', description: 'Maximum items to return (1-50).' },
      },
      required: ['domain'],
      additionalProperties: false,
    },
  },
  {
    name: 'patrick-work-context',
    rpc: 'work.context',
    description: 'Read restricted source document text for a work item (explicitly tagged as untrusted data).',
    parameters: {
      type: 'object',
      properties: {
        workId: { type: 'string', description: 'Work identifier.' },
        domain: { type: 'string', description: 'Optional data domain assertion.' },
        maxBytes: { type: 'integer', description: 'Maximum UTF-8 bytes to read (capped at 131072).' },
      },
      required: ['workId'],
      additionalProperties: false,
    },
  },
]);

export type HttpLlmPricing = Readonly<{
  /** Cost in USD micros (1 USD = 1_000_000 micros) per 1,000,000 input tokens. */
  inputMicrosPerMillion: number;
  /** Cost in USD micros per 1,000,000 output tokens. */
  outputMicrosPerMillion: number;
  /** Cost in USD micros per 1,000,000 cached input tokens. */
  cachedMicrosPerMillion: number;
}>;

export const DEFAULT_HTTP_LLM_PRICING: HttpLlmPricing = Object.freeze({
  inputMicrosPerMillion: 3_000_000,
  outputMicrosPerMillion: 15_000_000,
  cachedMicrosPerMillion: 300_000,
});

export type HttpLlmMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type HttpLlmToolCallRecord = {
  turn: number;
  callId: string;
  toolName: string;
  rpcMethod: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  error?: string;
};

export type HttpLlmErrorCode =
  | 'HTTP_LLM_ABORTED'
  | 'HTTP_LLM_TIMEOUT'
  | 'HTTP_LLM_HTTP_ERROR'
  | 'HTTP_LLM_NETWORK_ERROR'
  | 'HTTP_LLM_INVALID_RESPONSE'
  | 'HTTP_LLM_MAX_TOOL_TURNS';

export class HttpLlmError extends Error {
  readonly code: HttpLlmErrorCode;
  readonly status: number | null;
  readonly retryable = false as const;
  readonly usage: TokenUsage | null;
  readonly turns: number;

  constructor(
    code: HttpLlmErrorCode,
    message: string,
    details: { status?: number | null; usage?: TokenUsage | null; turns?: number } = {},
  ) {
    super(message);
    this.name = 'HttpLlmError';
    this.code = code;
    this.status = details.status ?? null;
    this.usage = details.usage ?? null;
    this.turns = details.turns ?? 0;
  }
}

export type HttpLlmTurnOptions = {
  messages?: readonly HttpLlmMessage[];
  system?: string;
  prompt?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  stream?: boolean;
  onPartial?: (chunk: string) => void;
  harnessRpc?: HarnessRpc;
  allowedTools?: readonly string[];
  maxToolTurns?: number;
  callId?: string;
  pricing?: HttpLlmPricing;
  /** Optional exact charge in micros (e.g. fixed-quote consultation settlement). */
  fixedChargeMicros?: number;
  /** Checked before every outbound HTTP turn. */
  assertDispatchAllowed?: () => void;
  /** Invoked before every outbound HTTP turn for per-request accounting/gating. */
  beforeHttpTurn?: (turnIndex: number) => Promise<void> | void;
};

export type HttpLlmResult = {
  protocol: HttpLlmProtocol;
  model: string;
  text: string;
  finishReason: string | null;
  usage: TokenUsage | null;
  costMicros: number;
  usageReceipt: Usage | null;
  requestIds: string[];
  turns: number;
  toolCalls: HttpLlmToolCallRecord[];
  routeProof: RouteProof;
};

export type HttpLlmBackendOptions = {
  fetch?: typeof fetch;
  defaultMaxTokens?: number;
  defaultTimeoutMs?: number;
  pricing?: HttpLlmPricing;
};

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TOOL_TURNS = 6;
const HARD_MAX_TOOL_TURNS = 12;

export function estimateHttpLlmCostMicros(
  usage: TokenUsage | null,
  pricing: HttpLlmPricing = DEFAULT_HTTP_LLM_PRICING,
): number {
  if (!usage) return 0;
  const total = usage.input + usage.output + usage.cached;
  if (total <= 0) return 0;
  const weighted =
    usage.input * pricing.inputMicrosPerMillion
    + usage.output * pricing.outputMicrosPerMillion
    + usage.cached * pricing.cachedMicrosPerMillion;
  if (weighted <= 0) return 0;
  return Math.max(1, Math.ceil(weighted / 1_000_000));
}

export function buildHttpLlmUsageReceipt(input: {
  callId: string;
  protocol: HttpLlmProtocol;
  model: string;
  requestIds: readonly string[];
  usage: TokenUsage;
  amountMicros: number;
}): Usage {
  const normalizedIds = [...input.requestIds];
  const canonicalUsage = {
    input: input.usage.input,
    output: input.usage.output,
    cached: input.usage.cached,
  };
  const usageIdHash = evidenceSha256(canonicalJson({
    kind: 'http-llm-usage-v1',
    call_id: input.callId,
    protocol: input.protocol,
    model: input.model,
    request_ids: normalizedIds,
    usage: canonicalUsage,
    amount_micros: input.amountMicros,
  }));
  const proofHash = evidenceSha256(canonicalJson({
    protocol: input.protocol,
    model: input.model,
    request_ids: normalizedIds,
    usage: canonicalUsage,
    amount_micros: input.amountMicros,
  }));
  return {
    usage_id: `http_${usageIdHash.slice(0, 32)}`,
    amount_micros: input.amountMicros,
    proof: `http-llm:${proofHash}`,
  };
}

export async function probeHttpLlmEndpoint(
  config: HttpLlmConfig,
  options: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; status: number | null; reason: string | null }> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const url = resolveHttpLlmModelsUrl(config);
  const headers = buildHttpLlmHeaders(config);
  delete headers['content-type'];
  const { signal, cleanup, isTimedOut } = createRequestSignal(timeoutMs, options.signal);
  try {
    const response = await fetchImpl(url, { method: 'GET', headers, signal });
    // Drain/cancel body to release socket cleanly.
    await response.body?.cancel().catch(() => {});
    if (response.ok) return { ok: true, status: response.status, reason: null };
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: response.status, reason: `authentication rejected (HTTP ${response.status})` };
    }
    return { ok: false, status: response.status, reason: `endpoint returned HTTP ${response.status}` };
  } catch (error) {
    if (isTimedOut()) return { ok: false, status: null, reason: `probe timed out after ${timeoutMs}ms` };
    if (options.signal?.aborted) return { ok: false, status: null, reason: 'probe aborted' };
    const message = sanitizeErrorText(error instanceof Error ? error.message : String(error), config.apiKey);
    return { ok: false, status: null, reason: `endpoint unreachable: ${message}` };
  } finally {
    cleanup();
  }
}

export function createHttpLlmBackend(config: HttpLlmConfig, backendOptions: HttpLlmBackendOptions = {}) {
  const fetchImpl = backendOptions.fetch ?? globalThis.fetch;
  const defaultMaxTokens = backendOptions.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
  const defaultTimeoutMs = backendOptions.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultPricing = backendOptions.pricing ?? DEFAULT_HTTP_LLM_PRICING;

  return {
    config: Object.freeze({
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      model: config.model,
    }),
    routeProof: HTTP_LLM_ROUTE_PROOF,

    probe(options?: { timeoutMs?: number; signal?: AbortSignal }) {
      return probeHttpLlmEndpoint(config, { fetch: fetchImpl, ...options });
    },

    async complete(input: HttpLlmTurnOptions): Promise<HttpLlmResult> {
      const maxTokens = input.maxTokens ?? defaultMaxTokens;
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
        throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'maxTokens must be a positive integer');
      }
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
        throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'timeoutMs must be a positive integer');
      }
      const requestedMaxToolTurns = input.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS;
      const maxToolTurns = Math.max(0, Math.min(Math.trunc(requestedMaxToolTurns), HARD_MAX_TOOL_TURNS));
      const tools = resolveActiveTools(input.harnessRpc, input.allowedTools, maxToolTurns);
      const toolsByName = new Map(tools.map((spec) => [spec.name, spec]));
      const stream = input.stream ?? Boolean(input.onPartial);
      const pricing = input.pricing ?? defaultPricing;
      const callId = input.callId ?? 'http-llm-call';

      const baseMessages = normalizeMessages(input);
      if (baseMessages.length === 0) {
        throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'at least one user or system message is required');
      }

      const conversation = initConversationState(config.protocol, baseMessages);
      let totalUsage: TokenUsage | null = null;
      const requestIds: string[] = [];
      const toolCalls: HttpLlmToolCallRecord[] = [];
      let turns = 0;

      for (let turn = 0; turn <= maxToolTurns; turn += 1) {
        if (input.signal?.aborted) {
          throw new HttpLlmError('HTTP_LLM_ABORTED', 'request aborted before HTTP turn', { usage: totalUsage, turns });
        }
        input.assertDispatchAllowed?.();
        await input.beforeHttpTurn?.(turn);

        const outcome = await executeSingleHttpTurn({
          fetchImpl,
          config,
          conversation,
          tools,
          maxTokens,
          temperature: input.temperature,
          timeoutMs,
          signal: input.signal,
          stream,
          onPartial: input.onPartial,
          priorUsage: totalUsage,
          turns,
        });

        turns += 1;
        if (outcome.requestId) requestIds.push(outcome.requestId);
        totalUsage = mergeUsage(totalUsage, outcome.usage);

        if (outcome.toolCalls.length === 0 || !input.harnessRpc) {
          const costMicros = estimateHttpLlmCostMicros(totalUsage, pricing);
          const settleMicros = input.fixedChargeMicros ?? costMicros;
          const usageReceipt = totalUsage
            ? buildHttpLlmUsageReceipt({
              callId,
              protocol: config.protocol,
              model: config.model,
              requestIds,
              usage: totalUsage,
              amountMicros: settleMicros,
            })
            : null;
          return {
            protocol: config.protocol,
            model: config.model,
            text: outcome.text,
            finishReason: outcome.finishReason,
            usage: totalUsage,
            costMicros,
            usageReceipt,
            requestIds,
            turns,
            toolCalls,
            routeProof: HTTP_LLM_ROUTE_PROOF,
          };
        }

        if (turn >= maxToolTurns) {
          throw new HttpLlmError(
            'HTTP_LLM_MAX_TOOL_TURNS',
            `exceeded maximum read-only tool turns (${maxToolTurns})`,
            { usage: totalUsage, turns },
          );
        }

        const results: ExecutedToolResult[] = [];
        for (const call of outcome.toolCalls) {
          if (input.signal?.aborted) {
            throw new HttpLlmError('HTTP_LLM_ABORTED', 'request aborted during tool execution', { usage: totalUsage, turns });
          }
          const spec = toolsByName.get(call.name);
          if (!spec) {
            const error = `TOOL_NOT_ALLOWED: ${call.name}`;
            toolCalls.push({
              turn,
              callId: call.id,
              toolName: call.name,
              rpcMethod: 'denied',
              arguments: call.arguments,
              ok: false,
              error,
            });
            results.push({ call, ok: false, payload: { error } });
            continue;
          }
          try {
            const value = await input.harnessRpc.handle(spec.rpc, call.arguments);
            toolCalls.push({
              turn,
              callId: call.id,
              toolName: spec.name,
              rpcMethod: spec.rpc,
              arguments: call.arguments,
              ok: true,
            });
            results.push({ call, ok: true, payload: value });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            toolCalls.push({
              turn,
              callId: call.id,
              toolName: spec.name,
              rpcMethod: spec.rpc,
              arguments: call.arguments,
              ok: false,
              error: message,
            });
            results.push({ call, ok: false, payload: { error: message } });
          }
        }

        appendToolTurn(config.protocol, conversation, outcome, results);
      }

      throw new HttpLlmError('HTTP_LLM_MAX_TOOL_TURNS', `exceeded maximum read-only tool turns (${maxToolTurns})`, {
        usage: totalUsage,
        turns,
      });
    },
  };
}

type PendingToolCall = {
  id: string;
  name: string;
  argumentsRaw: string;
  arguments: Record<string, unknown>;
};

type ExecutedToolResult = {
  call: PendingToolCall;
  ok: boolean;
  payload: unknown;
};

type SingleTurnOutcome = {
  requestId: string | null;
  text: string;
  finishReason: string | null;
  usage: TokenUsage | null;
  toolCalls: PendingToolCall[];
};

type ConversationState =
  | { protocol: 'openai-chat'; messages: Array<Record<string, unknown>> }
  | { protocol: 'openai-responses'; instructions: string | null; input: Array<Record<string, unknown>> }
  | { protocol: 'anthropic'; system: string | null; messages: Array<Record<string, unknown>> };

function resolveActiveTools(
  rpc: HarnessRpc | undefined,
  allowedTools: readonly string[] | undefined,
  maxToolTurns: number,
): readonly ReadonlyHarnessToolSpec[] {
  if (!rpc || maxToolTurns <= 0) return [];
  if (!allowedTools) return READONLY_HARNESS_TOOL_SPECS;
  const allowed = new Set(allowedTools);
  return READONLY_HARNESS_TOOL_SPECS.filter((spec) => allowed.has(spec.name));
}

function normalizeMessages(input: HttpLlmTurnOptions): HttpLlmMessage[] {
  const result: HttpLlmMessage[] = [];
  if (input.system?.trim()) {
    result.push({ role: 'system', content: input.system });
  }
  if (input.messages) {
    for (const msg of input.messages) {
      result.push({ role: msg.role, content: msg.content });
    }
  }
  if (input.prompt !== undefined) {
    result.push({ role: 'user', content: input.prompt });
  }
  return result;
}

function initConversationState(protocol: HttpLlmProtocol, messages: readonly HttpLlmMessage[]): ConversationState {
  if (protocol === 'openai-chat') {
    return {
      protocol,
      messages: messages.map((msg) => ({ role: msg.role, content: msg.content })),
    };
  }
  const systemParts: string[] = [];
  const rest: HttpLlmMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') systemParts.push(msg.content);
    else rest.push(msg);
  }
  const system = systemParts.length > 0 ? systemParts.join('\n\n') : null;
  if (protocol === 'openai-responses') {
    return {
      protocol,
      instructions: system,
      input: rest.map((msg) => ({ role: msg.role, content: msg.content })),
    };
  }
  return {
    protocol: 'anthropic',
    system,
    messages: rest.map((msg) => ({ role: msg.role, content: msg.content })),
  };
}

function appendToolTurn(
  protocol: HttpLlmProtocol,
  conversation: ConversationState,
  outcome: SingleTurnOutcome,
  results: readonly ExecutedToolResult[],
): void {
  if (protocol === 'openai-chat' && conversation.protocol === 'openai-chat') {
    conversation.messages.push({
      role: 'assistant',
      content: outcome.text.length > 0 ? outcome.text : null,
      tool_calls: outcome.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.argumentsRaw },
      })),
    });
    for (const item of results) {
      conversation.messages.push({
        role: 'tool',
        tool_call_id: item.call.id,
        content: JSON.stringify(item.payload),
      });
    }
    return;
  }
  if (protocol === 'openai-responses' && conversation.protocol === 'openai-responses') {
    if (outcome.text.length > 0) {
      conversation.input.push({ role: 'assistant', content: outcome.text });
    }
    for (const item of results) {
      conversation.input.push({
        type: 'function_call',
        call_id: item.call.id,
        name: item.call.name,
        arguments: item.call.argumentsRaw,
      });
      conversation.input.push({
        type: 'function_call_output',
        call_id: item.call.id,
        output: JSON.stringify(item.payload),
      });
    }
    return;
  }
  if (protocol === 'anthropic' && conversation.protocol === 'anthropic') {
    const assistantBlocks: Array<Record<string, unknown>> = [];
    if (outcome.text.length > 0) {
      assistantBlocks.push({ type: 'text', text: outcome.text });
    }
    for (const call of outcome.toolCalls) {
      assistantBlocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.arguments,
      });
    }
    conversation.messages.push({ role: 'assistant', content: assistantBlocks });
    conversation.messages.push({
      role: 'user',
      content: results.map((item) => ({
        type: 'tool_result',
        tool_use_id: item.call.id,
        content: JSON.stringify(item.payload),
        ...(item.ok ? {} : { is_error: true }),
      })),
    });
  }
}

export function chatOutputLimitField(baseUrl: string): 'max_completion_tokens' | 'max_tokens' {
  return new URL(baseUrl).origin === 'https://api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
}

function buildRequestBody(input: {
  config: HttpLlmConfig;
  conversation: ConversationState;
  tools: readonly ReadonlyHarnessToolSpec[];
  maxTokens: number;
  temperature?: number;
  stream: boolean;
}): Record<string, unknown> {
  const { config, conversation, tools, maxTokens, temperature, stream } = input;
  if (conversation.protocol === 'openai-chat') {
    return {
      model: config.model,
      messages: conversation.messages,
      [chatOutputLimitField(config.baseUrl)]: maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(tools.length > 0
        ? {
          tools: tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }
        : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }
  if (conversation.protocol === 'openai-responses') {
    return {
      model: config.model,
      ...(conversation.instructions ? { instructions: conversation.instructions } : {}),
      input: conversation.input,
      max_output_tokens: maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(tools.length > 0
        ? {
          tools: tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        }
        : {}),
      ...(stream ? { stream: true } : {}),
    };
  }
  return {
    model: config.model,
    ...(conversation.system ? { system: conversation.system } : {}),
    messages: conversation.messages,
    max_tokens: maxTokens,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(tools.length > 0
      ? {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
      }
      : {}),
    ...(stream ? { stream: true } : {}),
  };
}

async function executeSingleHttpTurn(input: {
  fetchImpl: typeof fetch;
  config: HttpLlmConfig;
  conversation: ConversationState;
  tools: readonly ReadonlyHarnessToolSpec[];
  maxTokens: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  stream: boolean;
  onPartial?: (chunk: string) => void;
  priorUsage: TokenUsage | null;
  turns: number;
}): Promise<SingleTurnOutcome> {
  const endpoint = resolveHttpLlmEndpoint(input.config);
  const headers = buildHttpLlmHeaders(input.config);
  const body = buildRequestBody(input);
  const { signal, cleanup, isTimedOut } = createRequestSignal(input.timeoutMs, input.signal);

  try {
    let response: Response;
    try {
      response = await input.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      if (isTimedOut()) {
        throw new HttpLlmError('HTTP_LLM_TIMEOUT', `HTTP LLM request timed out after ${input.timeoutMs}ms`, {
          usage: input.priorUsage,
          turns: input.turns,
        });
      }
      if (input.signal?.aborted) {
        throw new HttpLlmError('HTTP_LLM_ABORTED', 'HTTP LLM request aborted', {
          usage: input.priorUsage,
          turns: input.turns,
        });
      }
      const message = sanitizeErrorText(error instanceof Error ? error.message : String(error), input.config.apiKey);
      throw new HttpLlmError('HTTP_LLM_NETWORK_ERROR', `HTTP LLM network error: ${message}`, {
        usage: input.priorUsage,
        turns: input.turns,
      });
    }

    const headerRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');

    if (!response.ok) {
      const errorText = await safeReadErrorText(response, input.config.apiKey);
      const quotaErr = classifyQuotaError({
        statusCode: response.status,
        message: errorText,
        provider: input.config.protocol,
        retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
      });
      if (quotaErr) throw quotaErr;
      throw new HttpLlmError(
        'HTTP_LLM_HTTP_ERROR',
        `HTTP LLM request failed with status ${response.status}${errorText ? `: ${errorText}` : ''}`,
        { status: response.status, usage: input.priorUsage, turns: input.turns },
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const isSse = contentType.includes('text/event-stream');

    if (isSse && response.body) {
      return await parseSseTurn(input.config.protocol, response.body, headerRequestId, input.onPartial, {
        apiKey: input.config.apiKey,
        timeoutMs: input.timeoutMs,
        isTimedOut,
        callerSignal: input.signal,
        priorUsage: input.priorUsage,
        turns: input.turns,
      });
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      if (isTimedOut()) {
        throw new HttpLlmError('HTTP_LLM_TIMEOUT', `HTTP LLM response timed out after ${input.timeoutMs}ms`, {
          usage: input.priorUsage,
          turns: input.turns,
        });
      }
      if (input.signal?.aborted) {
        throw new HttpLlmError('HTTP_LLM_ABORTED', 'HTTP LLM response aborted', {
          usage: input.priorUsage,
          turns: input.turns,
        });
      }
      throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'HTTP LLM returned invalid JSON', {
        status: response.status,
        usage: input.priorUsage,
        turns: input.turns,
      });
    }

    const parsed = parseJsonTurn(input.config.protocol, rawJson, headerRequestId, input.priorUsage, input.turns);
    if (parsed.text && input.onPartial) {
      input.onPartial(parsed.text);
    }
    return parsed;
  } finally {
    cleanup();
  }
}

function parseJsonTurn(
  protocol: HttpLlmProtocol,
  payload: unknown,
  headerRequestId: string | null,
  priorUsage: TokenUsage | null,
  turns: number,
): SingleTurnOutcome {
  if (!isRecord(payload)) {
    throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'HTTP LLM response must be a JSON object', {
      usage: priorUsage,
      turns,
    });
  }
  const requestId = typeof payload.id === 'string' && payload.id ? payload.id : headerRequestId;

  if (protocol === 'openai-chat') {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    if (!first) {
      throw new HttpLlmError('HTTP_LLM_INVALID_RESPONSE', 'OpenAI chat response missing choices[0]', {
        usage: priorUsage,
        turns,
      });
    }
    const message = isRecord(first.message) ? first.message : {};
    const text = extractOpenAiContentText(message.content);
    const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null;
    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls: PendingToolCall[] = [];
    for (let index = 0; index < rawToolCalls.length; index += 1) {
      const entry = rawToolCalls[index];
      if (!isRecord(entry) || !isRecord(entry.function)) continue;
      const name = typeof entry.function.name === 'string' ? entry.function.name : '';
      if (!name) continue;
      const id = typeof entry.id === 'string' && entry.id ? entry.id : `call_${index}`;
      const argumentsRaw = typeof entry.function.arguments === 'string' ? entry.function.arguments : '{}';
      toolCalls.push({ id, name, argumentsRaw, arguments: parseToolArgsObject(argumentsRaw) });
    }
    return {
      requestId,
      text,
      finishReason,
      usage: parseOpenAiChatUsage(payload.usage),
      toolCalls,
    };
  }

  if (protocol === 'openai-responses') {
    const output = Array.isArray(payload.output) ? payload.output : [];
    const textParts: string[] = [];
    const toolCalls: PendingToolCall[] = [];
    for (let index = 0; index < output.length; index += 1) {
      const item = output[index];
      if (!isRecord(item)) continue;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isRecord(block) && (block.type === 'output_text' || block.type === 'text') && typeof block.text === 'string') {
            textParts.push(block.text);
          }
        }
      } else if (item.type === 'function_call') {
        const name = typeof item.name === 'string' ? item.name : '';
        if (!name) continue;
        const id = typeof item.call_id === 'string' && item.call_id
          ? item.call_id
          : (typeof item.id === 'string' && item.id ? item.id : `call_${index}`);
        const argumentsRaw = typeof item.arguments === 'string' ? item.arguments : '{}';
        toolCalls.push({ id, name, argumentsRaw, arguments: parseToolArgsObject(argumentsRaw) });
      }
    }
    const fallbackText = typeof payload.output_text === 'string' ? payload.output_text : '';
    const text = textParts.length > 0 ? textParts.join('') : fallbackText;
    const finishReason = typeof payload.status === 'string' ? payload.status : null;
    return {
      requestId,
      text,
      finishReason,
      usage: parseOpenAiResponsesUsage(payload.usage),
      toolCalls,
    };
  }

  // Anthropic Messages API
  const content = Array.isArray(payload.content) ? payload.content : [];
  const textParts: string[] = [];
  const toolCalls: PendingToolCall[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : '';
      if (!name) continue;
      const id = typeof block.id === 'string' && block.id ? block.id : `toolu_${index}`;
      const argsObj = isRecord(block.input) ? block.input : {};
      toolCalls.push({ id, name, argumentsRaw: JSON.stringify(argsObj), arguments: argsObj });
    }
  }
  const finishReason = typeof payload.stop_reason === 'string' ? payload.stop_reason : null;
  return {
    requestId,
    text: textParts.join(''),
    finishReason,
    usage: parseAnthropicUsage(payload.usage),
    toolCalls,
  };
}

async function parseSseTurn(
  protocol: HttpLlmProtocol,
  body: ReadableStream<Uint8Array>,
  headerRequestId: string | null,
  onPartial: ((chunk: string) => void) | undefined,
  ctx: {
    apiKey: string;
    timeoutMs: number;
    isTimedOut: () => boolean;
    callerSignal?: AbortSignal;
    priorUsage: TokenUsage | null;
    turns: number;
  },
): Promise<SingleTurnOutcome> {
  let requestId = headerRequestId;
  let text = '';
  let finishReason: string | null = null;
  let usage: TokenUsage | null = null;

  // OpenAI Chat tool call accumulators indexed by delta.tool_calls[i].index
  const chatTools = new Map<number, { id: string; name: string; argumentsRaw: string }>();
  // OpenAI Responses function_call accumulators indexed by item id or output_index
  const responseTools = new Map<string, { id: string; name: string; argumentsRaw: string }>();
  // Anthropic content blocks indexed by block index
  const anthropicBlocks = new Map<number, { type: string; id: string; name: string; inputJson: string }>();
  let anthropicInput = 0;
  let anthropicOutput = 0;
  let anthropicCached = 0;

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = '';
  let currentData: string[] = [];

  const processEvent = (eventName: string, dataText: string) => {
    const trimmed = dataText.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (protocol === 'openai-chat') {
      if (typeof parsed.id === 'string' && parsed.id) requestId = parsed.id;
      const chunkUsage = parseOpenAiChatUsage(parsed.usage);
      if (chunkUsage) usage = chunkUsage;
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice = isRecord(choices[0]) ? choices[0] : null;
      if (!choice) return;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = isRecord(choice.delta) ? choice.delta : null;
      if (!delta) return;
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        text += delta.content;
        onPartial?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const raw of delta.tool_calls) {
          if (!isRecord(raw)) continue;
          const index = typeof raw.index === 'number' && Number.isInteger(raw.index) ? raw.index : chatTools.size;
          const existing = chatTools.get(index) ?? { id: `call_${index}`, name: '', argumentsRaw: '' };
          if (typeof raw.id === 'string' && raw.id) existing.id = raw.id;
          if (isRecord(raw.function)) {
            if (typeof raw.function.name === 'string' && raw.function.name) existing.name += raw.function.name;
            if (typeof raw.function.arguments === 'string') existing.argumentsRaw += raw.function.arguments;
          }
          chatTools.set(index, existing);
        }
      }
      return;
    }

    if (protocol === 'openai-responses') {
      const type = typeof parsed.type === 'string' ? parsed.type : eventName;
      if (type === 'response.created' && isRecord(parsed.response) && typeof parsed.response.id === 'string') {
        requestId = parsed.response.id;
      } else if (type === 'response.output_text.delta' && typeof parsed.delta === 'string' && parsed.delta.length > 0) {
        text += parsed.delta;
        onPartial?.(parsed.delta);
      } else if (type === 'response.output_item.added' && isRecord(parsed.item) && parsed.item.type === 'function_call') {
        const key = String(parsed.item.id ?? parsed.output_index ?? responseTools.size);
        const id = typeof parsed.item.call_id === 'string' && parsed.item.call_id
          ? parsed.item.call_id
          : (typeof parsed.item.id === 'string' && parsed.item.id ? parsed.item.id : `call_${responseTools.size}`);
        const name = typeof parsed.item.name === 'string' ? parsed.item.name : '';
        const argumentsRaw = typeof parsed.item.arguments === 'string' ? parsed.item.arguments : '';
        responseTools.set(key, { id, name, argumentsRaw });
      } else if (type === 'response.function_call_arguments.delta') {
        const key = String(parsed.item_id ?? parsed.output_index ?? '0');
        const existing = responseTools.get(key) ?? { id: key, name: '', argumentsRaw: '' };
        if (typeof parsed.delta === 'string') existing.argumentsRaw += parsed.delta;
        responseTools.set(key, existing);
      } else if (type === 'response.output_item.done' && isRecord(parsed.item) && parsed.item.type === 'function_call') {
        const key = String(parsed.item.id ?? parsed.output_index ?? responseTools.size);
        const id = typeof parsed.item.call_id === 'string' && parsed.item.call_id
          ? parsed.item.call_id
          : (typeof parsed.item.id === 'string' && parsed.item.id ? parsed.item.id : `call_${responseTools.size}`);
        const name = typeof parsed.item.name === 'string' ? parsed.item.name : '';
        const argumentsRaw = typeof parsed.item.arguments === 'string' ? parsed.item.arguments : '{}';
        responseTools.set(key, { id, name, argumentsRaw });
      } else if ((type === 'response.completed' || type === 'response.incomplete') && isRecord(parsed.response)) {
        const resp = parsed.response;
        if (typeof resp.id === 'string' && resp.id) requestId = resp.id;
        if (typeof resp.status === 'string') finishReason = resp.status;
        const parsedUsage = parseOpenAiResponsesUsage(resp.usage);
        if (parsedUsage) usage = parsedUsage;
        if (Array.isArray(resp.output)) {
          if (!text) {
            for (const item of resp.output) {
              if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue;
              for (const block of item.content) {
                if (isRecord(block) && (block.type === 'output_text' || block.type === 'text') && typeof block.text === 'string') {
                  text += block.text;
                  onPartial?.(block.text);
                }
              }
            }
          }
          if (responseTools.size === 0) {
            for (let i = 0; i < resp.output.length; i += 1) {
              const item = resp.output[i];
              if (!isRecord(item) || item.type !== 'function_call') continue;
              const name = typeof item.name === 'string' ? item.name : '';
              if (!name) continue;
              const id = typeof item.call_id === 'string' && item.call_id
                ? item.call_id
                : (typeof item.id === 'string' && item.id ? item.id : `call_${i}`);
              const argumentsRaw = typeof item.arguments === 'string' ? item.arguments : '{}';
              responseTools.set(id, { id, name, argumentsRaw });
            }
          }
        }
      } else if (type === 'error' || type === 'response.failed') {
        const msg = isRecord(parsed.error) && typeof parsed.error.message === 'string'
          ? parsed.error.message
          : 'OpenAI responses stream failed';
        const sanitized = sanitizeErrorText(msg, ctx.apiKey);
        const quotaErr = classifyQuotaError({ message: sanitized, provider: protocol });
        if (quotaErr) throw quotaErr;
        throw new HttpLlmError('HTTP_LLM_HTTP_ERROR', sanitized, {
          usage: ctx.priorUsage,
          turns: ctx.turns,
        });
      }
      return;
    }

    // Anthropic Messages SSE
    const type = typeof parsed.type === 'string' ? parsed.type : eventName;
    if (type === 'message_start' && isRecord(parsed.message)) {
      if (typeof parsed.message.id === 'string' && parsed.message.id) requestId = parsed.message.id;
      if (isRecord(parsed.message.usage)) {
        anthropicInput = positiveToken(parsed.message.usage.input_tokens);
        anthropicCached = positiveToken(parsed.message.usage.cache_read_input_tokens);
        anthropicOutput = Math.max(anthropicOutput, positiveToken(parsed.message.usage.output_tokens));
      }
    } else if (type === 'content_block_start' && isRecord(parsed.content_block)) {
      const index = typeof parsed.index === 'number' && Number.isInteger(parsed.index) ? parsed.index : anthropicBlocks.size;
      const block = parsed.content_block;
      if (block.type === 'tool_use') {
        const id = typeof block.id === 'string' && block.id ? block.id : `toolu_${index}`;
        const name = typeof block.name === 'string' ? block.name : '';
        const initialJson = isRecord(block.input) && Object.keys(block.input).length > 0
          ? JSON.stringify(block.input)
          : '';
        anthropicBlocks.set(index, { type: 'tool_use', id, name, inputJson: initialJson });
      } else if (block.type === 'text') {
        anthropicBlocks.set(index, { type: 'text', id: '', name: '', inputJson: '' });
        if (typeof block.text === 'string' && block.text.length > 0) {
          text += block.text;
          onPartial?.(block.text);
        }
      }
    } else if (type === 'content_block_delta' && isRecord(parsed.delta)) {
      const delta = parsed.delta;
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
        text += delta.text;
        onPartial?.(delta.text);
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const index = typeof parsed.index === 'number' && Number.isInteger(parsed.index) ? parsed.index : 0;
        const block = anthropicBlocks.get(index);
        if (block && block.type === 'tool_use') {
          block.inputJson += delta.partial_json;
        }
      }
    } else if (type === 'message_delta') {
      if (isRecord(parsed.delta) && typeof parsed.delta.stop_reason === 'string') {
        finishReason = parsed.delta.stop_reason;
      }
      if (isRecord(parsed.usage)) {
        const out = positiveToken(parsed.usage.output_tokens);
        if (out > 0) anthropicOutput = out;
        const inp = positiveToken(parsed.usage.input_tokens);
        if (inp > 0) anthropicInput = inp;
        const cached = positiveToken(parsed.usage.cache_read_input_tokens);
        if (cached > 0) anthropicCached = cached;
      }
    } else if (type === 'error') {
      const msg = isRecord(parsed.error) && typeof parsed.error.message === 'string'
        ? parsed.error.message
        : 'Anthropic stream error';
      const sanitized = sanitizeErrorText(msg, ctx.apiKey);
      const quotaErr = classifyQuotaError({ message: sanitized, provider: protocol });
      if (quotaErr) throw quotaErr;
      throw new HttpLlmError('HTTP_LLM_HTTP_ERROR', sanitized, {
        usage: ctx.priorUsage,
        turns: ctx.turns,
      });
    }
  };

  const flushEvent = () => {
    if (currentData.length === 0) {
      currentEvent = '';
      return;
    }
    const joined = currentData.join('\n');
    const eventName = currentEvent;
    currentEvent = '';
    currentData = [];
    processEvent(eventName, joined);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
        if (line === '') {
          flushEvent();
        } else if (line.startsWith(':')) {
          continue;
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          currentData.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) currentData.push(line.slice(5).trimStart());
      }
    }
    flushEvent();
  } catch (error) {
    if (error instanceof QuotaExceededError) throw error;
    if (error instanceof HttpLlmError) throw error;
    if (ctx.isTimedOut()) {
      throw new HttpLlmError('HTTP_LLM_TIMEOUT', `HTTP LLM stream timed out after ${ctx.timeoutMs}ms`, {
        usage: ctx.priorUsage,
        turns: ctx.turns,
      });
    }
    if (ctx.callerSignal?.aborted) {
      throw new HttpLlmError('HTTP_LLM_ABORTED', 'HTTP LLM stream aborted', {
        usage: ctx.priorUsage,
        turns: ctx.turns,
      });
    }
    const message = sanitizeErrorText(error instanceof Error ? error.message : String(error), ctx.apiKey);
    throw new HttpLlmError('HTTP_LLM_NETWORK_ERROR', `HTTP LLM stream failed: ${message}`, {
      usage: ctx.priorUsage,
      turns: ctx.turns,
    });
  } finally {
    await reader.cancel().catch(() => {});
  }

  let toolCalls: PendingToolCall[];
  if (protocol === 'openai-chat') {
    toolCalls = [...chatTools.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, entry]) => entry.name.length > 0)
      .map(([, entry]) => ({
        id: entry.id,
        name: entry.name,
        argumentsRaw: entry.argumentsRaw || '{}',
        arguments: parseToolArgsObject(entry.argumentsRaw || '{}'),
      }));
  } else if (protocol === 'openai-responses') {
    toolCalls = [...responseTools.values()]
      .filter((entry) => entry.name.length > 0)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        argumentsRaw: entry.argumentsRaw || '{}',
        arguments: parseToolArgsObject(entry.argumentsRaw || '{}'),
      }));
  } else {
    if (anthropicInput + anthropicOutput + anthropicCached > 0) {
      usage = { input: anthropicInput, output: anthropicOutput, cached: anthropicCached };
    }
    toolCalls = [...anthropicBlocks.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, block]) => block.type === 'tool_use' && block.name.length > 0)
      .map(([, block]) => {
        const raw = block.inputJson.trim() || '{}';
        return {
          id: block.id,
          name: block.name,
          argumentsRaw: raw,
          arguments: parseToolArgsObject(raw),
        };
      });
  }

  return { requestId, text, finishReason, usage, toolCalls };
}

function extractOpenAiContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('');
}

function parseToolArgsObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseOpenAiChatUsage(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const input = positiveToken(value.prompt_tokens ?? value.input_tokens);
  const output = positiveToken(value.completion_tokens ?? value.output_tokens);
  const details = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : null;
  const cached = positiveToken(details?.cached_tokens ?? value.cached_tokens);
  if (input + output + cached <= 0) return null;
  return { input, output, cached };
}

function parseOpenAiResponsesUsage(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const input = positiveToken(value.input_tokens ?? value.prompt_tokens);
  const output = positiveToken(value.output_tokens ?? value.completion_tokens);
  const details = isRecord(value.input_tokens_details) ? value.input_tokens_details : null;
  const cached = positiveToken(details?.cached_tokens ?? value.cached_input_tokens ?? value.cached_tokens);
  if (input + output + cached <= 0) return null;
  return { input, output, cached };
}

function parseAnthropicUsage(value: unknown): TokenUsage | null {
  if (!isRecord(value)) return null;
  const input = positiveToken(value.input_tokens);
  const output = positiveToken(value.output_tokens);
  const cached = positiveToken(value.cache_read_input_tokens);
  if (input + output + cached <= 0) return null;
  return { input, output, cached };
}

function mergeUsage(current: TokenUsage | null, next: TokenUsage | null): TokenUsage | null {
  if (!next) return current;
  if (!current) return { ...next };
  return {
    input: current.input + next.input,
    output: current.output + next.output,
    cached: current.cached + next.cached,
  };
}

function createRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
  isTimedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(callerSignal?.reason ?? new Error('aborted'));
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`timeout ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    },
  };
}

async function safeReadErrorText(response: Response, apiKey: string): Promise<string> {
  try {
    const raw = (await response.text()).slice(0, 1024);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
        return sanitizeErrorText(parsed.error.message, apiKey);
      }
      if (isRecord(parsed) && typeof parsed.message === 'string') {
        return sanitizeErrorText(parsed.message, apiKey);
      }
    } catch {
      // Plain text error body.
    }
    return sanitizeErrorText(raw.trim(), apiKey);
  } catch {
    return '';
  }
}

function sanitizeErrorText(text: string, secret: string): string {
  if (!secret) return text.slice(0, 512);
  return text.split(secret).join('[REDACTED]').slice(0, 512);
}
