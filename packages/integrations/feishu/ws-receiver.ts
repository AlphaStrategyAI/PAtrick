import { createHash, randomBytes } from 'node:crypto';
import { canonicalPayload, type Json } from '@patrick/contracts';
import { type SqliteDatabase } from '@patrick/storage';
import {
  channelPermit,
  createAnswerGate,
  type AnswerPayload,
  type AnswerReceipt,
  type HubPort,
  type Principal,
} from '../../domain/src/answer-gate.js';
import { encodeHubAnswer } from '../autoloop/answers.js';
import {
  closeSupervisedSocket,
  createFeishuChannel,
  feishuConnectionId,
  openSupervisedSocket,
  type SupervisedSocketHandle,
} from './connection.js';
import type { FeishuSecretStore } from './live-adapter.js';

export type FeishuMessageReceiveEvent = Readonly<{
  event_id?: string;
  tenant_key?: string;
  app_id?: string;
  header?: Readonly<{
    event_id?: string;
    event_type?: string;
    tenant_key?: string;
    app_id?: string;
  }>;
  event?: Readonly<{
    sender?: FeishuMessageSender;
    message?: FeishuInboundMessage;
  }>;
  sender?: FeishuMessageSender;
  message?: FeishuInboundMessage;
}>;

type FeishuMessageSender = Readonly<{
  sender_id?: Readonly<{
    open_id?: string;
    union_id?: string;
    user_id?: string;
  }>;
  sender_type?: string;
  tenant_key?: string;
}>;

type FeishuInboundMessage = Readonly<{
  message_id?: string;
  root_id?: string;
  parent_id?: string;
  chat_id?: string;
  chat_type?: string;
  message_type?: string;
  content?: string;
}>;

export type FeishuCardActionEvent = Readonly<{
  event_id?: string;
  tenant_key?: string;
  app_id?: string;
  open_id?: string;
  open_message_id?: string;
  open_chat_id?: string;
  chat_id?: string;
  token?: string;
  header?: Readonly<{
    event_id?: string;
    event_type?: string;
    tenant_key?: string;
    app_id?: string;
  }>;
  event?: Readonly<{
    operator?: Readonly<{
      open_id?: string;
      user_id?: string;
      tenant_key?: string;
    }>;
    token?: string;
    action?: Readonly<{
      value?: Record<string, unknown> | string;
      tag?: string;
      form_value?: Record<string, unknown>;
    }>;
    context?: Readonly<{
      open_message_id?: string;
      open_chat_id?: string;
    }>;
  }>;
  operator?: Readonly<{
    open_id?: string;
    user_id?: string;
    tenant_key?: string;
  }>;
  action?: Readonly<{
    value?: Record<string, unknown> | string;
    tag?: string;
    form_value?: Record<string, unknown>;
  }>;
  context?: Readonly<{
    open_message_id?: string;
    open_chat_id?: string;
  }>;
}>;

export type FeishuInboundResult =
  | Readonly<{ handled: true; action: 'pairing_candidate'; connection_id: string }>
  | Readonly<{ handled: true; action: 'test_verified'; connection_id: string; test_id: string }>
  | Readonly<{ handled: false; reason: string }>;

export type FeishuCardToast = Readonly<{
  type: 'success' | 'warning' | 'error' | 'info';
  content: string;
}>;

export type FeishuCardActionResult =
  | Readonly<{ handled: true; action: 'card_answer'; receipt: AnswerReceipt; toast: FeishuCardToast }>
  | Readonly<{ handled: false; reason: string; toast?: FeishuCardToast }>;

export type FeishuWsEventHandlers = Readonly<{
  onMessageReceive: (event: FeishuMessageReceiveEvent) => Promise<FeishuInboundResult>;
  onCardAction: (event: FeishuCardActionEvent) => Promise<FeishuCardActionResult>;
}>;

export type FeishuWsClientHandle = Readonly<{
  start: (handlers: FeishuWsEventHandlers) => Promise<void> | void;
  close: () => Promise<void> | void;
  status?: () => string;
}>;

export type FeishuWsClientFactory = (params: Readonly<{
  appId: string;
  appSecret: string;
  tenantKey: string;
  signal: AbortSignal;
}>) => Promise<FeishuWsClientHandle> | FeishuWsClientHandle;

export type FeishuWsReceiverOptions = Readonly<{
  db: SqliteDatabase;
  credentials?: FeishuSecretStore;
  hub: HubPort;
  domain: string;
  accountId?: string;
  connectionId?: string;
  now?: () => Date;
  encode?: typeof encodeHubAnswer;
  clientFactory?: FeishuWsClientFactory;
  sdkDomain?: string;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
}>;

export type FeishuWsStartResult =
  | Readonly<{ started: true; socketId: string; appId: string; tenantKey: string }>
  | Readonly<{ started: false; reason: string }>;

export type FeishuWsReceiver = Readonly<{
  start: () => Promise<FeishuWsStartResult>;
  stop: () => void;
  join: () => Promise<void>;
  status: () => 'idle' | 'running' | 'stopped';
  readonly active: number;
  readonly errors: readonly { code: string }[];
  dispatchMessage: (event: FeishuMessageReceiveEvent) => Promise<FeishuInboundResult>;
  dispatchCardAction: (event: FeishuCardActionEvent) => Promise<FeishuCardActionResult>;
}>;

type ConnectionRow = {
  connection_id: string;
  account_id: string;
  data_domain: string;
  app_id: string;
  tenant_key: string;
  credential_ref: string;
  owner_open_id: string | null;
  chat_id: string | null;
  current_test_id: string | null;
  status: string;
  transport_mode: string;
  reason_code: string | null;
};

type TestRow = {
  test_id: string;
  status: string;
  message_id: string | null;
};

type QuestionBindingRow = {
  question_id: string;
  question_version: number;
  work_id: string;
  generation: number;
  proposal_revision: number;
  options_hash: string;
};

type SdkEventDispatcher = {
  register(handles: Record<string, (data: unknown) => Promise<unknown> | unknown>): SdkEventDispatcher;
};

type SdkWsClient = {
  start(params: { eventDispatcher: SdkEventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
  getConnectionStatus?: () => { state: string };
};

type LarkSdkModule = {
  WSClient?: new (params: {
    appId: string;
    appSecret: string;
    autoReconnect?: boolean;
    domain?: string;
  }) => SdkWsClient;
  EventDispatcher?: new (params: Record<string, unknown>) => SdkEventDispatcher;
  default?: {
    WSClient?: LarkSdkModule['WSClient'];
    EventDispatcher?: LarkSdkModule['EventDispatcher'];
  };
};

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function extractTextContent(message: FeishuInboundMessage | undefined): string {
  if (!message || message.message_type !== 'text' || typeof message.content !== 'string') return '';
  try {
    const parsed: unknown = JSON.parse(message.content);
    if (isRecord(parsed) && typeof parsed.text === 'string') {
      return parsed.text.trim();
    }
  } catch {
    return '';
  }
  return '';
}

function parseActionValue(raw: Record<string, unknown> | string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

function recordInboundAudit(db: SqliteDatabase, connectionId: string, inboundId: string, stamped: string): void {
  try {
    db.prepare(`INSERT INTO channel_audit (audit_id, connection_id, inbound_id, disposition, created_at)
      VALUES (?, ?, ?, 'audit_only', ?)`).run(
      `audit_${randomBytes(8).toString('hex')}`,
      connectionId,
      inboundId || 'unknown',
      stamped,
    );
  } catch {
    // Audit logging must not crash event supervision.
  }
}

function recordInboundMessage(db: SqliteDatabase, appId: string, messageId: string, connectionId: string, stamped: string): void {
  if (!appId || !messageId) return;
  try {
    db.prepare(`INSERT OR IGNORE INTO channel_inbound (app_id, message_id, connection_id, created_at)
      VALUES (?, ?, ?, ?)`).run(appId, messageId, connectionId, stamped);
  } catch {
    // Deduplication receipt is best-effort.
  }
}

/**
 * Default long-connection client factory backed by an optional dynamic import of
 * `@larksuiteoapi/node-sdk`. Fails gracefully with `FEISHU_WS_SDK_UNAVAILABLE`
 * only if started without the optional SDK installed.
 */
export function createSdkFeishuWsClientFactory(options: { domain?: string } = {}): FeishuWsClientFactory {
  return async ({ appId, appSecret, signal }) => {
    let sdk: LarkSdkModule;
    try {
      const moduleName = '@larksuiteoapi/node-sdk';
      sdk = (await import(moduleName)) as LarkSdkModule;
    } catch {
      try {
        const [{ existsSync }, { createRequire }, { homedir }, { join, resolve }] = await Promise.all([
          import('node:fs'),
          import('node:module'),
          import('node:os'),
          import('node:path'),
        ]);
        const dataDir = resolve(process.env.PATRICK_DATA_DIR?.trim() || join(homedir(), '.patrick', 'local'));
        const managedPkg = join(dataDir, 'tools', 'node_modules', '@larksuiteoapi', 'node-sdk', 'package.json');
        if (!existsSync(managedPkg)) {
          throw new Error('FEISHU_WS_SDK_UNAVAILABLE');
        }
        const req = createRequire(managedPkg);
        sdk = req('@larksuiteoapi/node-sdk') as LarkSdkModule;
      } catch {
        throw new Error('FEISHU_WS_SDK_UNAVAILABLE');
      }
    }
    const WSClientCtor = sdk.WSClient ?? sdk.default?.WSClient;
    const EventDispatcherCtor = sdk.EventDispatcher ?? sdk.default?.EventDispatcher;
    if (!WSClientCtor || !EventDispatcherCtor) {
      throw new Error('FEISHU_WS_SDK_UNAVAILABLE');
    }
    const client = new WSClientCtor({
      appId,
      appSecret,
      autoReconnect: true,
      ...(options.domain ? { domain: options.domain } : {}),
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      try { client.close({ force: true }); } catch { /* ignore teardown errors */ }
    };
    signal.addEventListener('abort', close, { once: true });
    return {
      async start(handlers) {
        if (closed || signal.aborted) return;
        const dispatcher = new EventDispatcherCtor({}).register({
          'im.message.receive_v1': async (data: unknown) => {
            await handlers.onMessageReceive((isRecord(data) ? data : {}) as FeishuMessageReceiveEvent);
          },
          'card.action.trigger': async (data: unknown) => {
            const result = await handlers.onCardAction((isRecord(data) ? data : {}) as FeishuCardActionEvent);
            return result.toast ? { toast: result.toast } : {};
          },
        });
        await client.start({ eventDispatcher: dispatcher });
      },
      close,
      status() {
        return client.getConnectionStatus?.().state ?? (closed ? 'closed' : 'connected');
      },
    };
  };
}

/**
 * Loopback-only WebSocket client factory using Node's built-in `WebSocket`.
 * Allows offline integration tests and local event bridges to deliver real
 * WebSocket frames carrying `im.message.receive_v1` and `card.action.trigger`
 * events without requiring external Feishu cloud connectivity.
 */
export function createLoopbackWsClientFactory(wsUrl: string): FeishuWsClientFactory {
  let parsed: URL;
  try { parsed = new URL(wsUrl); } catch { throw new Error('FEISHU_LOOPBACK_WS_URL_INVALID'); }
  if ((parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || !isLoopbackHostname(parsed.hostname)) {
    throw new Error('FEISHU_LOOPBACK_WS_URL_INVALID');
  }
  const endpoint = parsed.toString();
  return ({ appId, tenantKey, signal }) => {
    let ws: WebSocket | undefined;
    let state = 'idle';
    const close = () => {
      state = 'closed';
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try { ws.close(); } catch { /* ignore */ }
      }
      ws = undefined;
    };
    signal.addEventListener('abort', close, { once: true });
    return {
      start(handlers) {
        if (signal.aborted) return;
        return new Promise<void>((resolve, reject) => {
          const target = new URL(endpoint);
          target.searchParams.set('app_id', appId);
          target.searchParams.set('tenant_key', tenantKey);
          const socket = new WebSocket(target);
          ws = socket;
          state = 'connecting';
          let settled = false;
          socket.addEventListener('open', () => {
            state = 'connected';
            if (!settled) { settled = true; resolve(); }
          });
          socket.addEventListener('error', () => {
            state = 'failed';
            if (!settled) { settled = true; reject(new Error('FEISHU_WS_CONNECT_FAILED')); }
          });
          socket.addEventListener('close', () => {
            state = 'closed';
          });
          socket.addEventListener('message', (messageEvent) => {
            void (async () => {
              let frame: unknown;
              try {
                const raw = typeof messageEvent.data === 'string'
                  ? messageEvent.data
                  : Buffer.from(messageEvent.data as ArrayBuffer).toString('utf8');
                frame = JSON.parse(raw);
              } catch {
                return;
              }
              if (!isRecord(frame)) return;
              const requestId = typeof frame.request_id === 'string' ? frame.request_id : undefined;
              const eventType = typeof frame.type === 'string'
                ? frame.type
                : isRecord(frame.header) && typeof frame.header.event_type === 'string'
                  ? frame.header.event_type
                  : '';
              const payload = isRecord(frame.payload) ? frame.payload : frame;
              let result: unknown;
              if (eventType === 'im.message.receive_v1') {
                result = await handlers.onMessageReceive(payload as FeishuMessageReceiveEvent);
              } else if (eventType === 'card.action.trigger') {
                result = await handlers.onCardAction(payload as FeishuCardActionEvent);
              } else {
                return;
              }
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: 'ack', ...(requestId ? { request_id: requestId } : {}), result }));
              }
            })();
          });
        });
      },
      close,
      status() { return state; },
    };
  };
}

/**
 * Supervised Feishu long-connection receiver.
 *
 * - Completely optional: if Feishu is not configured or not ready for probe/active
 *   supervision, `start()` returns `{ started: false }` cleanly with zero errors.
 * - Routes `im.message.receive_v1` DM messages to pairing (`needs_binding`) or
 *   test callback verification (`needs_test`).
 * - Routes `card.action.trigger` interactive card button clicks through strict
 *   `owner_open_id` verification, `channelPermit`, and `AnswerGate.submitAnswer(entry: 'feishu')`.
 */
export function createFeishuWsReceiver(options: FeishuWsReceiverOptions): FeishuWsReceiver {
  const { db, credentials, hub, domain } = options;
  const now = options.now ?? (() => new Date());
  const encode = options.encode ?? encodeHubAnswer;
  const connectionId = options.connectionId ?? (options.accountId ? feishuConnectionId(options.accountId) : undefined);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const pending = new Set<Promise<unknown>>();
  const errors: Array<{ code: string }> = [];
  let currentStatus: 'idle' | 'running' | 'stopped' = 'idle';
  let activeKey: { appId: string; tenantKey: string } | null = null;

  function recordError(code: string, error?: unknown): void {
    if (errors.length < 16) errors.push({ code });
    try { options.onError?.(error ?? new Error(code)); } catch { /* ignore observer failure */ }
  }

  function track<T>(task: Promise<T>): Promise<T> {
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      (error: unknown) => {
        pending.delete(task);
        recordError('FEISHU_WS_EVENT_FAILED', error);
      },
    );
    return task;
  }

  function loadConnection(): ConnectionRow | undefined {
    if (connectionId) {
      return db.prepare(`SELECT connection_id, account_id, data_domain, app_id, tenant_key, credential_ref,
        owner_open_id, chat_id, current_test_id, status, transport_mode, reason_code
        FROM channel_connections WHERE connection_id = ? AND data_domain = ?`).get(
        connectionId,
        domain,
      ) as ConnectionRow | undefined;
    }
    return db.prepare(`SELECT connection_id, account_id, data_domain, app_id, tenant_key, credential_ref,
      owner_open_id, chat_id, current_test_id, status, transport_mode, reason_code
      FROM channel_connections WHERE data_domain = ? ORDER BY updated_at DESC LIMIT 1`).get(domain) as ConnectionRow | undefined;
  }

  async function processMessageReceive(event: FeishuMessageReceiveEvent): Promise<FeishuInboundResult> {
    if (signal.aborted) return { handled: false, reason: 'stopped' };
    const body = event.event ?? event;
    const sender = body.sender;
    const message = body.message;
    if (!sender || !message) return { handled: false, reason: 'malformed_event' };
    if (message.chat_type && message.chat_type !== 'p2p') {
      return { handled: false, reason: 'non_p2p_ignored' };
    }
    const openId = sender.sender_id?.open_id?.trim() ?? '';
    const chatId = message.chat_id?.trim() ?? '';
    const messageId = message.message_id?.trim() ?? '';
    const parentId = message.parent_id?.trim() || message.root_id?.trim() || null;
    const eventId = event.event_id?.trim() || event.header?.event_id?.trim() || messageId;
    const tenantKey = sender.tenant_key?.trim() || event.tenant_key?.trim() || event.header?.tenant_key?.trim() || '';
    const text = extractTextContent(message);
    if (!openId || !chatId || !text) {
      return { handled: false, reason: 'missing_message_fields' };
    }

    const connection = loadConnection();
    if (!connection) return { handled: false, reason: 'connection_not_found' };
    if (tenantKey && connection.tenant_key !== 'pending-tenant' && tenantKey !== connection.tenant_key) {
      return { handled: false, reason: 'tenant_mismatch' };
    }

    const channel = createFeishuChannel(db, {
      now,
      hub,
      encode,
      domain: connection.data_domain,
      connectionId: connection.connection_id,
    });

    if (connection.status === 'needs_binding' && connection.transport_mode === 'probe') {
      if (connection.tenant_key === 'pending-tenant' || connection.reason_code === 'NATIVE_PROBE_REQUIRED') {
        return { handled: false, reason: 'native_probe_required' };
      }
      try {
        await channel.receivePairingMessage({ code: text, open_id: openId, chat_id: chatId });
        recordInboundMessage(db, connection.app_id, messageId || eventId, connection.connection_id, now().toISOString());
        return { handled: true, action: 'pairing_candidate', connection_id: connection.connection_id };
      } catch (error) {
        if (error instanceof Error && ['PAIRING_EXPIRED', 'BINDING_STALE', 'RECOVERY_WRITE_BLOCKED'].includes(error.message)) {
          return { handled: false, reason: error.message.toLowerCase() };
        }
        throw error;
      }
    }

    if (connection.status === 'needs_test' && connection.transport_mode === 'probe') {
      if (!connection.owner_open_id || openId !== connection.owner_open_id) {
        recordInboundAudit(db, connection.connection_id, eventId || messageId, now().toISOString());
        return { handled: false, reason: 'unauthorized_sender' };
      }
      if (!connection.chat_id || chatId !== connection.chat_id) {
        recordInboundAudit(db, connection.connection_id, eventId || messageId, now().toISOString());
        return { handled: false, reason: 'chat_mismatch' };
      }
      if (!connection.current_test_id) {
        return { handled: false, reason: 'test_not_found' };
      }
      const test = db.prepare('SELECT test_id, status, message_id FROM channel_tests WHERE test_id = ?').get(
        connection.current_test_id,
      ) as TestRow | undefined;
      if (!test || (test.status !== 'sent' && test.status !== 'sending')) {
        return { handled: false, reason: 'test_not_awaiting_callback' };
      }
      if (parentId && test.message_id && parentId !== test.message_id && !text.includes(test.test_id)) {
        return { handled: false, reason: 'test_reply_mismatch' };
      }
      const resolvedMessageId = test.message_id ?? parentId ?? messageId;
      if (!resolvedMessageId) {
        return { handled: false, reason: 'test_message_id_missing' };
      }
      const evidenceId = messageId || eventId || 'dm';
      const inboundEvidence = `feishu:dm:${evidenceId}:${sha256(text).slice(0, 16)}`;
      try {
        await channel.recordTestCallback({
          test_id: test.test_id,
          message_id: resolvedMessageId,
          inbound_evidence: inboundEvidence,
        });
        recordInboundMessage(db, connection.app_id, messageId || eventId, connection.connection_id, now().toISOString());
        return { handled: true, action: 'test_verified', connection_id: connection.connection_id, test_id: test.test_id };
      } catch (error) {
        if (error instanceof Error && ['BINDING_STALE', 'NOT_FOUND', 'RECOVERY_WRITE_BLOCKED'].includes(error.message)) {
          return { handled: false, reason: error.message.toLowerCase() };
        }
        throw error;
      }
    }

    return { handled: false, reason: 'stage_ignored' };
  }

  async function processCardAction(event: FeishuCardActionEvent): Promise<FeishuCardActionResult> {
    if (signal.aborted) return { handled: false, reason: 'stopped' };
    const body = event.event ?? event;
    const openId = body.operator?.open_id?.trim() ?? event.open_id?.trim() ?? '';
    const tenantKey = body.operator?.tenant_key?.trim() ?? event.tenant_key?.trim() ?? event.header?.tenant_key?.trim() ?? '';
    const chatId = body.context?.open_chat_id?.trim() ?? event.open_chat_id?.trim() ?? event.chat_id?.trim() ?? '';
    const messageId = body.context?.open_message_id?.trim() ?? event.open_message_id?.trim() ?? '';
    const actionValue = parseActionValue(body.action?.value);
    const optionId = typeof actionValue?.option_id === 'string' && actionValue.option_id.trim()
      ? actionValue.option_id.trim()
      : null;
    const rawCustom = typeof actionValue?.custom_text === 'string' && actionValue.custom_text.trim()
      ? actionValue.custom_text.trim()
      : isRecord(body.action?.form_value) && typeof body.action.form_value.custom_text === 'string' && body.action.form_value.custom_text.trim()
        ? body.action.form_value.custom_text.trim()
        : null;
    const inboundId = event.event_id?.trim()
      || event.header?.event_id?.trim()
      || body.token?.trim()
      || event.token?.trim()
      || (messageId && (optionId || rawCustom) ? `card:${messageId}:${optionId ?? sha256(rawCustom!).slice(0, 12)}` : '');

    const stamped = now().toISOString();
    const connection = loadConnection();
    if (!connection) {
      return { handled: false, reason: 'connection_not_found' };
    }
    if (!connection.owner_open_id || !openId || openId !== connection.owner_open_id) {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'unauthorized_operator',
        toast: { type: 'error', content: '仅限已绑定所有者提交决策答复' },
      };
    }
    if (connection.chat_id && chatId && chatId !== connection.chat_id) {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'chat_mismatch',
        toast: { type: 'error', content: '仅限已绑定单聊会话提交决策答复' },
      };
    }
    if (tenantKey && connection.tenant_key !== 'pending-tenant' && tenantKey !== connection.tenant_key) {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'tenant_mismatch',
        toast: { type: 'error', content: '租户身份不匹配' },
      };
    }
    if (connection.status !== 'ready' || connection.transport_mode !== 'active') {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'channel_not_ready',
        toast: { type: 'warning', content: '飞书通道尚未启用或正在停用中' },
      };
    }

    const questionId = typeof actionValue?.question_id === 'string' ? actionValue.question_id.trim() : '';
    const proposalRevision = typeof actionValue?.proposal_revision === 'number'
      && Number.isSafeInteger(actionValue.proposal_revision)
      ? actionValue.proposal_revision
      : null;
    const optionsHash = typeof actionValue?.options_hash === 'string' ? actionValue.options_hash.trim() : '';
    if (!inboundId || !questionId || proposalRevision === null || !optionsHash || (!optionId && !rawCustom)) {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'invalid_card_payload',
        toast: { type: 'warning', content: '卡片参数不完整，请在工作台提交' },
      };
    }

    const requestedVersion = typeof actionValue?.question_version === 'number'
      && Number.isSafeInteger(actionValue.question_version)
      ? actionValue.question_version
      : null;
    const binding = (requestedVersion !== null
      ? db.prepare(`SELECT question_id, question_version, work_id, generation, proposal_revision, options_hash
          FROM question_bindings WHERE account_id = ? AND data_domain = ? AND question_id = ? AND question_version = ?`).get(
          connection.account_id,
          connection.data_domain,
          questionId,
          requestedVersion,
        )
      : db.prepare(`SELECT question_id, question_version, work_id, generation, proposal_revision, options_hash
          FROM question_bindings WHERE account_id = ? AND data_domain = ? AND question_id = ?
          ORDER BY question_version DESC LIMIT 1`).get(
          connection.account_id,
          connection.data_domain,
          questionId,
        )) as QuestionBindingRow | undefined;

    if (!binding) {
      recordInboundAudit(db, connection.connection_id, inboundId, stamped);
      return {
        handled: false,
        reason: 'question_not_found',
        toast: { type: 'warning', content: '决策卡不存在或已关闭' },
      };
    }

    const payload: AnswerPayload = {
      work_id: typeof actionValue?.work_id === 'string' && actionValue.work_id.trim()
        ? actionValue.work_id.trim()
        : binding.work_id,
      generation: typeof actionValue?.generation === 'number' && Number.isSafeInteger(actionValue.generation)
        ? actionValue.generation
        : binding.generation,
      question_id: questionId,
      question_version: binding.question_version,
      proposal_revision: proposalRevision,
      options_hash: optionsHash,
      answer: optionId ? { kind: 'option', option_id: optionId } : { kind: 'custom', raw_text: rawCustom! },
    };

    const account = db.prepare('SELECT auth_epoch FROM accounts WHERE account_id = ?').get(connection.account_id) as {
      auth_epoch: number;
    } | undefined;
    const principal: Principal = {
      account_id: connection.account_id,
      caller_id: 'feishu',
      auth_epoch: account?.auth_epoch ?? 1,
      domains: [connection.data_domain],
      operations: ['owner', 'questions.answer'],
    };

    try {
      channelPermit(db, connection.connection_id, inboundId, payload.question_id, now().toISOString());
    } catch (error) {
      if (error instanceof Error && ['CHANNEL_DENIED', 'RECOVERY_WRITE_BLOCKED', 'CONFLICT', 'FORBIDDEN'].includes(error.message)) {
        recordInboundAudit(db, connection.connection_id, inboundId, now().toISOString());
        return {
          handled: false,
          reason: error.message.toLowerCase(),
          toast: { type: 'warning', content: '当前状态不允许通过飞书提交答复' },
        };
      }
      throw error;
    }

    const gate = createAnswerGate(db, {
      domain: connection.data_domain,
      now,
      hub,
      encode,
    });
    const payloadHash = sha256(canonicalPayload(payload as unknown as Json));
    const receipt = await gate.submitAnswer(principal, {
      client_request_id: `feishu:${connection.connection_id}:${inboundId}`,
      expected_revision: payload.proposal_revision,
      payload_hash: payloadHash,
      entry: 'feishu',
      connection_id: connection.connection_id,
      inbound_id: inboundId,
      payload,
    });

    recordInboundMessage(db, connection.app_id, messageId || inboundId, connection.connection_id, now().toISOString());
    const toast: FeishuCardToast = receipt.validity === 'verified'
      ? { type: 'success', content: '答复已核验并提交，工作将继续推进' }
      : { type: 'warning', content: `答复状态：${receipt.validity}` };
    return { handled: true, action: 'card_answer', receipt, toast };
  }

  const handlers: FeishuWsEventHandlers = {
    onMessageReceive: (event) => track(processMessageReceive(event)),
    onCardAction: (event) => track(processCardAction(event)),
  };

  async function start(): Promise<FeishuWsStartResult> {
    if (signal.aborted || currentStatus === 'stopped') {
      return { started: false, reason: 'stopped' };
    }
    if (currentStatus === 'running' && activeKey) {
      return {
        started: true,
        socketId: `${activeKey.appId}/${activeKey.tenantKey}`,
        appId: activeKey.appId,
        tenantKey: activeKey.tenantKey,
      };
    }
    const connection = loadConnection();
    if (!connection || connection.status === 'not_configured' || connection.status === 'disabled') {
      return { started: false, reason: 'not_configured' };
    }
    if (connection.tenant_key === 'pending-tenant' || connection.reason_code === 'NATIVE_PROBE_REQUIRED') {
      return { started: false, reason: 'native_probe_required' };
    }
    if (!credentials) {
      return { started: false, reason: 'credentials_not_configured' };
    }
    const secretBytes = credentials.resolve(connection.credential_ref);
    if (!secretBytes) {
      return { started: false, reason: 'credential_unavailable' };
    }

    const factory = options.clientFactory ?? createSdkFeishuWsClientFactory({ domain: options.sdkDomain });
    try {
      const appSecret = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(secretBytes);
      const clientHandle = await factory({
        appId: connection.app_id,
        appSecret,
        tenantKey: connection.tenant_key,
        signal,
      });
      const supervised = openSupervisedSocket<SupervisedSocketHandle & { client?: FeishuWsClientHandle }>(
        connection.app_id,
        connection.tenant_key,
        ({ id }) => ({
          id,
          client: clientHandle,
          close: () => clientHandle.close(),
          status: () => clientHandle.status?.() ?? 'running',
        }),
      );
      if (supervised.client !== clientHandle) {
        await clientHandle.close();
      } else {
        activeKey = { appId: connection.app_id, tenantKey: connection.tenant_key };
        await clientHandle.start(handlers);
      }
      currentStatus = 'running';
      return {
        started: true,
        socketId: supervised.id,
        appId: connection.app_id,
        tenantKey: connection.tenant_key,
      };
    } catch (error) {
      if (activeKey) {
        const key = activeKey;
        activeKey = null;
        await closeSupervisedSocket(key.appId, key.tenantKey);
      }
      recordError('FEISHU_WS_START_FAILED', error);
      throw error;
    } finally {
      secretBytes.fill(0);
    }
  }

  function stop(): void {
    if (currentStatus === 'stopped') return;
    currentStatus = 'stopped';
    controller.abort();
    if (activeKey) {
      const key = activeKey;
      activeKey = null;
      void track(closeSupervisedSocket(key.appId, key.tenantKey));
    }
  }

  async function join(): Promise<void> {
    while (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
  }

  options.signal?.addEventListener('abort', stop, { once: true });

  return {
    start,
    stop,
    join,
    status: () => currentStatus,
    get active() { return pending.size; },
    get errors() { return errors; },
    dispatchMessage: (event) => track(processMessageReceive(event)),
    dispatchCardAction: (event) => track(processCardAction(event)),
  };
}
