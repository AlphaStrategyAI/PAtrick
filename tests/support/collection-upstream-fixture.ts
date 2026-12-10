import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { HttpReadPort } from '@patrick/integrations/sources/registry';

export const collectionRepo = 'collection-fixture/handbook';
export const collectionBranch = 'feature/guide';
export const collectionToken = 'collection-fixture-read-token';
export const collectionTreePath = `/repos/${collectionRepo}/git/trees/${encodeURIComponent(collectionBranch)}?recursive=1`;
export const collectionFeedUrl = 'https://feed.example.test/updates.xml';
export const collectionPageUrl = 'https://page.example.test/guide';

function respond(response: ServerResponse, status: number, contentType: string, body: string) {
  response.writeHead(status, { 'content-type': contentType });
  response.end(body);
}

export async function startCollectionUpstream() {
  const files = new Map<string, { sha: string; bytes: Buffer }>();
  const githubRequests: string[] = [];
  const httpRequests: string[] = [];
  let feed = '<rss><channel><item><guid>archive</guid><title>Archived item</title>'
    + '<pubDate>Mon, 07 Dec 2026 12:00:00 GMT</pubDate></item></channel></rss>';
  let page = '<html><body><p>Approved fixture webpage</p></body></html>';
  const server = createServer((request, response) => {
    const target = request.url ?? '';
    if (request.method !== 'GET') {
      respond(response, 405, 'text/plain', 'GET required');
      return;
    }
    if (target === '/updates.xml' || target === '/guide') {
      httpRequests.push(target);
      if (target === '/updates.xml') respond(response, 200, 'application/rss+xml', feed);
      else respond(response, 200, 'text/html', page);
      return;
    }
    githubRequests.push(target);
    const file = [...files.values()].find(({ sha }) => target === `/repos/${collectionRepo}/git/blobs/${sha}`);
    if (target !== collectionTreePath && !file) {
      respond(response, 404, 'application/json', '{"message":"Not Found"}');
      return;
    }
    if (request.headers.authorization !== `Bearer ${collectionToken}`
      || request.headers['x-github-api-version'] !== '2022-11-28') {
      respond(response, 401, 'application/json', '{"message":"Bad credentials"}');
      return;
    }
    const tree = [...files].map(([path, { sha, bytes }]) => ({ path, sha, type: 'blob', size: bytes.length }));
    respond(response, 200, 'application/json', JSON.stringify(file
      ? { encoding: 'base64', content: file.bytes.toString('base64') }
      : { tree, truncated: false }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Collection fixture did not bind');
  const loopback = `http://127.0.0.1:${address.port}`;

  const githubFetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://api.github.com') throw new Error('Unexpected GitHub fixture origin');
    return fetch(loopback + url.pathname + url.search, { ...init, redirect: 'error' });
  };
  const httpPort: HttpReadPort = {
    async resolve(host) {
      return [{ address: host === 'private.example.test' ? '127.0.0.1' : '8.8.8.8', family: 4 }];
    },
    async request(url, _address, signal) {
      if (![collectionFeedUrl, collectionPageUrl].includes(url.href)) throw new Error('Unexpected HTTP source fixture URL');
      const reply = await fetch(loopback + url.pathname, { signal, redirect: 'error' });
      return { status: reply.status, location: reply.headers.get('location'), contentType: reply.headers.get('content-type'),
        bytes: new Uint8Array(await reply.arrayBuffer()) };
    },
  };
  return {
    githubFetch, githubRequests, httpPort, httpRequests,
    putFile(path: string, text: string) {
      const bytes = Buffer.from(text);
      const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      files.set(path, { sha, bytes });
      return `/repos/${collectionRepo}/git/blobs/${sha}`;
    },
    replaceFeed(next: string) { feed = next; },
    replacePage(next: string) { page = next; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
