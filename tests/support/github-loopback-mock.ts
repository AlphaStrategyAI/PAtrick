import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { expect } from 'vitest';
import { gitBlobSha, gitCommitSha, gitTreeSha } from '../../packages/integrations/publisher/build.js';
import type { TreeEntry } from '../../packages/integrations/publisher/github.js';

// Loopback GitHub REST double used by the local golden-path test. Same wire behaviour as the
// PAT delivery test double: single base branch, ref/tree/commit/blob writes, and pull requests.
const NOW = '2026-12-05T12:00:00.000Z';
const MERGE_TIME = '2026-12-05T13:00:00.000Z';
const CLOSE_TIME = '2026-12-05T13:30:00.000Z';
const OWNER = 'personal-owner';
const REPO = 'my-plans';
const REPO_ID = 987654;
const BASE_REF = 'main';
const cleanups: Array<() => Promise<void> | void> = [];

export async function closeGitHubMocks() {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

type StoredPull = {
  number: number;
  head: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  merged: boolean;
  updatedAt: string;
};

export async function startLoopbackGitHubMock(options: { owner?: string; repo?: string; repoId?: number } = {}) {
  const owner = options.owner ?? OWNER;
  const repo = options.repo ?? REPO;
  let currentRepoId = options.repoId ?? REPO_ID;

  const readmeBytes = Buffer.from('# My Plans\n');
  const readmeSha = gitBlobSha(readmeBytes);
  const baseTreeEntries = new Map<string, TreeEntry>([
    ['README.md', { path: 'README.md', type: 'blob', mode: '100644', sha: readmeSha }],
  ]);
  const baseTreeSha = gitTreeSha(baseTreeEntries);
  const baseCommitSha = gitCommitSha(baseTreeSha, [], NOW, 'Initial commit');

  const blobs = new Map<string, Buffer>([[readmeSha, readmeBytes]]);
  const trees = new Map<string, Map<string, TreeEntry>>([[baseTreeSha, new Map(baseTreeEntries)]]);
  const commits = new Map<string, { tree: string; parents: string[] }>([
    [baseCommitSha, { tree: baseTreeSha, parents: [] }],
  ]);
  const refs = new Map<string, string>([[BASE_REF, baseCommitSha]]);
  const pulls = new Map<number, StoredPull>();
  let nextPullNumber = 1;
  const calls: Array<{ method: string; path: string; body?: unknown; auth?: string | null }> = [];
  let rulesetRequested = false;

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  }

  function sendJson(res: ServerResponse, status: number, payload: unknown) {
    const data = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
    res.end(data);
  }

  function renderPull(pr: StoredPull) {
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.merged ? pr.updatedAt : null,
      updated_at: pr.updatedAt,
      html_url: `https://github.com/${owner}/${repo}/pull/${pr.number}`,
      head: { ref: pr.branch, sha: pr.head, repo: { id: currentRepoId } },
      base: { ref: pr.baseRef, sha: pr.baseSha, repo: { id: currentRepoId } },
    };
  }

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    const prefix = `/repos/${owner}/${repo}`;
    const body = method === 'GET' ? undefined : await readBody(req);
    calls.push({ method, path: pathname, body, auth: req.headers.authorization ?? null });

    if (!pathname.startsWith(prefix)) {
      sendJson(res, 404, { message: 'Not Found' });
      return;
    }
    const rest = pathname.slice(prefix.length);

    if (rest === '' && method === 'GET') {
      sendJson(res, 200, { id: currentRepoId, full_name: `${owner}/${repo}`, default_branch: BASE_REF });
      return;
    }
    if (rest.startsWith('/rulesets/')) {
      rulesetRequested = true;
      sendJson(res, 404, { message: 'Rulesets unavailable on personal repository' });
      return;
    }
    if (rest.startsWith('/git/ref/heads/') && method === 'GET') {
      const refName = rest.slice('/git/ref/heads/'.length);
      const sha = refs.get(refName);
      if (!sha) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      sendJson(res, 200, { ref: `refs/heads/${refName}`, object: { sha, type: 'commit' } });
      return;
    }
    if (rest === '/git/refs' && method === 'POST') {
      const fullRef = String(body?.ref ?? '');
      const sha = String(body?.sha ?? '');
      if (!fullRef.startsWith('refs/heads/') || !commits.has(sha)) {
        sendJson(res, 422, { message: 'Invalid ref' });
        return;
      }
      const refName = fullRef.slice('refs/heads/'.length);
      if (refs.has(refName)) {
        sendJson(res, 422, { message: 'Reference already exists' });
        return;
      }
      refs.set(refName, sha);
      sendJson(res, 201, { ref: fullRef, object: { sha, type: 'commit' } });
      return;
    }
    if (rest.startsWith('/git/refs/heads/') && method === 'PATCH') {
      if (body?.force !== false) {
        sendJson(res, 422, { message: 'Force update forbidden' });
        return;
      }
      const refName = rest.slice('/git/refs/heads/'.length);
      const sha = String(body?.sha ?? '');
      if (!refs.has(refName) || !commits.has(sha)) {
        sendJson(res, 422, { message: 'Invalid ref update' });
        return;
      }
      refs.set(refName, sha);
      for (const pr of pulls.values()) {
        if (pr.branch === refName && pr.state === 'open') pr.head = sha;
      }
      sendJson(res, 200, { ref: `refs/heads/${refName}`, object: { sha, type: 'commit' } });
      return;
    }
    if (rest.startsWith('/git/blobs/') && method === 'GET') {
      const sha = rest.slice('/git/blobs/'.length);
      const data = blobs.get(sha);
      if (!data) {
        sendJson(res, 404, { message: 'Blob not found' });
        return;
      }
      sendJson(res, 200, { sha, size: data.byteLength, content: data.toString('base64'), encoding: 'base64' });
      return;
    }
    if (rest === '/git/blobs' && method === 'POST') {
      const data = Buffer.from(String(body?.content ?? ''), 'base64');
      const sha = gitBlobSha(data);
      blobs.set(sha, data);
      sendJson(res, 201, { sha });
      return;
    }
    if (rest.startsWith('/git/trees/') && method === 'GET') {
      const sha = rest.slice('/git/trees/'.length);
      const map = trees.get(sha);
      if (!map) {
        sendJson(res, 404, { message: 'Tree not found' });
        return;
      }
      sendJson(res, 200, { sha, tree: [...map.values()], truncated: false });
      return;
    }
    if (rest === '/git/trees' && method === 'POST') {
      const baseTree = trees.get(String(body?.base_tree ?? ''));
      const additions = Array.isArray(body?.tree) ? body.tree as TreeEntry[] : [];
      if (!baseTree) {
        sendJson(res, 422, { message: 'Base tree missing' });
        return;
      }
      const next = new Map(baseTree);
      for (const entry of additions) {
        next.set(entry.path, { path: entry.path, type: entry.type, mode: entry.mode, sha: entry.sha });
      }
      const sha = gitTreeSha(next);
      trees.set(sha, next);
      sendJson(res, 201, { sha, tree: [...next.values()], truncated: false });
      return;
    }
    if (rest.startsWith('/git/commits/') && method === 'GET') {
      const sha = rest.slice('/git/commits/'.length);
      const commit = commits.get(sha);
      if (!commit) {
        sendJson(res, 404, { message: 'Commit not found' });
        return;
      }
      sendJson(res, 200, {
        sha,
        tree: { sha: commit.tree },
        parents: commit.parents.map((parent) => ({ sha: parent })),
      });
      return;
    }
    if (rest === '/git/commits' && method === 'POST') {
      const treeSha = String(body?.tree ?? '');
      const parents = Array.isArray(body?.parents) ? body.parents.map(String) : [];
      const author = body?.author as { date?: string } | undefined;
      const message = String(body?.message ?? '');
      const sha = gitCommitSha(treeSha, parents, String(author?.date ?? NOW), message);
      commits.set(sha, { tree: treeSha, parents });
      sendJson(res, 201, { sha, tree: { sha: treeSha } });
      return;
    }
    if (rest === '/pulls' && method === 'POST') {
      const branch = String(body?.head ?? '');
      const base = String(body?.base ?? '');
      const headSha = refs.get(branch);
      const baseSha = refs.get(base);
      if (!headSha || !baseSha) {
        sendJson(res, 422, { message: 'Branch missing' });
        return;
      }
      const pr: StoredPull = {
        number: nextPullNumber++,
        head: headSha,
        branch,
        baseRef: base,
        baseSha,
        title: String(body?.title ?? ''),
        body: String(body?.body ?? ''),
        state: 'open',
        merged: false,
        updatedAt: NOW,
      };
      pulls.set(pr.number, pr);
      sendJson(res, 201, renderPull(pr));
      return;
    }
    if (rest === '/pulls' && method === 'GET') {
      const headFilter = url.searchParams.get('head') ?? '';
      const baseFilter = url.searchParams.get('base') ?? '';
      const matched = [...pulls.values()].filter((pr) =>
        `${owner}:${pr.branch}` === headFilter && pr.baseRef === baseFilter);
      sendJson(res, 200, matched.map(renderPull));
      return;
    }
    if (rest.startsWith('/pulls/') && method === 'GET') {
      const num = Number(rest.slice('/pulls/'.length));
      const pr = pulls.get(num);
      if (!pr) {
        sendJson(res, 404, { message: 'PR not found' });
        return;
      }
      sendJson(res, 200, renderPull(pr));
      return;
    }

    sendJson(res, 404, { message: `Unhandled ${method} ${pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind mock GitHub server');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));

  const fetchViaLoopback: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    expect(parsed.origin).toBe('https://api.github.com');
    const forwarded = `${baseUrl}${parsed.pathname}${parsed.search}`;
    return globalThis.fetch(forwarded, init);
  };

  return {
    baseUrl,
    baseCommitSha,
    fetch: fetchViaLoopback,
    calls,
    pulls,
    wasRulesetRequested: () => rulesetRequested,
    setRepoId(id: number) { currentRepoId = id; },
    mergePull(number: number, at = MERGE_TIME) {
      const pr = pulls.get(number);
      if (!pr) throw new Error(`PR #${number} not found`);
      pr.state = 'closed';
      pr.merged = true;
      pr.updatedAt = at;
    },
    closePullRejected(number: number, at = CLOSE_TIME) {
      const pr = pulls.get(number);
      if (!pr) throw new Error(`PR #${number} not found`);
      pr.state = 'closed';
      pr.merged = false;
      pr.updatedAt = at;
    },
  };
}
