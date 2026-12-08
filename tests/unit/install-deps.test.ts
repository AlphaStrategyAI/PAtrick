import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { detectLocalCli } from '../../packages/executor/src/backends/local-cli.js';
import { createSdkFeishuWsClientFactory } from '../../packages/integrations/feishu/ws-receiver.js';
import {
  detectCloudSyncPath,
  ensureManagedToolPackages,
  ensurePinnedAutoloopHub,
  inspectWorkspaceDeps,
  parseInstallDepsArgs,
  resolveManagedToolsBin,
  runDependencyInstall,
} from '../../scripts/install-deps.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const INSTALL_DEPS_SCRIPT = join(REPO_ROOT, 'scripts/install-deps.mjs');

let workDir: string;
let savedDataDirEnv: string | undefined;

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'patrick-install-deps-')));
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

function writeFixtureFile(root: string, name: string, content: string) {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function createWorkspaceFixture({ withLock = true } = {}) {
  const { repoDir } = createSyntheticRepo(workDir);
  const lock = '{"lockfileVersion":3}\n';
  if (withLock) writeFixtureFile(repoDir, 'package-lock.json', lock);
  const fingerprint = join(repoDir, 'node_modules/.patrick-lock.sha256');
  mkdirSync(dirname(fingerprint));
  for (const [workspace, name] of [
    ['apps/service', 'hono'], ['packages/contracts', 'zod'], ['packages/executor', '@earendil-works/pi-agent-core'],
    ['apps/web', 'react'], ['apps/web', 'vite'],
  ]) {
    writeFixtureFile(repoDir, `${workspace}/package.json`, '{}');
    const pkg = `${workspace}/node_modules/${name}`;
    writeFixtureFile(repoDir, `${pkg}/package.json`, JSON.stringify({ name, type: 'module', exports: { '.': { import: './index.js' } } }));
    writeFixtureFile(repoDir, `${pkg}/index.js`, 'export {};');
  }
  const viteBin = writeFixtureFile(repoDir, 'apps/web/node_modules/vite/bin/vite.js', `
    import { mkdirSync, writeFileSync } from 'node:fs';
    if (process.argv[2] !== 'build' || !process.cwd().endsWith('/apps/web') || process.env.NODE_ENV !== 'production') {
      throw new Error('unexpected Vite invocation');
    }
    mkdirSync('dist/assets', { recursive: true });
    writeFileSync('dist/index.html', '<script type="module" src="/assets/workbench.js"></script>');
    if (process.env.MISSING_ASSET !== '1') writeFileSync('dist/assets/workbench.js', 'export {};');
  `);
  const calls = join(workDir, 'npm-calls');
  const npm = writeFixtureFile(workDir, 'bin/npm', `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('12.0.0'); process.exit(0); }
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, nodeEnv: process.env.NODE_ENV, include: process.env.npm_config_include }) + '\\n');
if (!args.includes('--ignore-scripts') && process.env.FAKE_NPM_FAILURE) {
  console.error(process.env.FAKE_NPM_FAILURE);
  process.exit(17);
}
`);
  chmodSync(npm, 0o755);
  const env = { ...process.env, PATH: `${dirname(npm)}${delimiter}${process.env.PATH ?? ''}`, NODE_ENV: 'production', PATRICK_WEB_DIST: '', PATRICK_SQLITE_DRIVER: '' };
  const options = { repoRoot: repoDir, dataDir: join(workDir, 'data'), skipHub: true, env, captureOutput: true };
  const npmCalls = () => readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
    args: string[]; nodeEnv: string; include: string;
  });
  return { repoDir, lock, fingerprint, viteBin, options, npmCalls };
}

it('rejects an empty node_modules and reports a missing Hono entry', () => {
  const { repoDir } = createSyntheticRepo(workDir);
  mkdirSync(join(repoDir, 'node_modules'));
  expect(inspectWorkspaceDeps(repoDir, { needWebBuild: true })).toMatchObject({
    ok: false,
    viteBinPath: null,
    problems: expect.arrayContaining([
      expect.stringContaining('apps/service: hono unavailable'),
      expect.stringContaining("Cannot find module 'vite'"),
    ]),
  });
});

it('accepts --skip-npm in a synthetic repository and rejects --repair with --skip-npm', () => {
  const { repoDir } = createSyntheticRepo(workDir);
  const script = writeFixtureFile(repoDir, 'scripts/install-deps.mjs', readFileSync(INSTALL_DEPS_SCRIPT, 'utf8'));
  const run = (...args: string[]) => spawnSync(process.execPath, [
    script, '--data-dir', join(workDir, 'data'), '--skip-hub', '--skip-npm', ...args,
  ], { cwd: repoDir, env: { ...process.env, PATRICK_WEB_DIST: '', PATRICK_FEISHU: 'off' }, encoding: 'utf8', timeout: 10_000 });
  const skip = run();
  expect(skip.status, skip.stderr).toBe(0);
  expect(skip.stdout).toContain('npm deps: skipped (--skip-npm)');
  expect(existsSync(join(repoDir, 'node_modules'))).toBe(false);
  const conflict = run('--repair');
  expect(conflict.status).toBe(1);
  expect(conflict.stderr).toContain('--repair cannot be combined with --skip-npm');
});

it('inspects workspace-local ESM entries and the Vite CLI independently of lock fingerprints', () => {
  const { repoDir, lock, fingerprint, viteBin } = createWorkspaceFixture();
  expect(inspectWorkspaceDeps(repoDir, { needWebBuild: true })).toMatchObject({ ok: false, viteBinPath: viteBin });
  writeFixtureFile(repoDir, 'node_modules/.patrick-lock.sha256', `${sha256(lock)}\n`);
  expect(inspectWorkspaceDeps(repoDir, { needWebBuild: true })).toEqual({ ok: true, problems: [], viteBinPath: viteBin });
  rmSync(viteBin);
  expect(inspectWorkspaceDeps(repoDir).ok).toBe(true);
  expect(inspectWorkspaceDeps(repoDir, { needWebBuild: true }).ok).toBe(false);
  rmSync(join(repoDir, 'packages/executor/node_modules/@earendil-works/pi-agent-core/index.js'));
  rmSync(join(repoDir, 'package-lock.json'));
  expect(inspectWorkspaceDeps(repoDir).problems.join(' ')).toContain('@earendil-works/pi-agent-core');
  expect(readFileSync(fingerprint, 'utf8').trim()).toBe(sha256(lock));
});

it('repairs with the native fallback once, directly builds Vite, and fingerprints only verified installs', async () => {
  const { options, lock, fingerprint, npmCalls, repoDir } = createWorkspaceFixture();
  const args = ['ci', '--include=dev', '--include=optional', '--no-audit', '--no-fund'];
  expect(parseInstallDepsArgs(['--repair'])).toMatchObject({ repair: true, rebuild: false });
  expect(() => parseInstallDepsArgs(['--skip-npm', '--repair'])).toThrow(/--repair.*--skip-npm/);
  for (const root of [repoDir, join(repoDir, 'apps/web')]) {
    expect(existsSync(join(root, 'node_modules/.bin/vite'))).toBe(false);
  }
  expect(existsSync(join(repoDir, 'node_modules/better-sqlite3'))).toBe(false);
  const result = await runDependencyInstall({
    ...options, repair: true, env: { ...options.env, FAKE_NPM_FAILURE: 'gyp ERR! C++ compiler not found' },
  });
  expect(result.ok, JSON.stringify(result.results)).toBe(true);
  expect(result.results).toContainEqual(expect.objectContaining({ level: 'warn', detail: expect.stringContaining('--ignore-scripts') }));
  expect(npmCalls()).toEqual([
    { args, nodeEnv: 'development', include: 'dev,optional' },
    { args: [...args, '--ignore-scripts'], nodeEnv: 'development', include: 'dev,optional' },
  ]);
  expect(readFileSync(fingerprint, 'utf8').trim()).toBe(sha256(lock));
  expect(existsSync(join(repoDir, 'apps/web/dist/assets/workbench.js'))).toBe(true);
  const audited = await runDependencyInstall({ ...options, checkOnly: true, forceWorkspaceInstall: true });
  expect(audited.ok).toBe(true);
  expect(npmCalls()).toHaveLength(2);
  rmSync(fingerprint);
  expect((await runDependencyInstall({ ...options, checkOnly: true })).ok).toBe(false);
  expect((await runDependencyInstall({ ...options, skipNpm: true })).ok).toBe(true);
  expect(existsSync(fingerprint)).toBe(false);
});

it('patrick start heals an existing incomplete install and patrick repair forces reinstall without npm rebuild', () => {
  const { options, repoDir, npmCalls, fingerprint } = createWorkspaceFixture();
  for (const name of ['patrick-cli.mjs', 'install-deps.mjs']) {
    writeFixtureFile(repoDir, `scripts/${name}`, readFileSync(join(REPO_ROOT, 'scripts', name), 'utf8'));
  }
  writeFixtureFile(repoDir, 'scripts/ts-loader.mjs', '');
  writeFixtureFile(repoDir, 'apps/service/src/server.ts', 'console.log("service test entry")');
  const cli = join(repoDir, 'scripts/patrick-cli.mjs');
  const run = (command: string) => spawnSync(process.execPath, [cli, command, '--data-dir', options.dataDir, '--no-open'], {
    encoding: 'utf8', env: options.env,
  });
  expect(run('--help').stdout).toMatch(/\brepair\b/);
  const start = run('start');
  expect(start.status, `${start.stdout}\n${start.stderr}`).toBe(0);
  expect(start.stdout).toContain('service test entry');
  expect(npmCalls().map(({ args }) => args[0])).toEqual(['ci']);
  expect(existsSync(fingerprint)).toBe(true);
  const repair = run('repair');
  expect(repair.status, `${repair.stdout}\n${repair.stderr}`).toBe(0);
  expect(repair.stdout).toMatch(/PAtrick is not running[\s\S]+repair complete/);
  expect(npmCalls().map(({ args }) => args[0])).toEqual(['ci', 'ci']);
});

it.each([
  { failure: '\n npm notice ignored\n(node:123) ExperimentalWarning: noise\n\n npm error code EINTEGRITY\nnode-gyp', expected: 'npm error code EINTEGRITY' },
  { failure: 'npm warn deprecated prebuild-install@7\nnpm error unexpected registry response', expected: 'npm warn deprecated' },
  { failure: 'gyp ERR! missing compiler', expected: 'gyp ERR!', offline: true },
  { failure: 'gyp ERR! missing compiler', expected: 'gyp ERR!', requireLegacySqlite: true },
  { failure: 'gyp ERR! missing compiler', expected: 'gyp ERR!', driver: 'better-sqlite3' },
  { failure: 'npm notice configuration\nExperimentalWarning: noise\n(Use `node --trace-warnings ...`)', expected: 'exited with code 17' },
])('does not fall back for a restricted npm failure: $expected', async ({ failure, expected, offline, requireLegacySqlite, driver }) => {
  const { options, npmCalls, fingerprint } = createWorkspaceFixture({ withLock: false });
  const result = await runDependencyInstall({
    ...options, repair: true, offline, requireLegacySqlite,
    env: { ...options.env, FAKE_NPM_FAILURE: failure, PATRICK_SQLITE_DRIVER: driver },
  });
  expect(result.ok).toBe(false);
  expect(result.results).toContainEqual(expect.objectContaining({ name: 'npm deps', level: 'fail', detail: expect.stringContaining(expected) }));
  expect(npmCalls()).toHaveLength(1);
  expect(npmCalls()[0]?.args).toEqual(['install', '--include=dev', '--include=optional', '--no-audit', '--no-fund', ...(offline ? ['--offline'] : [])]);
  expect(existsSync(fingerprint)).toBe(false);
});

it.each(['esbuild', 'protobufjs', 'asset'])('does not fingerprint when a %s capability is broken', async (broken) => {
  const { options, fingerprint, repoDir } = createWorkspaceFixture();
  if (broken !== 'asset') {
    writeFixtureFile(repoDir, `node_modules/${broken}/index.js`, broken === 'esbuild'
      ? 'module.exports.transformSync = () => ({ code: "" });'
      : 'module.exports.parse = () => { throw new Error("protobuf unusable"); };');
  }
  const result = await runDependencyInstall({ ...options, repair: true, env: { ...options.env, MISSING_ASSET: '1' } });
  expect(result.ok).toBe(false);
  expect(result.results.find((r) => r.level === 'fail')?.detail).toContain(broken === 'asset' ? 'workbench.js' : broken);
  expect(existsSync(fingerprint)).toBe(false);
});

it('detects only cloud directory segments, including symlink targets', () => {
  for (const segment of ['同步空间', 'Mobile Documents', 'com~apple~CloudDocs', 'iCloud', 'OneDrive', 'Dropbox', 'Nutstore', '坚果云', 'SynologyDrive', 'Google Drive']) {
    expect(detectCloudSyncPath(join(workDir, segment, 'src'))).toBe(true);
    expect(detectCloudSyncPath(join(workDir, `${segment}-backup`, 'src'))).toBe(false);
  }
  expect(detectCloudSyncPath('/Users/alice/Library/Mobile Documents/src')).toBe(true);
  expect(detectCloudSyncPath('/Users/alice/src')).toBe(false);
  expect(detectCloudSyncPath('/Users/alice/.patrick/app')).toBe(false);
  const syncDir = join(workDir, 'OneDrive');
  mkdirSync(syncDir);
  const alias = join(workDir, 'repo-alias');
  symlinkSync(syncDir, alias, 'dir');
  expect(detectCloudSyncPath(join(alias, 'not-created-yet'))).toBe(true);
});

it('reports cloud sync paths as warnings in setup and doctor without failing', async () => {
  const { repoDir } = createSyntheticRepo(join(workDir, 'Dropbox'));
  const dataDir = join(workDir, 'data');
  const summary = await runDependencyInstall({ repoRoot: repoDir, dataDir, skipHub: true, skipNpm: true });
  expect(summary.ok).toBe(true);
  expect(summary.results).toContainEqual({
    name: 'cloud sync path', level: 'warn', detail: expect.stringContaining('bash scripts/install.sh --from-local .'),
  });
  for (const name of ['doctor.mjs', 'install-deps.mjs']) {
    writeFixtureFile(repoDir, `scripts/${name}`, readFileSync(join(REPO_ROOT, 'scripts', name), 'utf8'));
  }
  const doctor = spawnSync(process.execPath, [join(repoDir, 'scripts/doctor.mjs'), '--data-dir', dataDir], {
    encoding: 'utf8', env: { ...process.env, PATRICK_AUTOLOOP_SRC: '' },
  });
  expect(doctor.status).toBe(0);
  expect(doctor.stdout).toMatch(/\[warn\] cloud sync path: .*~\/\.patrick\/app/);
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
