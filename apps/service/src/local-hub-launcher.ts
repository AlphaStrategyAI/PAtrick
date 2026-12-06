import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONSULTATION_WORKER,
  NATIVE_WORK_WORKER,
  NOTIFICATION_WORKER,
  PINNED_HUB_COMMIT,
  WEEKLY_MAINTENANCE_WORKER,
  assertHubIdentity,
  createHubClient,
  hubRules,
  type HubClient,
} from '@patrick/integrations/autoloop/client';
import { autoloopHub } from '../../../deploy/lib/deployment-templates.mjs';

const REMOTE = 'https://github.com/KKKKhazix/agent-autoloop.git';
const STARTUP_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 3_000;

export type LocalHubRoleKeys = {
  owner: string;
  worker: string;
  source: string;
  nativeWork: string;
  consultationWorker: string;
  notificationWorker: string;
  weeklyMaintenance: string;
};

export type LocalHubLauncherOptions = {
  dataDir?: string;
  hubHome?: string;
  autoloopSource?: string;
  hubUrl?: string;
  keys?: Partial<LocalHubRoleKeys>;
  port?: number;
  notifications?: boolean;
  weeklyMaintenance?: boolean;
  verifyCommit?: boolean;
  startupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type LocalHubHandle = {
  mode: 'embedded' | 'managed' | 'external';
  baseUrl: string;
  commit: string;
  home: string | null;
  source: string | null;
  keys: LocalHubRoleKeys;
  client: HubClient;
  nativeWorkClient: HubClient;
  consultationClient: HubClient;
  notificationClient: HubClient;
  weeklyMaintenanceClient: HubClient;
  close: () => Promise<void>;
};

export class LocalHubLauncherError extends Error {
  readonly code: string;
  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LocalHubLauncherError';
    this.code = code;
  }
}

const BOOT_SCRIPT = `import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = process.env.AGENT_AUTOLOOP_HOME;
const root = process.env.PATRICK_AUTOLOOP_ROOT;
const pin = process.env.PATRICK_AUTOLOOP_COMMIT;
const port = Number(process.env.PATRICK_HUB_PORT ?? '0');

process.env.AGENT_AUTOLOOP_RULES = join(home, 'rules.json');
process.env.AGENT_AUTOLOOP_PUBLIC_URL = 'http://127.0.0.1';
process.env.AGENT_AUTOLOOP_COMMIT = pin;

const runtime = await import(pathToFileURL(join(root, 'host/runtime.ts')).href);
const http = await import(pathToFileURL(join(root, 'host/http.ts')).href);

const keysPath = join(home, 'keys.json');
const roleSpecs = [
  ['owner', 'owner', 'owner'],
  ['worker', 'worker', 'w1'],
  ['source', 'source', 'patrick'],
  ['nativeWork', 'worker', '${NATIVE_WORK_WORKER}'],
  ['consultationWorker', 'worker', '${CONSULTATION_WORKER}'],
  ['notificationWorker', 'worker', '${NOTIFICATION_WORKER}'],
  ['weeklyMaintenance', 'worker', '${WEEKLY_MAINTENANCE_WORKER}'],
];

let keys = {};
let dirty = false;
if (existsSync(keysPath)) {
  keys = JSON.parse(readFileSync(keysPath, 'utf8'));
} else {
  dirty = true;
}
for (const [field, role, name] of roleSpecs) {
  if (typeof keys[field] !== 'string' || !keys[field]) {
    keys[field] = runtime.addKey(role, name);
    dirty = true;
  }
}
if (dirty) {
  writeFileSync(keysPath, JSON.stringify(keys, null, 2) + '\\n', { mode: 0o600 });
}
chmodSync(keysPath, 0o600);

const reloaded = runtime.reloadRules();
if (reloaded?.problem) {
  throw new Error('HUB_RULES_INVALID: ' + reloaded.problem);
}

const server = http.serve(port, '127.0.0.1', { commit: pin });
await new Promise((resolveReady, rejectReady) => {
  server.once('listening', resolveReady);
  server.once('error', rejectReady);
});

const address = server.address();
if (!address || typeof address === 'string') {
  throw new Error('HUB_ADDRESS_INVALID');
}

process.stdout.write(JSON.stringify({ port: address.port, ...keys }) + '\\n');

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  server.closeAllConnections();
  server.close(() => {
    try {
      if (runtime.db?.isOpen) runtime.db.close();
    } catch {
      // Ignore close race during exit.
    }
    process.exit(0);
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

/** Verifies every one of the 22 locked Autoloop Hub files against deploy/lib/deployment-templates.mjs. */
export function verifyPinnedAutoloopSource(sourceDir: string): void {
  if (autoloopHub.commit !== PINNED_HUB_COMMIT) {
    throw new LocalHubLauncherError(
      'AUTOLOOP_PIN_MISMATCH',
      `Template commit ${autoloopHub.commit} does not match pinned commit ${PINNED_HUB_COMMIT}`,
    );
  }
  for (const [relPath, expectedSha256] of Object.entries(autoloopHub.files)) {
    const absolute = join(sourceDir, relPath);
    if (!existsSync(absolute)) {
      throw new LocalHubLauncherError('AUTOLOOP_SOURCE_INCOMPLETE', `Missing pinned hub file: ${relPath}`);
    }
    const stat = lstatSync(absolute);
    if (!stat.isFile()) {
      throw new LocalHubLauncherError('AUTOLOOP_SOURCE_INVALID', `Expected regular file for pinned hub file: ${relPath}`);
    }
    const actual = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (actual !== expectedSha256) {
      throw new LocalHubLauncherError(
        'AUTOLOOP_SOURCE_DIGEST_MISMATCH',
        `SHA-256 mismatch for ${relPath}: expected ${expectedSha256}, got ${actual}`,
      );
    }
  }
}

/** Resolves and SHA-256 verifies the pinned Autoloop Hub checkout, cloning on demand into dataDir/autoloop-hub-src. */
export function resolvePinnedAutoloopSource(options: {
  autoloopSource?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR ?? join(homedir(), '.patrick', 'local'));
  const explicit = options.autoloopSource ?? env.PATRICK_AUTOLOOP_SRC;
  const cacheDir = join(dataDir, 'autoloop-hub-src');

  if (explicit) {
    const resolvedExplicit = resolve(explicit);
    if (!existsSync(resolvedExplicit)) {
      throw new LocalHubLauncherError('AUTOLOOP_SOURCE_MISSING', `PATRICK_AUTOLOOP_SRC does not exist: ${resolvedExplicit}`);
    }
    verifyPinnedAutoloopSource(resolvedExplicit);
    return resolvedExplicit;
  }

  for (const candidate of ['/tmp/agent-autoloop', cacheDir]) {
    if (!existsSync(join(candidate, autoloopHub.entry))) continue;
    verifyPinnedAutoloopSource(candidate);
    return candidate;
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const stageDir = join(dataDir, `.autoloop-hub-src-tmp-${process.pid}-${Date.now()}`);
  try {
    execFileSync('git', ['clone', '--quiet', REMOTE, stageDir], { stdio: 'pipe' });
    execFileSync('git', ['-C', stageDir, 'checkout', '--quiet', PINNED_HUB_COMMIT], { stdio: 'pipe' });
    verifyPinnedAutoloopSource(stageDir);
    rmSync(cacheDir, { recursive: true, force: true });
    renameSync(stageDir, cacheDir);
    verifyPinnedAutoloopSource(cacheDir);
    return cacheDir;
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    if (error instanceof LocalHubLauncherError) throw error;
    throw new LocalHubLauncherError(
      'AUTOLOOP_CLONE_FAILED',
      `Failed to fetch pinned agent-autoloop (${PINNED_HUB_COMMIT}): ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/** Starts a managed local pinned Autoloop Hub subprocess on 127.0.0.1:0, or connects to an external PATRICK_HUB_URL. */
export async function startLocalHub(options: LocalHubLauncherOptions = {}): Promise<LocalHubHandle> {
  const env = options.env ?? process.env;
  const externalUrl = (options.hubUrl ?? env.PATRICK_HUB_URL)?.trim();
  if (externalUrl) {
    return connectExternalHub(externalUrl, options, env);
  }

  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR ?? join(homedir(), '.patrick', 'local'));
  const hubHome = resolve(options.hubHome ?? join(dataDir, 'hub'));
  const sourceDir = resolvePinnedAutoloopSource({ autoloopSource: options.autoloopSource, dataDir, env });

  mkdirSync(hubHome, { recursive: true, mode: 0o700 });
  const rulesPath = join(hubHome, 'rules.json');
  const bootPath = join(hubHome, 'boot.mjs');
  const rules = hubRules([process.execPath, '-e', 'process.exit(1)'], {
    nativeWork: true,
    notifications: options.notifications ?? false,
    weeklyMaintenance: options.weeklyMaintenance ?? false,
  });
  writeFileSync(rulesPath, `${JSON.stringify(rules, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(bootPath, BOOT_SCRIPT, { mode: 0o600 });

  const child = spawn(process.execPath, [bootPath], {
    env: {
      ...env,
      AGENT_AUTOLOOP_HOME: hubHome,
      AGENT_AUTOLOOP_RULES: rulesPath,
      PATRICK_AUTOLOOP_ROOT: sourceDir,
      PATRICK_AUTOLOOP_COMMIT: PINNED_HUB_COMMIT,
      PATRICK_HUB_PORT: String(options.port ?? 0),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const timeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    const ready = JSON.parse(await readReadyLine(child, timeoutMs)) as { port: number } & LocalHubRoleKeys;
    if (!Number.isSafeInteger(ready.port) || ready.port <= 0) {
      throw new LocalHubLauncherError('HUB_READY_INVALID', 'Hub reported an invalid port');
    }
    const baseUrl = `http://127.0.0.1:${ready.port}`;
    await assertHubIdentity(baseUrl, PINNED_HUB_COMMIT);

    const keysPath = join(hubHome, 'keys.json');
    if (existsSync(keysPath)) chmodSync(keysPath, 0o600);

    const keys: LocalHubRoleKeys = {
      owner: ready.owner,
      worker: ready.worker,
      source: ready.source,
      nativeWork: ready.nativeWork,
      consultationWorker: ready.consultationWorker,
      notificationWorker: ready.notificationWorker,
      weeklyMaintenance: ready.weeklyMaintenance,
    };

    let closed: Promise<void> | undefined;
    return {
      mode: 'managed',
      baseUrl,
      commit: PINNED_HUB_COMMIT,
      home: hubHome,
      source: sourceDir,
      keys,
      ...buildRoleClients(baseUrl, keys),
      close: () => (closed ??= stopChild(child)),
    };
  } catch (error) {
    await stopChild(child);
    if (error instanceof LocalHubLauncherError) throw error;
    throw new LocalHubLauncherError(
      'HUB_START_FAILED',
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

async function connectExternalHub(
  hubUrl: string,
  options: LocalHubLauncherOptions,
  env: NodeJS.ProcessEnv,
): Promise<LocalHubHandle> {
  let parsed: URL;
  try {
    parsed = new URL(hubUrl);
  } catch (error) {
    throw new LocalHubLauncherError('HUB_URL_INVALID', `Invalid PATRICK_HUB_URL: ${hubUrl}`, error);
  }
  const baseUrl = parsed.origin;
  if (options.verifyCommit !== false) {
    await assertHubIdentity(baseUrl, PINNED_HUB_COMMIT);
  }

  const owner = options.keys?.owner ?? env.PATRICK_HUB_OWNER_KEY ?? '';
  const source = options.keys?.source ?? env.PATRICK_HUB_SOURCE_KEY ?? '';
  const worker = options.keys?.worker ?? env.PATRICK_HUB_WORKER_KEY ?? '';
  const nativeWork = options.keys?.nativeWork ?? env.PATRICK_HUB_NATIVE_WORK_KEY ?? worker;
  const consultationWorker = options.keys?.consultationWorker ?? env.PATRICK_HUB_CONSULTATION_KEY ?? worker;
  const notificationWorker = options.keys?.notificationWorker ?? env.PATRICK_HUB_NOTIFICATION_KEY ?? worker;
  const weeklyMaintenance = options.keys?.weeklyMaintenance ?? env.PATRICK_HUB_WEEKLY_MAINTENANCE_KEY ?? worker;
  const defaultWorker = worker || nativeWork || consultationWorker;

  if (!owner || !source || !defaultWorker) {
    throw new LocalHubLauncherError(
      'EXTERNAL_HUB_KEYS_REQUIRED',
      'External PATRICK_HUB_URL requires PATRICK_HUB_OWNER_KEY, PATRICK_HUB_SOURCE_KEY, and PATRICK_HUB_WORKER_KEY',
    );
  }

  const keys: LocalHubRoleKeys = {
    owner,
    worker: defaultWorker,
    source,
    nativeWork: nativeWork || defaultWorker,
    consultationWorker: consultationWorker || defaultWorker,
    notificationWorker: notificationWorker || defaultWorker,
    weeklyMaintenance: weeklyMaintenance || defaultWorker,
  };

  return {
    mode: 'external',
    baseUrl,
    commit: PINNED_HUB_COMMIT,
    home: null,
    source: null,
    keys,
    ...buildRoleClients(baseUrl, keys),
    close: async () => {},
  };
}

function buildRoleClients(baseUrl: string, keys: LocalHubRoleKeys) {
  const base = { owner: keys.owner, worker: keys.worker, source: keys.source };
  return {
    client: createHubClient(baseUrl, base),
    nativeWorkClient: createHubClient(baseUrl, { ...base, worker: keys.nativeWork }),
    consultationClient: createHubClient(baseUrl, { ...base, worker: keys.consultationWorker }),
    notificationClient: createHubClient(baseUrl, { ...base, worker: keys.notificationWorker }),
    weeklyMaintenanceClient: createHubClient(baseUrl, { ...base, worker: keys.weeklyMaintenance }),
  };
}

function readReadyLine(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolveLine, rejectLine) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      rejectLine(new LocalHubLauncherError('HUB_START_TIMEOUT', `Timed out waiting for local hub after ${timeoutMs}ms\n${stderr}`));
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const onData = (chunk: string) => {
      stdout += chunk;
      const newline = stdout.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        resolveLine(stdout.slice(0, newline));
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectLine(new LocalHubLauncherError('HUB_SPAWN_ERROR', error.message, error));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      rejectLine(
        new LocalHubLauncherError(
          'HUB_EXITED_EARLY',
          `Local hub exited (${code ?? signal ?? 'unknown'}) before ready\n${stderr}`,
        ),
      );
    });
  });
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolveStop();
    }, STOP_TIMEOUT_MS);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    try { child.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });
}
