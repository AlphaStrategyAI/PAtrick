import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { diagnosticsPreviewSchema, diagnosticsReportSchema } from '../../packages/contracts/src/diagnostics.js';
import { test } from './settings-setup-fixture.js';

test('Operation runs host checks and retains the connectivity targets across a service restart', async ({ page, runDesk, fixtureDir }) => {
  const options = { env: { PATH: fixtureDir } };
  const service = await runDesk(options);
  await page.goto(`${service.url}/settings/operation`);

  const main = page.getByRole('main');
  const host = main.getByRole('listitem').filter({ hasText: /^Check the host: Available/u });
  await expect(host).toBeVisible();
  for (const action of ['Repair a registered network target', 'Back up', 'Restore']) {
    await expect(main.getByText(`${action}: Unavailable in this installation`, { exact: true })).toBeVisible();
  }
  await host.getByRole('button', { name: 'Run checks', exact: true }).click();
  const records = main.getByTestId('settings-inspection-records');
  await expect(records).toContainText(`host: ${process.platform}-${process.arch} node ${process.version}`);
  await expect(records).toContainText('hub: embedded single-db engine healthy');
  await expect(records).toContainText('network: no registered target');
  await expect(records).toContainText('backup: 0 backup target(s), 0 restore target(s)');

  const connectivity = main.getByRole('listitem').filter({ has: page.getByRole('textbox', { name: 'Intranet site' }) });
  const intranet = connectivity.getByRole('textbox', { name: 'Intranet site' });
  const publicSite = connectivity.getByRole('textbox', { name: 'Public site' });
  await expect(intranet).toHaveValue('git.lifepilot.xyz');
  await expect(publicSite).toHaveValue('www.google.com');
  await intranet.fill('private-connectivity.example.test');
  await publicSite.fill('public-connectivity.example.test');
  await connectivity.getByRole('combobox', { name: 'Registered target' }).selectOption({ index: 1 });
  const next = connectivity.getByRole('button', { name: 'Continue', exact: true });
  await next.click();
  await expect(connectivity.getByText('Validation passed', { exact: true })).toBeVisible();
  await next.click();
  await connectivity.getByRole('button', { name: 'Confirm as Local Owner' }).click();
  await connectivity.getByRole('button', { name: 'Confirm and apply' }).click();
  const receipt = main.getByTestId('settings-change-receipt');
  await expect(receipt).toContainText('Verified after applying');
  const receiptId = new URL(page.url()).searchParams.get('change');
  expect(receiptId).toMatch(/^settings_/u);

  await page.goto('about:blank');
  const restarted = await runDesk(options);
  await page.goto(`${restarted.url}/settings/operation?change=${receiptId}`);
  await expect(intranet).toHaveValue('private-connectivity.example.test');
  await expect(publicSite).toHaveValue('public-connectivity.example.test');
  await expect(receipt).toContainText('Verified after applying');
  await receipt.getByRole('link', { name: 'System', exact: true }).click();
  await expect(page).toHaveURL(`${restarted.url}/system?change=${receiptId}`);
  await expect(receipt).toContainText('Verified after applying');
  await receipt.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(`${restarted.url}/settings/operation?change=${receiptId}`);
  await expect(intranet).toHaveValue('private-connectivity.example.test');
});

test('Execution checks the actual version command of an available local executor', async ({ page, runDesk, fixtureDir }) => {
  const backends = ['codex', 'grok', 'dsh'];
  for (const backend of backends) {
    await writeFile(join(fixtureDir, backend), `#!/bin/sh\nprintf '${backend} %s\\n' "$PATRICK_INSPECTION_FIXTURE"\n`, { mode: 0o700 });
  }
  const service = await runDesk({ env: { PATH: fixtureDir, PATRICK_INSPECTION_FIXTURE: 'isolated-version' } });
  await page.goto(`${service.url}/settings/execution`);
  const executor = page.getByRole('main').getByRole('listitem').filter({ hasText: /^Check an executor: Available/u });
  await executor.getByRole('button', { name: 'Run checks', exact: true }).click();
  const records = page.getByTestId('settings-inspection-records');
  for (const backend of backends) {
    await expect(records).toContainText(`executor:${backend}: ready ${backend} isolated-version`);
  }
});

test('System exports the exact diagnostics bytes previewed by the local service', async ({ page, runDesk, fixtureDir }) => {
  const service = await runDesk({ env: { PATH: fixtureDir } });
  await page.goto(`${service.url}/system`);
  const diagnostics = page.getByRole('region', { name: 'Diagnostics', exact: true });
  const previewResponse = page.waitForResponse(`${service.url}/api/v1/diagnostics/preview`);
  await diagnostics.getByRole('button', { name: 'Preview diagnostics' }).click();
  const preview = diagnosticsPreviewSchema.parse(await (await previewResponse).json());
  await expect(diagnostics.getByRole('heading', { name: 'Included in the download' })).toBeVisible();

  const downloaded = page.waitForEvent('download');
  await diagnostics.getByRole('button', { name: 'Download diagnostics' }).click();
  const download = await downloaded;
  expect(await download.failure()).toBeNull();
  const path = await download.path();
  if (!path) throw new Error('Diagnostics download path missing');
  const bytes = await readFile(path);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(preview.manifest_hash);
  expect(diagnosticsReportSchema.parse(JSON.parse(bytes.toString('utf8')))).toEqual(preview.report);
});
