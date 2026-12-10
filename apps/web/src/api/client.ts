import { canonicalPayload, commandAcceptedSchema, errorBodySchema, scopeSchema } from '@patrick/contracts/envelope';
import type { Json, Snapshot } from '@patrick/contracts/envelope';
import { routes } from '@patrick/contracts/resources';
import type { BrowserCreationScope, RouteDefinition } from '@patrick/contracts/resources';
import { EventTracker, readFrames, sameScope } from './events.js';
import type { Scope, StreamEvent } from './events.js';
import { waitForDelay } from './timing.js';

export class ClientError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly retryable = false,
    readonly correlationId?: string,
    readonly currentRevision?: number,
    readonly reason?: string,
  ) { super(code); }
}

export function isRecentAuthError(error: ClientError): boolean {
  return (error.status === 428 && error.code === 'RECENT_AUTHENTICATION_REQUIRED')
    || (error.status === 403 && error.code === 'FORBIDDEN'
      && (error.reason === 'recent_authentication' || error.reason === 'control_receipt'));
}

const NON_REVOKING_FORBIDDEN_REASONS = new Set([
  'recent_authentication',
  'control_receipt',
  'challenge',
  'local_confirm_unavailable',
  'local_entry_unavailable',
]);

export type WorkspaceDocKindDto = 'knowledge' | 'standard' | 'candidate' | 'case' | 'other';

export interface WorkspaceSettingsDto {
  directory: string;
  configured_directory: string | null;
  editable: boolean;
  available: boolean;
}

export interface WorkspaceDocMetaDto {
  path: string;
  kind: WorkspaceDocKindDto;
  title: string;
  summary: string;
  tags: string[];
  frontmatter: Record<string, string | number | boolean | string[]>;
  sha256: string;
  mtime_ms: number;
  size_bytes: number;
  updated_at: string;
}

export type WorkspaceDocDto = WorkspaceDocMetaDto & {
  content: string;
  body: string;
};

export interface WorkspaceDocListDto {
  workspace_dir: string;
  workspace_identity: string;
  docs: WorkspaceDocMetaDto[];
}

export interface WorkspaceSearchHitDto {
  path: string;
  kind: WorkspaceDocKindDto;
  title: string;
  summary: string;
  tags: string[];
  snippet: string;
  score: number;
}

export interface ThreeWayDiffHunkDto {
  kind: 'unchanged' | 'incoming_only' | 'local_only' | 'conflict';
  base: string[];
  current: string[];
  incoming: string[];
}

export interface ThreeWayDiffResultDto {
  path: string | null;
  has_conflicts: boolean;
  merged: string | null;
  hunks: ThreeWayDiffHunkDto[];
  stats: {
    unchanged: number;
    incoming_only: number;
    local_only: number;
    conflicts: number;
  };
}

export interface SpendLogRowDto {
  spend_id: number;
  work_id: string | null;
  consultation_id: string | null;
  run_id: number | null;
  backend: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number;
  status: 'ok' | 'quota_exceeded' | 'error';
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

export interface SpendSummaryDto {
  totals: {
    calls: number;
    ok_calls: number;
    quota_exceeded_calls: number;
    error_calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number;
    cost_micros: number;
  };
  recent: SpendLogRowDto[];
}

export interface WorkCausalityEntryDto {
  trace_id: number;
  work_id: string;
  generation: number;
  run_id: number | null;
  parent_trace_id: number | null;
  kind: string;
  actor: string;
  summary: string;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface WorkHubEventDto {
  event_id: string;
  root: string;
  cause: string;
  generation: number;
  hops: number;
  kind: string;
  request_id: string | null;
  stage_key: string | null;
  hub_event: number;
  created_at: string;
}

export interface WorkWhyDto {
  work_id: string;
  entries: WorkCausalityEntryDto[];
  hub_events: WorkHubEventDto[];
  spend: SpendSummaryDto;
}

export type SetupAiBackendKindDto = 'pi' | 'http-llm' | 'pi-rpc' | 'acp' | 'codex' | 'grok' | 'dsh';

export interface AiProviderPresetDto {
  id: 'openai' | 'anthropic' | 'deepseek' | 'gemini' | 'custom';
  label: string;
  backend: 'pi' | 'http-llm';
  provider: string;
  protocol: 'openai-chat' | 'anthropic-messages';
  base_url: string;
  default_model: string;
  requires_api_key: boolean;
}

export interface SetupDetectedCliDto {
  id: 'codex' | 'grok' | 'dsh' | 'pi';
  installed: boolean;
  version: string | null;
  command: string;
}

export interface SetupStatusDto {
  needs_setup: boolean;
  dismissed: boolean;
  active_source: 'web' | 'env' | 'explicit' | 'none';
  onboarding: {
    completed_at: string | null;
    dismissed_at: string | null;
  };
  ai: {
    backend: SetupAiBackendKindDto | null;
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
  detected: {
    has_any_env_ai: boolean;
    preferred_backend_env: string | null;
    has_model_token: boolean;
    has_openai_key: boolean;
    has_anthropic_key: boolean;
    has_deepseek_key: boolean;
    has_gemini_key: boolean;
    model_base_url: string | null;
    model_id: string | null;
    clis: SetupDetectedCliDto[];
  };
  presets: readonly AiProviderPresetDto[];
  optional_integrations: {
    workspace_dir: string | null;
    workspace_doc_count: number;
    github_delivery_configured: boolean;
    feishu_configured: boolean;
  };
}

export interface SetupSaveAiInputDto {
  backend: SetupAiBackendKindDto;
  preset_id?: string | null;
  provider?: string;
  model_id?: string;
  base_url?: string | null;
  protocol?: string | null;
  command?: string | null;
  args?: string[];
  api_key?: string | null;
  clear_api_key?: boolean;
}

export interface SetupTestAiResultDto {
  ok: boolean;
  status: 'ok' | 'invalid_key' | 'quota_exceeded' | 'unreachable' | 'invalid_config';
  provider: string;
  model: string;
  latency_ms: number;
  detail: string;
  credential_source?: 'input' | 'saved' | 'env' | 'none';
}

type QueryValues = Record<string, string | number | boolean | undefined>;
type RequestOptions = { signal?: AbortSignal };
type WorkspaceDocRequestOptions = RequestOptions & { workspaceDir?: string; workspaceIdentity?: string };
type Intent = { client_request_id: string; expected_revision: number | null; payload: Json };
type Receipt = ReturnType<typeof commandAcceptedSchema.parse>;
type SubscribeOptions = RequestOptions & {
  onUpdate: (event: StreamEvent) => void;
  onReset?: () => void;
  onConnection?: (connected: boolean) => void;
  checkSession?: () => Promise<boolean>;
  reconnectDelayMs?: number;
};

type ScopeLoss = { kind: 'revoked'; error: ClientError } | { kind: 'reset'; cursor: string };

const operations = new Map(routes.map((route) => [route.operationId, route]));
const authRequired = (route: RouteDefinition) => route.permission !== 'public' && route.operationId !== 'getSession';

function operation(name: string, kind: RouteDefinition['kind']): RouteDefinition {
  const route = operations.get(name);
  if (route?.kind !== kind) throw new ClientError('INVALID_REQUEST');
  return route;
}

function path(route: RouteDefinition, input: QueryValues): string {
  const params = { ...input };
  const target = route.path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
    const value = params[name];
    if (typeof value !== 'string' || !value || value === '.' || value === '..') throw new ClientError('INVALID_REQUEST');
    delete params[name];
    return encodeURIComponent(value);
  });
  if (route.method !== 'GET' && Object.keys(params).length) throw new ClientError('INVALID_REQUEST');
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params).sort(([a], [b]) => a.localeCompare(b))) {
    if (value !== undefined) query.set(name, String(value));
  }
  return '/api/v1' + target + (query.size ? '?' + query.toString() : '');
}

export function scopedQueryKey(scope: Scope, name: string, parameters: QueryValues = {}) {
  return ['patrick', scope.account_id, scope.data_domain, scope.permission_epoch, name, parameters] as const;
}

export function verifiedIdentity(session: Snapshot<unknown>): BrowserCreationScope | undefined {
  if (!session.data || typeof session.data !== 'object') return;
  const data = session.data as { account_id?: unknown; caller_id?: unknown; auth_epoch?: unknown; domains?: unknown };
  if (data.account_id !== session.scope.account_id || data.auth_epoch !== session.scope.permission_epoch ||
      !Array.isArray(data.domains) || !data.domains.includes(session.scope.data_domain) ||
      typeof data.caller_id !== 'string' || !data.caller_id) return;
  return { ...session.scope, caller_id: data.caller_id };
}

export class ApiClient {
  private scope?: Scope;
  private resetScope?: Scope;
  private fence = new AbortController();

  constructor(
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly onScopeLoss: (scope: Scope, cause: ScopeLoss) => void = () => {},
  ) {}

  authorize(scope: Scope): void {
    const validated = scopeSchema.parse(scope);
    if (this.scope && sameScope(this.scope, validated)) return;
    if (this.scope || (this.resetScope && !sameScope(this.resetScope, validated))) this.revoke();
    this.resetScope = undefined;
    this.scope = validated;
  }

  revoke(cause: ScopeLoss = { kind: 'revoked', error: new ClientError('FORBIDDEN', 403) }): void {
    const old = cause.kind === 'reset' ? this.scope : this.scope ?? this.resetScope;
    this.scope = undefined;
    this.resetScope = cause.kind === 'reset' ? old : undefined;
    this.fence.abort(new ClientError('FORBIDDEN', 403));
    this.fence = new AbortController();
    if (old) this.onScopeLoss(old, cause);
  }

  private accessSignal(options?: RequestOptions): AbortSignal {
    return options?.signal ? AbortSignal.any([options.signal, this.fence.signal]) : this.fence.signal;
  }

  private async send(target: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(target, { credentials: 'same-origin', ...init, cache: 'no-store', redirect: 'error' });
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason ?? error;
      throw new ClientError('UNAVAILABLE', undefined, true);
    }
    init.signal?.throwIfAborted();
    if (!response.ok) {
      const isSessionCheck = target === '/api/v1/session' && init.method === 'GET';
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (response.status === 401) {
        const error = new ClientError('UNAUTHENTICATED', 401);
        // Response headers are sufficient. A slow or hostile error body cannot hold the scope open.
        if (this.scope || (this.resetScope && isSessionCheck)) this.revoke({ kind: 'revoked', error });
        discardBody(response);
        throw error;
      }
      if (response.status === 403) {
        // Reads and non-JSON 403 responses still fence the scope immediately on headers.
        if (isSessionCheck || init.method === 'GET' || mediaType !== 'application/json') {
          const error = new ClientError('FORBIDDEN', 403);
          if (this.scope || (this.resetScope && isSessionCheck)) this.revoke({ kind: 'revoked', error });
          discardBody(response);
          throw error;
        }
        const err = errorBodySchema.safeParse(await response.json().catch(() => undefined));
        init.signal?.throwIfAborted();
        const reason = err.success && typeof err.data.params.reason === 'string' ? err.data.params.reason : undefined;
        const error = new ClientError(
          err.success ? err.data.code : 'FORBIDDEN',
          403,
          err.success && err.data.retryable,
          err.success ? err.data.correlation_id : undefined,
          err.success ? err.data.current_revision : undefined,
          reason,
        );
        // Do not kick the whole workbench session when a control write needs fresh owner confirmation.
        if (!reason || !NON_REVOKING_FORBIDDEN_REASONS.has(reason)) {
          if (this.scope) this.revoke({ kind: 'revoked', error });
        }
        throw error;
      }
      const err = errorBodySchema.safeParse(await response.json().catch(() => undefined));
      init.signal?.throwIfAborted();
      const reason = err.success && typeof err.data.params.reason === 'string' ? err.data.params.reason : undefined;
      const fallback = response.status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE';
      throw new ClientError(
        err.success ? err.data.code : fallback,
        response.status,
        err.success && err.data.retryable,
        err.success ? err.data.correlation_id : undefined,
        err.success ? err.data.current_revision : undefined,
        reason,
      );
    }
    return response;
  }

  private async call(route: RouteDefinition, target: string, options?: RequestOptions, body?: unknown,
    request?: { headers?: Record<string, string>; credentials?: RequestCredentials }): Promise<unknown> {
    if (authRequired(route) && !this.scope) throw new ClientError('UNAUTHENTICATED', 401);
    const signal = this.accessSignal(options);
    signal.throwIfAborted();
    const response = await this.send(target, {
      ...request, method: route.method, signal,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...request?.headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    const result = route.response.safeParse(payload);
    if (!result.success) throw new ClientError('INVALID_RESPONSE', response.status);
    return result.data;
  }

  async signInWithPasskey(ticket?: string, options?: RequestOptions): Promise<void> {
    const passkey = globalThis.PublicKeyCredential;
    if (!globalThis.isSecureContext || !passkey || !navigator.credentials ||
        typeof passkey.prototype.toJSON !== 'function' ||
        (ticket === undefined
          ? typeof passkey.parseRequestOptionsFromJSON !== 'function'
          : typeof passkey.parseCreationOptionsFromJSON !== 'function')) {
      throw new ClientError('PASSKEY_UNAVAILABLE');
    }
    const signal = this.accessSignal(options);
    const route = operation('createAuthChallenge', 'write');
    const { challenge, challenge_id } = await this.call(route, path(route, {}), { signal },
      { rp_id: globalThis.location.hostname }, ticket === undefined ? { credentials: 'omit' } : { headers: { 'x-patrick-bootstrap': ticket } }) as {
      challenge: unknown; challenge_id: string;
    };
    const credential = ticket === undefined
      ? await navigator.credentials.get({
        publicKey: passkey.parseRequestOptionsFromJSON(challenge as PublicKeyCredentialRequestOptionsJSON), signal,
      })
      : await navigator.credentials.create({
        publicKey: passkey.parseCreationOptionsFromJSON(challenge as PublicKeyCredentialCreationOptionsJSON), signal,
      });
    if (!(credential instanceof passkey)) throw new ClientError('UNAUTHENTICATED');
    await this.write('verifyAuth', {}, { challenge_id, credential: credential.toJSON() }, { signal });
  }

  /** Opening the registered loopback workbench needs no registration code: the HTTPS entry itself
   * issues the ordinary Web cookie for this Mac. */
  async enterLocalSession(options?: RequestOptions): Promise<void> {
    const route = operation('enterLocalSession', 'write');
    await this.call(route, path(route, {}), { signal: this.accessSignal(options) }, {});
  }

  /** Explicitly re-confirms local loopback owner presence, refreshing sessions.authenticated_at. */
  async confirmLocalSession(options?: RequestOptions): Promise<{ authenticated_at: string; expires_at: string }> {
    const route = operation('confirmLocalSession', 'write');
    return await this.call(route, path(route, {}), options, {}) as { authenticated_at: string; expires_at: string };
  }

  async reauthenticateWithPasskey(callerId: string, options?: RequestOptions): Promise<void> {
    if (!this.scope) throw new ClientError('UNAUTHENTICATED', 401);
    const signal = this.accessSignal(options);
    await this.signInWithPasskey(undefined, { signal });
    const session = await this.read('getSession', {}, { signal });
    if (verifiedIdentity(session)?.caller_id !== callerId) {
      const error = new ClientError('FORBIDDEN', 403);
      this.revoke({ kind: 'revoked', error });
      throw error;
    }
  }

  async readWorkDelivery(workId: string, generation: number, options?: RequestOptions): Promise<Snapshot<unknown>> {
    const expected = this.scope;
    if (!expected) throw new ClientError('UNAUTHENTICATED', 401);
    if (!workId || workId === '.' || workId === '..' || !Number.isSafeInteger(generation) || generation < 0) {
      throw new ClientError('INVALID_REQUEST');
    }
    const signal = this.accessSignal(options);
    signal.throwIfAborted();
    const query = new URLSearchParams({ domain: expected.data_domain, generation: String(generation) });
    const response = await this.send(`/api/v1/work/${encodeURIComponent(workId)}/delivery?${query.toString()}`, {
      method: 'GET',
      signal,
      headers: { accept: 'application/json' },
    });
    const payload = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    const envelope = operation('getSession', 'read').response.safeParse(payload);
    if (!envelope.success) throw new ClientError('INVALID_RESPONSE', response.status);
    const parsed = envelope.data as Snapshot<unknown>;
    if (!this.scope || !sameScope(expected, this.scope)) throw new ClientError('FORBIDDEN', 403);
    if (!sameScope(expected, parsed.scope)) {
      this.revoke();
      throw new ClientError('FORBIDDEN', 403);
    }
    return parsed;
  }

  async read(name: string, parameters: QueryValues = {}, options?: RequestOptions): Promise<Snapshot<unknown>> {
    const route = operation(name, 'read');
    if (route.responseMediaType === 'text/event-stream') throw new ClientError('INVALID_REQUEST');
    const expected = this.scope;
    if (expected && parameters.domain !== undefined && parameters.domain !== expected.data_domain) {
      throw new ClientError('FORBIDDEN', 403);
    }
    // T13 reads take an optional domain. T01 routes without that field retain their own strict schemas.
    const scoped = expected ? route.request.safeParse({ ...parameters, domain: expected.data_domain }) : undefined;
    const checked = scoped?.success ? scoped : route.request.safeParse(parameters);
    if (!checked.success) throw new ClientError('INVALID_REQUEST');
    const signal = this.accessSignal(options);
    const response = await this.call(route, path(route, checked.data as QueryValues), { signal }) as Snapshot<unknown>;
    signal.throwIfAborted();
    if (expected) {
      if (!this.scope || !sameScope(expected, this.scope)) throw new ClientError('FORBIDDEN', 403);
      if (!sameScope(expected, response.scope)) {
        this.revoke();
        throw new ClientError('FORBIDDEN', 403);
      }
    }
    return response;
  }

  async write(name: string, parameters: QueryValues, body: unknown, options?: RequestOptions): Promise<unknown> {
    const route = operation(name, 'write');
    const checked = route.request.safeParse(body);
    if (!checked.success) throw new ClientError('INVALID_REQUEST');
    return this.call(route, path(route, parameters), options, route.method === 'DELETE' ? undefined : checked.data);
  }

  async writeAttachment(name: 'exportDiagnostics', parameters: QueryValues, body: unknown, options?: RequestOptions):
    Promise<{ response: Response; signal: AbortSignal }> {
    const route = operation(name, 'write');
    const checked = route.request.safeParse(body);
    if (!checked.success) throw new ClientError('INVALID_REQUEST');
    if (!this.scope) throw new ClientError('UNAUTHENTICATED', 401);
    const signal = this.accessSignal(options);
    signal.throwIfAborted();
    const response = await this.send(path(route, parameters), {
      method: route.method, signal, headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(checked.data),
    });
    signal.throwIfAborted();
    return { response, signal };
  }

  async command(name: string, parameters: QueryValues, intent: Intent, options?: RequestOptions): Promise<Receipt> {
    const route = operation(name, 'write');
    if (route.response !== commandAcceptedSchema) throw new ClientError('INVALID_REQUEST');
    return this.submit(name, parameters, intent, options) as Promise<Receipt>;
  }

  /** Sends a command envelope and returns the response the route declares.
   *
   * A command that answers with a snapshot instead of a receipt goes through
   * this path; the envelope is hashed the same way the receipt path hashes it.
   */
  async submit(name: string, parameters: QueryValues, intent: Intent, options?: RequestOptions): Promise<unknown> {
    if (!this.scope) throw new ClientError('UNAUTHENTICATED', 401);
    const signal = this.accessSignal(options);
    const payload = structuredClone(intent.payload);
    const bytes = new TextEncoder().encode(canonicalPayload(payload));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const payload_hash = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
    signal.throwIfAborted();
    return this.write(name, parameters, { ...intent, payload, payload_hash }, { signal });
  }

  async subscribe(snapshot: Snapshot<unknown>, options: SubscribeOptions): Promise<void> {
    if (!this.scope || !sameScope(this.scope, snapshot.scope)) throw new ClientError('FORBIDDEN', 403);
    if (!snapshot.stream_cursor) throw new ClientError('INVALID_REQUEST');
    const tracker = new EventTracker(snapshot.scope, snapshot.stream_cursor);
    const signal = this.accessSignal(options);
    const reset = () => {
      if (signal.aborted) return;
      this.revoke({ kind: 'reset', cursor: tracker.cursor });
      options.onReset?.();
    };
    const route = operation('listEvents', 'read');
    const domain = snapshot.scope.data_domain;
    const initial = route.request.safeParse({ after: snapshot.stream_cursor, domain });
    const reconnect = route.request.safeParse({ domain });
    if (!initial.success || !reconnect.success) throw new ClientError('INVALID_REQUEST');
    const initialPath = path(route, initial.data as QueryValues);
    const reconnectPath = path(route, reconnect.data as QueryValues);
    const baseDelay = options.reconnectDelayMs ?? 1500;
    let delay = baseDelay;
    let first = true;
    while (!signal.aborted) {
      if (!first) {
        await waitForDelay(delay, signal);
        if (signal.aborted) return;
        delay = Math.min(delay * 2, 30_000);
        try {
          const valid = options.checkSession ? await options.checkSession() : Boolean(await this.read('getSession', {}, { signal }));
          if (signal.aborted) return;
          if (!valid) { this.revoke(); return; }
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof ClientError && error.code === 'UNAVAILABLE') continue;
          throw error;
        }
      }
      try {
        const response = await this.send(first ? initialPath : reconnectPath, {
          method: 'GET', signal,
          headers: { accept: 'text/event-stream', ...(!first ? { 'last-event-id': tracker.cursor } : {}) },
        });
        if (signal.aborted) { discardBody(response); return; }
        const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (!response.body || mediaType !== 'text/event-stream') {
          discardBody(response);
          throw new ClientError('UNAVAILABLE', response.status, true);
        }
        options.onConnection?.(true);
        if (signal.aborted) { discardBody(response); return; }
        for await (const frame of readFrames(response.body)) {
          if (signal.aborted) return;
          if (frame.type === 'reset_required') { reset(); return; }
          if (frame.type === 'authorization_revoked' || frame.type === 'scope_revoked') { this.revoke(); return; }
          const body: unknown = parseJson(frame.data);
          if (isControl(body, 'reset_required')) { reset(); return; }
          if (isControl(body, 'scope_revoked')) { this.revoke(); return; }
          const disposition = tracker.accept(frame.id, body);
          if (disposition === 'revoked') { this.revoke(); return; }
          if (disposition === 'reset') throw new ClientError('UNAVAILABLE', undefined, true);
          delay = baseDelay;
          if (disposition === 'updated' && tracker.latest) options.onUpdate(tracker.latest);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ClientError && error.code !== 'UNAVAILABLE' && !error.retryable) throw error;
      } finally {
        if (!signal.aborted) options.onConnection?.(false);
      }
      first = false;
    }
  }

  private async requestJson<T>(method: string, target: string, options?: RequestOptions, body?: unknown): Promise<T> {
    const signal = this.accessSignal(options);
    signal.throwIfAborted();
    const response = await this.send(target, {
      method,
      signal,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return payload as T;
  }

  private buildQueryUrl(pathname: string, params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') search.set(key, String(value));
    }
    const qs = search.toString();
    return qs ? `${pathname}?${qs}` : pathname;
  }

  async listWorkspaceDocs(
    query: { kind?: WorkspaceDocKindDto; prefix?: string } = {},
    options?: RequestOptions,
  ): Promise<WorkspaceDocListDto> {
    return this.requestJson(
      'GET',
      this.buildQueryUrl('/api/v1/workspace/docs', { kind: query.kind, prefix: query.prefix }),
      options,
    );
  }

  async readWorkspaceSettings(options?: RequestOptions): Promise<WorkspaceSettingsDto> {
    return this.requestJson('GET', '/api/v1/setup/workspace', options);
  }

  async saveWorkspaceSettings(input: { directory: string | null }, options?: RequestOptions): Promise<WorkspaceSettingsDto> {
    return this.requestJson('PUT', '/api/v1/setup/workspace', options, input);
  }

  async readWorkspaceDoc(docPath: string, options?: WorkspaceDocRequestOptions): Promise<WorkspaceDocDto> {
    return this.requestJson(
      'GET',
      this.buildQueryUrl('/api/v1/workspace/doc', {
        path: docPath,
        workspace_dir: options?.workspaceDir,
        workspace_identity: options?.workspaceIdentity,
      }),
      options,
    );
  }

  async saveWorkspaceDoc(
    input: { path: string; content: string; expected_sha256?: string | null; workspace_dir?: string; workspace_identity?: string },
    options?: RequestOptions,
  ): Promise<WorkspaceDocDto> {
    return this.requestJson('PUT', '/api/v1/workspace/doc', options, input);
  }

  async deleteWorkspaceDoc(
    docPath: string,
    expectedSha256?: string | null,
    options?: WorkspaceDocRequestOptions,
  ): Promise<{ deleted: boolean; path: string }> {
    return this.requestJson(
      'DELETE',
      this.buildQueryUrl('/api/v1/workspace/doc', {
        path: docPath,
        expected_sha256: expectedSha256 ?? undefined,
        workspace_dir: options?.workspaceDir,
        workspace_identity: options?.workspaceIdentity,
      }),
      options,
    );
  }

  async searchWorkspaceDocs(
    q: string,
    query: { kind?: WorkspaceDocKindDto; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<{ query: string; results: WorkspaceSearchHitDto[] }> {
    return this.requestJson(
      'GET',
      this.buildQueryUrl('/api/v1/workspace/search', { q, kind: query.kind, limit: query.limit }),
      options,
    );
  }

  async diffWorkspaceDoc(
    input: { path?: string; base: string; current?: string; incoming: string },
    options?: RequestOptions,
  ): Promise<ThreeWayDiffResultDto> {
    return this.requestJson('POST', '/api/v1/workspace/diff', options, input);
  }

  async syncWorkspaceDocs(options?: RequestOptions): Promise<{ synced: number; removed: number; total: number }> {
    return this.requestJson('POST', '/api/v1/workspace/sync', options, {});
  }

  async readWorkWhy(
    workId: string,
    query: { domain?: string } = {},
    options?: RequestOptions,
  ): Promise<WorkWhyDto> {
    return this.requestJson(
      'GET',
      this.buildQueryUrl(`/api/v1/work/${encodeURIComponent(workId)}/why`, { domain: query.domain }),
      options,
    );
  }

  async readSpendSummary(
    query: { limit?: number } = {},
    options?: RequestOptions,
  ): Promise<SpendSummaryDto> {
    return this.requestJson(
      'GET',
      this.buildQueryUrl('/api/v1/spend', { limit: query.limit }),
      options,
    );
  }

  async readSetupStatus(options?: RequestOptions): Promise<SetupStatusDto> {
    return this.requestJson('GET', '/api/v1/setup/status', options);
  }

  async testSetupAi(
    input: Partial<SetupSaveAiInputDto>,
    options?: RequestOptions,
  ): Promise<SetupTestAiResultDto> {
    return this.requestJson('POST', '/api/v1/setup/test-ai', options, input);
  }

  async saveSetupAi(
    input: SetupSaveAiInputDto,
    options?: RequestOptions,
  ): Promise<SetupStatusDto> {
    return this.requestJson('PUT', '/api/v1/setup/ai', options, input);
  }

  async clearSetupAi(options?: RequestOptions): Promise<SetupStatusDto> {
    return this.requestJson('DELETE', '/api/v1/setup/ai', options);
  }

  async dismissSetup(options?: RequestOptions): Promise<SetupStatusDto> {
    return this.requestJson('POST', '/api/v1/setup/dismiss', options, {});
  }

  async adoptEnvSetup(options?: RequestOptions): Promise<SetupStatusDto> {
    return this.requestJson('POST', '/api/v1/setup/adopt-env', options, {});
  }
}

function isControl(body: unknown, type: string): boolean {
  return !!body && typeof body === 'object' && 'type' in body && body.type === type;
}

function parseJson(input: string): unknown {
  try { return JSON.parse(input) as unknown; } catch { return undefined; }
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}
