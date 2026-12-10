import { expect, type Page } from '@playwright/test';
import en from '../../apps/web/src/i18n/en.json' with { type: 'json' };
import zh from '../../apps/web/src/i18n/zh.json' with { type: 'json' };
import { applyFeishuChange, bot, pairFeishu, stageFeishu, test, verifyFeishuMessage } from './settings-feishu-fixture.js';

const preferencePath = '/settings/preferences';
const preferenceApi = '/api/v1/preferences';
test.use({ locale: 'en-US', reducedMotion: 'no-preference' });

async function save(page: Page, messages: typeof en = en, status = 200) {
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === preferenceApi
    && response.request().method() === 'PATCH');
  await page.getByRole('button', { name: messages['settings.saveAccount'], exact: true }).click();
  const response = await saved;
  expect(response.status()).toBe(status);
  const result = await response.json() as { data?: unknown };
  if (status === 200) await expect(page.getByText(messages['settings.saved'], { exact: true })).toBeVisible();
  return result.data;
}

test('restores account language and motion in a fresh browser on a different page', async ({ browser, page, service }) => {
  await page.goto(service.origin + preferencePath);
  const form = page.locator('.preference-card');
  await expect(form.getByText(en['settings.saved'], { exact: true })).toBeVisible();
  await form.getByLabel(en['motion.label']).check();
  await expect(page.locator('html')).toHaveAttribute('data-reduced-motion', 'true');
  await form.getByLabel(en['language.label']).selectOption('zh');
  await expect(page.getByRole('heading', { name: zh['settings.preferences'], exact: true })).toBeVisible();
  expect(await save(page, zh)).toMatchObject({ mode: 'zh', reduced_motion: true, revision: 1 });
  await page.reload();
  await expect(form.getByLabel(zh['language.label'])).toHaveValue('zh');
  await expect(form.getByLabel(zh['motion.label'])).toBeChecked();

  const fresh = await browser.newContext({ locale: 'en-US', reducedMotion: 'no-preference' });
  try {
    const landing = await fresh.newPage();
    await landing.goto(service.origin + '/settings/interaction');
    await expect(landing.getByRole('heading', { name: '飞书机器人', exact: true })).toBeVisible();
    await expect(landing.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(landing.locator('html')).toHaveAttribute('data-reduced-motion', 'true');
    const animation = await landing.locator('h1').evaluate(heading => {
      heading.style.animationName = 'orbit';
      return getComputedStyle(heading).animationName;
    });
    expect(animation).toBe('none');

    await landing.goto(service.origin + preferencePath);
    const preferences = landing.locator('.preference-card');
    await preferences.getByLabel(zh['language.label']).selectOption('en');
    await expect(landing.getByRole('heading', { name: en['settings.preferences'], exact: true })).toBeVisible();
    await preferences.getByLabel(en['motion.label']).uncheck();
    await expect(landing.locator('html')).toHaveAttribute('data-reduced-motion', 'false');
    expect(await save(landing)).toMatchObject({ mode: 'en', reduced_motion: false, revision: 2 });
    await preferences.getByLabel(en['language.label']).selectOption('system');
    expect(await save(landing)).toMatchObject({ mode: 'system', reduced_motion: false, revision: 3 });
    await landing.reload();
    await expect(preferences.getByLabel(en['language.label'])).toHaveValue('system');
    await expect(preferences.getByLabel(en['motion.label'])).not.toBeChecked();
  } finally {
    await fresh.close();
  }

  const systemChinese = await browser.newContext({ locale: 'zh-CN' });
  try {
    const landing = await systemChinese.newPage();
    await landing.goto(service.origin + preferencePath);
    await expect(landing.locator('.preference-card').getByLabel(zh['language.label'])).toHaveValue('system');
    await expect(landing.locator('html')).toHaveAttribute('lang', 'zh-CN');
  } finally {
    await systemChinese.close();
  }
});

test('keeps another tab’s saved quiet hours when retrying a notification edit', async ({ browser, page, service }) => {
  await page.goto(service.origin + preferencePath);
  const form = page.locator('.preference-card');
  await expect(form.getByText(en['settings.saved'], { exact: true })).toBeVisible();
  await form.getByRole('combobox', { name: en['settings.notifications'], exact: true }).selectOption('all');
  const second = await browser.newContext({ locale: 'en-US' });
  try {
    const other = await second.newPage();
    await other.goto(service.origin + preferencePath);
    await expect(other.getByText(en['settings.saved'], { exact: true })).toBeVisible();
    await other.getByRole('checkbox', { name: en['settings.quietHours'], exact: true }).check();
    await other.getByLabel(en['settings.quietHoursStart'], { exact: true }).fill('21:15');
    expect(await save(other)).toMatchObject({ revision: 1, quiet_hours: { start: '21:15', end: '08:00' } });

    await save(page, en, 409);
    await expect(form.getByRole('alert')).toHaveText(en['error.CONFLICT']);
    await form.getByRole('button', { name: en['button.retry'], exact: true }).click();
    await expect(form.getByRole('checkbox', { name: en['settings.quietHours'], exact: true })).toBeChecked();
    await expect(form.getByRole('combobox', { name: en['settings.notifications'], exact: true })).toHaveValue('all');
    expect(await save(page)).toMatchObject({
      revision: 2, notifications: 'all', quiet_hours: { start: '21:15', end: '08:00' },
    });
  } finally {
    await second.close();
  }
});

test('applies notification subscription and overnight quiet hours to real Feishu delivery', async ({ page, service }) => {
  await page.goto(service.origin + '/settings/interaction');
  await stageFeishu(page);
  await applyFeishuChange(page, en['settings.feishuConfigure'], bot.appId);
  await pairFeishu(page, service);
  await verifyFeishuMessage(page, service);
  await applyFeishuChange(page, en['settings.enableFeishu']);
  await page.goto(service.origin + preferencePath);
  const form = page.locator('.preference-card');
  const notifications = form.getByRole('combobox', { name: en['settings.notifications'], exact: true });
  const quiet = form.getByRole('checkbox', { name: en['settings.quietHours'], exact: true });
  const start = form.getByLabel(en['settings.quietHoursStart'], { exact: true });
  const end = form.getByLabel(en['settings.quietHoursEnd'], { exact: true });
  await expect(form.getByText(en['settings.saved'], { exact: true })).toBeVisible();
  await expect(notifications).toHaveValue('necessary');
  expect(await service.dispatchDelivery('digest-by-default')).toMatchObject({ status: 'digest', attempts: 0 });
  expect(service.fixture.messages).toHaveLength(1);

  await notifications.selectOption('all');
  await quiet.check();
  await start.fill('23:00');
  await end.fill('06:30');
  expect(await save(page)).toMatchObject({ notifications: 'all', quiet_hours: { start: '23:00', end: '06:30' } });
  await page.reload();
  await expect(notifications).toHaveValue('all');
  await expect(quiet).toBeChecked();
  await expect(start).toHaveValue('23:00');
  await expect(end).toHaveValue('06:30');
  expect(await service.dispatchDelivery('inside-overnight-window')).toMatchObject({ status: 'quiet', attempts: 0 });
  expect(service.fixture.messages).toHaveLength(1);

  expect(await service.dispatchDelivery('before-quiet-start', '2026-12-10T22:45:00.000Z'))
    .toMatchObject({ status: 'sent', attempts: 1 });
  expect(await service.dispatchDelivery('after-quiet-end', '2026-12-11T06:35:00.000Z'))
    .toMatchObject({ status: 'sent', attempts: 1 });
  expect(service.fixture.messages.at(-1)).toMatchObject({ receive_id: bot.owner, msg_type: 'interactive' });
  expect(service.fixture.messages).toHaveLength(3);

  await quiet.uncheck();
  expect(await save(page)).toMatchObject({ notifications: 'all', quiet_hours: null });
  await page.reload();
  await expect(quiet).not.toBeChecked();
  await expect(start).toHaveCount(0);
  await expect(end).toHaveCount(0);
  expect(await service.dispatchDelivery('quiet-hours-off')).toMatchObject({ status: 'sent', attempts: 1 });

  await notifications.selectOption('necessary');
  expect(await save(page)).toMatchObject({ notifications: 'necessary', quiet_hours: null });
  await page.reload();
  await expect(notifications).toHaveValue('necessary');
  expect(await service.dispatchDelivery('digest-after-unsubscribe')).toMatchObject({ status: 'digest', attempts: 0 });
  expect(service.fixture.messages).toHaveLength(4);
});
