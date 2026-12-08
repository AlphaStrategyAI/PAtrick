import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectWorkspaceDeps, reportDependencyProblems, resolveManagedToolsBin, resolveWebIndex, runDependencyInstall,
} from './install-deps.mjs';
import {
  defaultDataDir,
  detectNeedsSetup,
  openBrowserDetached,
  readRuntimeMetadata,
  waitForHealth,
} from './patrick-cli.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const startMode = process.argv.includes('--start');
const forceOpen = process.argv.includes('--open');
const noOpen = process.argv.includes('--no-open');
const port = process.env.PATRICK_PORT ?? '7777';
const host = process.env.PATRICK_HOST ?? '127.0.0.1';
const webPort = process.env.PATRICK_WEB_PORT ?? '5173';
const dataDir = defaultDataDir(process.env);
const serviceUrl = `http://${host}:${port}`;

const serviceArgs = [
  '--env-file-if-exists=.env',
  '--import',
  './scripts/ts-loader.mjs',
  'apps/service/src/server.ts',
];

if (startMode) {
  const hubManaged = process.env.PATRICK_HUB_MODE?.trim() === 'managed' && !process.env.PATRICK_HUB_URL?.trim();
  const needWebBuild = !existsSync(resolveWebIndex(root));
  const inspection = inspectWorkspaceDeps(root, { needWebBuild });
  const setup = !inspection.ok || needWebBuild || hubManaged
    ? await runDependencyInstall({ repoRoot: root, skipHub: !hubManaged, dataDir })
    : null;
  if (setup) {
    reportDependencyProblems(setup);
    if (!setup.ok) process.exit(1);
  }
  const toolsBin = resolveManagedToolsBin(dataDir);
  const childEnv = {
    ...process.env,
    PATRICK_PROFILE: process.env.PATRICK_PROFILE ?? 'local',
    PATRICK_HOST: host,
    PATRICK_PORT: port,
    PATRICK_DATA_DIR: dataDir,
    PATRICK_AUTO_PORT: process.env.PATRICK_AUTO_PORT ?? '1',
  };
  if (existsSync(toolsBin)) {
    const currentPath = childEnv.PATH ?? '';
    if (!currentPath.split(':').includes(toolsBin)) {
      childEnv.PATH = currentPath ? `${currentPath}:${toolsBin}` : toolsBin;
    }
  }
  if (hubManaged && setup?.hubSource && !childEnv.PATRICK_AUTOLOOP_SRC?.trim()) {
    childEnv.PATRICK_AUTOLOOP_SRC = setup.hubSource;
  }
  const child = spawn(process.execPath, serviceArgs, {
    cwd: root,
    stdio: 'inherit',
    env: childEnv,
  });

  const shouldOpen = !noOpen && process.env.PATRICK_NO_OPEN !== '1' && !process.env.CI && (forceOpen || process.stdout.isTTY);
  if (shouldOpen) {
    void (async () => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && child.exitCode === null) {
        const meta = readRuntimeMetadata(dataDir);
        const url = meta?.url ?? serviceUrl;
        if (await waitForHealth(url, 800)) {
          const needsSetup = await detectNeedsSetup(url, meta?.origin ?? url);
          openBrowserDetached(needsSetup ? `${url}/setup` : `${url}/`);
          return;
        }
      }
    })();
  }

  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} else {
  const service = spawn(process.execPath, serviceArgs, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATRICK_PROFILE: process.env.PATRICK_PROFILE ?? 'local',
      PATRICK_HOST: host,
      PATRICK_PORT: port,
      PATRICK_DATA_DIR: dataDir,
      PATRICK_AUTO_PORT: process.env.PATRICK_AUTO_PORT ?? '1',
      PATRICK_ORIGIN: process.env.PATRICK_ORIGIN ?? `http://localhost:${webPort}`,
    },
  });
  const web = spawn('npm', ['run', 'dev', '-w', '@patrick/web'], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATRICK_LOCAL_SERVICE: serviceUrl,
      PATRICK_WEB_PORT: webPort,
    },
  });

  let shuttingDown = false;
  const shutdown = (signal, exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of [service, web]) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(signal); } catch { /* already gone */ }
      }
    }
    if (exitCode !== undefined) process.exitCode = exitCode;
  };

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  service.once('exit', (code) => shutdown('SIGTERM', code ?? 0));
  web.once('exit', (code) => shutdown('SIGTERM', code ?? 0));
}
