import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { readSetupStatus, test } from './settings-setup-fixture.js';

test.use({ locale: 'en-US' });

async function saveNote(page: Page, path: string, title: string, content: string) {
  await page.getByRole('button', { name: 'New .md File' }).click();
  await page.getByLabel(/^Relative Path/).fill(path);
  await page.getByLabel('Document Title').fill(title);
  await page.getByRole('button', { name: 'Create & Save' }).click();
  await page.getByRole('textbox', { name: path, exact: true }).fill(content);
  await page.getByRole('button', { name: 'Save .md' }).click();
  await expect(page.getByTestId('workspace-status')).toContainText('Saved Markdown file to disk');
}

test('skip setup, switch Markdown roots, search and write, then restart and restore the default', async ({ page, context, runDesk, fixtureDir }) => {
  const desk = await runDesk();
  const defaultDir = join(desk.dataDir, 'workspace');
  const customDir = join(realpathSync(fixtureDir), '工作资料 with spaces');
  mkdirSync(join(customDir, 'knowledge'), { recursive: true });
  writeFileSync(join(customDir, 'knowledge', 'default-note.md'), '# Custom copy\n\n蓝鲸索引片段\n');

  await page.goto(`${desk.url}/setup`);
  await expect(page.getByTestId('setup-advanced-options')).not.toHaveAttribute('open');
  await page.getByRole('button', { name: 'Skip for Now (Open Workspace)' }).click();
  await expect(page).toHaveURL(`${desk.url}/knowledge`);
  expect(await readSetupStatus(page, desk.url)).toMatchObject({ dismissed: true, needs_setup: true });
  const note = 'knowledge/default-note.md';
  await saveNote(page, note, 'Default note', '# Default note\n\nOnly in the default root.');
  const draft = page.getByRole('textbox', { name: note, exact: true });
  await draft.fill('# A draft from the old directory');

  const settingsPage = await context.newPage();
  await settingsPage.goto(`${desk.url}/settings/materials`);
  const settings = settingsPage.getByTestId('markdown-workspace-settings');
  const directory = settings.getByLabel('Absolute directory path');
  const save = settings.getByRole('button', { name: 'Save Directory' });
  const restore = settings.getByRole('button', { name: 'Restore Default Directory' });
  await expect(directory).toHaveValue(defaultDir);
  await expect(restore).toBeDisabled();
  await directory.fill('relative-notes');
  await save.click();
  await expect(settings.getByRole('alert')).toContainText('Enter the absolute path');
  await expect(directory).toHaveValue('relative-notes');
  await directory.fill(desk.dataDir);
  await save.click();
  await expect(settings.getByRole('alert')).toContainText('This path is protected');
  await directory.fill(customDir);
  await save.click();
  await expect(settings.getByText('Markdown directory saved.', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Save .md' }).click();
  await expect(page.getByTestId('workspace-error')).toContainText('The Markdown directory changed');
  await expect(draft).toHaveValue('# A draft from the old directory');
  expect(readFileSync(join(defaultDir, note), 'utf8')).toContain('Only in the default root');
  expect(readFileSync(join(customDir, note), 'utf8')).toContain('蓝鲸索引片段');

  await page.reload();
  await expect(page.getByRole('button', { name: /Custom copy/ })).toBeVisible();
  const query = page.getByRole('textbox', { name: /^Search titles/ });
  await query.fill('蓝鲸索');
  await page.getByTestId('markdown-workspace-panel').getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('button', { name: /Custom copy/ })).toContainText('[蓝鲸索]引片段');

  await runDesk();
  await settingsPage.reload();
  await expect(directory).toHaveValue(customDir);
  expect(await readSetupStatus(settingsPage, desk.url)).toMatchObject({ dismissed: true, optional_integrations: { workspace_dir: customDir } });
  await page.reload();
  const customNote = 'knowledge/after-restart.md';
  await saveNote(page, customNote, 'After restart', '# After restart\n\nWritten to the custom root.');
  expect(readFileSync(join(customDir, customNote), 'utf8')).toContain('Written to the custom root');
  expect(existsSync(join(defaultDir, customNote))).toBe(false);

  renameSync(customDir, `${customDir}-offline`);
  await settingsPage.reload();
  await expect(settings.getByText(/The directory is unavailable/)).toBeVisible();
  await restore.click();
  await expect(settings.getByText('Default Markdown directory restored.', { exact: true })).toBeVisible();
  await runDesk();
  await page.reload();
  await expect(page.getByRole('button', { name: /Default note/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /After restart/ })).toHaveCount(0);
  expect(readFileSync(join(`${customDir}-offline`, customNote), 'utf8')).toContain('Written to the custom root');
});

test('startup override renders the Markdown selector read-only and the workspace uses the override', async ({ page, runDesk, fixtureDir }) => {
  const startupDir = join(realpathSync(fixtureDir), 'startup');
  const desk = await runDesk({ env: { PATRICK_WORKSPACE_DIR: startupDir } });
  await page.goto(`${desk.url}/settings/materials`);
  const settings = page.getByTestId('markdown-workspace-settings');
  await expect(settings.getByText('Directory changes are controlled by startup configuration or owner permissions.')).toBeVisible();
  await expect(settings.getByText(startupDir, { exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Save Directory' })).toHaveCount(0);
  await page.goto(`${desk.url}/knowledge`);
  const note = 'knowledge/startup.md';
  await saveNote(page, note, 'Startup directory', '# Startup directory\n\nStored in the override.');
  expect(readFileSync(join(startupDir, note), 'utf8')).toContain('Stored in the override');
});
