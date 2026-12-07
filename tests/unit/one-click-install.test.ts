import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { startLocalServer } from '../../apps/service/src/server.js';
import { packagePortableRuntime } from '../../scripts/package-portable-runtime.mjs';
import {
  buildLinuxSystemdUnit,
  findAvailablePort,
  parsePatrickCliArgs,
  readRuntimeMetadata,
  resolveOpenBrowserCommand,
  runPatrickCli,
} from '../../scripts/patrick-cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const INSTALL_SH = join(REPO_ROOT, 'scripts', 'install.sh');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 1 one-click installation, CLI, packager, and auto port fallback', () => {
  test('install.sh passes bash syntax check, --help, --dry-run, and isolated --from-local install', () => {
    const syntax = spawnSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);

    const help = spawnSync('bash', [INSTALL_SH, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('One-click installer for PAtrick');

    const dryRun = spawnSync('bash', [
      INSTALL_SH,
      '--dry-run',
      '--dir', '/tmp/p-app',
      '--data-dir', '/tmp/p-data',
      '--bin-dir', '/tmp/p-bin',
      '--with-cli', 'codex,dsh',
    ], { encoding: 'utf8' });
    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout).toContain('install_dir: /tmp/p-app');
    expect(dryRun.stdout).toContain('data_dir:    /tmp/p-data');
    expect(dryRun.stdout).toContain('with_cli:    codex,dsh');

    // Synthetic lightweight source tree to test end-to-end offline --from-local staging without copying full node_modules
    const sandbox = makeTempDir('patrick-install-sandbox-');
    const fakeSrc = join(sandbox, 'src-repo');
    const installDir = join(sandbox, 'app');
    const dataDir = join(sandbox, 'data');
    const binDir = join(sandbox, 'bin');
    mkdirSync(join(fakeSrc, 'scripts'), { recursive: true });
    mkdirSync(join(fakeSrc, 'apps', 'web', 'dist'), { recursive: true });
    mkdirSync(join(fakeSrc, 'deploy', 'lib'), { recursive: true });
    writeFileSync(join(fakeSrc, 'package.json'), readFileSync(join(REPO_ROOT, 'package.json')));
    writeFileSync(join(fakeSrc, 'upstream.lock.json'), readFileSync(join(REPO_ROOT, 'upstream.lock.json')));
    writeFileSync(join(fakeSrc, 'apps', 'web', 'dist', 'index.html'), '<html>ok</html>\n');
    writeFileSync(join(fakeSrc, 'scripts', 'install-deps.mjs'), readFileSync(join(REPO_ROOT, 'scripts', 'install-deps.mjs')));
    writeFileSync(join(fakeSrc, 'scripts', 'patrick-cli.mjs'), readFileSync(join(REPO_ROOT, 'scripts', 'patrick-cli.mjs')));
    writeFileSync(join(fakeSrc, 'deploy', 'lib', 'deployment-templates.mjs'), readFileSync(join(REPO_ROOT, 'deploy/lib/deployment-templates.mjs')));

    const installRun = spawnSync('bash', [
      INSTALL_SH,
      '--from-local', fakeSrc,
      '--dir', installDir,
      '--data-dir', dataDir,
      '--bin-dir', binDir,
      '--skip-npm',
      '--no-start',
      '--no-open',
    ], { encoding: 'utf8' });
    expect(installRun.status).toBe(0);
    expect(existsSync(join(binDir, 'patrick'))).toBe(true);
    expect(existsSync(join(installDir, 'scripts', 'patrick-cli.mjs'))).toBe(true);

    const verRun = spawnSync(join(binDir, 'patrick'), ['--version'], { encoding: 'utf8' });
    expect(verRun.status).toBe(0);
    expect(verRun.stdout).toContain('patrick ');
  });

  test('patrick CLI helpers parse flags, build Linux systemd unit, find free port, and map browser openers', async () => {
    const parsed = parsePatrickCliArgs(['start', '--background', '--port', '7880', '--data-dir', '/tmp/pd', '--no-open']);
    expect(parsed).toMatchObject({
      command: 'start',
      background: true,
      port: '7880',
      dataDir: '/tmp/pd',
      noOpen: true,
    });

    expect(resolveOpenBrowserCommand('http://127.0.0.1:7777', 'darwin')).toEqual({
      command: 'open',
      args: ['http://127.0.0.1:7777'],
    });
    expect(resolveOpenBrowserCommand('http://127.0.0.1:7777', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['http://127.0.0.1:7777'],
    });

    const unit = buildLinuxSystemdUnit({
      root: '/opt/patrick',
      nodeBinary: '/usr/local/bin/node',
      host: '127.0.0.1',
      port: '7777',
      dataDir: '/tmp/patrick-data',
    });
    expect(unit).toContain('ExecStart=/usr/local/bin/node');
    expect(unit).toContain('PATRICK_AUTO_PORT=1');
    expect(unit).toContain('PATRICK_DATA_DIR=/tmp/patrick-data');

    // Busy port advances automatically to next free port
    const blocker = createServer();
    await new Promise<void>((res) => blocker.listen(0, '127.0.0.1', () => res()));
    const addr = blocker.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected address');
    try {
      const chosen = await findAvailablePort('127.0.0.1', addr.port, 10);
      expect(chosen).toBeGreaterThan(addr.port);
      expect(chosen).toBeLessThanOrEqual(addr.port + 10);
    } finally {
      await new Promise<void>((res) => blocker.close(() => res()));
    }
  });

  test('startLocalServer autoPortFallback avoids EADDRINUSE collisions', async () => {
    const dataDir = makeTempDir('patrick-autoport-');
    const blocker = createServer();
    await new Promise<void>((res) => blocker.listen(0, '127.0.0.1', () => res()));
    const addr = blocker.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected address');

    const srv = await startLocalServer({
      profile: 'local',
      host: '127.0.0.1',
      port: addr.port,
      autoPortFallback: true,
      dataDir,
      webDistDir: null,
      feishu: false,
    });
    try {
      expect(srv.port).toBeGreaterThan(addr.port);
      expect(srv.origin).toBe(`http://127.0.0.1:${srv.port}`);
      const res = await fetch(`${srv.url}/healthz`);
      expect(res.status).toBe(200);
    } finally {
      await srv.close();
      await new Promise<void>((res) => blocker.close(() => res()));
    }
  });

  test('patrick CLI daemon lifecycle starts in background, reports health status, and stops cleanly', async () => {
    const dataDir = makeTempDir('patrick-daemon-');
    const startCode = await runPatrickCli([
      'start',
      '--background',
      '--no-open',
      '--no-auto-install',
      '--port', '0',
      '--data-dir', dataDir,
    ], { ...process.env, PATRICK_FEISHU: 'off' });
    expect(startCode).toBe(0);

    const meta = readRuntimeMetadata(dataDir);
    expect(meta).not.toBeNull();
    expect(meta!.port).toBeGreaterThan(0);

    const statusOut = spawnSync(process.execPath, [
      join(REPO_ROOT, 'scripts/patrick-cli.mjs'),
      'status',
      '--data-dir', dataDir,
      '--json',
    ], { encoding: 'utf8' });
    expect(statusOut.status).toBe(0);
    const parsedStatus = JSON.parse(statusOut.stdout) as { running: boolean; healthy: boolean; url: string };
    expect(parsedStatus.running).toBe(true);
    expect(parsedStatus.healthy).toBe(true);
    expect(parsedStatus.url).toBe(meta!.url);

    const stopCode = await runPatrickCli(['stop', '--data-dir', dataDir]);
    expect(stopCode).toBe(0);
    expect(readRuntimeMetadata(dataDir)).toBeNull();
  }, 25_000);

  test('package-portable-runtime creates distributable .tar.gz + .sha256 omitting tests and .git', () => {
    const outDir = makeTempDir('patrick-pack-portable-');
    const packed = packagePortableRuntime({
      outDir,
      version: '2.0.0-test',
      platformTag: 'test-arch',
      skipWebBuild: true,
      allowMissingWebDist: true,
    });
    expect(packed.ok).toBe(true);
    expect(existsSync(packed.archivePath)).toBe(true);
    expect(existsSync(packed.shaPath)).toBe(true);
    const listing = execFileSync('tar', ['-tzf', packed.archivePath], { encoding: 'utf8' });
    expect(listing).toContain('./package.json');
    expect(listing).toContain('./scripts/install.sh');
    expect(listing).toContain('./scripts/patrick-cli.mjs');
    expect(listing).not.toContain('./tests/');
    expect(listing).not.toContain('./.git/');
  });
});
