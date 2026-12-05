import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { canonicalPayload, type Json } from '@patrick/contracts';
import { createCredentialStore } from '@patrick/host';
import { createLocalHubPort, encodeHubAnswer } from '@patrick/integrations/autoloop/answers';
import { openDatabase, type SqliteDatabase } from '@patrick/storage';
import { issueCallerSession, mountAuthRoutes, runWithAuth, validateBrowserAuthority } from '../../apps/service/src/auth.js';
import { mountControlRoutes } from '../../apps/service/src/control.js';
import { createTaskLifetime } from '../../apps/service/src/lifecycle.js';
import { mountFeishuRoutes } from '../../apps/service/src/routes/feishu.js';
import { mountSettingsRoutes } from '../../apps/service/src/routes/settings.js';
import { builtinSettingsHandlers } from '../../apps/service/src/settings/builtin.js';
import { createSettingsChanges } from '../../apps/service/src/settings/changes.js';
import { createAnswerGate } from '../../packages/domain/src/answer-gate.js';
import { createNotifications } from '../../packages/domain/src/notifications.js';
import {
  closeSupervisedSocket,
  feishuConnectionId,
  openSupervisedSocket,
} from '../../packages/integrations/feishu/connection.js';
import {
  createLiveFeishuNotificationPort,
  createLiveFeishuTestOutbound,
  createLoopbackFeishuTransport,
  createNativeTransport,
  probeFeishuApp,
  type FeishuCardButtonValue,
} from '../../packages/integrations/feishu/live-adapter.js';
import {
  createFeishuWsReceiver,
  createLoopbackWsClientFactory,
} from '../../packages/integrations/feishu/ws-receiver.js';

const STAMP = '2026-11-20T09:00:00.000Z';
const TEST_PREVIEW = 'PAtrick 连接测试，不含业务资料。';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type RecordedMessage = {
  message_id: string;
  receive_id: string;
  msg_type: string;
  content: string;
  uuid?: string;
};

/** Minimal RFC 6455 WebSocket + Feishu Open API loopback mock server (zero external deps). */
async function startMockFeishuServer(config: {
  validAppId: string;
  validSecrets: Set<string>;
  tenantKey: string;
  tenantName?: string;
  botOpenId?: string;
  botName?: string;
  chatId: string;
}) {
  const sentMessages = new Map<string, RecordedMessage>();
  const oauthRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const wsSockets = new Set<Duplex>();
  const pendingAcks = new Map<string, (result: unknown) => void>();
  let messageSeq = 0;
  let reqSeq = 0;

  function encodeWsTextFrame(text: string): Buffer {
    const payload = Buffer.from(text, 'utf8');
    const len = payload.byteLength;
    if (len < 126) {
      return Buffer.concat([Buffer.from([0x81, len]), payload]);
    }
    if (len < 65536) {
      const header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
      return Buffer.concat([header, payload]);
    }
    const header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    return Buffer.concat([header, payload]);
  }

  function decodeWsFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; remaining: Buffer } {
    const frames: Array<{ opcode: number; payload: Buffer }> = [];
    let offset = 0;
    while (offset + 2 <= buffer.length) {
      const first = buffer[offset]!;
      const second = buffer[offset + 1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let cursor = offset + 2;
      if (length === 126) {
        if (cursor + 2 > buffer.length) break;
        length = buffer.readUInt16BE(cursor);
        cursor += 2;
      } else if (length === 127) {
        if (cursor + 8 > buffer.length) break;
        length = Number(buffer.readBigUInt64BE(cursor));
        cursor += 8;
      }
      const maskBytes = masked ? 4 : 0;
      if (cursor + maskBytes + length > buffer.length) break;
      const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
      cursor += maskBytes;
      const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ mask[i % 4]!;
        }
      }
      frames.push({ opcode, payload });
      offset = cursor + length;
    }
    return { frames, remaining: buffer.subarray(offset) };
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(data.byteLength),
      connection: 'close',
    });
    res.end(data);
  }

  const validBearer = 't-mock-tenant-token-live';

  const server = createServer((req, res) => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const body = await readBody(req);
        oauthRequests.push({ path: parsed.pathname, body });
        if (body.app_id === config.validAppId && typeof body.app_secret === 'string' && config.validSecrets.has(body.app_secret)) {
          sendJson(res, 200, { code: 0, msg: 'ok', tenant_access_token: validBearer, expire: 7200 });
        } else {
          sendJson(res, 200, { code: 10003, msg: 'invalid app credentials' });
        }
        return;
      }

      if (req.method === 'POST' && parsed.pathname === '/oauth/v3/token') {
        const body = await readBody(req);
        oauthRequests.push({ path: parsed.pathname, body });
        if (body.client_id === config.validAppId && typeof body.client_secret === 'string' && config.validSecrets.has(body.client_secret)) {
          sendJson(res, 200, { code: 0, token_type: 'Bearer', access_token: validBearer, expires_in: 7200 });
        } else {
          sendJson(res, 200, { code: 10003, msg: 'invalid client credentials' });
        }
        return;
      }

      if (req.headers.authorization !== `Bearer ${validBearer}`) {
        sendJson(res, 401, { code: 99991663, msg: 'unauthorized' });
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/open-apis/tenant/v2/tenant/query') {
        sendJson(res, 200, {
          code: 0,
          data: {
            tenant: {
              tenant_key: config.tenantKey,
              name: config.tenantName ?? 'PAtrick Test Workspace',
            },
          },
        });
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/open-apis/bot/v3/info') {
        sendJson(res, 200, {
          code: 0,
          bot: {
            app_name: config.botName ?? 'PAtrick Bot',
            open_id: config.botOpenId ?? 'ou_bot_mock',
            activate_status: 2,
          },
        });
        return;
      }

      if (req.method === 'POST' && parsed.pathname === '/open-apis/im/v1/messages') {
        const body = await readBody(req);
        messageSeq += 1;
        const messageId = `om_live_${messageSeq}`;
        const record: RecordedMessage = {
          message_id: messageId,
          receive_id: String(body.receive_id ?? ''),
          msg_type: String(body.msg_type ?? ''),
          content: String(body.content ?? ''),
          uuid: typeof body.uuid === 'string' ? body.uuid : undefined,
        };
        sentMessages.set(messageId, record);
        sendJson(res, 200, {
          code: 0,
          data: {
            message_id: messageId,
            chat_id: config.chatId,
            sender: {
              id: config.validAppId,
              id_type: 'app_id',
              sender_type: 'app',
              tenant_key: config.tenantKey,
            },
          },
        });
        return;
      }

      const lookupMatch = /^\/open-apis\/im\/v1\/messages\/([A-Za-z0-9_:-]+)$/u.exec(parsed.pathname);
      if (req.method === 'GET' && lookupMatch) {
        const id = lookupMatch[1]!;
        const found = sentMessages.get(id);
        if (!found) {
          sendJson(res, 404, { code: 230011, msg: 'message not found' });
          return;
        }
        sendJson(res, 200, {
          code: 0,
          data: {
            items: [{
              message_id: found.message_id,
              msg_type: found.msg_type,
              deleted: false,
            }],
          },
        });
        return;
      }

      sendJson(res, 404, { code: 404, msg: 'not found' });
    })();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsSockets.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const decoded = decodeWsFrames(buffer);
      buffer = Buffer.from(decoded.remaining);
      for (const frame of decoded.frames) {
        if (frame.opcode === 0x8) {
          socket.end();
        } else if (frame.opcode === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, frame.payload.length]), frame.payload]));
        } else if (frame.opcode === 0x1) {
          try {
            const parsed = JSON.parse(frame.payload.toString('utf8')) as { type?: string; request_id?: string; result?: unknown };
            if (parsed.type === 'ack' && parsed.request_id) {
              const resolver = pendingAcks.get(parsed.request_id);
              if (resolver) {
                pendingAcks.delete(parsed.request_id);
                resolver(parsed.result);
              }
            }
          } catch {
            // ignore malformed ack
          }
        }
      }
    });
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => wsSockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  function pushWsEvent(type: 'im.message.receive_v1' | 'card.action.trigger', payload: unknown): Promise<unknown> {
    const socket = [...wsSockets][0];
    if (!socket) throw new Error('MOCK_WS_CLIENT_NOT_CONNECTED');
    const requestId = `ws_req_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(requestId);
        reject(new Error('MOCK_WS_ACK_TIMEOUT'));
      }, 5000);
      pendingAcks.set(requestId, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      socket.write(encodeWsTextFrame(JSON.stringify({ type, request_id: requestId, payload })));
    });
  }

  return {
    baseUrl,
    wsUrl,
    sentMessages,
    oauthRequests,
    pushWsEvent,
    async close() {
      for (const socket of wsSockets) socket.destroy();
      wsSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function applySettingsChangeWithOrigin(app: Hono, options: {
  origin: string;
  rpId: string;
  authorization: string;
  draft: Json;
  id: string;
  expectedRevision?: number | null;
}) {
  const { origin, rpId, authorization, draft, id, expectedRevision = null } = options;
  const post = (path: string, payload: Json, clientRequestId: string, expected: number | null) =>
    app.request(`${origin}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        payload,
        payload_hash: sha256(canonicalPayload(payload)),
        client_request_id: clientRequestId,
        expected_revision: expected,
      }),
    });
  const validation = await post('/settings/validations', draft, `validate-${id}`, expectedRevision);
  if (validation.status !== 200) return { validation };
  const { data: { validation_id, valid } } = await validation.clone().json() as {
    data: { validation_id: string; valid: boolean };
  };
  if (!valid) return { validation, valid: false as const };
  const challenge = await app.request(`${origin}/api/v1/auth/challenge`, {
    method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ rp_id: rpId }),
  });
  const { challenge_id } = await challenge.json() as { challenge_id: string };
  const staged = await post('/settings/control-proposals', { draft, validation_id, challenge_id }, `prepare-${id}`, expectedRevision);
  if (staged.status !== 200) return { validation, staged };
  const { data: { proposal_id, proposal_hash, base_revision } } = await staged.json() as {
    data: { proposal_id: string; proposal_hash: string; base_revision: number };
  };
  const confirmed = await app.request(`${origin}/api/v1/control-proposals/${proposal_id}/confirm`, {
    method: 'POST',
    headers: { authorization, origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      payload: { proposal_hash, challenge_id },
      payload_hash: sha256(canonicalPayload({ proposal_hash, challenge_id })),
      client_request_id: `confirm-${id}`,
      expected_revision: base_revision,
    }),
  });
  if (confirmed.status !== 202) return { validation, staged, confirmed };
  const accepted = await confirmed.json() as { receipt_url: string };
  const control = await app.request(`${origin}${accepted.receipt_url}`, { headers: { authorization } });
  const { data: { control_receipt_id } } = await control.json() as { data: { control_receipt_id: string } };
  const applied = await post('/settings/changes', { draft, validation_id, control_receipt_id }, `apply-${id}`, expectedRevision);
  if (applied.status !== 202) return { validation, staged, confirmed, applied };
  const receiptUrl = (await applied.clone().json() as { receipt_url: string }).receipt_url;
  const receipt = await app.request(`${origin}${receiptUrl}`, { headers: { authorization } });
  return { validation, staged, confirmed, applied, receipt };
}

function seedWorkAndQuestionBasis(db: SqliteDatabase, input: {
  accountId: string;
  domain: string;
  workId: string;
  generation: number;
  nowIso: string;
}) {
  db.prepare(`INSERT OR IGNORE INTO mandate_types (
    type_id, account_id, data_domain, actions_json, resources_json, effects_json, domains_json, risk, level,
    budget_micros, config_version, schema_version, created_at
  ) VALUES ('default-work', ?, ?, '["judge","collect","publish_pr"]', '["work"]', '["publish_pr"]', ?, 'low', 'L1',
    50000000, 1, '1.0', ?)`).run(input.accountId, input.domain, JSON.stringify([input.domain]), input.nowIso);
  db.prepare(`INSERT INTO mandates (
    mandate_id, type_id, account_id, data_domain, status, actions_json, resources_json, effects_json, domains_json,
    risk, level, budget_micros, expires_at, revision, scope_hash, config_version, schema_version, created_at, updated_at
  ) VALUES ('mandate-live', 'default-work', ?, ?, 'active', '["judge","collect","publish_pr"]', '["work"]',
    '["publish_pr"]', ?, 'low', 'L1', 50000000, '2027-12-31T00:00:00.000Z', 1, ?, 1, '1.0', ?, ?)`).run(
    input.accountId,
    input.domain,
    JSON.stringify([input.domain]),
    sha256('mandate-live-scope'),
    input.nowIso,
    input.nowIso,
  );
  db.prepare(`INSERT INTO work_generations (
    work_id, generation, account_id, data_domain, mandate_id, root_id, phase, next_action,
    control_state, awaiting_answer, evidence_ready, attempt_closed, process_tree_stopped, effects_reconciled,
    current_attempt_id, schema_version, revision, created_at, updated_at
  ) VALUES (?, ?, ?, ?, 'mandate-live', 'work:rev-live', 'judgment', 'judge',
    'running', 0, 0, 1, 1, 1, NULL, '1.0', 1, ?, ?)`).run(
    input.workId,
    input.generation,
    input.accountId,
    input.domain,
    input.nowIso,
    input.nowIso,
  );
  db.prepare(`INSERT INTO judgment_bases (
    work_id, generation, account_id, data_domain, basis_hash, standards_json,
    external_method_id, external_method_revision, evidence_watermark, created_at
  ) VALUES (?, ?, ?, ?, ?, '[]', 'method-live', 'rev-1', 0, ?)`).run(
    input.workId,
    input.generation,
    input.accountId,
    input.domain,
    sha256('judgment-basis-live'),
    input.nowIso,
  );
}

test('unconfigured Feishu stays optional with zero errors across routes, receiver, and notification port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'patrick-feishu-unconfigured-'));
  const db = openDatabase(join(root, 'local.sqlite'));
  const hub = createLocalHubPort(join(root, 'hub.sqlite'));
  const now = () => new Date(STAMP);
  const credentials = createCredentialStore(join(root, 'credentials'), now);
  const lifetime = createTaskLifetime();
  try {
    db.prepare("INSERT INTO accounts VALUES ('owner', 1, 1, ?)").run(STAMP);
    const session = issueCallerSession(db, {
      accountId: 'owner',
      callerId: 'web',
      domain: 'personal',
      permissions: ['owner'],
    }, now, credentials);
    const localOrigin = 'http://127.0.0.1:7777';
    const authority = validateBrowserAuthority({ origin: localOrigin, rpId: '127.0.0.1' }, true, true);
    const app = new Hono();
    app.use('*', (_c, next) => runWithAuth({
      db,
      credentials,
      now,
      browserAuthority: authority,
      localControlTrust: true,
    }, next));
    mountFeishuRoutes(app, () => ({
      db,
      now,
      hub,
      feishuCredentials: credentials,
      feishuOutboundLifetime: lifetime,
    }));

    const statusRes = await app.request(`${localOrigin}/api/v1/channels/feishu`, {
      headers: { authorization: session.authorization },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ data: { status: 'not_configured', connection_id: null } });

    const bindingRes = await app.request(`${localOrigin}/api/v1/channels/feishu/bindings/current`, {
      headers: { authorization: session.authorization, origin: localOrigin },
    });
    expect(bindingRes.status).toBe(200);
    expect(await bindingRes.json()).toMatchObject({
      data: { credential_setup_available: true, transport_available: false, app_id: null },
    });

    const receiver = createFeishuWsReceiver({ db, credentials, hub, domain: 'personal', accountId: 'owner', now });
    expect(await receiver.start()).toEqual({ started: false, reason: 'not_configured' });
    expect(receiver.status()).toBe('idle');
    expect(receiver.errors).toEqual([]);
    receiver.stop();
    await receiver.join();

    const port = createLiveFeishuNotificationPort({ db, credentials });
    expect(await port.lookup({
      deliveryKey: 'notification_missing',
      accountId: 'owner',
      domain: 'personal',
      channel: 'feishu',
      binding: 'a'.repeat(64),
    }, new AbortController().signal)).toEqual({ outcome: 'unknown' });
  } finally {
    lifetime.stop();
    await lifetime.join();
    hub.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('end-to-end live Feishu channel: probe -> pair -> test -> enable -> interactive card -> owner AnswerGate answer.verified', async () => {
  const root = mkdtempSync(join(tmpdir(), 'patrick-feishu-live-e2e-'));
  const db = openDatabase(join(root, 'local.sqlite'));
  const hub = createLocalHubPort(join(root, 'hub.sqlite'));
  let currentMs = Date.parse(STAMP);
  const now = () => new Date(currentMs);
  const credentials = createCredentialStore(join(root, 'credentials'), now);
  const feishuCredentials = createCredentialStore(join(root, 'feishu-credentials'), now);
  const lifetime = createTaskLifetime();
  const mock = await startMockFeishuServer({
    validAppId: 'cli_live_app',
    validSecrets: new Set(['live-secret-v1', 'live-secret-v2']),
    tenantKey: 'tenant_live_001',
    tenantName: 'PAtrick Personal Workspace',
    botOpenId: 'ou_bot_live',
    botName: 'PAtrick Assistant',
    chatId: 'oc_chat_live',
  });
  const transport = createLoopbackFeishuTransport(mock.baseUrl);
  const localOrigin = 'http://127.0.0.1:7777';
  const authority = validateBrowserAuthority({ origin: localOrigin, rpId: '127.0.0.1' }, true, true);
  let receiver: ReturnType<typeof createFeishuWsReceiver> | undefined;

  try {
    db.prepare("INSERT INTO accounts VALUES ('owner', 1, 1, ?)").run(STAMP);
    const session = issueCallerSession(db, {
      accountId: 'owner',
      callerId: 'web',
      domain: 'personal',
      permissions: ['owner'],
    }, now, credentials);

    const feishuTestOutbound = createLiveFeishuTestOutbound({
      db,
      credentials: feishuCredentials,
      transport,
    });

    const app = new Hono();
    app.use('*', (_c, next) => runWithAuth({
      db,
      credentials,
      now,
      browserAuthority: authority,
      localControlTrust: true,
    }, next));
    mountAuthRoutes(app);
    mountControlRoutes(app);
    mountFeishuRoutes(app, () => ({
      db,
      now,
      hub,
      feishuCredentials,
      feishuTestOutbound,
      feishuOutboundLifetime: lifetime,
    }));
    const engine = createSettingsChanges({
      db,
      now,
      browserAuthority: authority,
      localControlTrust: true,
      handlers: builtinSettingsHandlers({
        db,
        credentials,
        now,
        hub: () => hub,
        feishuCredentials,
        feishuProbe: ({ appId, appSecret }) => probeFeishuApp({ appId, appSecret, transport }),
      }),
    });
    mountSettingsRoutes(app, () => ({ db, now, credentials, engine }));

    const apiRequest = (path: string, payload?: unknown) => app.request(`${localOrigin}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { authorization: session.authorization, origin: localOrigin, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const apiCommand = (path: string, id: string, payload: Json = {}) => apiRequest(path, {
      client_request_id: id,
      expected_revision: null,
      payload_hash: sha256(canonicalPayload(payload)),
      payload,
    });

    // 1. Direct probeFeishuApp resolves real tenant_key and bot info.
    const probedDirect = await probeFeishuApp({
      appId: 'cli_live_app',
      appSecret: 'live-secret-v1',
      transport,
    });
    expect(probedDirect).toEqual({
      app_id: 'cli_live_app',
      tenant_key: 'tenant_live_001',
      tenant_name: 'PAtrick Personal Workspace',
      bot_open_id: 'ou_bot_live',
      bot_name: 'PAtrick Assistant',
      activate_status: 2,
    });

    // 2. Stage credentials over local loopback HTTP (localControlTrust: true).
    const stagedInvalid = await apiRequest('/api/v1/channels/feishu/credentials', {
      app_id: 'cli_live_app',
      app_secret: 'wrong-secret',
    });
    expect(stagedInvalid.status).toBe(200);
    const { credential_ref: invalidRef } = await stagedInvalid.json() as { credential_ref: string };
    const invalidValidation = await applySettingsChangeWithOrigin(app, {
      origin: localOrigin,
      rpId: '127.0.0.1',
      authorization: session.authorization,
      id: 'bad-probe',
      draft: {
        operation: 'set_feishu_connection',
        domain: 'personal',
        target: 'cli_live_app',
        input: { app_id: 'cli_live_app', credential_ref: invalidRef },
      },
    });
    expect(invalidValidation.valid).toBe(false);

    const staged = await apiRequest('/api/v1/channels/feishu/credentials', {
      app_id: 'cli_live_app',
      app_secret: 'live-secret-v1',
    });
    expect(staged.status).toBe(200);
    const { credential_ref: stagedRef } = await staged.json() as { credential_ref: string };
    expect(stagedRef).not.toContain('live-secret-v1');

    // 3. Apply set_feishu_connection with live feishuProbe -> writes real tenant_key, clears NATIVE_PROBE_REQUIRED, persists durable secret.
    const configured = await applySettingsChangeWithOrigin(app, {
      origin: localOrigin,
      rpId: '127.0.0.1',
      authorization: session.authorization,
      id: 'configure-live',
      draft: {
        operation: 'set_feishu_connection',
        domain: 'personal',
        target: 'cli_live_app',
        input: { app_id: 'cli_live_app', credential_ref: stagedRef },
      },
    });
    expect(configured.applied?.status).toBe(202);
    expect(await configured.receipt?.json()).toMatchObject({ data: { verified: true } });

    const connAfterConfig = db.prepare(`SELECT connection_id, app_id, tenant_key, reason_code, credential_ref, status, transport_mode
      FROM channel_connections`).get() as {
      connection_id: string;
      app_id: string;
      tenant_key: string;
      reason_code: string | null;
      credential_ref: string;
      status: string;
      transport_mode: string;
    };
    expect(connAfterConfig).toMatchObject({
      connection_id: feishuConnectionId('owner'),
      app_id: 'cli_live_app',
      tenant_key: 'tenant_live_001',
      reason_code: null,
      status: 'needs_binding',
      transport_mode: 'probe',
    });
    expect(connAfterConfig.credential_ref).not.toBe(stagedRef);

    // Advance clock past the 10-minute staged TTL: the persisted credential must still resolve!
    currentMs += 15 * 60 * 1000;
    expect(feishuCredentials.resolve(stagedRef)).toBeNull();
    expect(Buffer.from(feishuCredentials.resolve(connAfterConfig.credential_ref)!).toString('utf8')).toBe('live-secret-v1');

    // Refresh web session authenticated_at after clock advance for subsequent settings changes.
    db.prepare('UPDATE sessions SET authenticated_at = ?').run(now().toISOString());

    // 4. Start supervised WebSocket receiver over loopback WS.
    receiver = createFeishuWsReceiver({
      db,
      credentials: feishuCredentials,
      hub,
      domain: 'personal',
      accountId: 'owner',
      now,
      clientFactory: createLoopbackWsClientFactory(mock.wsUrl),
    });
    const startedWs = await receiver.start();
    expect(startedWs).toEqual({
      started: true,
      socketId: 'cli_live_app/tenant_live_001',
      appId: 'cli_live_app',
      tenantKey: 'tenant_live_001',
    });

    // 5. Generate pairing code and deliver DM pairing message via live WebSocket.
    const pairingStart = await apiCommand('/api/v1/channels/feishu/bindings', 'start-pair-live', {});
    expect(pairingStart.status).toBe(202);
    const { receipt_url: pairingUrl } = await pairingStart.json() as { receipt_url: string };
    const { data: pairingDetail } = await (await apiRequest(pairingUrl)).json() as {
      data: { pairing_id: string; code: string | null };
    };
    expect(pairingDetail.code).toMatch(/^[A-Za-z0-9_-]{24}$/u);

    const pairingAck = await mock.pushWsEvent('im.message.receive_v1', {
      header: { event_id: 'ev_pair_001', event_type: 'im.message.receive_v1', tenant_key: 'tenant_live_001' },
      event: {
        sender: { sender_id: { open_id: 'ou_owner_live' }, sender_type: 'user', tenant_key: 'tenant_live_001' },
        message: {
          message_id: 'om_inbound_pair_1',
          chat_id: 'oc_chat_live',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: pairingDetail.code }),
        },
      },
    });
    expect(pairingAck).toEqual({
      handled: true,
      action: 'pairing_candidate',
      connection_id: connAfterConfig.connection_id,
    });

    // 6. Confirm owner binding.
    const confirmedBinding = await apiCommand(`${pairingUrl}/confirm`, 'confirm-pair-live', {});
    expect(confirmedBinding.status).toBe(202);
    expect(db.prepare('SELECT status, owner_open_id, chat_id FROM channel_connections').get()).toEqual({
      status: 'needs_test',
      owner_open_id: 'ou_owner_live',
      chat_id: 'oc_chat_live',
    });

    // 7. Create test preview and send live test message through createLiveFeishuTestOutbound.
    const previewRes = await apiCommand('/api/v1/channels/feishu/tests', 'create-test-live', {
      destination: 'ou_owner_live',
    });
    expect(previewRes.status).toBe(202);
    const { receipt_url: testUrl } = await previewRes.json() as { receipt_url: string };
    const { data: testPreview } = await (await apiRequest(testUrl)).json() as {
      data: { test_id: string; preview_hash: string; destination: string };
    };

    const sendTestRes = await apiCommand(`${testUrl}/send`, 'send-test-live', {
      test_id: testPreview.test_id,
      preview_hash: testPreview.preview_hash,
      destination: testPreview.destination,
    });
    expect(sendTestRes.status).toBe(202);
    const { data: sentTest } = await (await apiRequest(testUrl)).json() as {
      data: { status: string; message_id: string | null };
    };
    expect(sentTest.status).toBe('sent');
    expect(sentTest.message_id).toBe('om_live_1');
    expect(mock.sentMessages.get('om_live_1')).toMatchObject({
      receive_id: 'ou_owner_live',
      msg_type: 'text',
      content: JSON.stringify({ text: TEST_PREVIEW }),
    });

    // 8. Owner replies to test message via DM WebSocket -> verifies round trip & advances to needs_enable.
    const testCallbackAck = await mock.pushWsEvent('im.message.receive_v1', {
      header: { event_id: 'ev_test_reply_1', event_type: 'im.message.receive_v1', tenant_key: 'tenant_live_001' },
      event: {
        sender: { sender_id: { open_id: 'ou_owner_live' }, sender_type: 'user', tenant_key: 'tenant_live_001' },
        message: {
          message_id: 'om_inbound_test_reply_1',
          parent_id: 'om_live_1',
          chat_id: 'oc_chat_live',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '收到测试消息' }),
        },
      },
    });
    expect(testCallbackAck).toEqual({
      handled: true,
      action: 'test_verified',
      connection_id: connAfterConfig.connection_id,
      test_id: testPreview.test_id,
    });
    expect(db.prepare('SELECT status, transport_mode FROM channel_connections').get()).toEqual({
      status: 'needs_enable',
      transport_mode: 'probe',
    });

    // 9. Enable Feishu via trusted Settings change -> status: ready, transport_mode: active.
    const enabled = await applySettingsChangeWithOrigin(app, {
      origin: localOrigin,
      rpId: '127.0.0.1',
      authorization: session.authorization,
      id: 'enable-live',
      expectedRevision: 1,
      draft: {
        operation: 'enable_feishu',
        domain: 'personal',
        target: connAfterConfig.connection_id,
        input: null,
      },
    });
    expect(enabled.applied?.status).toBe(202);
    expect(await enabled.receipt?.json()).toMatchObject({ data: { verified: true } });
    expect(db.prepare('SELECT status, transport_mode FROM channel_connections').get()).toEqual({
      status: 'ready',
      transport_mode: 'active',
    });

    // 10. Seed a work generation + Decision Card + question_context and push via createLiveFeishuNotificationPort.
    seedWorkAndQuestionBasis(db, {
      accountId: 'owner',
      domain: 'personal',
      workId: 'W-live-001',
      generation: 1,
      nowIso: now().toISOString(),
    });
    const gate = createAnswerGate(db, { domain: 'personal', now, hub, encode: encodeHubAnswer });
    const binding = await gate.bindQuestion({
      account_id: 'owner',
      caller_id: 'web',
      auth_epoch: 1,
      domains: ['personal'],
      operations: ['owner'],
    }, {
      question_id: 'Q-live-001',
      question_version: 1,
      work_id: 'W-live-001',
      generation: 1,
      proposal_revision: 1,
      hub_card_id: 101,
      custom_allowed: true,
      options: [
        {
          option_id: 'A',
          index: 0,
          label: '直接生成方案并准备 PR',
          disposition: 'proceed',
          reason_code: null,
          next_action: 'publish_pr',
          difference: null,
          missing: [],
          collection_id: null,
          expected_material: null,
        },
        {
          option_id: 'B',
          index: 1,
          label: '先补充基准材料',
          disposition: 'proceed',
          reason_code: null,
          next_action: 'collect_evidence',
          difference: null,
          missing: [],
          collection_id: 'col-live-1',
          expected_material: 'benchmark-notes',
        },
      ],
      custom_rules: [],
    });
    db.prepare(`INSERT INTO question_context (
      question_id, question_version, title, summary, recommendation, basis_summary, source_locator, created_at
    ) VALUES (?, 1, '发布策略确认', '已完成需求分析，请确认是否直接起草 PR 方案。', '建议选择 A 直接生成 PR 方案', '依据个人开发标准 v1', 'specs/feishu-live.md', ?)`).run(
      binding.question_id,
      now().toISOString(),
    );

    const notificationPort = createLiveFeishuNotificationPort({
      db,
      credentials: feishuCredentials,
      transport,
      workbenchBaseUrl: localOrigin,
    });
    const bindingHash = sha256(connAfterConfig.connection_id);
    const notifications = createNotifications(db, {
      now,
      transport: notificationPort,
      preferences: () => ({ timezone: 'UTC', quiet: null }),
      inspect: (intent) => ({
        accountId: intent.accountId,
        domain: intent.domain,
        objectId: intent.objectId,
        eventVersion: intent.eventVersion,
        authEpoch: 1,
        current: true,
        needsOwner: intent.kind === 'decision' || intent.kind === 'blocker',
        subscribed: intent.kind === 'delivered',
        destination: { target: connAfterConfig.connection_id, binding: bindingHash },
      }),
    });

    const expiresAt = new Date(currentMs + 3600_000).toISOString();
    const decisionIntentId = notifications.enqueue({
      accountId: 'owner',
      domain: 'personal',
      objectId: binding.question_id,
      eventVersion: binding.question_version,
      kind: 'decision',
      channel: 'feishu',
      expiresAt,
    });
    const decisionReceipt = await notifications.dispatchNotification(decisionIntentId);
    expect(decisionReceipt.status).toBe('sent');
    const decisionMessageId = notificationPort.getMessageId(decisionIntentId);
    expect(decisionMessageId).toBe('om_live_2');

    // Verify formatted interactive decision card buttons carry question_id / proposal_revision / options_hash!
    const sentDecisionMsg = mock.sentMessages.get(decisionMessageId!)!;
    expect(sentDecisionMsg.msg_type).toBe('interactive');
    const decisionCard = JSON.parse(sentDecisionMsg.content) as {
      header: { title: { content: string }; template: string };
      elements: Array<{ tag: string; actions?: Array<{ value: FeishuCardButtonValue }> }>;
    };
    expect(decisionCard.header).toMatchObject({ title: { content: '发布策略确认' }, template: 'blue' });
    const actionBlock = decisionCard.elements.find((el) => el.tag === 'action');
    expect(actionBlock?.actions).toHaveLength(2);
    const optionAButtonValue = actionBlock!.actions![0]!.value;
    expect(optionAButtonValue).toEqual({
      kind: 'patrick_decision_answer',
      work_id: 'W-live-001',
      generation: 1,
      question_id: 'Q-live-001',
      question_version: 1,
      proposal_revision: 1,
      options_hash: binding.options_hash,
      option_id: 'A',
    });

    // Verify delivery lookup by deliveryKey AND by message_id!
    expect(await notificationPort.lookup({
      deliveryKey: decisionIntentId,
      accountId: 'owner',
      domain: 'personal',
      channel: 'feishu',
      binding: bindingHash,
    }, new AbortController().signal)).toEqual({
      outcome: 'delivered',
      deliveryKey: decisionIntentId,
      evidence: `feishu:${decisionMessageId}`,
    });
    expect(await notificationPort.lookupByMessageId(decisionMessageId!, {
      accountId: 'owner',
      domain: 'personal',
    })).toEqual({
      status: 'delivered',
      message_id: decisionMessageId,
      evidence: `feishu:${decisionMessageId}`,
    });
    expect(await notificationPort.lookupByMessageId('om_nonexistent_999', {
      accountId: 'owner',
      domain: 'personal',
    })).toEqual({
      status: 'not_delivered',
      message_id: 'om_nonexistent_999',
      evidence: 'feishu_missing:om_nonexistent_999',
    });

    // Also verify blocker & delivered notifications format interactive cards cleanly.
    const blockerIntentId = notifications.enqueue({
      accountId: 'owner',
      domain: 'personal',
      objectId: 'W-live-001',
      eventVersion: 2,
      kind: 'blocker',
      channel: 'feishu',
      expiresAt,
    });
    expect((await notifications.dispatchNotification(blockerIntentId)).status).toBe('sent');
    const blockerMsg = mock.sentMessages.get(notificationPort.getMessageId(blockerIntentId)!)!;
    expect(JSON.parse(blockerMsg.content).header.template).toBe('orange');

    const deliveredIntentId = notifications.enqueue({
      accountId: 'owner',
      domain: 'personal',
      objectId: 'W-live-001',
      eventVersion: 3,
      kind: 'delivered',
      channel: 'feishu',
      expiresAt,
    });
    expect((await notifications.dispatchNotification(deliveredIntentId)).status).toBe('sent');
    const deliveredMsg = mock.sentMessages.get(notificationPort.getMessageId(deliveredIntentId)!)!;
    expect(JSON.parse(deliveredMsg.content).header.template).toBe('green');

    // 11. Unauthorized operator clicking the interactive card MUST be rejected & audited.
    const impostorAck = await mock.pushWsEvent('card.action.trigger', {
      header: { event_id: 'ev_card_impostor', event_type: 'card.action.trigger', tenant_key: 'tenant_live_001' },
      event: {
        operator: { open_id: 'ou_impostor_999', tenant_key: 'tenant_live_001' },
        token: 'tok_impostor',
        action: { tag: 'button', value: optionAButtonValue },
        context: { open_message_id: decisionMessageId, open_chat_id: 'oc_chat_live' },
      },
    });
    expect(impostorAck).toMatchObject({ handled: false, reason: 'unauthorized_operator' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM answer_receipts').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM channel_permits').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM channel_audit WHERE disposition = 'audit_only'").get()).toEqual({ n: 1 });

    // 12. Bound owner clicking Option A passes channelPermit + AnswerGate -> commits answer.verified!
    const ownerCardAck = await mock.pushWsEvent('card.action.trigger', {
      header: { event_id: 'ev_card_owner_1', event_type: 'card.action.trigger', tenant_key: 'tenant_live_001' },
      event: {
        operator: { open_id: 'ou_owner_live', tenant_key: 'tenant_live_001' },
        token: 'tok_owner_1',
        action: { tag: 'button', value: optionAButtonValue },
        context: { open_message_id: decisionMessageId, open_chat_id: 'oc_chat_live' },
      },
    });
    expect(ownerCardAck).toMatchObject({
      handled: true,
      action: 'card_answer',
      receipt: {
        question_id: 'Q-live-001',
        validity: 'verified',
        disposition: 'proceed',
      },
      toast: { type: 'success' },
    });

    expect(db.prepare(`SELECT validity, disposition FROM answer_receipts WHERE question_id = 'Q-live-001'`).get()).toEqual({
      validity: 'verified',
      disposition: 'proceed',
    });
    expect(db.prepare(`SELECT permit_recorded, terminal, question_id FROM channel_permits WHERE inbound_id = 'ev_card_owner_1'`).get()).toEqual({
      permit_recorded: 1,
      terminal: 1,
      question_id: 'Q-live-001',
    });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM domain_events WHERE json_extract(payload, '$.type') = 'answer.verified' AND aggregate_id = 'Q-live-001'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT state, next_action FROM resume_intents WHERE question_id = 'Q-live-001' AND phase = 'answer'`).get()).toEqual({
      state: 'ready',
      next_action: 'publish_pr',
    });

    // 13. Credential rotation with live feishuProbe drains/disables active connection, persists new secret, and clears NATIVE_PROBE_REQUIRED.
    const stagedV2 = await apiRequest('/api/v1/channels/feishu/credentials', {
      app_id: 'cli_live_app',
      app_secret: 'live-secret-v2',
    });
    expect(stagedV2.status).toBe(200);
    const { credential_ref: v2Ref } = await stagedV2.json() as { credential_ref: string };
    const rotated = await applySettingsChangeWithOrigin(app, {
      origin: localOrigin,
      rpId: '127.0.0.1',
      authorization: session.authorization,
      id: 'rotate-live-v2',
      expectedRevision: 1,
      draft: {
        operation: 'rotate_feishu_credential',
        domain: 'personal',
        target: connAfterConfig.connection_id,
        input: { credential_ref: v2Ref },
      },
    });
    expect(rotated.applied?.status).toBe(202);
    expect(await rotated.receipt?.json()).toMatchObject({ data: { verified: true } });
    const afterRotate = db.prepare('SELECT tenant_key, reason_code, status, config_revision, credential_ref FROM channel_connections').get() as {
      tenant_key: string;
      reason_code: string | null;
      status: string;
      config_revision: number;
      credential_ref: string;
    };
    expect(afterRotate).toMatchObject({
      tenant_key: 'tenant_live_001',
      reason_code: null,
      status: 'needs_binding',
      config_revision: 2,
    });
    expect(Buffer.from(feishuCredentials.resolve(afterRotate.credential_ref)!).toString('utf8')).toBe('live-secret-v2');
  } finally {
    receiver?.stop();
    await receiver?.join();
    await closeSupervisedSocket('cli_live_app', 'tenant_live_001');
    lifetime.stop();
    await lifetime.join();
    await mock.close();
    hub.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('transport SSRF/allowlist guards, hardened HTTPS enforcement, and supervised socket factory injection', async () => {
  const native = createNativeTransport();
  const signal = new AbortController().signal;
  for (const blockedUrl of [
    'http://open.feishu.cn/open-apis/im/v1/messages',
    'https://127.0.0.1/oauth/v3/token',
    'https://evil.invalid/open-apis/auth/v3/tenant_access_token/internal',
    'https://open.feishu.cn/open-apis/unexpected/path',
    'https://open.feishu.cn:8443/open-apis/bot/v3/info',
  ]) {
    await expect(native(blockedUrl, () => { throw new Error('should not take'); }, signal)).rejects.toThrow('FEISHU_TRANSPORT');
  }
  expect(() => createLoopbackFeishuTransport('https://open.feishu.cn')).toThrow('FEISHU_LOOPBACK_ORIGIN_INVALID');
  expect(() => createLoopbackWsClientFactory('wss://open.feishu.cn/ws')).toThrow('FEISHU_LOOPBACK_WS_URL_INVALID');

  // Verify openSupervisedSocket accepts custom factory and cleans up via closeSupervisedSocket.
  let closed = false;
  const custom = openSupervisedSocket('cli_factory_test', 'tenant_factory_test', ({ id }) => ({
    id,
    tag: 'custom-ws',
    close() { closed = true; },
  }));
  expect(custom.id).toBe('cli_factory_test/tenant_factory_test');
  expect(custom.tag).toBe('custom-ws');
  expect(openSupervisedSocket('cli_factory_test', 'tenant_factory_test')).toBe(custom);
  await closeSupervisedSocket('cli_factory_test', 'tenant_factory_test');
  expect(closed).toBe(true);

  // Verify hardened mode rejects loopback HTTP while localControlTrust allows exact loopback and still blocks cross-origin/mixed protocol.
  const root = mkdtempSync(join(tmpdir(), 'patrick-feishu-origin-guard-'));
  const db = openDatabase(join(root, 'local.sqlite'));
  const hub = createLocalHubPort(join(root, 'hub.sqlite'));
  const now = () => new Date(STAMP);
  const credentials = createCredentialStore(join(root, 'creds'), now);
  try {
    db.prepare("INSERT INTO accounts VALUES ('owner', 1, 1, ?)").run(STAMP);
    const session = issueCallerSession(db, {
      accountId: 'owner',
      callerId: 'web',
      domain: 'personal',
      permissions: ['owner'],
    }, now, credentials);

    const hardenedApp = new Hono();
    hardenedApp.use('*', (_c, next) => runWithAuth({ db, credentials, now, localControlTrust: false }, next));
    mountFeishuRoutes(hardenedApp, () => ({ db, now, hub, feishuCredentials: credentials }));
    const hardenedBlocked = await hardenedApp.request('http://localhost/api/v1/channels/feishu/credentials', {
      method: 'POST',
      headers: { authorization: session.authorization, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: 'cli_a', app_secret: 'secret_a' }),
    });
    expect(hardenedBlocked.status).toBe(409);
    expect(await hardenedBlocked.json()).toMatchObject({ params: { reason: 'tls_required' } });

    const localOrigin = 'http://127.0.0.1:7777';
    const localAuthority = validateBrowserAuthority({ origin: localOrigin, rpId: '127.0.0.1' }, true, true);
    const localApp = new Hono();
    localApp.use('*', (_c, next) => runWithAuth({
      db,
      credentials,
      now,
      browserAuthority: localAuthority,
      localControlTrust: true,
    }, next));
    mountFeishuRoutes(localApp, () => ({ db, now, hub, feishuCredentials: credentials }));

    const crossOriginBlocked = await localApp.request(`${localOrigin}/api/v1/channels/feishu/credentials`, {
      method: 'POST',
      headers: { authorization: session.authorization, origin: 'http://evil.invalid', 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: 'cli_a', app_secret: 'secret_a' }),
    });
    expect(crossOriginBlocked.status).toBe(403);

    const mixedProtocolBlocked = await localApp.request('https://127.0.0.1:7777/api/v1/channels/feishu/credentials', {
      method: 'POST',
      headers: { authorization: session.authorization, origin: localOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: 'cli_a', app_secret: 'secret_a' }),
    });
    expect(mixedProtocolBlocked.status).toBe(409);
    expect(await mixedProtocolBlocked.json()).toMatchObject({ params: { reason: 'tls_required' } });
  } finally {
    hub.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
