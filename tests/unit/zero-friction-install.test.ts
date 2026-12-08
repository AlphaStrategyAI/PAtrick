import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { startLocalServer } from '../../apps/service/src/server.js';
import { buildMacosApp, parseBuildMacosAppArgs } from '../../scripts/build-macos-app.mjs';
import { buildStandaloneBundle } from '../../scripts/build-standalone.mjs';
import { readRuntimeMetadata } from '../../scripts/patrick-cli.mjs';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const repairHeading = 'PAtrick 网页组件缺失';

// Raw HTTP lets us specify navigation headers without fetch adding Sec-Fetch-Mode: cors.
function http(url: string, path: string, options: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {}) {
  return new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(new URL(path, url), { method: options.method, headers: options.headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk: string) => { body += chunk; });
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(5_000, () => req.destroy(new Error(`HTTP timeout: ${path}`)));
    req.once('error', reject);
    req.end(options.body);
  });
}

function assertNoAncestorModules(directory: string) {
  for (let ancestor = realpathSync(directory); ; ancestor = dirname(ancestor)) {
    const modules = join(ancestor, 'node_modules');
    expect(lstatSync(modules, { throwIfNoEntry: false }), modules).toBeUndefined();
    if (dirname(ancestor) === ancestor) break;
  }
}

describe('standalone release outside the source repository', () => {
  let outputDir: string;
  let extracted: string;
  let home: string;

  beforeAll(async () => {
    outputDir = mkdtempSync(join(tmpdir(), 'patrick-e2e-build-'));
    extracted = realpathSync(mkdtempSync(join(tmpdir(), 'patrick-e2e-out-')));
    const relativeToRepo = relative(repoRoot, extracted);
    expect(isAbsolute(relativeToRepo) || relativeToRepo.startsWith(`..${sep}`)).toBe(true);
    home = join(outputDir, 'home');
    mkdirSync(home);

    const bundle = await buildStandaloneBundle({
      outputDir,
      skipWebBuild: existsSync(join(repoRoot, 'apps/web/dist/index.html')),
    });
    if (!('manifestPath' in bundle)) throw new Error('Expected a packaged standalone archive');
    expect(dirname(bundle.archivePath)).toBe(outputDir);
    expect(basename(bundle.archivePath)).toMatch(/^patrick-standalone-.*\.tar\.gz$/);
    expect(existsSync(bundle.archivePath)).toBe(true);
    const entries = execFileSync('tar', ['-tzf', bundle.archivePath], { encoding: 'utf8', timeout: 15_000 });
    expect(entries).not.toMatch(/(?:^|\/)node_modules(?:\/|$)/m);
    execFileSync('tar', ['-xzf', bundle.archivePath, '-C', extracted], { timeout: 15_000 });
    assertNoAncestorModules(extracted);
  }, 120_000);

  afterAll(() => {
    for (const dir of [extracted, outputDir]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function cleanEnv(dataDir: string): NodeJS.ProcessEnv {
    return {
      HOME: home,
      PATH: '/usr/bin:/bin',
      NODE_PATH: '',
      PATRICK_HOST: '127.0.0.1',
      PATRICK_PORT: '0',
      PATRICK_DATA_DIR: dataDir,
      PATRICK_AUTO_PORT: '1',
      PATRICK_OPEN: '0',
      PATRICK_FEISHU: 'off',
    };
  }

  test('doctor checks the bundled web build, Hub pin and built-in SQLite without workspace dependencies', () => {
    const run = spawnSync(process.execPath, ['scripts/doctor.mjs', '--json'], {
      cwd: extracted, env: cleanEnv(join(outputDir, 'doctor-data')), encoding: 'utf8', timeout: 15_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: true,
      results: expect.arrayContaining([
        expect.objectContaining({ name: 'hub pin', level: 'ok' }),
        expect.objectContaining({ name: 'web build', level: 'ok' }),
        expect.objectContaining({ name: 'npm deps', level: 'ok', detail: 'standalone runtime bundle ready' }),
        expect.objectContaining({ name: 'node:sqlite', level: 'ok', detail: expect.stringContaining('FTS5') }),
      ]),
    });
  });

  test('serves the built workbench, creates a session, and persists and indexes Markdown', async () => {
    const dataDir = join(outputDir, 'service-data');
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: extracted, env: cleanEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { logs += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { logs += chunk; });
    child.once('error', (error) => { logs += String(error); });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    try {
      const runtime = await vi.waitFor(() => {
        const metadata = readRuntimeMetadata(dataDir);
        expect(metadata, logs).not.toBeNull();
        return metadata!;
      }, { timeout: 10_000 });
      expect(runtime.pid).toBe(child.pid);
      expect(runtime.url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
      const { url, origin } = runtime;
      expect((await http(url, '/healthz')).status).toBe(200);

      const page = await http(url, '/', { headers: { accept: 'text/html' } });
      expect(page.status).toBe(200);
      expect(page.headers['content-type']).toMatch(/^text\/html\b/);
      expect(page.body).toBe(readFileSync(join(extracted, 'web/dist/index.html'), 'utf8'));
      const assetPath = page.body.match(/(?:src|href)="(\/assets\/[^"\s]+\.(?:js|css))"/)?.[1];
      expect(assetPath).toBeDefined();
      const asset = await http(url, assetPath!);
      expect(asset.status).toBe(200);
      expect(asset.headers['content-type']).toMatch(/javascript|text\/css/);
      expect(asset.body.length).toBeGreaterThan(0);

      const session = await http(url, '/api/v1/session/local', { method: 'POST', headers: { origin } });
      expect(session.status, session.body).toBe(200);
      const cookie = session.headers['set-cookie']?.[0]?.split(';')[0];
      expect(cookie).toMatch(/^[^=]+=[^=]+/);
      const headers = { cookie, origin };
      expect((await http(url, '/api/v1/setup/status', { headers })).status).toBe(200);

      // Keep the full match within FTS5 snippet()'s 24-trigram window.
      const keyword = `standalone${randomUUID().slice(0, 6)}`;
      const path = 'knowledge/standalone-smoke.md';
      const content = `# Standalone smoke test\n\n${keyword}\n`;
      const payload = JSON.stringify({ path, content });
      const put = await http(url, '/api/v1/workspace/doc', {
        method: 'PUT', body: payload,
        headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      });
      expect(put.status, put.body).toBe(200);
      expect(JSON.parse(put.body)).toMatchObject({ path, content });
      expect(readFileSync(join(dataDir, 'workspace', path), 'utf8')).toBe(content);

      const list = await http(url, '/api/v1/workspace/docs', { headers });
      expect(list.status, list.body).toBe(200);
      expect(JSON.parse(list.body).docs).toContainEqual(expect.objectContaining({ path }));

      for (const [query, expectedPaths] of [[keyword, [path]], [`absent${keyword}`, []]] as const) {
        const search = await http(url, `/api/v1/workspace/search?q=${encodeURIComponent(query)}`, { headers });
        expect(search.status, search.body).toBe(200);
        const json = JSON.parse(search.body) as { query: string; results: { path: string; snippet: string }[] };
        expect(json.query).toBe(query);
        expect(json.results.map((doc) => doc.path)).toEqual(expectedPaths);
        // SQLite's FTS5 snippet highlights a match; the LIKE fallback does not.
        if (query === keyword) expect(json.results[0]?.snippet).toContain(`[${keyword}]`);
      }
    } finally {
      const signalled = child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      try {
        const result = await closed;
        expect(signalled, logs).toBe(true);
        expect(result, logs).toEqual({ code: 0, signal: null });
        expect(readRuntimeMetadata(dataDir)).toBeNull();
      } finally {
        clearTimeout(killTimer);
      }
    }
  }, 45_000);

  test('--standalone stages a macOS app with server.mjs and no node_modules', () => {
    const result = buildMacosApp({
      ...parseBuildMacosAppArgs(['--standalone']),
      outDir: join(outputDir, 'macos'),
      arch: process.arch === 'arm64' ? 'arm64' : 'x64',
      nodeBin: process.execPath,
      skipCompile: true,
    });
    expect(result.compiled).toBe(false);
    expect(result.runtimeBundled).toBe(true);
    const runtime = join(result.appPath, 'Contents/Resources/app');
    expect(lstatSync(join(runtime, 'server.mjs')).isFile()).toBe(true);
    expect(readdirSync(runtime, { recursive: true }).join('\n')).not.toMatch(/(?:^|\/)node_modules(?:\/|$)/m);
  }, 120_000);

  test('refuses to start a copied runtime without its migration manifest', () => {
    const broken = join(outputDir, 'missing-migrations');
    cpSync(extracted, broken, { recursive: true });
    assertNoAncestorModules(broken);
    const manifest = join(broken, 'migrations', 'manifest.json');
    rmSync(manifest);
    const run = spawnSync(process.execPath, ['server.mjs'], {
      cwd: broken, env: cleanEnv(join(outputDir, 'broken-data')), encoding: 'utf8', timeout: 10_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
    expect(run.stderr).toContain('Failed to start PAtrick local service:');
    expect(run.stderr).toContain('ENOENT');
    expect(run.stderr).toContain(manifest);
    expect(run.stdout).not.toContain('PAtrick local service listening on');
  });
});

describe('static workbench state and repair-page navigation boundaries', () => {
  async function withStaticState(
    state: 'ready' | 'missing' | 'disabled' | 'invalid',
    check: (url: string) => Promise<void>,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'patrick-repair-page-'));
    try {
      const webDistDir = state === 'disabled' ? null : join(dir, 'web');
      if (state === 'invalid') writeFileSync(webDistDir!, 'not a directory');
      if (state === 'ready') {
        mkdirSync(webDistDir!);
        writeFileSync(join(webDistDir!, 'index.html'), '<title>Built workbench</title>');
      }
      const server = await startLocalServer({
        host: '127.0.0.1', port: 0, dataDir: join(dir, 'data'), webDistDir, feishu: false, env: {},
      });
      try {
        await check(server.url);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('missing: only HTML GET navigation to / and /setup receives repair guidance', async () => {
    await withStaticState('missing', async (url) => {
      for (const [path, headers] of [
        ['/', { accept: 'text/html,application/xhtml+xml' }],
        ['/setup', { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }],
      ] as const) {
        const res = await http(url, path, { headers });
        expect(res.status, path).toBe(200);
        expect(res.headers).toMatchObject({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          vary: 'Accept, Sec-Fetch-Mode, Sec-Fetch-Dest',
          'x-content-type-options': 'nosniff',
        });
        expect(res.body).toContain(repairHeading);
      }
      const denied = [
        { path: '/', headers: { accept: 'text/html', 'sec-fetch-mode': 'cors' } },
        { path: '/', headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'image' } },
        ...['application/json', 'text/html;q=0', '*/*'].map((accept) => ({ path: '/', headers: { accept } })),
        { path: '/unknown', headers: { accept: 'text/html' } },
        { path: '/', method: 'HEAD', headers: { accept: 'text/html' } },
      ];
      for (const { path, ...options } of denied) {
        const res = await http(url, path, options);
        expect(res.status, JSON.stringify({ path, ...options })).toBe(404);
        expect(res.body).not.toContain(repairHeading);
      }
      expect((await http(url, '/healthz')).status).toBe(200);
    });
  });

  test.each(['disabled', 'invalid'] as const)('%s: even an HTML navigation is not a repair page', async (state) => {
    await withStaticState(state, async (url) => {
      const res = await http(url, '/', { headers: { accept: 'text/html' } });
      expect(res.status).toBe(404);
      expect(res.body).not.toContain(repairHeading);
    });
  });

  test('ready: serves the index instead of repair guidance', async () => {
    await withStaticState('ready', async (url) => {
      const res = await http(url, '/setup', { headers: { accept: 'text/html' } });
      expect(res.status).toBe(200);
      expect(res.body).toBe('<title>Built workbench</title>');
    });
  });
});
