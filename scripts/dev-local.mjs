import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDependencyInstall } from './install-deps.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const startMode = process.argv.includes('--start');
const port = process.env.PATRICK_PORT ?? '7777';
const host = process.env.PATRICK_HOST ?? '127.0.0.1';
const webPort = process.env.PATRICK_WEB_PORT ?? '5173';
const serviceUrl = `http://${host}:${port}`;

const serviceArgs = [
  '--env-file-if-exists=.env',
  '--experimental-transform-types',
  '--import',
  './scripts/ts-loader.mjs',
  'apps/service/src/server.ts',
];

if (startMode) {
  const hubManaged = process.env.PATRICK_HUB_MODE?.trim() === 'managed' && !process.env.PATRICK_HUB_URL?.trim();
  const setup = await runDependencyInstall({
    skipNpm: true,
    skipHub: !hubManaged,
    quietOnOk: true,
  });
  if (!setup.ok) {
    process.exitCode = 1;
    process.exit(1);
  }
  const childEnv = {
    ...process.env,
    PATRICK_PROFILE: process.env.PATRICK_PROFILE ?? 'local',
    PATRICK_HOST: host,
    PATRICK_PORT: port,
  };
  if (existsSync(setup.toolsBin)) {
    const currentPath = childEnv.PATH ?? '';
    if (!currentPath.split(':').includes(setup.toolsBin)) {
      childEnv.PATH = currentPath ? `${currentPath}:${setup.toolsBin}` : setup.toolsBin;
    }
  }
  if (hubManaged && setup.hubSource && !childEnv.PATRICK_AUTOLOOP_SRC?.trim()) {
    childEnv.PATRICK_AUTOLOOP_SRC = setup.hubSource;
  }
  const child = spawn(process.execPath, serviceArgs, {
    cwd: root,
    stdio: 'inherit',
    env: childEnv,
  });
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
