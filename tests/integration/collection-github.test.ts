import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { canonicalPayload, sourcePreviewSchema, type Json } from '@patrick/contracts';
import { startLocalServer } from '../../apps/service/src/server.js';
import {
  collectionBranch, collectionRepo, collectionToken, collectionTreePath, startCollectionUpstream,
} from '../support/collection-upstream-fixture.js';

async function withCollectionService(run: (fixture: {
  upstream: Awaited<ReturnType<typeof startCollectionUpstream>>;
  preview: (path: string) => Promise<Response>;
}) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'patrick-collection-service-'));
  let upstream: Awaited<ReturnType<typeof startCollectionUpstream>> | undefined;
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  try {
    upstream = await startCollectionUpstream();
    const desk = await startLocalServer({ host: '127.0.0.1', port: 0, dataDir, webDistDir: null,
      env: {}, hub: 'disabled', feishu: false, githubFetch: upstream.githubFetch });
    server = desk;
    const headers = new Headers({ origin: desk.origin, 'content-type': 'application/json' });
    const post = (route: string, payload: unknown) => fetch(desk.url + '/api/v1' + route, {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    const entered = await post('/session/local', {});
    expect(entered.status).toBe(200);
    const cookie = entered.headers.get('set-cookie')?.split(';', 1)[0];
    if (!cookie) throw new Error('Local collection test did not receive a session');
    headers.set('cookie', cookie);
    const staged = await post('/sources/credentials', { token: collectionToken });
    expect(staged.status).toBe(200);
    const { credential_ref } = await staged.json() as { credential_ref: string };
    expect(credential_ref).toMatch(/^cred_/u);
    const preview = (path: string) => {
      const payload: Json = { type: 'github', target: `github://${collectionRepo}@${collectionBranch}/${path}`,
        repo: collectionRepo, branch: collectionBranch, path, credential_ref,
        request_scope: { account_id: 'owner', caller_id: 'web', data_domain: 'personal', permission_epoch: 1 } };
      return post('/sources/detect', { client_request_id: randomUUID(), expected_revision: null,
        payload_hash: createHash('sha256').update(canonicalPayload(payload)).digest('hex'), payload });
    };
    await run({ upstream, preview });
  } finally {
    await server?.close();
    await upstream?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function readPreview(response: Response) {
  const body = await response.json() as { data?: unknown };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return sourcePreviewSchema.parse(body.data);
}

// This uses the regular server composition and production REST adapter, including credential staging.
test('the local GitHub source sends separate owner and repo segments and encodes a slash in the branch ref', async () => {
  await withCollectionService(async ({ upstream, preview }) => {
    upstream.putFile('docs/guide.md', '# Guide\n');
    upstream.putFile('docs-private/hidden.md', '# Out of scope\n');
    const response = await preview('docs');
    expect(upstream.githubRequests).toEqual([collectionTreePath]);
    expect(await readPreview(response)).toMatchObject({ allowed_urls: [], samples: [{ locator: 'docs/guide.md', byteLength: 8 }] });
  });
});

test('GitHub previews respect the eight-sample response contract for populated folders', async () => {
  await withCollectionService(async ({ upstream, preview }) => {
    for (let index = 0; index < 12; index += 1) upstream.putFile(`docs/guide-${index}.md`, '# Guide\n');
    const result = await readPreview(await preview('docs'));
    expect(result.samples).toHaveLength(8);
    expect(result.samples.every(({ locator }) => locator.startsWith('docs/'))).toBe(true);
  });
});

test('a verified GitHub preview includes an exact file', async () => {
  await withCollectionService(async ({ upstream, preview }) => {
    upstream.putFile('docs/guide.md', '# Guide\n');
    expect((await readPreview(await preview('docs/guide.md'))).samples).toEqual([
      { locator: 'docs/guide.md', byteLength: 8 },
    ]);
  });
});

test('a missing GitHub path fails preview instead of returning an empty approval', async () => {
  await withCollectionService(async ({ upstream, preview }) => {
    upstream.putFile('docs-private/hidden.md', '# Private\n');
    const missing = await preview('docs');
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({ code: 'UNPROCESSABLE', params: { reason: 'source_target' } });
  });
});

test('an explicit dot previews files from the repository root and its subfolders', async () => {
  await withCollectionService(async ({ upstream, preview }) => {
    upstream.putFile('README.md', '# Public fixture\n');
    upstream.putFile('docs/guide.md', '# Guide\n');
    expect((await readPreview(await preview('.'))).samples.map(({ locator }) => locator)).toEqual(['README.md', 'docs/guide.md']);
  });
});
