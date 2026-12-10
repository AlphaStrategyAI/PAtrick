import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { createBlobStore, openDatabase, type SqliteDatabase } from '@patrick/storage';
import { startLocalServer, type LocalServerHandle } from '../../apps/service/src/server.js';
import { createLocalHttpSourcePolicy } from '../../apps/service/src/settings/sources.js';
import {
  collectionBranch, collectionFeedUrl, collectionPageUrl, collectionRepo, collectionToken, collectionTreePath,
  startCollectionUpstream,
} from '../support/collection-upstream-fixture.js';

type CollectionFixture = {
  start: (options?: { credentialProvider?: boolean; sourcePollMs?: number; now?: () => Date }) => Promise<LocalServerHandle>;
  upstream: Awaited<ReturnType<typeof startCollectionUpstream>>;
  folder: string;
};

const test = base.extend<{ collection: CollectionFixture }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a fixture dependency object.
  collection: async ({}, use) => {
    const root = mkdtempSync(join(tmpdir(), 'patrick-settings-collection-'));
    const folder = join(root, 'source-files');
    mkdirSync(folder);
    const upstream = await startCollectionUpstream();
    let desk: LocalServerHandle | undefined;
    let policyDb: SqliteDatabase | undefined;
    try {
      await use({ upstream, folder, async start({ credentialProvider = true, sourcePollMs = 60_000, now } = {}) {
        const port = desk?.port ?? 0;
        await desk?.close();
        policyDb?.close();
        desk = await startLocalServer({
          host: '127.0.0.1', port, dataDir: join(root, 'data'), env: {}, hub: 'disabled', feishu: false,
          webDistDir: process.env.PATRICK_SETTINGS_WEB_DIST,
          githubFetch: upstream.githubFetch, pollMs: { sources: sourcePollMs }, now, setup: { cliProbes: () => [] },
          appOptions: ({ databasePath }) => {
            policyDb = openDatabase(databasePath);
            return {
              httpSources: createLocalHttpSourcePolicy(policyDb, { port: upstream.httpPort }),
              ...(!credentialProvider ? { sourceCredentialStore: undefined, githubApi: undefined } : {}),
            };
          },
    });
        return desk;
      } });
    } finally {
      await desk?.close();
      if (policyDb?.open) policyDb.close();
      await upstream.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
});

const frequency = 'Collection frequency';
const autoTrigger = 'Automatically start work on new or updated files';
const githubTarget = (path: string) => `github://${collectionRepo}@${collectionBranch}/${path}`;
const previewRegion = (page: Page) => page.getByRole('region', { name: 'Preview source' });
const detailRegion = (page: Page) => page.getByRole('region', { name: 'Source details' });
const sourceButton = (page: Page, target: string) => page.getByRole('button', { name: target, exact: true });

function inspect<T>(desk: LocalServerHandle, read: (db: SqliteDatabase) => T): T {
  const db = openDatabase(desk.databasePath);
  try { return read(db); } finally { db.close(); }
}

function sourceConfig(desk: LocalServerHandle, target: string) {
  return inspect(desk, (db) => db.prepare(`SELECT source_id, connector_type, config_revision, status,
    frequency, has_trigger_rule, credential_ref FROM source_configs WHERE normalized_target=?`).get(target)) as {
      source_id: string; config_revision: number; status: string; credential_ref: string | null;
    } | undefined;
}

function admittedWork(desk: LocalServerHandle) {
  return inspect(desk, (db) => db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE destination='source-work'").get());
}

async function contentsFor(desk: LocalServerHandle, target: string) {
  const objects = inspect(desk, (db) => db.prepare(`SELECT o.locator,r.content_hash FROM source_configs c
    JOIN source_objects o USING(source_id) JOIN source_revisions r USING(source_id,object_id,observed_seq)
    WHERE c.normalized_target=? AND o.tombstone=0 ORDER BY o.locator`).all(target)) as { locator: string; content_hash: string }[];
  const blobs = createBlobStore(join(desk.dataDir, 'blobs'));
  return Promise.all(objects.map(async ({ locator, content_hash }) => ({
    locator, contents: Buffer.from(await blobs.readBlob(content_hash)).toString(),
  })));
}

async function apply(page: Page, region: Locator, target: string) {
  await region.getByLabel('Registered target').selectOption({ label: target });
  const next = region.getByRole('button', { name: 'Continue' });
  await next.click();
  await expect(region.getByText('Validation passed')).toBeVisible();
  await next.click();
  const confirm = region.getByRole('button', { name: 'Confirm and apply' });
  const confirmOwner = page.getByTestId('local-owner-confirm');
  await expect(confirm.or(confirmOwner)).toBeVisible();
  if (await confirmOwner.isVisible()) await confirmOwner.click();
  const previousChange = new URL(page.url()).searchParams.get('change');
  await confirm.click();
  await page.waitForURL((url) => Boolean(url.searchParams.get('change')) && url.searchParams.get('change') !== previousChange);
  await expect(page.getByTestId('settings-change-receipt').getByText('Verified after applying')).toBeVisible();
}

async function collect(page: Page, count: number) {
  const detail = detailRegion(page);
  const completed = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/collect'));
  await detail.getByRole('button', { name: 'Collect Now' }).click();
  const response = await completed;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ data: { collected: true, object_count: count } });
  await expect(detail.getByText(`Collection completed: ${count} item(s) updated`)).toBeVisible();
}

async function stage(page: Page, token: string) {
  const input = page.getByLabel('Access token');
  await input.fill(token);
  const saved = page.waitForResponse((response) => response.url().endsWith('/sources/credentials'));
  await page.getByRole('button', { name: 'Stage the token' }).click();
  const response = await saved;
  expect(response.status()).toBe(200);
  const result = await response.json() as { credential_ref: string };
  expect(result.credential_ref).toMatch(/^cred_/u);
  expect(JSON.stringify(result)).not.toContain(token);
  await expect(input).toHaveValue('');
  return result.credential_ref;
}

async function openGithub(page: Page, repo: string, path: string) {
  const type = page.getByLabel('Source type');
  await expect.poll(() => type.locator('option').evaluateAll((items) => items.map((item) => item.getAttribute('value'))))
    .toEqual(['rss', 'webpage', 'github', 'directory']);
  await type.selectOption('github');
  await expect(page.getByLabel('Branch')).toHaveValue('main');
  await expect(page.getByRole('button', { name: 'Stage the token' })).toBeDisabled();
  await page.getByLabel('Repository', { exact: true }).fill(repo);
  await page.getByLabel('Branch').fill(collectionBranch);
  await page.getByLabel(/(?:folder|repository-relative) path/i).fill(path);
  await expect(page.getByRole('button', { name: 'Preview source' })).toBeDisabled();
}

async function manageSource(page: Page, desk: LocalServerHandle, target: string, nextFrequency: string, nextTrigger: boolean) {
  const detail = detailRegion(page);
  await detail.getByRole('button', { name: 'Change frequency' }).click();
  await detail.getByLabel(frequency).selectOption(nextFrequency);
  await detail.getByRole('checkbox', { name: autoTrigger }).setChecked(nextTrigger);
  await apply(page, detail, target);
  expect(sourceConfig(desk, target)).toMatchObject({ config_revision: 2, frequency: nextFrequency, has_trigger_rule: Number(nextTrigger) });
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(detail.getByText(`Collection frequency: ${nextFrequency}`, { exact: false })).toBeVisible();

  await detail.getByRole('button', { name: 'Pause collection' }).click();
  await apply(page, detail, target);
  expect(sourceConfig(desk, target)).toMatchObject({ status: 'paused', config_revision: 3 });
  await expect(detail.getByRole('button', { name: 'Collect Now' })).toHaveCount(0);
  await detail.getByRole('button', { name: 'Resume collection' }).click();
  await apply(page, detail, target);
  expect(sourceConfig(desk, target)).toMatchObject({ status: 'enabled', config_revision: 4 });
  await collect(page, 0);
  await detail.getByRole('button', { name: 'Disconnect source' }).click();
  await apply(page, detail, target);
  expect(sourceConfig(desk, target)).toMatchObject({ status: 'disconnected', config_revision: 5 });
  await expect(detail.getByRole('button', { name: /Collect Now|Resume collection|Change frequency/ })).toHaveCount(0);
  await page.reload();
  await sourceButton(page, target).click();
  await expect(detail.getByText('Disconnected', { exact: false })).toBeVisible();
}

test('GitHub stages a token, previews and saves a path, then collects after a restart', async ({ page, collection }) => {
  let desk = await collection.start();
  const text = '# Scoped fixture guide\n';
  const blobPath = collection.upstream.putFile('docs/guide.md', text);
  const outsidePath = collection.upstream.putFile('docs-private/hidden.md', '# Excluded\n');
  const target = githubTarget('docs');
  await page.goto(`${desk.url}/settings/collection`);
  await openGithub(page, collectionRepo, './docs/');
  await stage(page, 'invalid-fixture-token');
  const preview = page.getByRole('button', { name: 'Preview source' });
  await preview.click();
  await expect(page.locator('main').getByRole('alert')).toBeVisible();
  expect(sourceConfig(desk, target)).toBeUndefined();

  const staged = await stage(page, collectionToken);
  await preview.click();
  const region = previewRegion(page);
  await expect(region).toContainText('docs/guide.md');
  await expect(region).not.toContainText('docs-private');
  expect(await region.getByLabel(frequency).locator('option').evaluateAll((items) => items.map((item) => item.getAttribute('value'))))
    .toEqual(['poll', '30m', '1h', '6h', '24h']);
  await region.getByLabel(frequency).selectOption('30m');
  await region.getByRole('checkbox', { name: autoTrigger }).check();
  await apply(page, region, target);
  const saved = sourceConfig(desk, target);
  expect(saved).toMatchObject({ connector_type: 'github', status: 'enabled', config_revision: 1, frequency: '30m', has_trigger_rule: 1 });
  expect(saved?.credential_ref).toMatch(/^conn_/u);
  expect(saved?.credential_ref).not.toBe(staged);
  expect(statSync(join(desk.dataDir, 'credentials', 'sources', saved!.credential_ref!)).mode & 0o777).toBe(0o600);

  desk = await collection.start();
  await page.goto(`${desk.url}/settings/collection`);
  await sourceButton(page, target).click();
  await expect(detailRegion(page)).toContainText('Auto-trigger');
  await collect(page, 1);
  await expect(detailRegion(page)).toContainText('First successful collection');
  expect(await contentsFor(desk, target)).toEqual([{ locator: 'docs/guide.md', contents: text }]);
  expect(collection.upstream.githubRequests.slice(-2)).toEqual([collectionTreePath, blobPath]);
  expect(collection.upstream.githubRequests).not.toContain(outsidePath);
  expect(admittedWork(desk)).toEqual({ n: 1 });
  await collect(page, 0);
  await manageSource(page, desk, target, '6h', false);
});

test('GitHub accepts a repository URL and saves an explicitly approved repository root', async ({ page, collection }) => {
  const desk = await collection.start();
  const target = githubTarget('.');
  collection.upstream.putFile('README.md', '# Root\n');
  collection.upstream.putFile('docs/guide.md', '# Nested\n');
  await page.goto(`${desk.url}/settings/collection`);
  await openGithub(page, `https://github.com/${collectionRepo}.git`, '.');
  await stage(page, collectionToken);
  await page.getByRole('button', { name: 'Preview source' }).click();
  await expect(previewRegion(page)).toContainText('README.md');
  await expect(previewRegion(page)).toContainText('docs/guide.md');
  await apply(page, previewRegion(page), target);
  await page.reload();
  await sourceButton(page, target).click();
  await collect(page, 2);
  expect(await contentsFor(desk, target)).toEqual([
    { locator: 'README.md', contents: '# Root\n' }, { locator: 'docs/guide.md', contents: '# Nested\n' },
  ]);
  expect(admittedWork(desk)).toEqual({ n: 0 });
});

test('staging a replacement GitHub token invalidates the previous source preview', async ({ page, collection }) => {
  const desk = await collection.start();
  collection.upstream.putFile('docs/guide.md', '# Verified\n');
  await page.goto(`${desk.url}/settings/collection`);
  await openGithub(page, collectionRepo, 'docs');
  await stage(page, collectionToken);
  const preview = page.getByRole('button', { name: 'Preview source' });
  await preview.click();
  await expect(previewRegion(page)).toContainText('docs/guide.md');

  await stage(page, 'invalid-replacement-token');
  await expect(previewRegion(page)).toHaveCount(0);
  await preview.click();
  await expect(page.locator('main').getByRole('alert')).toBeVisible();
  expect(sourceConfig(desk, githubTarget('docs'))).toBeUndefined();
});

test('the unavailable GitHub credential provider prevents staging and creating a source', async ({ page, collection }) => {
  const desk = await collection.start({ credentialProvider: false });
  await page.goto(`${desk.url}/settings/collection`);
  await openGithub(page, collectionRepo, 'docs');
  await page.getByLabel('Access token').fill(collectionToken);
  const response = page.waitForResponse((reply) => reply.url().endsWith('/sources/credentials'));
  await page.getByRole('button', { name: 'Stage the token' }).click();
  const returned = await response;
  expect(returned.status()).toBe(503);
  expect(await returned.json()).toMatchObject({ code: 'UNAVAILABLE', params: { reason: 'credential_provider_not_configured' } });
  await expect(page.locator('main').getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Preview source' })).toBeDisabled();
  expect(collection.upstream.githubRequests).toEqual([]);
  expect(sourceConfig(desk, githubTarget('docs'))).toBeUndefined();
});

test('an approved local folder collects actual files and persists lifecycle changes', async ({ page, collection }) => {
  const desk = await collection.start();
  const initial = '# Original folder document\n';
  writeFileSync(join(collection.folder, 'note.md'), initial);
  await page.goto(`${desk.url}/settings/collection`);
  await page.getByLabel('Source type').selectOption('directory');
  await page.getByLabel('Folder path').fill(collection.folder);
  await page.getByRole('button', { name: 'Preview source' }).click();
  const region = previewRegion(page);
  await expect(region).toContainText('note.md');
  await expect(region.getByRole('checkbox', { name: autoTrigger })).toBeChecked();
  const target = await region.locator('p code').first().innerText();
  await apply(page, region, target);
  await page.reload();
  await sourceButton(page, target).click();
  await expect(detailRegion(page)).toContainText('Directory reading is available.');
  await collect(page, 1);
  expect(await contentsFor(desk, target)).toEqual([{ locator: 'note.md', contents: initial }]);
  await manageSource(page, desk, target, '24h', false);
});

test('editing a saved source keeps a separate add-source frequency selection', async ({ page, collection }) => {
  const desk = await collection.start();
  await page.goto(`${desk.url}/settings/collection`);
  const type = page.getByLabel('Source type');
  const url = page.getByLabel('Target URL');
  const preview = page.getByRole('button', { name: 'Preview source' });
  await type.selectOption('webpage');
  await url.fill(collectionPageUrl);
  await preview.click();
  await apply(page, previewRegion(page), collectionPageUrl);

  await type.selectOption('rss');
  await url.fill(collectionFeedUrl);
  await preview.click();
  const newFrequency = previewRegion(page).getByLabel(frequency);
  await newFrequency.selectOption('6h');
  await sourceButton(page, collectionPageUrl).click();
  const detail = detailRegion(page);
  await detail.getByRole('button', { name: 'Change frequency' }).click();
  const savedFrequency = detail.getByLabel(frequency);
  await expect(savedFrequency).toHaveValue('poll');
  await expect(newFrequency).toHaveValue('6h');

  await savedFrequency.selectOption('30m');
  await apply(page, detail, collectionPageUrl);
  await expect(newFrequency).toHaveValue('6h');
  await apply(page, previewRegion(page), collectionFeedUrl);
  expect(sourceConfig(desk, collectionPageUrl)).toMatchObject({ frequency: '30m' });
  expect(sourceConfig(desk, collectionFeedUrl)).toMatchObject({ frequency: '6h' });
});

test('the source inventory paginates without carrying a selection to the next page', async ({ page, collection }) => {
  const desk = await collection.start();
  const target = (index: number) => `https://inventory.example.test/source-${String(index).padStart(2, '0')}`;
  inspect(desk, (db) => {
    const now = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO source_configs (source_id,account_id,data_domain,connector_type,normalized_target,
      physical_root,scope_json,excludes_json,credential_ref,frequency,history,has_trigger_rule,enabled,status,config_revision,
      schema_version,created_at,updated_at) VALUES (?,'owner','personal','webpage',?,?,'{}','[]',NULL,'poll','none',0,0,'paused',1,'1.0',?,?)`);
    for (let index = 0; index < 51; index += 1) {
      insert.run(`src_inventory_${String(index).padStart(2, '0')}`, target(index), target(index), now, now);
    }
  });
  await page.goto(`${desk.url}/settings/collection`);
  await sourceButton(page, target(0)).click();
  await expect(detailRegion(page)).toContainText(target(0));
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(sourceButton(page, target(50))).toBeVisible();
  await expect(sourceButton(page, target(0))).toHaveCount(0);
  await expect(detailRegion(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to first page' }).click();
  await expect(sourceButton(page, target(0))).toBeVisible();
  await expect(sourceButton(page, target(50))).toHaveCount(0);
});

for (const [kind, target, modifyFrequency] of [
  ['rss', collectionFeedUrl, '1h'],
  ['webpage', collectionPageUrl, '30m'],
] as const) {
  test(`${kind} previews, persists, collects changed content, and supports all lifecycle actions`, async ({ page, collection }) => {
    const desk = await collection.start();
    await page.goto(`${desk.url}/settings/collection`);
    await page.getByLabel('Source type').selectOption(kind);
    const url = page.getByLabel('Target URL');
    const preview = page.getByRole('button', { name: 'Preview source' });
    await url.fill('https://private.example.test/');
    await preview.click();
    await expect(page.locator('main').getByRole('alert')).toBeVisible();
    expect(collection.upstream.httpRequests).toEqual([]);
    await url.fill(target);
    await preview.click();
    const region = previewRegion(page);
    await expect(region).toContainText('Samples: 1');
    await expect(region).toContainText('Exact URLs this source may read');
    await expect(region.getByRole('checkbox', { name: autoTrigger })).not.toBeChecked();
    await region.getByRole('checkbox', { name: autoTrigger }).check();
    await apply(page, region, target);
    await page.reload();
    await page.getByLabel('Source type').selectOption(kind);
    await url.fill(target);
    await preview.click();
    await expect(region.getByRole('button', { name: 'Show existing source' })).toBeVisible();
    await region.getByRole('button', { name: 'Show existing source' }).click();
    await collect(page, 0);
    const detail = detailRegion(page);
    await expect(detail).toContainText('First successful collection');
    if (kind === 'rss') {
      const callsBeforeHistory = collection.upstream.httpRequests.length;
      await detail.getByText('Import RSS history', { exact: true }).click();
      await detail.getByLabel('From (UTC, inclusive)').fill('2026-12-06T00:00');
      await detail.getByLabel('Until (UTC, exclusive)').fill('2026-12-08T00:00');
      await detail.getByLabel('Maximum items').fill('1');
      await detail.getByLabel('Maximum bytes').fill('4096');
      await detail.getByRole('button', { name: 'Preview history' }).click();
      await expect(detail).toContainText('Items selected: 1 / 1');
      await expect(detail).toContainText('Additional network requests: 0');
      await apply(page, detail, target);
      await expect(page.getByRole('region', { name: 'Import receipt' })).toContainText('Imported items: 1');
      await page.reload();
      await expect(page.getByRole('region', { name: 'Import receipt' })).toContainText('Imported items: 1');
      expect(collection.upstream.httpRequests).toHaveLength(callsBeforeHistory);
      await sourceButton(page, target).click();
      collection.upstream.replaceFeed('<rss><channel><item><guid>archive</guid><title>Archived item</title>'
        + '<pubDate>Mon, 07 Dec 2026 12:00:00 GMT</pubDate></item>'
        + '<item><guid>news</guid><title>New fixture item</title></item></channel></rss>');
    } else {
      await expect(detail.getByText('Import RSS history', { exact: true })).toHaveCount(0);
      collection.upstream.replacePage('<html><body><p>Changed fixture webpage</p></body></html>');
    }
    await collect(page, 1);
    const contents = await contentsFor(desk, target);
    expect(contents.some(({ contents }) => contents.includes(kind === 'rss' ? 'New fixture item' : 'Changed fixture webpage'))).toBe(true);
    expect(admittedWork(desk)).toEqual({ n: 1 });
    await manageSource(page, desk, target, modifyFrequency, false);
  });
}

test('the background collector schedules each saved frequency from the workbench', async ({ page, collection }) => {
  const clock = Date.now();
  const desk = await collection.start({ sourcePollMs: 50, now: () => new Date(clock) });
  const target = collectionPageUrl;
  await page.goto(`${desk.url}/settings/collection`);
  await page.getByLabel('Source type').selectOption('webpage');
  await page.getByLabel('Target URL').fill(target);
  await page.getByRole('button', { name: 'Preview source' }).click();
  const region = previewRegion(page);
  await expect(region.getByLabel(frequency)).toHaveValue('poll');
  await apply(page, region, target);
  await sourceButton(page, target).click();

  const detail = detailRegion(page);
  const options = [['poll', 15], ['30m', 30], ['1h', 60], ['6h', 360], ['24h', 1_440]] as const;
  for (const [index, [value, minutes]] of options.entries()) {
    if (index > 0) {
      await detail.getByRole('button', { name: 'Change frequency' }).click();
      await detail.getByLabel(frequency).selectOption(value);
      await apply(page, detail, target);
    }
    expect(sourceConfig(desk, target)).toMatchObject({ frequency: value, config_revision: index + 1 });
    await expect.poll(() => inspect(desk, (db) => db.prepare(`SELECT s.config_revision,s.next_at,s.lease_token
      FROM source_schedule s JOIN source_configs c USING(source_id) WHERE c.normalized_target=?`).get(target))).toEqual({
      config_revision: index + 1, next_at: new Date(clock + minutes * 60_000).toISOString(), lease_token: null,
    });
  }
  expect(collection.upstream.httpRequests).toHaveLength(options.length + 1);
  await page.reload();
  await sourceButton(page, target).click();
  await expect(detail).toContainText('Collection frequency: 24h');
});
