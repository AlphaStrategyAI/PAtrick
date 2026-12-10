import { expect } from '@playwright/test';
import en from '../../apps/web/src/i18n/en.json' with { type: 'json' };
import { feishuSetupCopy } from '../../apps/web/src/features/settings/FeishuSetupCopy.js';
import { applyFeishuChange, bot, feishuRegion, pairFeishu, stageFeishu, test, verifyFeishuMessage } from './settings-feishu-fixture.js';

const copy = feishuSetupCopy.en;
test.use({ locale: 'en-US' });

test('configures, rejects and confirms pairing, then persists verified Feishu enablement and disablement', async ({ page, service }) => {
  await page.goto(service.origin + '/settings');
  await page.getByRole('link', { name: en['settings.interaction'], exact: true }).click();
  await expect(page).toHaveURL(service.origin + '/settings/interaction');
  const region = feishuRegion(page);
  const state = (text: string) => region.getByText(text, { exact: true });

  await stageFeishu(page);
  expect(service.db.prepare('SELECT COUNT(*) FROM channel_connections').pluck().get()).toBe(0);
  expect(service.fixture.credentialsUsed).toHaveLength(0);
  await applyFeishuChange(page, en['settings.feishuConfigure'], bot.appId, true);
  expect(service.db.prepare('SELECT app_id,tenant_key,credential_version,status FROM channel_connections').get())
    .toEqual({ app_id: bot.appId, tenant_key: bot.tenant, credential_version: 1, status: 'needs_binding' });

  await pairFeishu(page, service, true);
  expect(service.db.prepare('SELECT owner_open_id,chat_id FROM channel_bindings').get())
    .toEqual({ owner_open_id: bot.owner, chat_id: bot.chat });
  await page.reload();
  await expect(state(copy.connection.needs_test)).toBeVisible();
  await region.getByText(copy.setup, { exact: true }).click();
  await verifyFeishuMessage(page, service);

  await applyFeishuChange(page, en['settings.enableFeishu']);
  expect(service.db.prepare('SELECT status,transport_mode FROM channel_connections').get())
    .toEqual({ status: 'ready', transport_mode: 'active' });
  await expect.soft(state(copy.activeUnverified)).toBeVisible({ timeout: 2500 });
  await page.reload();
  await expect(state(copy.activeUnverified)).toBeVisible();
  await region.getByText(copy.setup, { exact: true }).click();
  await expect.soft(state(copy.transportUnavailable)).toBeHidden({ timeout: 2500 });
  await applyFeishuChange(page, en['settings.disableFeishu']);
  expect(service.db.prepare('SELECT status,transport_mode FROM channel_connections').get())
    .toEqual({ status: 'disabled', transport_mode: 'disabled' });
  await expect.soft(region.getByRole('status').filter({ hasText: /^Disabled$/u })).toBeVisible({ timeout: 2500 });
  await expect(service.dispatchDelivery('disabled-channel')).rejects.toThrow('NOTIFICATION_UNAUTHORIZED');
  expect(service.fixture.messages).toHaveLength(1);
  await page.reload();
  await expect(region.getByRole('status')).toHaveText(copy.connection.disabled);
});

test('re-pairs a configured bot and restores the verified rotated connection after a process restart', async ({ page, service }) => {
  await page.goto(service.origin + '/settings/interaction');
  const region = feishuRegion(page);
  await stageFeishu(page);
  await applyFeishuChange(page, en['settings.feishuConfigure'], bot.appId);
  await pairFeishu(page, service);
  await verifyFeishuMessage(page, service);
  await applyFeishuChange(page, en['settings.enableFeishu']);

  const before = service.db.prepare('SELECT current_pairing_id,connection_epoch FROM channel_connections').get() as
    { current_pairing_id: string; connection_epoch: number };
  await applyFeishuChange(page, en['settings.feishuRebind']);
  expect(service.db.prepare('SELECT current_pairing_id, current_test_id, owner_open_id, status, transport_mode, connection_epoch FROM channel_connections').get())
    .toEqual({ current_pairing_id: null, current_test_id: null, owner_open_id: null,
      status: 'needs_binding', transport_mode: 'probe', connection_epoch: before.connection_epoch + 1 });
  await pairFeishu(page, service);
  expect(service.db.prepare('SELECT current_pairing_id FROM channel_connections').pluck().get()).not.toBe(before.current_pairing_id);
  await verifyFeishuMessage(page, service);
  await applyFeishuChange(page, en['settings.enableFeishu']);
  const credential = service.db.prepare('SELECT credential_ref,credential_version FROM channel_connections').get() as
    { credential_ref: string; credential_version: number };

  const newSecret = region.getByLabel(copy.rotationSecret);
  await newSecret.fill(bot.nextSecret);
  await region.getByRole('button', { name: copy.rotationStageSecret, exact: true }).click();
  await expect(region.getByRole('heading', { name: en['settings.feishuRotate'], exact: true })).toBeVisible();
  expect(service.db.prepare('SELECT credential_ref,credential_version FROM channel_connections').get()).toEqual(credential);
  await applyFeishuChange(page, en['settings.feishuRotate']);
  const rotated = service.db.prepare('SELECT credential_ref,credential_version,status FROM channel_connections').get() as
    { credential_ref: string; credential_version: number; status: string };
  expect(rotated).toMatchObject({ credential_version: 2, status: 'needs_binding' });
  expect(rotated.credential_ref).not.toBe(credential.credential_ref);
  await page.reload();
  await expect(region.getByText(copy.connection.needs_binding, { exact: true })).toBeVisible();
  await region.getByText(copy.setup, { exact: true }).click();
  await pairFeishu(page, service);
  await verifyFeishuMessage(page, service, bot.nextSecret);
  await applyFeishuChange(page, en['settings.enableFeishu']);
  expect(service.fixture.messages).toHaveLength(3);
  const active = service.db.prepare(`SELECT current_pairing_id, current_test_id, status, transport_mode, credential_ref
    FROM channel_connections`).get() as { current_pairing_id: string; current_test_id: string };
  expect(active).toMatchObject({ status: 'ready', transport_mode: 'active', credential_ref: rotated.credential_ref });
  const savedTest = service.db.prepare('SELECT message_id, inbound_evidence FROM channel_tests WHERE test_id=?')
    .get(active.current_test_id) as { message_id: string; inbound_evidence: string };
  expect(savedTest).toMatchObject({ message_id: service.fixture.messages[2].id, inbound_evidence: expect.stringMatching(/^feishu:dm:/u) });

  const authCount = service.fixture.credentialsUsed.length;
  const restarted = await service.restart();
  expect(restarted.pid).not.toBe(process.pid);
  expect(service.fixture.credentialsUsed.slice(authCount)).toEqual([bot.nextSecret]);
  expect(service.fixture.webSocketConnections).toEqual([{ appId: bot.appId, tenantKey: bot.tenant }]);

  await page.goto(restarted.origin + '/settings/interaction');
  await expect(region.getByRole('status')).toHaveText(copy.activeUnverified);
  await expect(region.getByText(bot.owner, { exact: false })).toBeVisible();
  const read = async (path: string) => {
    const response = await page.request.get(restarted.origin + '/api/v1/channels/feishu' + path);
    expect(response.ok()).toBe(true);
    return response.json();
  };
  expect(await read('')).toMatchObject({ data: { status: 'ready', transport_mode: 'active' } });
  expect(await read('/bindings/current')).toMatchObject({ data: {
    pairing_id: active.current_pairing_id, status: 'consumed', code: null,
    current_test_id: active.current_test_id, destination: bot.owner,
  } });
  expect(await read('/tests/' + active.current_test_id)).toMatchObject({ data: {
    ...savedTest, test_id: active.current_test_id, status: 'verified', credential_version: 2,
  } });
});
