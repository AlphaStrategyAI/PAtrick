import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startLocalServer } from '../../apps/service/src/server.js';

const verified = 'Verified after applying';

async function applyChange(page: Page, wizard: Locator) {
  const before = new URL(page.url()).searchParams.get('change');
  const next = wizard.getByRole('button', { name: 'Continue', exact: true });
  await wizard.getByRole('combobox', { name: 'Registered target' }).selectOption({ index: 1 });
  await next.click();
  await expect(wizard.getByText('Validation passed', { exact: true })).toBeVisible();
  await next.click();
  const owner = wizard.getByRole('button', { name: 'Confirm as Local Owner' });
  const confirm = wizard.getByRole('button', { name: 'Confirm and apply' });
  await expect(owner.or(confirm)).toBeVisible();
  if (await owner.isVisible()) await owner.click();
  await confirm.click();
  await expect.poll(() => {
    const current = new URL(page.url()).searchParams.get('change');
    return Boolean(current && current !== before);
  }).toBe(true);
  await expect(page.getByTestId('settings-change-receipt')).toContainText(verified);
}

function readState(path: string, sql: string, value: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).get(value);
  } finally {
    db.close();
  }
}

function note(id: string, text: string) {
  return `---\npatrick_id: ${id}\n---\n\n${text}\n`;
}

function projectionIndex(root: string) {
  const path = join(root, '系统视图', '索引.md');
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

test('Settings shows six groups and refreshes the running service projection', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'patrick-settings-overview-'));
  const server = await startLocalServer({ port: 0, dataDir: join(root, 'state'), env: {}, feishu: false });
  try {
    await page.goto(server.url + '/settings');
    const overview = page.getByRole('region', { name: 'Service projection snapshot' });
    await expect(overview).toContainText('Service projection status: Current');
    await expect(page.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('link')).toHaveCount(6);
    await expect(page.getByRole('button', { name: 'Run checks', exact: true })).toBeDisabled();
    const health = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/system/health');
    await overview.getByRole('button', { name: 'Refresh health snapshot' }).click();
    expect(await (await health).json()).toMatchObject({ data: { service: 'running' } });
  } finally {
    await page.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a local Git checkout is registered through Work materials and still collects after its settings change', async ({ page }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'patrick-settings-materials-')));
  const checkout = join(root, 'GitHub Project');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  writeFileSync(join(checkout, 'brief.md'), '# Local settings fixture\n');
  const server = await startLocalServer({ port: 0, dataDir: join(root, 'state'), env: {}, feishu: false });
  try {
    await page.goto(server.url + '/settings/materials');
    const directory = page.getByRole('region', { name: 'Work directory', exact: true });
    const register = directory.getByRole('link', { name: 'Register a work directory' });
    await expect(register).toBeVisible();
    await register.click();
    await expect(page).toHaveURL(/\/settings\/collection/);
    await page.getByRole('combobox', { name: 'Source type' }).selectOption('directory');
    await page.getByRole('textbox', { name: 'Folder path' }).fill(checkout);
    await page.getByRole('button', { name: 'Preview source' }).click();
    const preview = page.getByRole('region', { name: 'Preview source' });
    await expect(preview).toContainText(checkout);
    await applyChange(page, preview);
    const collected = (file: string) => readState(server.databasePath, 'SELECT locator FROM source_objects WHERE locator LIKE ?', '%' + file);
    await expect.poll(() => collected('brief.md')).toBeDefined();

    await page.goto(server.url + '/settings/materials');
    await expect(directory).toContainText(checkout);
    await directory.getByRole('button', { name: 'Change frequency' }).click();
    await directory.getByRole('combobox', { name: 'Collection frequency' }).selectOption('30m');
    await applyChange(page, directory);
    const config = () => readState(server.databasePath, 'SELECT frequency,status FROM source_configs WHERE normalized_target=?', checkout);
    expect(config()).toEqual({ frequency: '30m', status: 'enabled' });

    await directory.getByRole('button', { name: 'Pause collection' }).click();
    await applyChange(page, directory);
    await expect.poll(config).toEqual({ frequency: '30m', status: 'paused' });
    writeFileSync(join(checkout, 'after-pause.md'), '# Document to collect on resume\n');
    await directory.getByRole('button', { name: 'Resume collection' }).click();
    await applyChange(page, directory);
    await expect.poll(() => collected('after-pause.md')).toBeDefined();
    await directory.getByRole('button', { name: 'Disconnect source' }).click();
    await applyChange(page, directory);
    await page.reload();
    await expect(directory).toContainText('Disconnected');
    expect(config()).toEqual({ frequency: '30m', status: 'disconnected' });
  } finally {
    await page.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('one Vault confirmation activates collection and a trusted change redirects reading and projection', async ({ page }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'patrick-settings-vault-')));
  const original = join(root, 'Original Vault');
  const replacement = join(root, 'Replacement Vault');
  const originalNote = join(original, '知识笔记', 'initial.md');
  const replacementNote = join(replacement, '知识笔记', 'replacement.md');
  mkdirSync(join(original, '知识笔记'), { recursive: true });
  mkdirSync(join(replacement, '知识笔记'), { recursive: true });
  writeFileSync(originalNote, note('k-audit-original', 'First Vault note'));
  writeFileSync(replacementNote, note('k-audit-replacement', 'Replacement Vault note'));
  const server = await startLocalServer({ port: 0, dataDir: join(root, 'state'), env: {}, feishu: false });
  try {
    await page.goto(server.url + '/settings/materials');
    const vault = page.getByRole('region', { name: 'Vault', exact: true });
    await vault.getByRole('textbox', { name: 'Vault directory path' }).fill(original);
    await vault.getByRole('button', { name: 'Connect Vault Directory' }).click();
    await expect(page.getByRole('heading', { name: 'Connect a Vault', exact: true })).toHaveCount(1);
    await applyChange(page, vault);
    await expect(vault).toContainText('Material: Available');
    const document = (file: string) => readState(server.databasePath,
      'SELECT vault_id,body_text FROM vault_documents WHERE relative_path=?', '知识笔记/' + file);
    await expect.poll(() => document('initial.md')).toMatchObject({ body_text: expect.stringContaining('First Vault note') });
    await expect.poll(() => projectionIndex(original)).toMatch(/projection_revision: [1-9]\d*/);
    await expect(vault).toContainText('Write-back: Available');
    expect(existsSync(join(original, '模板'))).toBe(true);

    await vault.getByRole('textbox', { name: 'New Vault directory path' }).fill(replacement);
    await applyChange(page, vault);
    await expect(vault).toContainText(replacement);
    await expect.poll(() => document('replacement.md')).toMatchObject({
      vault_id: document('initial.md')?.vault_id, body_text: expect.stringContaining('Replacement Vault note'),
    });
    await expect.poll(() => projectionIndex(replacement)).toMatch(/projection_revision: [1-9]\d*/);
    await expect(vault).toContainText('Write-back: Available');
    expect(readFileSync(originalNote, 'utf8')).toContain('First Vault note');
    await page.reload();
    await expect(vault).toContainText(replacement);
  } finally {
    await page.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
