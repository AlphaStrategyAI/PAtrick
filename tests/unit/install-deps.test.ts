import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { detectLocalCli } from '../../packages/executor/src/backends/local-cli.js';
import { createSdkFeishuWsClientFactory } from '../../packages/integrations/feishu/ws-receiver.js';
import {
  ensureManagedToolPackages,
  ensurePinnedAutoloopHub,
  parseInstallDepsArgs,
  resolveManagedToolsBin,
  runDependencyInstall,
} from '../../scripts/install-deps.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const INSTALL_DEPS_SCRIPT = join(REPO_ROOT, 'scripts/install-deps.mjs');

let workDir: string;
let savedDataDirEnv: string | undefined;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'patrick-install-deps-'));
  savedDataDirEnv = process.env.PATRICK_DATA_DIR;
});

afterEach(() => {
  if (savedDataDirEnv === undefined) delete process.env.PATRICK_DATA_DIR;
  else process.env.PATRICK_DATA_DIR = savedDataDirEnv;
  rmSync(workDir, { recursive: true, force: true });
});

function sha256(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function createSyntheticRepo(baseDir: string, hubContent = 'export const hubReady = true;\n') {
  const repoDir = join(baseDir, 'repo');
  const deployLib = join(repoDir, 'deploy/lib');
  const webDist = join(repoDir, 'apps/web/dist');
  mkdirSync(deployLib, { recursive: true });
  mkdirSync(webDist, { recursive: true });

  const commit = 'deadbeef'.repeat(5);
  const entry = 'src/index.js';
  const digest = sha256(hubContent);

  writeFileSync(join(webDist, 'index.html'), '<html>ok</html>\n');
  writeFileSync(
    join(repoDir, 'upstream.lock.json'),
    JSON.stringify({
      runtime: { node: '22.0.0', npm: '10.0.0' },
      repos: {
        'agent-autoloop': { commit, remote: 'https://github.com/KKKKhazix/agent-autoloop.git' },
        'deepseek-harness': { commit: 'e8f7b93a344964de3dca1ace9e72b6e4d6de87cb', version: '0.2.2-rc.2' },
      },
    }),
  );
  writeFileSync(
    join(deployLib, 'deployment-templates.mjs'),
    `export const autoloopHub = ${JSON.stringify({
      commit,
      root: 'autoloop-hub',
      entry,
      initializer: entry,
      files: { [entry]: digest },
    })};\n`,
  );
  return { repoDir, commit, entry, digest, hubContent };
}

function createHubTarball(baseDir: string, commit: string, files: Record<string, string>): Buffer {
  const srcRoot = join(baseDir, 'tar-src');
  const top = join(srcRoot, `agent-autoloop-${commit}`);
  mkdirSync(join(top, 'src'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const file = join(top, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, body);
  }
  const tarPath = join(baseDir, `hub-${commit.slice(0, 8)}.tar.gz`);
  execFileSync('tar', ['-czf', tarPath, '-C', srcRoot, `agent-autoloop-${commit}`]);
  return readFileSync(tarPath);
}

async function withLoopbackServer(handler: (reqUrl: string) => { status: number; body: Buffer | string }) {
  const server = createServer((req, res) => {
    const reply = handler(req.url ?? '/');
    res.writeHead(reply.status);
    res.end(reply.body);
  });
  await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', () => resolveReady()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

it('parses CLI flags accurately and rejects unknown options or CLIs', () => {
  const parsed = parseInstallDepsArgs([
    '--check',
    '--data-dir', '/tmp/custom-patrick',
    '--skip-npm',
    '--skip-web-build',
    '--with-cli', 'codex,dsh',
    '--with-feishu',
    '--offline',
    '--json',
  ]);
  expect(parsed).toMatchObject({
    checkOnly: true,
    dataDir: '/tmp/custom-patrick',
    skipNpm: true,
    skipWebBuild: true,
    withCli: ['codex', 'dsh'],
    withFeishu: true,
    offline: true,
    json: true,
  });
  expect(() => parseInstallDepsArgs(['--with-cli', 'unknown-cli'])).toThrow(/Unknown CLI/);
  expect(() => parseInstallDepsArgs(['--bogus-flag'])).toThrow(/Unknown option/);
});

it('--check fails read-only when hub is uncached and never writes files or downloads', async () => {
  const { repoDir } = createSyntheticRepo(workDir);
  const dataDir = join(workDir, 'data-check');
  const summary = await runDependencyInstall({
    repoRoot: repoDir,
    dataDir,
    checkOnly: true,
    skipNpm: true,
  });
  expect(summary.ok).toBe(false);
  expect(summary.results).toContainEqual(
    expect.objectContaining({ name: 'runtime mode', level: 'ok' }),
  );
  expect(summary.results).toContainEqual(
    expect.objectContaining({ name: 'autoloop hub', level: 'fail' }),
  );
  expect(existsSync(dataDir)).toBe(false);
});

it('downloads tarball over HTTP, verifies pinned SHA-256s, stages atomically, and passes --check afterwards', async () => {
  const { repoDir, commit, entry, hubContent } = createSyntheticRepo(workDir);
  const tarballBytes = createHubTarball(workDir, commit, { [entry]: hubContent });
  const dataDir = join(workDir, 'data-ok');
  let requests = 0;
  const server = await withLoopbackServer(() => {
    requests += 1;
    return { status: 200, body: tarballBytes };
  });
  try {
    const installed = await runDependencyInstall({
      repoRoot: repoDir,
      dataDir,
      skipNpm: true,
      hubTarballUrl: `${server.baseUrl}/archive/${commit}.tar.gz`,
      captureOutput: true,
    });
    expect(installed.ok).toBe(true);
    expect(requests).toBe(1);
    expect(installed.hubSource).toBe(join(dataDir, 'autoloop-hub-src'));
    expect(readFileSync(join(dataDir, 'autoloop-hub-src', entry), 'utf8')).toBe(hubContent);
    expect(readdirSync(dataDir).filter((f) => f.startsWith('.autoloop-hub-stage-'))).toEqual([]);

    // Second run with --offline hits local cache and skips network download
    const offlineCheck = await runDependencyInstall({
      repoRoot: repoDir,
      dataDir,
      skipNpm: true,
      checkOnly: true,
      offline: true,
    });
    expect(offlineCheck.ok).toBe(true);

    const offlineSetup = await ensurePinnedAutoloopHub({
      repoRoot: repoDir,
      dataDir,
      offline: true,
    });
    expect(offlineSetup).toMatchObject({ ok: true, status: 'cached', method: 'cached' });
  } finally {
    await server.close();
  }
});

it('rejects tampered tarball downloads with AUTOLOOP_SOURCE_DIGEST_MISMATCH and refuses uncached --offline', async () => {
  const { repoDir, commit, entry } = createSyntheticRepo(workDir);
  const tamperedBytes = createHubTarball(workDir, commit, { [entry]: 'export const hubReady = "TAMPERED";\n' });
  const dataDir = join(workDir, 'data-tampered');

  await expect(ensurePinnedAutoloopHub({
    repoRoot: repoDir,
    dataDir,
    offline: true,
  })).rejects.toThrow(/OFFLINE_HUB_UNAVAILABLE/);

  const server = await withLoopbackServer(() => ({ status: 200, body: tamperedBytes }));
  try {
    await expect(ensurePinnedAutoloopHub({
      repoRoot: repoDir,
      dataDir,
      hubTarballUrl: `${server.baseUrl}/archive/${commit}.tar.gz`,
    })).rejects.toThrow(/AUTOLOOP_SOURCE_DIGEST_MISMATCH/);
    expect(existsSync(join(dataDir, 'autoloop-hub-src'))).toBe(false);
    expect(readdirSync(dataDir).filter((f) => f.startsWith('.autoloop-hub-stage-'))).toEqual([]);
  } finally {
    await server.close();
  }
});

it('installs optional CLI and Feishu SDK into non-root <dataDir>/tools without touching package-lock.json and exposes them at runtime', async () => {
  const lockBefore = readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8');
  const { repoDir } = createSyntheticRepo(workDir);
  const dataDir = join(workDir, 'data-tools');
  const fakeCodexPkg = join(workDir, 'fake-codex');
  const fakeFeishuPkg = join(workDir, 'fake-feishu');
  mkdirSync(join(fakeCodexPkg, 'bin'), { recursive: true });
  mkdirSync(fakeFeishuPkg, { recursive: true });

  writeFileSync(join(fakeCodexPkg, 'package.json'), JSON.stringify({
    name: '@openai/codex',
    version: '1.2.3-local',
    bin: { codex: 'bin/codex.js' },
  }));
  const codexBin = join(fakeCodexPkg, 'bin/codex.js');
  writeFileSync(codexBin, '#!/usr/bin/env node\nconsole.log("codex 1.2.3-local");\n');
  chmodSync(codexBin, 0o755);

  writeFileSync(join(fakeFeishuPkg, 'package.json'), JSON.stringify({
    name: '@larksuiteoapi/node-sdk',
    version: '1.0.0-local',
    main: 'index.js',
  }));
  writeFileSync(join(fakeFeishuPkg, 'index.js'), `
    exports.WSClient = class MockWSClient {
      start() { return Promise.resolve(); }
      close() {}
    };
    exports.EventDispatcher = class MockDispatcher {
      register() { return this; }
    };
    exports.Domain = { Feishu: 'feishu' };
  `);

  const nodeOnlyPath = `${dirname(process.execPath)}:/usr/bin:/bin`;
  const toolResult = await ensureManagedToolPackages({
    repoRoot: repoDir,
    dataDir,
    withCli: ['codex', 'grok'],
    withFeishu: true,
    packageSpecOverrides: { codex: fakeCodexPkg, feishu: fakeFeishuPkg },
    captureOutput: true,
    env: { ...process.env, PATH: nodeOnlyPath },
  });

  expect(toolResult.ok).toBe(true);
  expect(toolResult.toolsBin).toBe(resolveManagedToolsBin(dataDir));
  expect(existsSync(join(toolResult.toolsBin, 'codex'))).toBe(true);
  expect(existsSync(join(dataDir, 'tools/node_modules/@larksuiteoapi/node-sdk/package.json'))).toBe(true);
  expect(toolResult.results).toContainEqual(expect.objectContaining({ name: 'tool:grok', level: 'warn' }));

  // Package lock in repo must remain untouched
  expect(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8')).toBe(lockBefore);

  // Runtime CLI detector discovers managed codex via PATRICK_DATA_DIR
  const detected = await detectLocalCli('codex', {
    env: { ...process.env, PATH: nodeOnlyPath, PATRICK_DATA_DIR: dataDir },
  });
  expect(detected.installed).toBe(true);
  expect(detected.version).toBe('codex 1.2.3-local');

  // Feishu WS factory discovers managed @larksuiteoapi/node-sdk via PATRICK_DATA_DIR
  process.env.PATRICK_DATA_DIR = dataDir;
  const factory = createSdkFeishuWsClientFactory();
  const client = await factory({
    appId: 'cli_test',
    appSecret: 'sec_test',
    tenantKey: 'tenant_test',
    signal: new AbortController().signal,
  });
  expect(typeof client.start).toBe('function');
  expect(typeof client.close).toBe('function');
});

it('CLI entrypoint executes cleanly and never references Docker or Lima', () => {
  const src = readFileSync(INSTALL_DEPS_SCRIPT, 'utf8');
  expect(src).not.toMatch(/spawnSync\(['"`](docker|limactl)/);
  const { repoDir, commit, entry, hubContent } = createSyntheticRepo(workDir);
  const dataDir = join(workDir, 'data-cli');
  const cachedHub = join(dataDir, 'autoloop-hub-src', 'src');
  mkdirSync(cachedHub, { recursive: true });
  writeFileSync(join(dataDir, 'autoloop-hub-src', entry), hubContent);
  // Copy template fixture isn't needed for --help, verify --help prints clean native message
  const helpRun = spawnSync(process.execPath, [INSTALL_DEPS_SCRIPT, '--help'], { encoding: 'utf8' });
  expect(helpRun.status).toBe(0);
  expect(helpRun.stdout).toContain('no Docker/Lima required');
  expect(repoDir && commit).toBeTruthy();
});
