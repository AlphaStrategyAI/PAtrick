import { expect, type Locator, type Page } from '@playwright/test';
import { closeGitHubMocks, startLoopbackGitHubMock } from '../support/github-loopback-mock.js';
import { test } from './settings-setup-fixture.js';

test.afterEach(closeGitHubMocks);

async function applyDeliveryChange(page: Page, container: Locator) {
  const previous = new URL(page.url()).searchParams.get('change');
  const next = container.getByRole('button', { name: 'Continue', exact: true });
  await container.getByRole('combobox', { name: 'Registered target' }).selectOption({ index: 1 });
  await next.click();
  await expect(container.getByText('Validation passed', { exact: true })).toBeVisible();
  await next.click();
  const owner = container.getByRole('button', { name: 'Confirm as Local Owner' });
  const apply = container.getByRole('button', { name: 'Confirm and apply' });
  await expect(owner.or(apply)).toBeVisible();
  if (await owner.isVisible()) await owner.click();
  await apply.click();
  await expect.poll(() => {
    const current = new URL(page.url()).searchParams.get('change');
    return Boolean(current && current !== previous);
  }).toBe(true);
  await expect(page.getByTestId('settings-change-receipt')).toContainText('Verified after applying');
}

test('Operation configures GitHub PR delivery, uses the saved PAT and can disable and re-enable it', async ({ page, runDesk }) => {
  const github = await startLoopbackGitHubMock({ owner: 'fixture-owner', repo: 'plans', repoId: 812345 });
  const token = ['fixture', 'browser', 'delivery'].join('-');
  const options = { githubFetch: github.fetch };
  const initial = await runDesk(options);
  await page.goto(`${initial.url}/settings/operation`);
  const delivery = page.getByRole('region', { name: 'GitHub PR delivery', exact: true });
  await expect(delivery).toBeVisible();
  await delivery.getByRole('textbox', { name: 'Repository', exact: true }).fill('fixture-owner/plans');
  const branch = delivery.getByRole('textbox', { name: 'Base branch', exact: true });
  await branch.fill('main');
  const stage = delivery.getByRole('combobox', { name: 'Registered target' });
  const next = delivery.getByRole('button', { name: 'Continue', exact: true });
  await stage.selectOption({ index: 1 });
  await next.click();
  await expect(delivery.getByText('Validation did not pass', { exact: true })).toBeVisible();
  await branch.fill('missing-branch');
  await delivery.getByLabel('GitHub personal access token').fill(token);
  await delivery.getByRole('button', { name: 'Stage the token' }).click();
  await expect(delivery.getByLabel('GitHub personal access token')).toHaveValue('');
  await stage.selectOption({ index: 1 });
  await next.click();
  await expect(delivery.getByText('Validation did not pass', { exact: true })).toBeVisible();
  await branch.fill('main');
  await applyDeliveryChange(page, delivery);
  await expect(delivery).toContainText('Enabled');

  const restarted = await runDesk(options);
  await page.goto(`${restarted.url}/settings/operation`);
  await expect(delivery.getByRole('textbox', { name: 'Repository', exact: true })).toHaveValue('fixture-owner/plans');
  await expect(delivery.getByRole('textbox', { name: 'Base branch', exact: true })).toHaveValue('main');
  await expect(delivery.getByLabel('GitHub personal access token')).toHaveValue('');
  github.calls.length = 0;
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  await expect(page.getByTestId('settings-inspection-records')).toContainText('github:fixture-owner/plans reachable (repo 812345)');
  expect(github.calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: 'GET', path: '/repos/fixture-owner/plans', auth: `Bearer ${token}` }),
  ]));

  await delivery.getByRole('button', { name: 'Disable GitHub delivery' }).click();
  await applyDeliveryChange(page, delivery);
  await expect(delivery).toContainText('Disabled');
  await delivery.getByRole('button', { name: 'Configure GitHub delivery' }).click();
  await applyDeliveryChange(page, delivery);
  await expect(delivery).toContainText('Enabled');
});
