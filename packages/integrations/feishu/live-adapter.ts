import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIPv4 } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, rootCertificates, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { SqliteDatabase } from '@patrick/storage';
import type { QuestionOption } from '../../domain/src/answer-gate.js';
import type { NotificationPort } from '../../domain/src/notifications.js';
import type { FeishuTestOutbound } from './outbound.js';
import { attemptFeishuConnectionTest } from './provider-protocol.js';

export type FeishuSecretStore = Readonly<{
  resolve(reference: string): Uint8Array | null;
}>;

export type FeishuWireRequest = Readonly<{
  method: 'GET' | 'POST';
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}>;

export type FeishuWireReply = Readonly<{
  status: number;
  headers: readonly (readonly [string, string])[];
  body: Uint8Array;
}>;

export type FeishuProviderTransport = (
  url: string,
  take: (preparedUrl: string) => FeishuWireRequest | null,
  signal: AbortSignal,
) => Promise<FeishuWireReply>;

export type FeishuAppProbeInput = Readonly<{
  appId: string;
  appSecret: string;
  transport?: FeishuProviderTransport;
  baseUrl?: string;
  signal?: AbortSignal;
}>;

export type FeishuAppProbeResult = Readonly<{
  app_id: string;
  tenant_key: string;
  tenant_name: string | null;
  bot_open_id: string | null;
  bot_name: string | null;
  activate_status: number | null;
}>;

export type LiveFeishuTestOutboundOptions = Readonly<{
  db: SqliteDatabase;
  credentials: FeishuSecretStore;
  transport?: FeishuProviderTransport;
  baseUrl?: string;
}>;

export type LiveFeishuNotificationOptions = Readonly<{
  db: SqliteDatabase;
  credentials: FeishuSecretStore;
  transport?: FeishuProviderTransport;
  baseUrl?: string;
  workbenchBaseUrl?: string;
  messageIds?: Map<string, string>;
}>;

export type LiveFeishuNotificationPort = NotificationPort & Readonly<{
  getMessageId(deliveryKey: string): string | null;
  lookupByMessageId(
    messageId: string,
    scope: Readonly<{ accountId: string; domain: string; connectionId?: string }>,
    signal?: AbortSignal,
  ): Promise<Readonly<{ status: 'delivered' | 'not_delivered' | 'unknown'; message_id: string; evidence?: string }>>;
}>;

export type FeishuCardButtonValue = Readonly<{
  kind: 'patrick_decision_answer';
  work_id: string;
  generation: number;
  question_id: string;
  question_version: number;
  proposal_revision: number;
  options_hash: string;
  option_id: string;
}>;

export type FeishuInteractiveCard = Readonly<{
  config: { wide_screen_mode: boolean };
  header: {
    title: { tag: 'plain_text'; content: string };
    template: 'blue' | 'orange' | 'green' | 'grey';
  };
  elements: ReadonlyArray<Record<string, unknown>>;
}>;

const DEFAULT_API_ORIGIN = 'https://open.feishu.cn';
const ALLOWED_ACCOUNTS_HOSTS = new Set(['accounts.feishu.cn', 'accounts.larksuite.com']);
const ALLOWED_OPEN_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_:-]{1,200}$/u;
const BODY_LIMIT = 64 * 1024;
const HEADER_LIMIT = 16 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

function transportFailure(): Error {
  return new Error('FEISHU_TRANSPORT');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && Buffer.byteLength(value) <= 800
    && Boolean(value.trim()) && !/[\uD800-\uDFFF]/u.test(value);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function selectPublicIpv4(answers: string[]): string {
  if (!Array.isArray(answers) || answers.length === 0 || answers.length > 16) throw transportFailure();
  // IPv4 only. Reject special-purpose / private / loopback / link-local / multicast ranges.
  for (const candidate of answers) {
    if (!isIPv4(candidate)) throw transportFailure();
    const [first, second] = candidate.split('.').map(Number);
    if ([0, 10, 127, 192, 198, 203].includes(first) || first >= 224
      || (first === 100 && second >= 64 && second <= 127)
      || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31)) {
      throw transportFailure();
    }
  }
  return answers[0]!;
}

function isAllowedFeishuPath(pathname: string, search: string, hostKind: 'accounts' | 'open' | 'any'): boolean {
  if ((hostKind === 'accounts' || hostKind === 'any') && pathname === '/oauth/v3/token' && search === '') {
    return true;
  }
  if (hostKind === 'accounts') return false;
  if (pathname === '/open-apis/auth/v3/tenant_access_token/internal' && search === '') return true;
  if (pathname === '/open-apis/tenant/v2/tenant/query' && search === '') return true;
  if (pathname === '/open-apis/bot/v3/info' && search === '') return true;
  if (pathname === '/open-apis/im/v1/messages') {
    if (search === '' || search === '?receive_id_type=open_id' || search === '?receive_id_type=chat_id') return true;
    return false;
  }
  const messageMatch = /^\/open-apis\/im\/v1\/messages\/([A-Za-z0-9_:-]{1,200})$/u.exec(pathname);
  if (messageMatch && search === '') return true;
  return false;
}

function parseNativeTarget(url: string): URL {
  let target: URL;
  try { target = new URL(url); } catch { throw transportFailure(); }
  if (target.protocol !== 'https:' || target.port !== '' || target.username !== '' || target.password !== '') {
    throw transportFailure();
  }
  if (ALLOWED_ACCOUNTS_HOSTS.has(target.hostname)) {
    if (!isAllowedFeishuPath(target.pathname, target.search, 'accounts')) throw transportFailure();
    return target;
  }
  if (ALLOWED_OPEN_HOSTS.has(target.hostname)) {
    if (!isAllowedFeishuPath(target.pathname, target.search, 'open')) throw transportFailure();
    return target;
  }
  throw transportFailure();
}

function closed(resource: ClientRequest | IncomingMessage | TLSSocket, fail: () => void): Promise<void> {
  resource.on('error', fail);
  return new Promise<void>((done) => resource.once('close', done));
}

/**
 * Native HTTPS transport for Feishu Open Platform endpoints.
 * Enforces TLS >= 1.2 with bundled Mozilla roots, strict HTTP parsing,
 * IPv4-only public unicast SSRF filtering, and bounded response buffering.
 */
export function createNativeTransport(): FeishuProviderTransport {
  return async (url, take, signal) => {
    if (signal.aborted) throw transportFailure();
    const target = parseNativeTarget(url);
    let socket: TLSSocket | undefined;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    let failed = false;
    let reply: FeishuWireReply | undefined;
    let requestClose: Promise<void> | undefined;
    let responseClose: Promise<void> | undefined;
    let socketClose: Promise<void> | undefined;
    const chunks: Buffer[] = [];
    const fail = () => {
      failed = true;
      res?.destroy();
      req?.destroy();
      socket?.destroy();
    };
    signal.addEventListener('abort', fail, { once: true });
    const timer = setTimeout(fail, REQUEST_TIMEOUT_MS);
    try {
      const resolved = await dnsLookup(target.hostname, { family: 4, all: true, verbatim: true });
      if (failed) throw transportFailure();
      const address = selectPublicIpv4(resolved.map((entry) => entry.address));
      const dialOptions: ConnectionOptions & { family: 4 } = {
        host: address,
        family: 4,
        port: 443,
        servername: target.hostname,
        rejectUnauthorized: true,
        checkServerIdentity,
        ca: [...rootCertificates],
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2',
      };
      const peer = tlsConnect(dialOptions);
      socket = peer;
      socketClose = closed(peer, fail);
      peer.once('secureConnect', () => {
        try {
          if (failed || signal.aborted || !peer.authorized || peer.remoteAddress !== address
            || peer.remotePort !== 443 || peer.destroyed) {
            throw transportFailure();
          }
          const wire = take(url);
          if (!wire || failed || signal.aborted || peer.destroyed) throw transportFailure();
          const headers: Record<string, string | number> = {
            ...wire.headers,
            connection: 'close',
          };
          if (wire.method === 'POST' || wire.body.byteLength > 0) {
            headers['content-length'] = wire.body.byteLength;
          }
          req = httpRequest({
            hostname: target.hostname,
            path: target.pathname + target.search,
            method: wire.method,
            headers,
            maxHeaderSize: HEADER_LIMIT,
            insecureHTTPParser: false,
            createConnection: () => peer,
          });
          requestClose = closed(req, fail);
          req.maxHeadersCount = 0;
          req.once('upgrade', (incoming) => {
            res = incoming;
            responseClose = closed(incoming, fail);
            fail();
          });
          req.on('information', fail);
          req.once('response', (incoming) => {
            res = incoming;
            responseClose = closed(incoming, fail);
            if (failed) { fail(); return; }
            let bytes = 0;
            incoming.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (failed || bytes > BODY_LIMIT) { fail(); return; }
              chunks.push(chunk);
            });
            incoming.once('aborted', fail);
            incoming.once('end', () => {
              if (failed || !incoming.complete || incoming.rawTrailers.length) { fail(); return; }
              const rawHeaders: [string, string][] = [];
              for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
                rawHeaders.push([incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!]);
              }
              reply = { status: incoming.statusCode ?? 0, headers: rawHeaders, body: Buffer.concat(chunks, bytes) };
              peer.destroy();
            });
          });
          if (wire.body.byteLength > 0) req.end(wire.body);
          else req.end();
        } catch {
          fail();
        }
      });
      await socketClose;
    } catch {
      fail();
    } finally {
      await socketClose;
      await requestClose;
      await responseClose;
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
      for (const chunk of chunks) chunk.fill(0);
    }
    if (!reply || failed || signal.aborted) {
      if (reply?.body instanceof Uint8Array) reply.body.fill(0);
      throw transportFailure();
    }
    return reply;
  };
}

/**
 * Loopback-only HTTP/HTTPS transport for offline integration tests against a
 * local mock Feishu Open API server. Refuses any non-loopback baseUrl.
 */
export function createLoopbackFeishuTransport(baseUrl: string): FeishuProviderTransport {
  let base: URL;
  try { base = new URL(baseUrl); } catch { throw new Error('FEISHU_LOOPBACK_ORIGIN_INVALID'); }
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || !isLoopbackHostname(base.hostname)) {
    throw new Error('FEISHU_LOOPBACK_ORIGIN_INVALID');
  }
  const normalizedBase = base.origin;
  return async (url, take, signal) => {
    if (signal.aborted) throw transportFailure();
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw transportFailure(); }
    if (!isAllowedFeishuPath(parsed.pathname, parsed.search, 'any')) throw transportFailure();
    const wire = take(url);
    if (!wire || signal.aborted) throw transportFailure();
    const target = new URL(parsed.pathname + parsed.search, normalizedBase);
    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
    return await new Promise<FeishuWireReply>((resolve, reject) => {
      let settled = false;
      let req: ClientRequest | undefined;
      let res: IncomingMessage | undefined;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finishError = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        res?.destroy();
        req?.destroy();
        for (const chunk of chunks) chunk.fill(0);
        reject(transportFailure());
      };
      const onAbort = () => finishError();
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(finishError, REQUEST_TIMEOUT_MS);
      const headers: Record<string, string | number> = {
        ...wire.headers,
        connection: 'close',
      };
      if (wire.method === 'POST' || wire.body.byteLength > 0) {
        headers['content-length'] = wire.body.byteLength;
      }
      req = requestFn(target, {
        method: wire.method,
        headers,
        maxHeaderSize: HEADER_LIMIT,
        insecureHTTPParser: false,
      });
      req.on('error', finishError);
      req.once('upgrade', (incoming) => {
        res = incoming;
        finishError();
      });
      req.on('information', finishError);
      req.once('response', (incoming) => {
        res = incoming;
        incoming.on('error', finishError);
        incoming.once('aborted', finishError);
        incoming.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > BODY_LIMIT) { finishError(); return; }
          chunks.push(chunk);
        });
        incoming.once('end', () => {
          if (settled) return;
          if (!incoming.complete || incoming.rawTrailers.length) { finishError(); return; }
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          const rawHeaders: [string, string][] = [];
          for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
            rawHeaders.push([incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!]);
          }
          const body = Buffer.concat(chunks, bytes);
          for (const chunk of chunks) chunk.fill(0);
          resolve({ status: incoming.statusCode ?? 0, headers: rawHeaders, body });
        });
      });
      if (wire.body.byteLength > 0) req.end(wire.body);
      else req.end();
    });
  };
}

function resolveTransportAndOrigin(options: { transport?: FeishuProviderTransport; baseUrl?: string }): {
  transport: FeishuProviderTransport;
  apiOrigin: string;
} {
  if (options.transport) {
    if (options.baseUrl) {
      let parsed: URL;
      try { parsed = new URL(options.baseUrl); } catch { throw new Error('FEISHU_BASE_URL_INVALID'); }
      return { transport: options.transport, apiOrigin: parsed.origin };
    }
    return { transport: options.transport, apiOrigin: DEFAULT_API_ORIGIN };
  }
  if (options.baseUrl) {
    let parsed: URL;
    try { parsed = new URL(options.baseUrl); } catch { throw new Error('FEISHU_BASE_URL_INVALID'); }
    if (parsed.protocol === 'https:' && ALLOWED_OPEN_HOSTS.has(parsed.hostname) && parsed.port === '') {
      return { transport: createNativeTransport(), apiOrigin: parsed.origin };
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHostname(parsed.hostname)) {
      return { transport: createLoopbackFeishuTransport(parsed.origin), apiOrigin: parsed.origin };
    }
    throw new Error('FEISHU_BASE_URL_INVALID');
  }
  return { transport: createNativeTransport(), apiOrigin: DEFAULT_API_ORIGIN };
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function parseJsonReply(reply: FeishuWireReply): { status: number; json: Record<string, unknown> | null } {
  try {
    const parsed: unknown = JSON.parse(decodeUtf8(reply.body));
    return { status: reply.status, json: isRecord(parsed) ? parsed : null };
  } catch {
    return { status: reply.status, json: null };
  } finally {
    if (reply.body instanceof Uint8Array) reply.body.fill(0);
  }
}

async function sendJsonRequest(
  transport: FeishuProviderTransport,
  url: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | null,
  bearer: string | undefined,
  signal: AbortSignal,
  beforeSend?: () => void,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { 'accept-encoding': 'identity' };
  let payload = Buffer.alloc(0);
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    payload = Buffer.from(JSON.stringify(body ?? {}));
  }
  if (bearer !== undefined) {
    headers.authorization = `Bearer ${bearer}`;
  }
  const wire: FeishuWireRequest = Object.freeze({ method, headers: Object.freeze(headers), body: payload });
  let taken = false;
  try {
    const reply = await transport(url, (preparedUrl) => {
      if (taken || preparedUrl !== url || signal.aborted) return null;
      taken = true;
      beforeSend?.();
      return wire;
    }, signal);
    return parseJsonReply(reply);
  } finally {
    payload.fill(0);
  }
}

async function fetchTenantAccessToken(
  transport: FeishuProviderTransport,
  apiOrigin: string,
  appId: string,
  appSecret: string,
  signal: AbortSignal,
): Promise<string> {
  const url = `${apiOrigin}/open-apis/auth/v3/tenant_access_token/internal`;
  const { status, json } = await sendJsonRequest(
    transport,
    url,
    'POST',
    { app_id: appId, app_secret: appSecret },
    undefined,
    signal,
  );
  if (status !== 200 || !json || json.code !== 0) {
    throw new Error('FEISHU_TENANT_TOKEN_FAILED');
  }
  const token = typeof json.tenant_access_token === 'string'
    ? json.tenant_access_token
    : typeof json.access_token === 'string'
      ? json.access_token
      : '';
  if (!token.trim() || token.length > 32 * 1024) {
    throw new Error('FEISHU_TENANT_TOKEN_FAILED');
  }
  return token;
}

/**
 * Probes live Feishu app credentials by exchanging them for a tenant_access_token
 * and querying tenant + bot metadata to resolve the authoritative tenant_key.
 */
export async function probeFeishuApp(input: FeishuAppProbeInput): Promise<FeishuAppProbeResult> {
  const appId = input.appId.trim();
  const appSecret = input.appSecret;
  if (!isIdentifier(appId) || typeof appSecret !== 'string' || !appSecret.trim() || appSecret.length > 1024) {
    throw new Error('FEISHU_PROBE_INVALID_INPUT');
  }
  const { transport, apiOrigin } = resolveTransportAndOrigin(input);
  const deadline = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), REQUEST_TIMEOUT_MS);
  try {
    const token = await fetchTenantAccessToken(transport, apiOrigin, appId, appSecret, signal);

    let tenantKey = '';
    let tenantName: string | null = null;
    try {
      const tenantRes = await sendJsonRequest(
        transport,
        `${apiOrigin}/open-apis/tenant/v2/tenant/query`,
        'GET',
        null,
        token,
        signal,
      );
      if (tenantRes.status === 200 && tenantRes.json && tenantRes.json.code === 0) {
        const data = isRecord(tenantRes.json.data) ? tenantRes.json.data : null;
        const tenant = data && isRecord(data.tenant) ? data.tenant : data;
        if (tenant && typeof tenant.tenant_key === 'string' && isIdentifier(tenant.tenant_key)) {
          tenantKey = tenant.tenant_key.trim();
        }
        if (tenant && typeof tenant.name === 'string' && tenant.name.trim()) {
          tenantName = tenant.name.trim();
        }
      }
    } catch {
      // Allow bot info fallback if tenant endpoint is unreachable or unavailable.
    }

    let botOpenId: string | null = null;
    let botName: string | null = null;
    let activateStatus: number | null = null;
    try {
      const botRes = await sendJsonRequest(
        transport,
        `${apiOrigin}/open-apis/bot/v3/info`,
        'GET',
        null,
        token,
        signal,
      );
      if (botRes.status === 200 && botRes.json && botRes.json.code === 0) {
        const container = isRecord(botRes.json.bot)
          ? botRes.json.bot
          : isRecord(botRes.json.data) && isRecord(botRes.json.data.bot)
            ? botRes.json.data.bot
            : isRecord(botRes.json.data)
              ? botRes.json.data
              : null;
        if (container) {
          if (typeof container.open_id === 'string' && isIdentifier(container.open_id)) {
            botOpenId = container.open_id.trim();
          }
          if (typeof container.app_name === 'string' && container.app_name.trim()) {
            botName = container.app_name.trim();
          }
          if (typeof container.activate_status === 'number' && Number.isSafeInteger(container.activate_status)) {
            activateStatus = container.activate_status;
          }
          if (!tenantKey && typeof container.tenant_key === 'string' && isIdentifier(container.tenant_key)) {
            tenantKey = container.tenant_key.trim();
          }
        }
      }
    } catch {
      // Bot info is supplementary once tenant_key is resolved.
    }

    if (!tenantKey || tenantKey === 'pending-tenant') {
      throw new Error('FEISHU_TENANT_KEY_MISSING');
    }

    return Object.freeze({
      app_id: appId,
      tenant_key: tenantKey,
      tenant_name: tenantName,
      bot_open_id: botOpenId,
      bot_name: botName,
      activate_status: activateStatus,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live T10/T20 Feishu outbound test adapter backed by `attemptFeishuConnectionTest`
 * and the configured HTTPS/loopback transport.
 */
export function createLiveFeishuTestOutbound(options: LiveFeishuTestOutboundOptions): FeishuTestOutbound {
  const { db, credentials } = options;
  const { transport } = resolveTransportAndOrigin(options);
  return Object.freeze({
    async sendTest(test, signal, beforeSend) {
      const secret = credentials.resolve(test.credential_ref);
      if (!secret) return { state: 'unknown' } as const;
      try {
        const binding = db.prepare(`SELECT chat_id FROM channel_bindings
          WHERE binding_id = ? AND connection_id = ? AND account_id = ? AND data_domain = ?`).get(
          test.binding_id,
          test.connection_id,
          test.account_id,
          test.data_domain,
        ) as { chat_id: string } | undefined;
        if (!binding?.chat_id) return { state: 'unknown' } as const;
        const authorize = () => {
          try {
            beforeSend();
            return true;
          } catch {
            return false;
          }
        };
        return await attemptFeishuConnectionTest({
          appId: test.app_id,
          secret,
          openId: test.destination,
          chatId: binding.chat_id,
          tenantKey: test.tenant_key,
          testId: test.test_id,
          signal,
          authorizeOAuth: authorize,
          authorizeMessage: authorize,
        }, transport);
      } finally {
        secret.fill(0);
      }
    },
  });
}

type QuestionBindingSnapshot = {
  question_id: string;
  question_version: number;
  work_id: string;
  generation: number;
  proposal_revision: number;
  options_hash: string;
  options_json: string;
};

type QuestionContextSnapshot = {
  title: string | null;
  summary: string | null;
  recommendation: string | null;
  basis_summary: string | null;
  source_locator: string | null;
};

export function buildFeishuNotificationCard(input: {
  kind: 'decision' | 'blocker' | 'delivered' | 'progress';
  objectId: string;
  eventVersion: number;
  question?: QuestionBindingSnapshot | null;
  context?: QuestionContextSnapshot | null;
  prNumber?: number | null;
  prBranch?: string | null;
  workbenchBaseUrl?: string;
}): FeishuInteractiveCard {
  const linkBase = input.workbenchBaseUrl?.replace(/\/+$/u, '');
  if (input.kind === 'decision' && input.question) {
    const options = JSON.parse(input.question.options_json) as QuestionOption[];
    const title = input.context?.title?.trim() || `PAtrick 决策请求 · ${input.question.question_id}`;
    const lines: string[] = [];
    if (input.context?.summary?.trim()) lines.push(input.context.summary.trim());
    if (input.context?.recommendation?.trim()) lines.push(`**建议方案**：${input.context.recommendation.trim()}`);
    if (input.context?.source_locator?.trim()) lines.push(`**来源**：\`${input.context.source_locator.trim()}\``);
    if (input.context?.basis_summary?.trim()) lines.push(`**判断依据**：${input.context.basis_summary.trim()}`);
    if (lines.length === 0) {
      lines.push(`工作项 \`${input.question.work_id}\` 需要你确认下一步方案。`);
    }
    const buttons = options.map((option, idx) => {
      const value: FeishuCardButtonValue = {
        kind: 'patrick_decision_answer',
        work_id: input.question!.work_id,
        generation: input.question!.generation,
        question_id: input.question!.question_id,
        question_version: input.question!.question_version,
        proposal_revision: input.question!.proposal_revision,
        options_hash: input.question!.options_hash,
        option_id: option.option_id,
      };
      return {
        tag: 'button',
        text: { tag: 'plain_text', content: `${option.option_id}. ${option.label}` },
        type: idx === 0 ? 'primary' : 'default',
        value,
      };
    });
    const elements: Record<string, unknown>[] = [
      { tag: 'markdown', content: lines.join('\n\n') },
      { tag: 'hr' },
    ];
    if (buttons.length > 0) {
      elements.push({ tag: 'action', actions: buttons });
    }
    const noteParts = [`Work ${input.question.work_id}`, `Question ${input.question.question_id}`, `Rev ${input.question.proposal_revision}`];
    if (linkBase) noteParts.push(`${linkBase}/decisions`);
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: noteParts.join(' · ') }],
    });
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: title.slice(0, 120) }, template: 'blue' },
      elements,
    };
  }

  if (input.kind === 'blocker') {
    const lines = [
      `工作项 \`${input.objectId}\`（修订 ${input.eventVersion}）当前受阻，需要你的处理或授权。`,
      ...(linkBase ? [`前往工作台查看详情：${linkBase}/work/${encodeURIComponent(input.objectId)}`] : []),
    ];
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: `PAtrick 工作受阻 · ${input.objectId}`.slice(0, 120) }, template: 'orange' },
      elements: [
        { tag: 'markdown', content: lines.join('\n\n') },
        { tag: 'note', elements: [{ tag: 'plain_text', content: `Blocker · ${input.objectId} · v${input.eventVersion}` }] },
      ],
    };
  }

  if (input.kind === 'delivered') {
    const lines = [
      `工作项 \`${input.objectId}\`（修订 ${input.eventVersion}）已完成交付。`,
      ...(input.prNumber ? [`Pull Request: #${input.prNumber}`] : []),
      ...(input.prBranch ? [`分支：\`${input.prBranch}\``] : []),
      ...(linkBase ? [`前往工作台查看结果：${linkBase}/work/${encodeURIComponent(input.objectId)}`] : []),
    ];
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: `PAtrick 工作已交付 · ${input.objectId}`.slice(0, 120) }, template: 'green' },
      elements: [
        { tag: 'markdown', content: lines.join('\n\n') },
        { tag: 'note', elements: [{ tag: 'plain_text', content: `Delivered · ${input.objectId} · v${input.eventVersion}` }] },
      ],
    };
  }

  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: `PAtrick 进度更新 · ${input.objectId}`.slice(0, 120) }, template: 'grey' },
    elements: [
      { tag: 'markdown', content: `工作项 \`${input.objectId}\`（修订 ${input.eventVersion}）状态已更新。` },
    ],
  };
}

type ConnectionLookupRow = {
  connection_id: string;
  app_id: string;
  tenant_key: string;
  credential_ref: string;
  owner_open_id: string | null;
  chat_id: string | null;
  status: string;
  transport_mode: string;
};

type IntentLookupRow = {
  intent_id: string;
  account_id: string;
  data_domain: string;
  object_id: string;
  event_version: number;
  kind: 'decision' | 'blocker' | 'delivered' | 'progress';
};

function readQuestionContext(db: SqliteDatabase, questionId: string, questionVersion: number): QuestionContextSnapshot | null {
  try {
    const row = db.prepare(`SELECT title, summary, recommendation, basis_summary, source_locator
      FROM question_context WHERE question_id = ? AND question_version = ?`).get(
      questionId,
      questionVersion,
    ) as QuestionContextSnapshot | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

function readDeliveredPrSummary(db: SqliteDatabase, accountId: string, domain: string, workId: string): {
  prNumber: number | null;
  prBranch: string | null;
} {
  try {
    const row = db.prepare(`SELECT r.remote_number, i.branch
      FROM effect_intents i
      JOIN effect_receipts r ON r.intent_id = i.intent_id
      WHERE i.account_id = ? AND i.data_domain = ? AND i.work_id = ? AND r.status = 'verified'
      ORDER BY r.updated_at DESC LIMIT 1`).get(accountId, domain, workId) as {
      remote_number: number | null;
      branch: string | null;
    } | undefined;
    return { prNumber: row?.remote_number ?? null, prBranch: row?.branch ?? null };
  } catch {
    return { prNumber: null, prBranch: null };
  }
}

function loadReadyConnection(
  db: SqliteDatabase,
  accountId: string,
  domain: string,
  destinationOrConnectionId?: string,
): ConnectionLookupRow | undefined {
  if (destinationOrConnectionId) {
    const byId = db.prepare(`SELECT connection_id, app_id, tenant_key, credential_ref, owner_open_id, chat_id, status, transport_mode
      FROM channel_connections
      WHERE connection_id = ? AND account_id = ? AND data_domain = ? AND status = 'ready' AND transport_mode = 'active'`).get(
      destinationOrConnectionId,
      accountId,
      domain,
    ) as ConnectionLookupRow | undefined;
    if (byId) return byId;
  }
  return db.prepare(`SELECT connection_id, app_id, tenant_key, credential_ref, owner_open_id, chat_id, status, transport_mode
    FROM channel_connections
    WHERE account_id = ? AND data_domain = ? AND status = 'ready' AND transport_mode = 'active'
    ORDER BY updated_at DESC LIMIT 1`).get(accountId, domain) as ConnectionLookupRow | undefined;
}

/**
 * Live Feishu implementation of `NotificationPort` (`send` + `lookup`).
 * Formats interactive decision cards (binding `question_id`, `proposal_revision`, `options_hash`),
 * blocker alerts, and delivery notifications, and supports delivery readback by `message_id`.
 */
export function createLiveFeishuNotificationPort(options: LiveFeishuNotificationOptions): LiveFeishuNotificationPort {
  const { db, credentials, workbenchBaseUrl } = options;
  const { transport, apiOrigin } = resolveTransportAndOrigin(options);
  const sentMessages = options.messageIds ?? new Map<string, string>();
  const sentConnections = new Map<string, string>();

  async function lookupMessageOnFeishu(
    connection: ConnectionLookupRow,
    messageId: string,
    signal: AbortSignal,
  ): Promise<'delivered' | 'not_delivered' | 'unknown'> {
    if (!MESSAGE_ID_PATTERN.test(messageId)) return 'unknown';
    const secretBytes = credentials.resolve(connection.credential_ref);
    if (!secretBytes) return 'unknown';
    let appSecret = '';
    try {
      appSecret = decodeUtf8(secretBytes);
      const token = await fetchTenantAccessToken(transport, apiOrigin, connection.app_id, appSecret, signal);
      const reply = await sendJsonRequest(
        transport,
        `${apiOrigin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        'GET',
        null,
        token,
        signal,
      );
      if (reply.status === 404) return 'not_delivered';
      if (reply.status !== 200 || !reply.json) return 'unknown';
      if (reply.json.code === 0) {
        const data = isRecord(reply.json.data) ? reply.json.data : null;
        if (data && Array.isArray(data.items)) {
          const matched = data.items.find((item) => isRecord(item) && item.message_id === messageId);
          if (matched && isRecord(matched) && matched.deleted !== true) return 'delivered';
          return 'not_delivered';
        }
        if (data && data.message_id === messageId && data.deleted !== true) return 'delivered';
        return 'not_delivered';
      }
      if (reply.json.code === 230001 || reply.json.code === 230011) return 'not_delivered';
      return 'unknown';
    } catch {
      return 'unknown';
    } finally {
      appSecret = '';
      secretBytes.fill(0);
    }
  }

  return Object.freeze({
    getMessageId(deliveryKey: string): string | null {
      return sentMessages.get(deliveryKey) ?? null;
    },

    async lookupByMessageId(messageId, scope, callerSignal) {
      if (!MESSAGE_ID_PATTERN.test(messageId)) {
        return { status: 'unknown' as const, message_id: messageId };
      }
      const connection = loadReadyConnection(db, scope.accountId, scope.domain, scope.connectionId);
      if (!connection) {
        return { status: 'unknown' as const, message_id: messageId };
      }
      const deadline = new AbortController();
      const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
      const timer = setTimeout(() => deadline.abort(), REQUEST_TIMEOUT_MS);
      try {
        const status = await lookupMessageOnFeishu(connection, messageId, signal);
        return status === 'delivered'
          ? { status, message_id: messageId, evidence: `feishu:${messageId}` }
          : status === 'not_delivered'
            ? { status, message_id: messageId, evidence: `feishu_missing:${messageId}` }
            : { status, message_id: messageId };
      } finally {
        clearTimeout(timer);
      }
    },

    async send(delivery, beforeSend, signal) {
      const connection = loadReadyConnection(db, delivery.accountId, delivery.domain, delivery.destination);
      if (!connection || !connection.owner_open_id) {
        return { outcome: 'unknown' } as const;
      }
      const intent = db.prepare(`SELECT intent_id, account_id, data_domain, object_id, event_version, kind
        FROM notification_intents WHERE intent_id = ? AND account_id = ? AND data_domain = ?`).get(
        delivery.deliveryKey,
        delivery.accountId,
        delivery.domain,
      ) as IntentLookupRow | undefined;

      const objectId = intent?.object_id ?? delivery.deliveryKey;
      const eventVersion = intent?.event_version ?? 0;
      let question: QuestionBindingSnapshot | null = null;
      let context: QuestionContextSnapshot | null = null;
      if (delivery.kind === 'decision' && intent) {
        question = (db.prepare(`SELECT question_id, question_version, work_id, generation, proposal_revision, options_hash, options_json
          FROM question_bindings
          WHERE account_id = ? AND data_domain = ? AND question_id = ? AND question_version = ?`).get(
          delivery.accountId,
          delivery.domain,
          intent.object_id,
          intent.event_version,
        ) as QuestionBindingSnapshot | undefined) ?? null;
        if (question) {
          context = readQuestionContext(db, question.question_id, question.question_version);
        }
      }
      const pr = delivery.kind === 'delivered' && intent
        ? readDeliveredPrSummary(db, delivery.accountId, delivery.domain, intent.object_id)
        : { prNumber: null, prBranch: null };

      const card = buildFeishuNotificationCard({
        kind: delivery.kind,
        objectId,
        eventVersion,
        question,
        context,
        prNumber: pr.prNumber,
        prBranch: pr.prBranch,
        workbenchBaseUrl,
      });

      const secretBytes = credentials.resolve(connection.credential_ref);
      if (!secretBytes) return { outcome: 'unknown' } as const;
      let appSecret = '';
      try {
        appSecret = decodeUtf8(secretBytes);
        const token = await fetchTenantAccessToken(transport, apiOrigin, connection.app_id, appSecret, signal);
        const uuid = `ntf_${createHash('sha256').update(delivery.deliveryKey).digest('hex').slice(0, 36)}`;
        const reply = await sendJsonRequest(
          transport,
          `${apiOrigin}/open-apis/im/v1/messages?receive_id_type=open_id`,
          'POST',
          {
            receive_id: connection.owner_open_id,
            msg_type: 'interactive',
            content: JSON.stringify(card),
            uuid,
          },
          token,
          signal,
          beforeSend,
        );
        if (reply.status !== 200 || !reply.json) {
          return { outcome: 'unknown' } as const;
        }
        if (reply.json.code !== 0) {
          const code = typeof reply.json.code === 'number' ? reply.json.code : 'rejected';
          return { outcome: 'not_delivered', deliveryKey: delivery.deliveryKey, evidence: `feishu_error:${code}` } as const;
        }
        const data = isRecord(reply.json.data) ? reply.json.data : null;
        const messageId = typeof data?.message_id === 'string' && MESSAGE_ID_PATTERN.test(data.message_id)
          ? data.message_id
          : null;
        if (!messageId) {
          return { outcome: 'unknown' } as const;
        }
        sentMessages.set(delivery.deliveryKey, messageId);
        sentConnections.set(delivery.deliveryKey, connection.connection_id);
        return {
          outcome: 'delivered',
          deliveryKey: delivery.deliveryKey,
          evidence: `feishu:${messageId}`,
        } as const;
      } finally {
        appSecret = '';
        secretBytes.fill(0);
      }
    },

    async lookup(delivery, signal) {
      const messageId = sentMessages.get(delivery.deliveryKey);
      if (!messageId) return { outcome: 'unknown' } as const;
      const connection = loadReadyConnection(db, delivery.accountId, delivery.domain, sentConnections.get(delivery.deliveryKey));
      if (!connection) return { outcome: 'unknown' } as const;
      const status = await lookupMessageOnFeishu(connection, messageId, signal);
      if (status === 'delivered') {
        return { outcome: 'delivered', deliveryKey: delivery.deliveryKey, evidence: `feishu:${messageId}` } as const;
      }
      if (status === 'not_delivered') {
        return { outcome: 'not_delivered', deliveryKey: delivery.deliveryKey, evidence: `feishu_missing:${messageId}` } as const;
      }
      return { outcome: 'unknown' } as const;
    },
  });
}
