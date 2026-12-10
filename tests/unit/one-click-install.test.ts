import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 1 one-click installation, CLI, packager, and auto port fallback', () => {
  test('installer and platform launchers retain their portable syntax and file formats', () => {
    const dash = spawnSync('sh', ['-c', 'command -v dash'], { encoding: 'utf8' });
    expect(dash.error).toBeUndefined();
    for (const shell of ['sh', 'bash', ...(dash.status === 0 ? ['dash'] : [])]) {
      const syntax = spawnSync(shell, ['-n', INSTALL_SH], { encoding: 'utf8' });
      expect(syntax.status, `${shell}: ${syntax.stderr}`).toBe(0);
    }
    const script = readFileSync(INSTALL_SH, 'utf8');
    // Match the `local` command, not the --from-local option or prose.
    expect(script).not.toMatch(/declare\s+-a|\[\[|\bpipefail\b|\$RANDOM\b|(?:^|[;({&|])[ \t]*local[ \t]/m);
    const command = join(REPO_ROOT, 'scripts/start-patrick.command');
    expect(statSync(command).mode & 0o777).toBe(0o755);
    const syntax = spawnSync('sh', ['-n', command], { encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
    expect(readFileSync(join(REPO_ROOT, 'scripts/start-patrick.bat'), 'utf8')).toMatch(/^setlocal DisableDelayedExpansion\s*$/mi);
    expect(readFileSync(join(REPO_ROOT, 'scripts/install.ps1')).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  function installerSandbox() {
    const sandbox = makeTempDir('patrick-install-sandbox-');
    const home = join(sandbox, 'home');
    const src = join(sandbox, 'src-repo');
    const installDir = join(sandbox, 'app');
    const dataDir = join(sandbox, 'data');
    const binDir = join(sandbox, 'custom bin');
    const webIndex = 'apps/web/dist/index.html';
    mkdirSync(home);
    mkdirSync(join(src, dirname(webIndex)), { recursive: true });
    writeFileSync(join(src, webIndex), '<html>original</html>\n');
    for (const file of ['package.json', 'upstream.lock.json', 'scripts/install-deps.mjs',
      'scripts/patrick-cli.mjs', 'deploy/lib/deployment-templates.mjs']) {
      mkdirSync(dirname(join(src, file)), { recursive: true });
      writeFileSync(join(src, file), readFileSync(join(REPO_ROOT, file)));
    }
    const env = { HOME: home, SHELL: '/bin/bash', TMPDIR: sandbox, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
    const run = (extra: string[] = [], target = installDir) => spawnSync('sh', [
      INSTALL_SH, '--from-local', src, '--dir', target, '--data-dir', dataDir, '--bin-dir', binDir,
      '--skip-npm', '--no-start', '--no-open', ...extra,
    ], { cwd: sandbox, env, encoding: 'utf8', timeout: 15_000 });
    return { sandbox, home, src, installDir, dataDir, binDir, webIndex, env, run };
  }

  test('two POSIX --from-local installs update the web build and add an exact PATH block only once', () => {
    const { home, src, installDir, binDir, webIndex, env, run } = installerSandbox();
    const rc = join(home, '.bashrc');
    writeFileSync(rc, '# existing settings\n');
    const original = run();
    expect(original.status, original.stderr).toBe(0);
    expect(readFileSync(join(installDir, webIndex), 'utf8')).toBe('<html>original</html>\n');
    const firstRc = readFileSync(rc, 'utf8');
    expect(firstRc).toContain('# existing settings\n');

    writeFileSync(join(src, webIndex), '<html>updated</html>\n');
    const updated = run();
    expect(updated.status, updated.stderr).toBe(0);
    expect(readFileSync(join(installDir, webIndex), 'utf8')).toBe('<html>updated</html>\n');
    const secondRc = readFileSync(rc, 'utf8');
    expect(secondRc).toBe(firstRc);
    expect(secondRc.match(/^# >>> PAtrick PATH >>>$/gm)).toHaveLength(1);
    expect(secondRc.match(/^# <<< PAtrick PATH <<<$/gm)).toHaveLength(1);
    expect(secondRc).toContain(`export PATH='${binDir}':"$PATH"`);
    const version = spawnSync(join(binDir, 'patrick'), ['--version'], { env, encoding: 'utf8', timeout: 10_000 });
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout).toContain('patrick ');
  }, 45_000); // Two 15s installs and a 10s version check, plus fixture I/O.

  test('help, --dry-run and --no-modify-path do not write any sandbox shell rc file', () => {
    const { sandbox, home, installDir, dataDir, binDir, env, run } = installerSandbox();
    const help = spawnSync('sh', [INSTALL_SH, '--help'], { cwd: sandbox, env, encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('One-click installer for PAtrick');
    const before = readdirSync(sandbox).sort();
    const dry = run(['--dry-run', '--with-cli', 'codex,dsh']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`install_dir: ${installDir}`);
    expect(dry.stdout).toContain(`data_dir:    ${dataDir}`);
    expect(dry.stdout).toContain('with_cli:    codex,dsh');
    expect(readdirSync(sandbox).sort()).toEqual(before);
    expect(readdirSync(home)).toEqual([]);

    const install = run(['--no-modify-path']);
    expect(install.status, install.stderr).toBe(0);
    expect(existsSync(join(binDir, 'patrick'))).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  });

  test('refuses install targets equal to HOME or the data directory without touching either', () => {
    const { home, dataDir, binDir, run } = installerSandbox();
    mkdirSync(dataDir);
    for (const [target, reason] of [[home, 'contains HOME'], [dataDir, `overlaps ${dataDir}`]] as const) {
      const sentinel = join(target, 'keep-me');
      writeFileSync(sentinel, 'do not overwrite');
      const denied = run([], target);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain(`Unsafe install directory: ${reason}`);
      expect(readdirSync(target)).toEqual(['keep-me']);
      expect(readFileSync(sentinel, 'utf8')).toBe('do not overwrite');
    }
    expect(existsSync(binDir)).toBe(false);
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
