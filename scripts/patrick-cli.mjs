#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  inspectWorkspaceDeps, reportDependencyProblems, resolveManagedToolsBin, resolveWebIndex, runDependencyInstall,
} from './install-deps.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export function defaultDataDir(env = process.env) {
  return resolve(env.PATRICK_DATA_DIR?.trim() || join(homedir(), '.patrick', 'local'));
}

export function runtimeMetadataPath(dataDir = defaultDataDir()) {
  return join(resolve(dataDir), 'runtime.json');
}

export function readRuntimeMetadata(dataDir = defaultDataDir()) {
  const path = runtimeMetadataPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.pid === 'number' && typeof parsed.url === 'string') {
      return parsed;
    }
  } catch {
    // Corrupted metadata is treated as absent.
  }
  return null;
}

export function writeRuntimeMetadata(dataDir, metadata) {
  const resolved = resolve(dataDir);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const path = runtimeMetadataPath(resolved);
  writeFileSync(path, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return path;
}

export function removeRuntimeMetadata(dataDir, expectedPid) {
  const path = runtimeMetadataPath(dataDir);
  if (!existsSync(path)) return;
  try {
    if (expectedPid !== undefined) {
      const current = readRuntimeMetadata(dataDir);
      if (current && current.pid !== expectedPid) return;
    }
    unlinkSync(path);
  } catch {
    // Ignore cleanup races.
  }
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
  }
}

export function findAvailablePort(host, preferredPort, maxOffset = 20) {
  return new Promise((resolvePort, rejectPort) => {
    const tryOffset = (offset) => {
      if (offset > maxOffset) {
        rejectPort(new Error(`NO_AVAILABLE_PORT_IN_RANGE:${preferredPort}..${preferredPort + maxOffset}`));
        return;
      }
      const candidate = preferredPort === 0 ? 0 : preferredPort + offset;
      const probe = createServer();
      probe.unref();
      probe.once('error', (err) => {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EADDRINUSE' && offset < maxOffset) {
          tryOffset(offset + 1);
          return;
        }
        rejectPort(err);
      });
      probe.listen(candidate, host, () => {
        const addr = probe.address();
        const resolvedPort = addr && typeof addr !== 'string' ? addr.port : candidate;
        probe.close(() => resolvePort(resolvedPort));
      });
    };
    tryOffset(0);
  });
}

export function resolveOpenBrowserCommand(url, platform = process.platform) {
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '', url] };
  return { command: 'xdg-open', args: [url] };
}

export function openBrowserDetached(url, platform = process.platform) {
  const spec = resolveOpenBrowserCommand(url, platform);
  try {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function buildLinuxSystemdUnit({
  root = REPO_ROOT,
  nodeBinary = process.execPath,
  host = '127.0.0.1',
  port = '7777',
  dataDir = defaultDataDir(),
} = {}) {
  const resolvedRoot = resolve(root);
  const resolvedNode = resolve(nodeBinary);
  const resolvedData = resolve(dataDir);
  const envFile = join(resolvedRoot, '.env');
  const serviceEntry = join(resolvedRoot, 'apps/service/src/server.ts');
  const tsLoader = join(resolvedRoot, 'scripts/ts-loader.mjs');
  return [
    '[Unit]',
    'Description=PAtrick Local Execution & Knowledge Workbench',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${resolvedRoot}`,
    `Environment="PATRICK_PROFILE=local"`,
    `Environment="PATRICK_HOST=${host}"`,
    `Environment="PATRICK_PORT=${port}"`,
    `Environment="PATRICK_DATA_DIR=${resolvedData}"`,
    `Environment="PATRICK_AUTO_PORT=1"`,
    `ExecStart=${resolvedNode} --env-file-if-exists=${envFile} --import ${tsLoader} ${serviceEntry}`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export async function detectNeedsSetup(baseUrl, origin = baseUrl) {
  try {
    const sessionRes = await fetch(`${baseUrl}/api/v1/session/local`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2500),
    });
    if (!sessionRes.ok) return false;
    const match = sessionRes.headers.get('set-cookie')?.match(/patrick_session=([^;]+)/);
    const cookie = match?.[1] ? `patrick_session=${match[1]}` : '';
    const statusRes = await fetch(`${baseUrl}/api/v1/setup/status`, {
      headers: cookie ? { cookie } : {},
      signal: AbortSignal.timeout(2500),
    });
    if (!statusRes.ok) return false;
    const data = await statusRes.json();
    return Boolean(data && data.needs_setup === true && data.dismissed !== true);
  } catch {
    return false;
  }
}

export async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) return true;
    } catch {
      // Retry until ready or timeout.
    }
    await delay(150);
  }
  return false;
}

export function parsePatrickCliArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'start';
  if (args.includes('--help') || args.includes('-h') || command === 'help') {
    return { command: 'help', rawArgs: args };
  }
  if (args.includes('--version') || args.includes('-v') || command === 'version') {
    return { command: 'version', rawArgs: args };
  }
  const readOpt = (name) => {
    const prefix = `${name}=`;
    const inline = args.find((a) => a.startsWith(prefix));
    if (inline) return inline.slice(prefix.length);
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const hasFlag = (name) => args.includes(name);

  return {
    command,
    rawArgs: args,
    background: hasFlag('--background') || hasFlag('--daemon') || hasFlag('-d'),
    noOpen: hasFlag('--no-open'),
    open: hasFlag('--open'),
    setupPage: hasFlag('--setup'),
    noAutoInstall: hasFlag('--no-auto-install'),
    json: hasFlag('--json'),
    print: hasFlag('--print'),
    install: hasFlag('--install'),
    uninstall: hasFlag('--uninstall'),
    noLoad: hasFlag('--no-load'),
    host: readOpt('--host'),
    port: readOpt('--port'),
    dataDir: readOpt('--data-dir'),
  };
}

async function resolveLaunchUrl(baseUrl, origin, forceSetup = false) {
  if (forceSetup) return `${baseUrl}/setup`;
  const needsSetup = await detectNeedsSetup(baseUrl, origin);
  return needsSetup ? `${baseUrl}/setup` : `${baseUrl}/`;
}

function shouldAutoOpen(parsed, env) {
  if (parsed.noOpen || env.PATRICK_NO_OPEN === '1') return false;
  if (parsed.open) return true;
  return Boolean(process.stdout.isTTY && !env.CI);
}

export function resolveServiceLaunch(appRoot, _env = process.env) {
  const standaloneEntry = join(appRoot, 'server.mjs');
  if (existsSync(standaloneEntry)) return { mode: 'standalone', args: [standaloneEntry] };
  return {
    mode: 'source',
    args: [
      `--env-file-if-exists=${join(appRoot, '.env')}`,
      '--import',
      join(appRoot, 'scripts/ts-loader.mjs'),
      join(appRoot, 'apps/service/src/server.ts'),
    ],
  };
}

async function runStart(parsed, env = process.env) {
  const host = parsed.host ?? env.PATRICK_HOST ?? '127.0.0.1';
  const requestedPort = Number.parseInt(parsed.port ?? env.PATRICK_PORT ?? '7777', 10);
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const existing = readRuntimeMetadata(dataDir);
  if (existing && isPidAlive(existing.pid)) {
    const alive = await waitForHealth(existing.url, 1500);
    if (alive) {
      const targetUrl = await resolveLaunchUrl(existing.url, existing.origin ?? existing.url, parsed.setupPage);
      process.stdout.write(`PAtrick is already running (pid=${existing.pid}) at ${existing.url}\n`);
      if (shouldAutoOpen(parsed, env)) openBrowserDetached(targetUrl);
      return 0;
    }
  }

  const hubManaged = env.PATRICK_HUB_MODE?.trim() === 'managed' && !env.PATRICK_HUB_URL?.trim();
  const launch = resolveServiceLaunch(REPO_ROOT, env);
  const standaloneReady = launch.mode === 'standalone' && existsSync(join(REPO_ROOT, 'web/dist/index.html'));
  if (!parsed.noAutoInstall && !standaloneReady) {
    const needWebBuild = !existsSync(resolveWebIndex(REPO_ROOT, env));
    const inspection = inspectWorkspaceDeps(REPO_ROOT, { needWebBuild });
    if (!inspection.ok || needWebBuild) {
      const setup = await runDependencyInstall({
        repoRoot: REPO_ROOT,
        dataDir,
        skipHub: !hubManaged,
        quietOnOk: true,
        env,
      });
      reportDependencyProblems(setup);
      if (!setup.ok) return 1;
    }
  }

  const resolvedPort = Number.isSafeInteger(requestedPort) && requestedPort > 0
    ? await findAvailablePort(host, requestedPort, 20)
    : 0;
  const formattedHost = host === '::1' ? '[::1]' : host;
  const toolsBin = resolveManagedToolsBin(dataDir);
  const childEnv = {
    ...env,
    PATRICK_PROFILE: env.PATRICK_PROFILE ?? 'local',
    PATRICK_HOST: host,
    PATRICK_PORT: String(resolvedPort),
    PATRICK_DATA_DIR: dataDir,
    PATRICK_AUTO_PORT: env.PATRICK_AUTO_PORT ?? '1',
    ...(existsSync(toolsBin) && !(env.PATH ?? '').split(':').includes(toolsBin)
      ? { PATH: env.PATH ? `${env.PATH}:${toolsBin}` : toolsBin }
      : {}),
  };

  const serverArgs = launch.args;

  if (parsed.background) {
    const logsDir = join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const logPath = join(logsDir, 'patrick.log');
    const logFd = openSync(logPath, 'a', 0o600);
    const child = spawn(process.execPath, serverArgs, {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
    });
    child.unref();
    closeSync(logFd);

    const deadline = Date.now() + 20_000;
    let readyMeta = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        process.stderr.write(`PAtrick daemon exited early with code ${child.exitCode}. See ${logPath}\n`);
        return 1;
      }
      const meta = readRuntimeMetadata(dataDir);
      if (meta && meta.pid === child.pid && await waitForHealth(meta.url, 600)) {
        readyMeta = meta;
        break;
      }
      await delay(150);
    }

    const fallbackUrl = `http://${formattedHost}:${resolvedPort}`;
    const liveUrl = readyMeta?.url ?? fallbackUrl;
    if (!readyMeta && !(await waitForHealth(liveUrl, 2000))) {
      process.stderr.write(`PAtrick failed to become healthy within timeout. See ${logPath}\n`);
      return 1;
    }
    const targetUrl = await resolveLaunchUrl(liveUrl, readyMeta?.origin ?? liveUrl, parsed.setupPage);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, pid: child.pid, url: liveUrl, launchUrl: targetUrl, dataDir, logPath })}\n`);
    } else {
      process.stdout.write(`PAtrick started in background (pid=${child.pid}) at ${liveUrl}\nWorkbench: ${targetUrl}\nLog: ${logPath}\n`);
    }
    if (shouldAutoOpen(parsed, env)) openBrowserDetached(targetUrl);
    return 0;
  }

  const child = spawn(process.execPath, serverArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: childEnv,
  });

  const openAfterReady = async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && child.exitCode === null) {
      const meta = readRuntimeMetadata(dataDir);
      const url = meta?.url ?? `http://${formattedHost}:${resolvedPort}`;
      if (resolvedPort > 0 || meta?.url) {
        if (await waitForHealth(url, 800)) {
          const targetUrl = await resolveLaunchUrl(url, meta?.origin ?? url, parsed.setupPage);
          if (shouldAutoOpen(parsed, env)) openBrowserDetached(targetUrl);
          return;
        }
      }
      await delay(200);
    }
  };
  if (shouldAutoOpen(parsed, env)) {
    void openAfterReady();
  }

  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  return await new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit(code ?? (signal ? 1 : 0)));
  });
}

async function runStop(parsed, env = process.env) {
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const meta = readRuntimeMetadata(dataDir);
  if (!meta) {
    process.stdout.write(`PAtrick is not running (no runtime.json under ${dataDir})\n`);
    return 0;
  }
  if (isPidAlive(meta.pid)) {
    try {
      process.kill(meta.pid, 'SIGTERM');
    } catch (err) {
      process.stderr.write(`Failed to stop pid ${meta.pid}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isPidAlive(meta.pid)) {
      await delay(100);
    }
    if (isPidAlive(meta.pid)) {
      try { process.kill(meta.pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  removeRuntimeMetadata(dataDir, meta.pid);
  process.stdout.write(`Stopped PAtrick (pid=${meta.pid})\n`);
  return 0;
}

async function runRepair(parsed, env) {
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const stopped = await runStop({ dataDir }, env);
  if (stopped !== 0) return stopped;
  const setup = await runDependencyInstall({ repoRoot: REPO_ROOT, dataDir, repair: true, skipHub: true, env });
  reportDependencyProblems(setup);
  if (!setup.ok) return 1;
  process.stdout.write("PAtrick repair complete. Run 'patrick start' to start the workbench.\n");
  return 0;
}

async function runStatus(parsed, env = process.env) {
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const meta = readRuntimeMetadata(dataDir);
  const pidAlive = meta ? isPidAlive(meta.pid) : false;
  const healthy = meta && pidAlive ? await waitForHealth(meta.url, 1500) : false;
  const payload = {
    running: Boolean(meta && pidAlive && healthy),
    pid: meta?.pid ?? null,
    pidAlive,
    healthy,
    url: meta?.url ?? null,
    dataDir,
    startedAt: meta?.startedAt ?? null,
  };
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (payload.running) {
    process.stdout.write(`PAtrick running (pid=${payload.pid}) at ${payload.url} [dataDir=${dataDir}]\n`);
  } else {
    process.stdout.write(`PAtrick is stopped [dataDir=${dataDir}]\n`);
  }
  return 0;
}

async function runOpen(parsed, env = process.env) {
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const meta = readRuntimeMetadata(dataDir);
  if (!meta || !isPidAlive(meta.pid)) {
    process.stderr.write(`PAtrick is not running under ${dataDir}. Run 'patrick start' first.\n`);
    return 1;
  }
  const url = await resolveLaunchUrl(meta.url, meta.origin ?? meta.url, parsed.setupPage);
  process.stdout.write(`Opening ${url}\n`);
  openBrowserDetached(url);
  return 0;
}

function runAutostart(parsed, env = process.env) {
  if (process.platform === 'darwin') {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/install-launchagent.mjs'), ...parsed.rawArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env,
    });
    return res.status ?? 1;
  }

  const host = parsed.host ?? '127.0.0.1';
  const port = parsed.port ?? '7777';
  const dataDir = parsed.dataDir ? resolve(parsed.dataDir) : defaultDataDir(env);
  const unitContent = buildLinuxSystemdUnit({ root: REPO_ROOT, nodeBinary: process.execPath, host, port, dataDir });
  const unitDir = join(homedir(), '.config', 'systemd', 'user');
  const unitPath = join(unitDir, 'patrick.service');

  if (parsed.uninstall) {
    if (!parsed.noLoad) {
      spawnSync('systemctl', ['--user', 'disable', '--now', 'patrick.service'], { stdio: 'inherit' });
    }
    if (existsSync(unitPath)) rmSync(unitPath);
    process.stdout.write(`Removed ${unitPath}\n`);
    return 0;
  }
  if (parsed.install) {
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(unitPath, unitContent, { mode: 0o644 });
    chmodSync(unitPath, 0o644);
    process.stdout.write(`Wrote ${unitPath}\n`);
    if (!parsed.noLoad) {
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
      spawnSync('systemctl', ['--user', 'enable', '--now', 'patrick.service'], { stdio: 'inherit' });
    }
    return 0;
  }
  process.stdout.write(unitContent);
  return 0;
}

function printHelp() {
  process.stdout.write([
    'Usage: patrick <command> [options]',
    '',
    'Commands:',
    '  start       Start PAtrick local workbench (auto-picks free port and opens browser)',
    '  stop        Stop the background PAtrick daemon cleanly',
    '  status      Show running status, PID, and workbench URL (--json supported)',
    '  open        Open running workbench URL in browser (pass --setup to jump to AI setup)',
    '  setup       Install/check host dependencies (defaults to embedded engine; pass --with-hub if needed)',
    '  repair      Stop PAtrick, reinstall workspace dependencies, and rebuild the web workbench',
    '  doctor      Inspect environment health, node:sqlite, workspace, and AI backends',
    '  backup      Take online WAL snapshot of patrick.db via node:sqlite',
    '  autostart   Manage login autostart (macOS LaunchAgent / Linux systemd --user)',
    '',
    'Start options:',
    '  --background, --daemon   Run detached in the background',
    '  --host <host>            Bind host (default: 127.0.0.1)',
    '  --port <port>            Preferred port (default: 7777, auto-increments if busy)',
    '  --data-dir <dir>         Data directory (default: ~/.patrick/local)',
    '  --no-open / --open       Control automatic browser launch',
    '',
  ].join('\n'));
}

export async function runPatrickCli(argv = process.argv.slice(2), env = process.env) {
  const parsed = parsePatrickCliArgs(argv);
  if (parsed.command === 'help') {
    printHelp();
    return 0;
  }
  if (parsed.command === 'version') {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    process.stdout.write(`patrick ${pkg.version ?? '0.0.0'} (node ${process.versions.node})\n`);
    return 0;
  }
  if (parsed.command === 'start') return await runStart(parsed, env);
  if (parsed.command === 'stop') return await runStop(parsed, env);
  if (parsed.command === 'repair') return await runRepair(parsed, env);
  if (parsed.command === 'status') return await runStatus(parsed, env);
  if (parsed.command === 'open') return await runOpen(parsed, env);
  if (parsed.command === 'setup') {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/install-deps.mjs'), ...parsed.rawArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env,
    });
    return res.status ?? 1;
  }
  if (parsed.command === 'doctor') {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/doctor.mjs'), ...parsed.rawArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env,
    });
    return res.status ?? 1;
  }
  if (parsed.command === 'backup') {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/local-backup.mjs'), ...parsed.rawArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env,
    });
    return res.status ?? 1;
  }
  if (parsed.command === 'autostart') return runAutostart(parsed, env);

  process.stderr.write(`Unknown command: ${parsed.command}\nRun 'patrick --help' for usage.\n`);
  return 2;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
      || dirname(process.argv[1]).endsWith('.bin');
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  runPatrickCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`patrick error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
