import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { startLocalServer, type LocalServerHandle, type LocalServerOptions } from '../../apps/service/src/server.js';

type DeskOptions = Pick<LocalServerOptions, 'env' | 'workspaceDir' | 'setup' | 'githubFetch'>;

export const test = base.extend<{
  runDesk: (options?: DeskOptions) => Promise<LocalServerHandle>;
  fixtureDir: string;
}>({
  fixtureDir: async ({ browserName }, use) => {
    const dir = mkdtempSync(join(tmpdir(), `patrick-settings-${browserName}-`));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  runDesk: async ({ fixtureDir }, use) => {
    let active: LocalServerHandle | undefined;
    try {
      await use(async (options) => {
        const port = active?.port ?? 0;
        await active?.close();
        active = await startLocalServer({
          profile: 'local', host: '127.0.0.1', port, feishu: false, env: {},
          dataDir: join(fixtureDir, 'data'),
          webDistDir: process.env.PATRICK_SETTINGS_WEB_DIST,
          setup: { cliProbes: () => [] },
          ...options,
        });
        return active;
      });
    } finally {
      await active?.close();
    }
  },
});

export async function readSetupStatus(page: Page, url: string) {
  const response = await page.request.get(`${url}/api/v1/setup/status`);
  expect(response.status()).toBe(200);
  return await response.json();
}

export async function askConsultation(page: Page, question: string, answer: string) {
  await page.getByRole('button', { name: 'Ask a question' }).click();
  const dialog = page.getByRole('dialog');
  const another = dialog.getByRole('button', { name: 'Start another consultation' });
  if (await another.isVisible()) await another.click();
  await dialog.getByRole('textbox', { name: 'Consultation draft' }).fill(question);
  await dialog.getByRole('button', { name: 'Send consultation' }).click();
  await expect(dialog.getByText('Consultation answered', { exact: true })).toBeVisible();
  await expect(dialog.getByText(answer, { exact: true }).first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
}
