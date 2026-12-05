import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assertHubIdentity, PINNED_HUB_COMMIT } from '../../packages/integrations/autoloop/client.js';
import {
  LocalHubLauncherError,
  resolvePinnedAutoloopSource,
  startLocalHub,
  verifyPinnedAutoloopSource,
} from '../../apps/service/src/local-hub-launcher.js';
import { startLocalServer } from '../../apps/service/src/server.js';

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function findCachedAutoloopSource(): string | undefined {
  if (process.env.PATRICK_AUTOLOOP_SRC) return process.env.PATRICK_AUTOLOOP_SRC;
  if (existsSync('/tmp/agent-autoloop/host/http.ts')) return '/tmp/agent-autoloop';
  try {
    for (const entry of readdirSync(tmpdir())) {
      if (!entry.startsWith('agent-autoloop-')) continue;
      const candidate = join(tmpdir(), entry);
      if (!existsSync(join(candidate, 'host/http.ts'))) continue;
      try {
        verifyPinnedAutoloopSource(candidate);
        return candidate;
      } catch {
        // Ignore unverified temp directories.
      }
    }
  } catch {
    // Fall back to default resolver.
  }
  return undefined;
}

async function pollUntil<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    last = await fn();
  }
  return last;
}

function extractCookie(response: Response): string {
  const header = response.headers.get('set-cookie');
  const match = header?.match(/patrick_session=([^;]+)/);
  if (!match?.[1]) throw new Error('SESSION_COOKIE_MISSING');
  return `patrick_session=${match[1]}`;
}

test('starts a managed pinned Autoloop Hub, persists 0600 keys, populates hub_snapshots, and serves static UI + fresh health & stats', async () => {
  const dataDir = tempDir('patrick-local-server-');
  const webDistDir = tempDir('patrick-web-dist-');
  mkdirSync(join(webDistDir, 'assets'), { recursive: true });
  writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><html><body>PAtrick Workbench</body></html>\n');
  writeFileSync(join(webDistDir, 'assets', 'app.js'), 'console.log("patrick");\n');

  const cachedSource = findCachedAutoloopSource();
  const server = await startLocalServer({
    port: 0,
    dataDir,
    webDistDir,
    hub: { autoloopSource: cachedSource },
  });

  try {
    expect(server.hub).not.toBeNull();
    expect(server.hub!.mode).toBe('managed');
    expect(server.hub!.commit).toBe(PINNED_HUB_COMMIT);
    await expect(assertHubIdentity(server.hub!.baseUrl, PINNED_HUB_COMMIT)).resolves.toBeUndefined();

    const hubHome = server.hub!.home!;
    expect(existsSync(join(hubHome, 'hub.db'))).toBe(true);
    expect(existsSync(join(hubHome, 'rules.json'))).toBe(true);
    const keysPath = join(hubHome, 'keys.json');
    expect(existsSync(keysPath)).toBe(true);
    expect(statSync(keysPath).mode & 0o777).toBe(0o600);
    const savedKeys = JSON.parse(readFileSync(keysPath, 'utf8')) as Record<string, string>;
    expect(savedKeys.owner).toBe(server.hub!.keys.owner);
    expect(savedKeys.nativeWork).toBe(server.hub!.keys.nativeWork);
    expect(savedKeys.consultationWorker).toBe(server.hub!.keys.consultationWorker);
    expect(savedKeys.notificationWorker).toBe(server.hub!.keys.notificationWorker);

    // Liveness & static SPA hosting
    const healthz = await fetch(`${server.url}/healthz`);
    expect(healthz.status).toBe(200);
    expect(await healthz.json()).toEqual({ ok: true });

    const asset = await fetch(`${server.url}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(await asset.text()).toContain('console.log("patrick")');

    const spa = await fetch(`${server.url}/work`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get('content-type')).toContain('text/html');
    expect(await spa.text()).toContain('PAtrick Workbench');

    // Open local owner session
    const entered = await fetch(`${server.url}/api/v1/session/local`, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(entered.status).toBe(200);
    const cookie = extractCookie(entered);

    // Hub observer populates hub_snapshots -> system health becomes running / fresh
    const health = await pollUntil(
      async () => {
        const res = await fetch(`${server.url}/api/v1/system/health`, { headers: { cookie } });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          freshness: string;
          data: { service: string; freshness: string; impact: string };
        };
      },
      (body) => body.data.freshness === 'fresh' && body.data.service === 'running',
    );
    expect(health.data.service).toBe('running');
    expect(health.data.freshness).toBe('fresh');
    expect(health.data.impact).toBe('projection_current');

    // Local stats producer coverage is synced -> /stats activity metrics report numeric counts instead of null
    const stats = await pollUntil(
      async () => {
        const res = await fetch(`${server.url}/api/v1/stats?period=7d&timezone=UTC`, { headers: { cookie } });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          freshness: string;
          data: {
            coverage: { status: string };
            activity: { owner_decisions: number | null; automatic_decisions: number | null; delivered_work: number | null };
          };
        };
      },
      (body) => body.data.coverage.status === 'complete',
    );
    expect(stats.data.coverage.status).toBe('complete');
    expect(stats.data.activity).toEqual({
      owner_decisions: 0,
      automatic_decisions: 0,
      delivered_work: 0,
    });

    const firstKeys = { ...server.hub!.keys };
    await server.close();

    // Restarting managed hub against the same dataDir preserves persisted keys.json and hub.db
    const restarted = await startLocalHub({ dataDir, autoloopSource: cachedSource });
    try {
      expect(restarted.keys).toEqual(firstKeys);
      expect(await restarted.client.health()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
    } finally {
      await restarted.close();
    }
  } finally {
    await server.close();
  }
}, 30_000);

test('supports PATRICK_HUB_URL external hub override without spawning a subprocess', async () => {
  const dataDir = tempDir('patrick-external-hub-');
  const cachedSource = findCachedAutoloopSource();
  const backing = await startLocalHub({ dataDir, autoloopSource: cachedSource });
  try {
    const external = await startLocalHub({
      env: {
        ...process.env,
        PATRICK_HUB_URL: backing.baseUrl,
        PATRICK_HUB_OWNER_KEY: backing.keys.owner,
        PATRICK_HUB_SOURCE_KEY: backing.keys.source,
        PATRICK_HUB_WORKER_KEY: backing.keys.worker,
        PATRICK_HUB_NATIVE_WORK_KEY: backing.keys.nativeWork,
        PATRICK_HUB_CONSULTATION_KEY: backing.keys.consultationWorker,
        PATRICK_HUB_NOTIFICATION_KEY: backing.keys.notificationWorker,
        PATRICK_HUB_WEEKLY_MAINTENANCE_KEY: backing.keys.weeklyMaintenance,
      },
    });
    expect(external.mode).toBe('external');
    expect(external.baseUrl).toBe(backing.baseUrl);
    expect(external.home).toBeNull();
    expect(external.source).toBeNull();
    const state = await external.client.state();
    expect(typeof state.seq).toBe('number');
    await external.close();
    // Closing an external handle must leave the external Hub alive.
    expect(await backing.client.health()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
  } finally {
    await backing.close();
  }
}, 25_000);

test('rejects a tampered pinned Autoloop Hub file via 22-file SHA-256 verification', () => {
  const dataDir = tempDir('patrick-tamper-data-');
  const copyDir = tempDir('patrick-tamper-copy-');
  const validSource = resolvePinnedAutoloopSource({ autoloopSource: findCachedAutoloopSource(), dataDir });
  cpSync(validSource, copyDir, { recursive: true });
  writeFileSync(join(copyDir, 'host', 'http.ts'), '// tampered\n');
  let caught: unknown;
  try {
    verifyPinnedAutoloopSource(copyDir);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LocalHubLauncherError);
  expect((caught as LocalHubLauncherError).code).toBe('AUTOLOOP_SOURCE_DIGEST_MISMATCH');
}, 25_000);

test('refuses to bind localControlTrust server to a non-loopback host', async () => {
  const dataDir = tempDir('patrick-non-loopback-');
  await expect(startLocalServer({
    host: '0.0.0.0',
    port: 0,
    dataDir,
    localControlTrust: true,
    hub: 'disabled',
  })).rejects.toThrow('LOCAL_CONTROL_TRUST_REQUIRES_LOOPBACK_HOST');
});
