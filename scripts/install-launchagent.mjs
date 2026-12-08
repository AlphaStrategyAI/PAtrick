#!/usr/bin/env node
// User-level macOS LaunchAgent for the local PAtrick service. No root, no system domain.
// Default: print the plist. --install writes ~/Library/LaunchAgents/<label>.plist and loads it.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultLabel = 'ai.alphastrategy.patrick.local';
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

if (flag('--help') || flag('-h')) {
  process.stdout.write(
    'Usage: npm run install:launchagent -- [--print] [--install] [--uninstall] [options]\n'
    + '  --print            print the plist to stdout (default)\n'
    + '  --install          write ~/Library/LaunchAgents/<label>.plist and load it with launchctl\n'
    + '  --uninstall        unload and remove the plist\n'
    + '  --no-load          with --install: write the file but do not call launchctl\n'
    + '  --label <label>    default ai.alphastrategy.patrick.local\n'
    + '  --host <h> --port <p>   bind address (default 127.0.0.1:7777)\n'
    + '  --data-dir <dir>   sets PATRICK_DATA_DIR\n'
    + '  --node <path>      node binary (default: the one running this script)\n'
    + 'Secrets are not written to the plist; put them in <repo>/.env (loaded at start).\n',
  );
  process.exit(0);
}

const standalone = flag('--standalone');
const appValue = option('--app-bundle');
const appMode = flag('--app-bundle') || appValue !== undefined;
const appPath = appMode && appValue ? resolve(appValue) : undefined;
if (standalone && appMode) {
  process.stderr.write('--standalone and --app-bundle are mutually exclusive.\n');
  process.exit(2);
}
if (appMode && (!appPath?.endsWith('.app')
  || !statSync(appPath, { throwIfNoEntry: false })?.isDirectory()
  || !statSync(join(appPath, 'Contents/MacOS/PAtrickMenuBar'), { throwIfNoEntry: false })?.isFile())) {
  process.stderr.write('--app-bundle requires a .app directory containing Contents/MacOS/PAtrickMenuBar.\n');
  process.exit(2);
}

const label = option('--label') ?? defaultLabel;
if (!/^[A-Za-z0-9._-]+$/.test(label)) {
  process.stderr.write(`Invalid --label: ${label}\n`);
  process.exit(2);
}
const host = option('--host') ?? '127.0.0.1';
const port = option('--port') ?? '7777';
if (!/^\d{1,5}$/.test(port)) {
  process.stderr.write(`Invalid --port: ${port}\n`);
  process.exit(2);
}
const nodeBinary = resolve(option('--node') ?? process.execPath);
const dataDir = option('--data-dir') ? resolve(option('--data-dir')) : undefined;
const home = homedir();
const agentsDir = join(home, 'Library', 'LaunchAgents');
const plistPath = join(agentsDir, `${label}.plist`);
const logDir = join(home, 'Library', 'Logs', 'PAtrick');

const xml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const str = (value) => `<string>${xml(value)}</string>`;

function buildPlist() {
  const env = {
    PATRICK_PROFILE: 'local',
    PATRICK_HOST: host,
    PATRICK_PORT: port,
    PATRICK_AUTO_PORT: '1',
    PATH: `${dirname(nodeBinary)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    ...(dataDir ? { PATRICK_DATA_DIR: dataDir } : {}),
  };
  const programArguments = appPath ? ['/usr/bin/open', '-a', appPath] : standalone ? [
    nodeBinary, join(root, 'server.mjs'),
  ] : [
    nodeBinary,
    `--env-file-if-exists=${join(root, '.env')}`,
    '--import', join(root, 'scripts/ts-loader.mjs'),
    join(root, 'apps/service/src/server.ts'),
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${str(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArguments.map((a) => `    ${str(a)}`),
    '  </array>',
    ...(appPath ? ['  <key>RunAtLoad</key><true/>'] : [
      `  <key>WorkingDirectory</key>${str(root)}`,
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      ...Object.entries(env).flatMap(([k, v]) => [`    <key>${xml(k)}</key>`, `    ${str(v)}`]),
      '  </dict>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key>',
      '  <dict><key>SuccessfulExit</key><false/></dict>',
      '  <key>ThrottleInterval</key><integer>10</integer>',
      `  <key>StandardOutPath</key>${str(join(logDir, 'patrick.out.log'))}`,
      `  <key>StandardErrorPath</key>${str(join(logDir, 'patrick.err.log'))}`,
    ]),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function launchctl(...argv) {
  return execFileSync('launchctl', argv, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function unload(domain, agentLabel) {
  const service = `${domain}/${agentLabel}`;
  try {
    launchctl('bootout', service);
  } catch (error) {
    try { launchctl('print', service); } catch { return; } // Not loaded.
    throw error;
  }
}

if (process.getuid?.() === 0 && (flag('--install') || flag('--uninstall'))) {
  process.stderr.write('Refusing to run as root: this installs a user-level LaunchAgent only.\n');
  process.exit(2);
}

if (flag('--uninstall')) {
  const domain = `gui/${process.getuid()}`;
  if (process.platform === 'darwin') {
    try { launchctl('bootout', `${domain}/${label}`); } catch { /* not loaded */ }
  }
  if (existsSync(plistPath)) rmSync(plistPath);
  process.stdout.write(`Removed ${plistPath}\n`);
} else if (flag('--install')) {
  const load = !flag('--no-load');
  if (load && process.platform !== 'darwin') {
    process.stderr.write('launchctl is only available on macOS. Use --print, or --install --no-load to just write the file.\n');
    process.exit(2);
  }
  const domain = load ? `gui/${process.getuid()}` : undefined;
  if (domain) {
    for (const agentLabel of new Set([label, defaultLabel])) unload(domain, agentLabel);
  }
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  writeFileSync(plistPath, buildPlist(), { mode: 0o644 });
  chmodSync(plistPath, 0o644);
  process.stdout.write(`Wrote ${plistPath}\n`);
  if (domain) {
    try {
      launchctl('bootstrap', domain, plistPath);
      if (label !== defaultLabel) rmSync(join(agentsDir, `${defaultLabel}.plist`), { force: true });
      process.stdout.write(`Loaded ${label} in ${domain}.${appMode ? '' : ` Workbench: http://${host}:${port}`}\n`);
    } catch (error) {
      process.stderr.write(`launchctl bootstrap failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
} else {
  process.stdout.write(buildPlist());
}
