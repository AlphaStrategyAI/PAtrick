import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createCredentialStore } from '@patrick/host';
import { HUB_CURSOR } from '@patrick/integrations/autoloop/observer';
import { expect, test as base, type Page } from '@playwright/test';
import { startLocalServer } from '../../apps/service/src/server.js';
import type { LocalRuntimeResources } from '../../apps/service/src/factory.js';
import { notificationObservations } from '../../apps/service/src/notification-source.js';
import { createNotifications } from '../../packages/domain/src/notifications.js';
import {
  createLiveFeishuNotificationPort, createLiveFeishuTestOutbound, createLoopbackFeishuTransport, probeFeishuApp,
} from '../../packages/integrations/feishu/live-adapter.js';
import { createFeishuWsReceiver, type FeishuWsReceiver } from '../../packages/integrations/feishu/ws-receiver.js';
import { feishuSetupCopy } from '../../apps/web/src/features/settings/FeishuSetupCopy.js';
import en from '../../apps/web/src/i18n/en.json' with { type: 'json' };

export const bot = {
  appId: 'cli_settings_fixture',
  tenant: 'tenant_settings_fixture',
  owner: 'ou_settings_owner',
  chat: 'oc_settings_chat',
  firstSecret: randomUUID(),
  nextSecret: randomUUID(),
  sample: 'PAtrick 连接测试，不含业务资料。',
};

async function startProvider() {
  const credentialsUsed: string[] = [];
  const messages: Array<{ id: string; receive_id: string; msg_type: string; content: string; uuid: string }> = [];
  const webSocketConnections: Array<{ appId: string | null; tenantKey: string | null }> = [];
  const sockets = new Set<Duplex>();
  const bearer = 't_settings_fixture';
  const json = (response: ServerResponse, body: unknown, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const isOauth = path === '/oauth/v3/token';
    const isTenantToken = path === '/open-apis/auth/v3/tenant_access_token/internal';
    if (request.method === 'POST' && (isOauth || isTenantToken)) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, string>;
      const app = isOauth ? body.client_id : body.app_id;
      const secret = isOauth ? body.client_secret : body.app_secret;
      if (app !== bot.appId || (secret !== bot.firstSecret && secret !== bot.nextSecret)) {
        return json(response, { code: 10003 });
      }
      credentialsUsed.push(secret);
      return json(response, isOauth ? { code: 0, token_type: 'Bearer', access_token: bearer, expires_in: 3600 }
        : { code: 0, tenant_access_token: bearer, expire: 3600 });
    }
    if (request.headers.authorization !== `Bearer ${bearer}`) return json(response, { code: 1 }, 401);
    if (request.method === 'GET' && path === '/open-apis/tenant/v2/tenant/query') {
      return json(response, { code: 0, data: { tenant: { tenant_key: bot.tenant } } });
    }
    if (request.method === 'GET' && path === '/open-apis/bot/v3/info') {
      return json(response, { code: 0, bot: { open_id: 'ou_settings_bot', activate_status: 2 } });
    }
    if (request.method === 'POST' && path === '/open-apis/im/v1/messages') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString()) as Omit<(typeof messages)[number], 'id'>;
      const id = `om_settings_${messages.length + 1}`;
      messages.push({ ...message, id });
      return json(response, { code: 0, data: { message_id: id, chat_id: bot.chat,
        sender: { id: bot.appId, id_type: 'app_id', sender_type: 'app', tenant_key: bot.tenant } } });
    }
    return json(response, { code: 404 }, 404);
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => json(response, { code: 500 }, 500));
  });
  server.on('upgrade', (request, socket) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const key = request.headers['sec-websocket-key'];
    if (url.pathname !== '/ws' || typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    webSocketConnections.push({ appId: url.searchParams.get('app_id'), tenantKey: url.searchParams.get('tenant_key') });
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    // The restart check only opens and closes this connection.
    socket.on('data', (frame: Buffer) => {
      if (frame[0] === 0x88) socket.end(Buffer.from([0x88, 0]));
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin, credentialsUsed, messages, webSocketConnections, transport: createLoopbackFeishuTransport(origin),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

async function readRestartAddress(worker: ChildProcess) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
  try {
    const message: unknown = await Promise.race([
      once(worker, 'message', { signal }).then(([message]) => message),
      once(worker, 'exit', { signal }).then(([code]) => { throw new Error(`Feishu restart exited before ready (${code})`); }),
    ]);
    if (!message || typeof message !== 'object' || !('origin' in message) || typeof message.origin !== 'string'
      || !('pid' in message) || typeof message.pid !== 'number') throw new Error('Invalid Feishu restart ready message');
    return { origin: message.origin, pid: message.pid };
  } finally {
    controller.abort();
  }
}

async function stopRestartWorker(worker?: ChildProcess) {
  if (!worker?.pid || worker.exitCode !== null || worker.signalCode !== null) return;
  const exit = once(worker, 'exit');
  if (worker.connected) worker.disconnect();
  const timeout = setTimeout(() => worker.kill('SIGKILL'), 5000);
  try {
    const [code] = await exit;
    if (code !== 0) throw new Error('Feishu restart worker did not shut down cleanly');
  } finally {
    clearTimeout(timeout);
  }
}

async function startInteractionPreferencesService() {
  const dataDir = mkdtempSync(join(tmpdir(), 'patrick-settings-service-'));
  const webDistDir = process.env.PATRICK_SETTINGS_WEB_DIST;
  const now = () => new Date();
  let provider: Awaited<ReturnType<typeof startProvider>> | undefined;
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let receiver: FeishuWsReceiver | undefined;
  let restartWorker: ChildProcess | undefined;
  async function stopInitialService() {
    const active = server;
    server = undefined;
    receiver?.stop();
    try { await receiver?.join(); }
    finally { await active?.close(); }
  }
  async function close() {
    try {
      await stopInitialService();
      await stopRestartWorker(restartWorker);
    }
    finally {
      try { await provider?.close(); }
      finally { rmSync(dataDir, { recursive: true, force: true }); }
    }
  }

  try {
    const fixture = provider = await startProvider();
    const { transport } = fixture;
    const credentials = createCredentialStore(join(dataDir, 'credentials', 'feishu'), now);
    let resources: LocalRuntimeResources | undefined;
    const service = server = await startLocalServer({
      env: {}, host: '127.0.0.1', port: 0, dataDir, webDistDir, feishu: false, hub: 'disabled', setup: { cliProbes: () => [] },
      appOptions: {
        feishuCredentials: credentials,
        feishuProbe: ({ appId, appSecret }) => probeFeishuApp({ appId, appSecret, transport }),
        localRuntime: (runtime) => {
          resources = runtime;
          return { feishuTestOutbound: createLiveFeishuTestOutbound({ db: runtime.db, credentials, transport }) };
        },
      },
    });
    if (!resources) throw new Error('Missing local runtime resources');
    const { db, answerHub } = resources;
    const accountId = 'owner';
    const domain = 'personal';
    const inboundReceiver = receiver = createFeishuWsReceiver({
      db, credentials, hub: answerHub, now, accountId, domain,
    });
    let inbound = 0;
    function receive(text: string, openId = bot.owner, parentId?: string) {
      const id = `om_inbound_${++inbound}`;
      return inboundReceiver.dispatchMessage({
        header: { event_id: id, tenant_key: bot.tenant },
        event: {
          sender: { sender_id: { open_id: openId }, tenant_key: bot.tenant },
          message: { message_id: id, parent_id: parentId, chat_id: bot.chat, chat_type: 'p2p',
            message_type: 'text', content: JSON.stringify({ text }) },
        },
      });
    }
    const transportForNotifications = createLiveFeishuNotificationPort({
      db, credentials, transport, workbenchBaseUrl: service.origin,
    });
    async function dispatchDelivery(workId: string, at = '2026-12-10T23:30:00.000Z') {
      const now = () => new Date(at);
      const observations = notificationObservations(db, {
        now, timezone: 'UTC', credentialUsable: ref => credentials.resolve(ref) !== null,
      });
      const notifications = createNotifications(db, { ...observations, now, transport: transportForNotifications });
      // Seed upstream observation only. Preferences, channel evidence and dispatch are real.
      db.prepare(`INSERT INTO product_work_views VALUES (?, ?, ?, 1, 1, 'delivered', ?, '{}')`).run(accountId, domain, workId, at);
      const seq = db.prepare('SELECT COALESCE(MAX(seq),0) AS value FROM domain_events').get() as { value: number };
      db.prepare(`INSERT OR REPLACE INTO projection_cursors VALUES (?, 1, ?, ?)`).run(HUB_CURSOR, seq.value, at);
      db.prepare(`INSERT OR REPLACE INTO hub_snapshots VALUES (?, 1, '{}', ?)`).run(HUB_CURSOR, at);
      db.prepare(`INSERT OR REPLACE INTO product_view_checkpoints VALUES (?, ?, 1, 1, ?, 0, 0, ?, ?, 'fresh', NULL)`)
        .run(accountId, domain, seq.value, at, at);
      const intentId = notifications.enqueue({ accountId, domain, objectId: workId, eventVersion: 1, kind: 'delivered',
        channel: 'feishu', expiresAt: new Date(+now() + 24 * 60 * 60 * 1000).toISOString() });
      return notifications.dispatchNotification(intentId);
    }
    async function restart() {
      await stopInitialService();
      restartWorker = fork(fileURLToPath(new URL('./settings-feishu-restart-worker.ts', import.meta.url)), [
        dataDir, fixture.origin, ...(webDistDir ? [webDistDir] : []),
      ], {
        env: {},
        execArgv: ['--import', fileURLToPath(new URL('../../scripts/ts-loader.mjs', import.meta.url))],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      return readRestartAddress(restartWorker);
    }
    return { origin: service.origin, db, fixture, receive, dispatchDelivery, restart, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export const test = base.extend<{ service: Awaited<ReturnType<typeof startInteractionPreferencesService>> }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  service: async ({}, use) => {
    const service = await startInteractionPreferencesService();
    try { await use(service); }
    finally { await service.close(); }
  },
});

const copy = feishuSetupCopy.en;
export const feishuRegion = (page: Page) => page.getByRole('region', { name: copy.title });

export async function applyFeishuChange(page: Page, title: string, target?: string, reviewBack = false) {
  const form = page.locator('section.card')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) }).last();
  const select = form.getByLabel(en['settings.selectTarget']);
  await expect(select).toBeVisible();
  const value = target ?? await select.getByRole('option').nth(1).innerText();
  await select.selectOption({ label: value });
  const next = form.getByRole('button', { name: en['wizard.next'] });
  await next.click();
  await expect(form.getByText(en['settings.validationPassed'], { exact: true })).toBeVisible();
  if (reviewBack) {
    await form.getByRole('button', { name: en['wizard.previous'] }).click();
    await expect(select).toBeVisible();
    await next.click();
    await expect(form.getByText(en['settings.validationPassed'], { exact: true })).toBeVisible();
  }
  await next.click();
  const apply = form.getByRole('button', { name: en['settings.confirmApply'] });
  const localConfirm = form.getByTestId('local-owner-confirm');
  await expect(apply.or(localConfirm)).toBeVisible();
  if (await localConfirm.isVisible()) await localConfirm.click();
  const lastReceipt = new URL(page.url()).searchParams.get('change');
  await apply.click();
  await expect.poll(() => new URL(page.url()).searchParams.get('change')).not.toBe(lastReceipt);
  const receipt = page.getByTestId('settings-change-receipt');
  await expect(receipt.getByText(en['settings.recheckVerified'], { exact: true })).toBeVisible();
}

export async function stageFeishu(page: Page) {
  const region = feishuRegion(page);
  await expect(region.getByText(copy.connection.not_configured, { exact: true })).toBeVisible();
  await region.getByText(copy.setup, { exact: true }).click();
  await region.getByLabel(copy.appId).fill(bot.appId);
  const input = region.getByLabel(copy.secret, { exact: true });
  await input.fill(bot.firstSecret);
  await region.getByRole('button', { name: copy.stage, exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(region.getByRole('heading', { name: en['settings.feishuConfigure'] })).toBeVisible();
}

export async function pairFeishu(page: Page, service: Awaited<ReturnType<typeof startInteractionPreferencesService>>, rejectCandidate = false) {
  const region = feishuRegion(page);
  const button = (name: string) => region.getByRole('button', { name, exact: true });
  await button(copy.pairingStart).click();
  const code = region.locator('p').filter({ hasText: copy.pairingSend }).locator('code');
  await expect(code).toHaveText(/^[A-Za-z0-9_-]{24}$/u);
  const original = await code.innerText();
  if (rejectCandidate) {
    const differentOwner = 'ou_settings_wrong_person';
    expect(await service.receive(original, differentOwner)).toMatchObject({ handled: true, action: 'pairing_candidate' });
    await button(copy.refresh).click();
    await expect(region.getByText(differentOwner, { exact: false })).toBeVisible();
    await button(copy.reject).click();
    await expect(code).toHaveText(/^[A-Za-z0-9_-]{24}$/u);
    expect(await code.innerText()).not.toBe(original);
    expect(service.db.prepare("SELECT status FROM channel_pairings ORDER BY rowid LIMIT 1").pluck().get()).toBe('expired');
  }
  expect(await service.receive(await code.innerText())).toMatchObject({ handled: true, action: 'pairing_candidate' });
  await button(copy.refresh).click();
  await expect(region.getByText(bot.owner, { exact: false })).toBeVisible();
  await button(copy.confirm).click();
  await expect(region.getByText(copy.connection.needs_test, { exact: true })).toBeVisible();
}

export async function verifyFeishuMessage(page: Page, service: Awaited<ReturnType<typeof startInteractionPreferencesService>>,
  expectedSecret = bot.firstSecret) {
  const region = feishuRegion(page);
  const button = (name: string) => region.getByRole('button', { name, exact: true });
  const sentBefore = service.fixture.messages.length;
  await button(copy.preview).click();
  await expect(region.getByText(copy.test.previewed, { exact: true })).toBeVisible();
  await expect(region.getByText(bot.sample, { exact: true })).toBeVisible();
  expect(service.fixture.messages).toHaveLength(sentBefore);
  await button(copy.send).click();
  await expect(region.getByText(copy.test.sent, { exact: true })).toBeVisible();
  expect(service.fixture.credentialsUsed.at(-1)).toBe(expectedSecret);
  expect(service.fixture.messages).toHaveLength(sentBefore + 1);
  const sent = service.fixture.messages[sentBefore];
  expect(sent).toMatchObject({ receive_id: bot.owner, msg_type: 'text', content: JSON.stringify({ text: bot.sample }) });
  await expect(region.getByText(sent.id, { exact: true })).toBeVisible();
  expect(await service.receive('Observed receipt from fixture', bot.owner, sent.id)).toMatchObject({ handled: true, action: 'test_verified' });
  await button(copy.refresh).click();
  await expect(region.getByText(copy.test.verified, { exact: true })).toBeVisible();
  expect(service.db.prepare('SELECT status,message_id,inbound_evidence FROM channel_tests WHERE test_id=?').get(sent.uuid))
    .toEqual({ status: 'verified', message_id: sent.id, inbound_evidence: expect.stringMatching(/^feishu:dm:/u) });
}
