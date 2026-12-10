import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { createConnectorCredentialStore, createCredentialStore, type ConnectorCredentialStore } from '@patrick/host';
import { createGithubApi } from '@patrick/integrations/sources/github';
import { openDatabase } from '@patrick/storage';
import { validateBrowserAuthority, type BrowserAuthority } from './auth.js';
import { createServiceRuntime, type CreateAppOptions } from './factory.js';
import { DEFAULT_LOCAL_ACCOUNT, DEFAULT_LOCAL_DOMAIN, ensureEnvDeliveryTarget, ensureLocalBootstrap } from './local-bootstrap.js';
import { createLocalRuntime } from './local-runtime.js';
import { createEmbeddedHub } from './local-engine.js';
import type { LocalWorkBackendConfig } from './work-orchestrator.js';
import { startLocalHub, type LocalHubHandle, type LocalHubLauncherOptions } from './local-hub-launcher.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PORT = 7777;
const DEFAULT_HOST = '127.0.0.1';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export type LocalServerContext = {
  dataDir: string;
  workspaceDir: string;
  databasePath: string;
  localAnswersPath: string;
  credentialDirectory: string;
  sourceCredentialDirectory: string;
  feishuCredentialDirectory: string;
  artifactsRoot: string;
  receiptsRoot: string;
  nativeLedgerRoot: string;
  hub: LocalHubHandle | null;
  browserAuthority: BrowserAuthority;
  accountId: string;
  domain: string;
};

export type LocalServerOptions = {
  profile?: 'local' | 'hardened';
  host?: string;
  port?: number;
  origin?: string;
  rpId?: string;
  dataDir?: string;
  workspaceDir?: string;
  webDistDir?: string | null;
  localOwnerAccountId?: string;
  domain?: string;
  localControlTrust?: boolean;
  bootstrap?: boolean;
  hub?: LocalHubLauncherOptions | LocalHubHandle | 'disabled' | 'embedded';
  appOptions?:
    | Partial<CreateAppOptions>
    | ((context: LocalServerContext) => Partial<CreateAppOptions> | Promise<Partial<CreateAppOptions>>);
  manageSignals?: boolean;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /** AI backend for work, consultations and replies. Defaults to environment detection + dynamic Web config. */
  backend?: LocalWorkBackendConfig;
  /** Optional hooks overriding HTTP fetch or CLI probing for /api/v1/setup/* routes. */
  setup?: { fetchImpl?: typeof fetch; cliProbes?: () => Promise<import('./local-setup.js').SetupDetectedCli[]> | import('./local-setup.js').SetupDetectedCli[] };
  /** Automatically increment port (+1..+20) if requested port is busy (default follows PATRICK_AUTO_PORT=1). */
  autoPortFallback?: boolean;
  /** Transport for GitHub delivery and live GitHub sources (defaults to the global fetch). */
  githubFetch?: typeof fetch;
  /** Set false (or PATRICK_FEISHU=off) to leave the optional Feishu channel unwired. */
  feishu?: boolean;
  /** Cadence overrides for the local workers; the defaults suit day-to-day use. */
  pollMs?: Partial<{ sources: number; work: number; responder: number; consultation: number; dispatch: number; delivery: number }>;
  onError?: (error: unknown) => void;
};

export type LocalServerHandle = {
  url: string;
  origin: string;
  host: string;
  port: number;
  dataDir: string;
  databasePath: string;
  browserAuthority: BrowserAuthority;
  hub: LocalHubHandle | null;
  runtime: ReturnType<typeof createServiceRuntime>;
  close: (options?: { timeoutMs?: number }) => Promise<void>;
};

export function isLoopbackBindHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function defaultWebDistDir(): string {
  const standalone = fileURLToPath(new URL('./web/dist', import.meta.url));
  if (existsSync(join(standalone, 'index.html')) || basename(fileURLToPath(import.meta.url)) === 'server.mjs') {
    return standalone;
  }
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

function isHubHandle(value: LocalServerOptions['hub']): value is LocalHubHandle {
  return Boolean(value && typeof value === 'object' && 'baseUrl' in value && 'close' in value && 'client' in value);
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`INVALID_PATRICK_PORT: ${value}`);
  }
  return parsed;
}

type StaticState =
  | { kind: 'disabled' }
  | { kind: 'missing'; expectedIndexPath: string }
  | { kind: 'invalid' }
  | { kind: 'ready'; root: string; indexPath: string };

function resolveStaticRoot(webDistDir: string | null | undefined): StaticState {
  if (webDistDir === null) return { kind: 'disabled' };
  const target = resolve(webDistDir ?? defaultWebDistDir());
  const expectedIndexPath = join(target, 'index.html');
  try {
    // lstat distinguishes an absent entry from a dangling symlink. Only absence
    // is eligible for the repair page; resolution failures are not.
    if (!lstatSync(target, { throwIfNoEntry: false })) return { kind: 'missing', expectedIndexPath };
    const root = realpathSync(target);
    if (!lstatSync(root).isDirectory()) return { kind: 'invalid' };
    if (!lstatSync(expectedIndexPath, { throwIfNoEntry: false })) return { kind: 'missing', expectedIndexPath };
    const indexPath = realpathSync(expectedIndexPath);
    if (!indexPath.startsWith(root + sep) || !lstatSync(indexPath).isFile()) {
      return { kind: 'invalid' };
    }
    return { kind: 'ready', root, indexPath };
  } catch {
    return { kind: 'invalid' };
  }
}

function isHtmlNavigation(request: IncomingMessage): boolean {
  const { accept, 'sec-fetch-mode': mode, 'sec-fetch-dest': dest } = request.headers;
  if (request.method !== 'GET' || (mode !== undefined && mode !== 'navigate')
    || (dest !== undefined && dest !== 'document')) return false;

  // Quoted media parameters may contain commas or semicolons; they aren't delimiters.
  const ranges = accept?.replace(/"(?:[^"\\]|\\.)*"/g, '\0');
  if (!ranges || ranges.includes('"')) return false;
  return ranges.split(',').some((range) => {
    const [type, ...params] = range.split(';');
    if (type?.trim().toLowerCase() !== 'text/html') return false;
    const weights = params.filter((param) => /^\s*q(?:\s*=|\s*$)/i.test(param));
    if (weights.length === 0) return true;
    const q = /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/i.exec(weights[0] ?? '');
    return weights.length === 1 && q !== null && Number(q[1]) > 0;
  });
}

function serveWebRepairPage(response: ServerResponse): void {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Accept, Sec-Fetch-Mode, Sec-Fetch-Dest',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>PAtrick 安装自检</title>
<h1>PAtrick 网页组件缺失</h1>
<p>源码安装可在终端运行 <code>npm run setup -- --repair</code> 修复，然后重启 PAtrick。</p>
<p><a href="/healthz">检查服务状态</a></p>
</html>`);
}

async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  staticRoot: { root: string; indexPath: string },
  pathname: string,
): Promise<boolean> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;
  const relative = decoded.replace(/^\/+/, '');
  let filePath: string | null = null;
  if (relative) {
    const candidate = resolve(staticRoot.root, relative);
    if (candidate.startsWith(staticRoot.root + sep) && existsSync(candidate)) {
      const stat = lstatSync(candidate);
      if (stat.isFile()) {
        const real = realpathSync(candidate);
        if (real.startsWith(staticRoot.root + sep)) filePath = real;
      }
    }
  }
  if (!filePath && extname(decoded) === '') {
    filePath = staticRoot.indexPath;
  }
  if (!filePath) return false;
  response.setHeader('content-type', CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream');
  response.setHeader('x-content-type-options', 'nosniff');
  if (request.method === 'HEAD') {
    response.end();
  } else {
    await pipeline(createReadStream(filePath), response);
  }
  return true;
}

function honoRequest(request: IncomingMessage, url: URL, signal: AbortSignal): Request {
  const method = request.method ?? 'GET';
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  let body: ReadableStream<Uint8Array> | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    let bytes = 0;
    const source = Readable.toWeb(request) as ReadableStream<Uint8Array>;
    body = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, stream) {
        bytes += chunk.byteLength;
        if (bytes > MAX_BODY_BYTES) stream.error(new Error('REQUEST_BODY_LIMIT'));
        else stream.enqueue(chunk);
      },
    }));
  }
  return new Request(url, {
    method,
    headers,
    body,
    signal,
    ...(body ? ({ duplex: 'half' } as RequestInit) : {}),
  });
}

async function writeResponse(result: Response, response: ServerResponse, signal: AbortSignal): Promise<void> {
  response.statusCode = result.status;
  if (result.statusText) response.statusMessage = result.statusText;
  result.headers.forEach((value, name) => {
    if (name !== 'set-cookie' && name !== 'connection' && name !== 'transfer-encoding') {
      response.setHeader(name, value);
    }
  });
  const cookies = result.headers.getSetCookie();
  if (cookies.length) response.setHeader('set-cookie', cookies);
  if (result.body) {
    response.flushHeaders();
    try {
      await pipeline(Readable.fromWeb(result.body as never), response, { signal });
    } catch (error) {
      if (!signal.aborted && !response.destroyed && !response.writableEnded) throw error;
    }
  } else {
    response.end();
  }
}

function isApiPath(pathname: string): boolean {
  return pathname === '/healthz' || pathname === '/api' || pathname.startsWith('/api/');
}

/** Starts the standalone local PAtrick HTTP + SSE service, optional static web workbench,
 * first-run SQLite bootstrap, and managed pinned Autoloop Hub. */
export async function startLocalServer(options: LocalServerOptions = {}): Promise<LocalServerHandle> {
  const env = options.env ?? process.env;
  const profile = options.profile ?? (env.PATRICK_PROFILE === 'hardened' ? 'hardened' : 'local');
  const localControlTrust = options.localControlTrust ?? profile === 'local';
  const localSetup = profile === 'local' && localControlTrust;
  const host = (options.host ?? env.PATRICK_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const port = options.port ?? parsePort(env.PATRICK_PORT, DEFAULT_PORT);
  const accountId = options.localOwnerAccountId ?? DEFAULT_LOCAL_ACCOUNT;
  const domain = options.domain ?? DEFAULT_LOCAL_DOMAIN;
  const now = options.now ?? (() => new Date());
  const feishuEnabled = localControlTrust && (options.feishu ?? !['off', '0', 'false'].includes((env.PATRICK_FEISHU ?? '').trim().toLowerCase()));

  // Security guardrail: localControlTrust is strictly loopback-only and must refuse remote binds.
  if (localControlTrust && !isLoopbackBindHost(host)) {
    throw new Error('LOCAL_CONTROL_TRUST_REQUIRES_LOOPBACK_HOST');
  }

  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR ?? join(homedir(), '.patrick', 'local'));
  const envWorkspaceDir = env.PATRICK_WORKSPACE_DIR;
  const workspaceOverride = options.workspaceDir ?? (envWorkspaceDir?.trim() ? envWorkspaceDir : undefined);
  const workspaceDir = resolve(workspaceOverride ?? join(dataDir, 'workspace'));
  const databasePath = join(dataDir, 'patrick.db');
  const localAnswersPath = join(dataDir, 'answers.sqlite');
  const credentialDirectory = join(dataDir, 'credentials');
  const sourceCredentialDirectory = join(credentialDirectory, 'sources');
  const feishuCredentialDirectory = join(credentialDirectory, 'feishu');
  const artifactsRoot = join(dataDir, 'artifacts');
  const receiptsRoot = join(dataDir, 'receipts');
  const nativeLedgerRoot = join(dataDir, 'ledger');

  for (const dir of [dataDir, credentialDirectory, sourceCredentialDirectory, feishuCredentialDirectory, artifactsRoot, receiptsRoot, nativeLedgerRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!localSetup) mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const staticState = resolveStaticRoot(options.webDistDir !== undefined ? options.webDistDir : env.PATRICK_WEB_DIST);
  let admitting = false;
  let runtime: ReturnType<typeof createServiceRuntime> | undefined;
  let listenerUrl = '';
  const tasks = new Set<Promise<void>>();
  const sockets = new Set<Socket>();

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 0 }, (request, response) => {
    if (!admitting || !runtime) {
      response.statusCode = 503;
      response.end('Service unavailable');
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    const responseClosed = () => { if (!response.writableFinished) abort(); };
    request.once('aborted', abort);
    response.once('close', responseClosed);

    const activeRuntime = runtime;
    const task = (async () => {
      try {
        const target = request.url ?? '/';
        if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
          response.statusCode = 400;
          response.end('Invalid request target');
          return;
        }
        if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
          response.statusCode = 413;
          response.setHeader('connection', 'close');
          response.end('Request body too large');
          return;
        }
        const url = new URL(target, listenerUrl);
        if (staticState.kind === 'ready' && !isApiPath(url.pathname)) {
          if (await serveStatic(request, response, staticState, url.pathname)) return;
        }
        if (options.webDistDir !== null && staticState.kind === 'missing' && localControlTrust === true
          && (url.pathname === '/' || url.pathname === '/setup') && isHtmlNavigation(request)) {
          serveWebRepairPage(response);
          return;
        }
        const result = await activeRuntime.app.fetch(honoRequest(request, url, controller.signal));
        await writeResponse(result, response, controller.signal);
      } catch {
        if (!response.headersSent && !response.destroyed) {
          response.statusCode = 500;
          response.end('Internal service error');
        } else if (!response.writableEnded) {
          response.destroy();
        }
      } finally {
        request.removeListener('aborted', abort);
        response.removeListener('close', responseClosed);
      }
    })();
    tasks.add(task);
    void task.then(() => tasks.delete(task), () => tasks.delete(task));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  const allowPortFallback = options.autoPortFallback ?? env.PATRICK_AUTO_PORT === '1';
  const maxPortOffset = allowPortFallback && port > 0 ? 20 : 0;
  for (let offset = 0; offset <= maxPortOffset; offset++) {
    const candidatePort = port === 0 ? 0 : port + offset;
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (error: Error) => {
          server.off('listening', onListening);
          rejectListen(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolveListen();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidatePort, host);
      });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE' && offset < maxPortOffset) {
        continue;
      }
      throw error;
    }
  }

  let hub: LocalHubHandle | null = null;
  let ownsHub = false;

  try {
    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === 'string') {
      throw new Error('LOCAL_SERVER_ADDRESS_INVALID');
    }
    const formattedHost = host === '::1' ? '[::1]' : host;
    listenerUrl = `http://${formattedHost}:${address.port}`;
    const configuredOrigin = (options.origin ?? env.PATRICK_ORIGIN)?.trim();
    const origin = configuredOrigin || listenerUrl;
    const rpId = options.rpId ?? new URL(origin).hostname;
    const browserAuthority = validateBrowserAuthority({ origin, rpId }, true, localControlTrust);

    const hubModeEnv = env.PATRICK_HUB_MODE?.trim();
    const externalHubUrl = env.PATRICK_HUB_URL?.trim();
    if (options.hub === 'disabled') {
      hub = null;
    } else if (isHubHandle(options.hub)) {
      hub = options.hub;
      ownsHub = false;
    } else if (
      options.hub !== 'embedded'
      && ((options.hub && typeof options.hub === 'object') || Boolean(externalHubUrl) || hubModeEnv === 'managed')
    ) {
      hub = await startLocalHub({
        dataDir,
        env,
        notifications: feishuEnabled,
        ...(options.hub && typeof options.hub === 'object' ? options.hub : {}),
      });
      ownsHub = true;
    } else {
      hub = createEmbeddedHub({
        databasePath,
        now,
        onError: options.onError,
      });
      ownsHub = true;
    }

    if (options.bootstrap ?? localControlTrust) {
      const bootstrapDb = openDatabase(databasePath);
      try {
        await ensureLocalBootstrap(bootstrapDb, { accountId, domain, now });
        if (localControlTrust) {
          const seeded = await ensureEnvDeliveryTarget(bootstrapDb, { accountId, domain, env, now, fetch: options.githubFetch });
          if (seeded.status === 'failed') {
            process.stderr.write(`PAtrick: GitHub delivery repository was not configured (${seeded.reason}).\n`);
          }
        }
      } finally {
        bootstrapDb.close();
      }
    }

    const serverContext: LocalServerContext = {
      dataDir,
      workspaceDir,
      databasePath,
      localAnswersPath,
      credentialDirectory,
      sourceCredentialDirectory,
      feishuCredentialDirectory,
      artifactsRoot,
      receiptsRoot,
      nativeLedgerRoot,
      hub,
      browserAuthority,
      accountId,
      domain,
    };

    const extraAppOptions = typeof options.appOptions === 'function'
      ? await options.appOptions(serverContext)
      : (options.appOptions ?? {});

    const pollMs = options.pollMs ?? {};
    const onError = options.onError ?? ((error: unknown) => {
      process.stderr.write(`PAtrick worker error: ${error instanceof Error ? error.message : String(error)}\n`);
    });
    const connectorCredentials: ConnectorCredentialStore | undefined = localControlTrust
      ? createConnectorCredentialStore(sourceCredentialDirectory, { now, env })
      : undefined;
    const feishuCredentials = feishuEnabled ? createCredentialStore(feishuCredentialDirectory, now) : undefined;
    const localOptions: Partial<CreateAppOptions> = localControlTrust && connectorCredentials ? {
      githubApi: createGithubApi({ fetchImpl: options.githubFetch }),
      feishuCredentials,
      vaultReconciliation: { accountId, domains: [domain], captureHost: hostname() },
      prDeliveryWorker: {
        accountId,
        callerId: 'patrick-native-work',
        domain,
        artifactsRoot,
        receiptsRoot,
        nativeLedgerRoot,
        // The Settings row decides the repository, write policy and credential reference.
        resolveCredential: (reference) => {
          const secret = connectorCredentials.resolveWithFallback(reference, 'GITHUB_TOKEN');
          if (!secret) throw new Error('DELIVERY_CREDENTIAL_UNAVAILABLE');
          return Buffer.from(secret).toString('utf8').trim();
        },
        liveWrites: true,
        ...(options.githubFetch ? { fetch: options.githubFetch } : {}),
        pollMs: pollMs.delivery ?? 2_000,
        reportError: onError,
      },
      ...(hub ? {
        consultationWorker: {
          hub: hub.consultationClient,
          mode: 'periodic' as const,
          ...(pollMs.consultation ? { intervalMs: pollMs.consultation } : {}),
          onError,
        },
      } : {}),
      localRuntime: createLocalRuntime({
        accountId,
        domain,
        hub,
        env,
        artifactsRoot,
        nativeLedgerRoot,
        connectorCredentials,
        backend: options.backend,
        githubFetch: options.githubFetch,
        inspectConnectivity: localSetup,
        feishu: feishuCredentials ? { credentials: feishuCredentials, workbenchBaseUrl: origin } : null,
        sourcePollMs: pollMs.sources,
        workPollMs: pollMs.work,
        responderPollMs: pollMs.responder,
        onError,
      }),
    } : {};

    const baseAppOptions: CreateAppOptions = {
      databasePath,
      workspaceDir: localSetup && workspaceOverride === undefined ? undefined : workspaceDir,
      workspaceDataDir: dataDir,
      localAnswersPath,
      credentialDirectory,
      browserAuthority,
      localOwnerAccountId: accountId,
      localControlTrust,
      now,
      sourceCredentialStore: connectorCredentials ?? createCredentialStore(sourceCredentialDirectory, now),
      ...localOptions,
      ...(hub ? {
        productViewHub: { hub: hub.client },
        sourceWorkDispatch: {
          hub: hub.client,
          continuationScope: { accountId, domains: [domain] },
          ...(pollMs.dispatch ? { intervalMs: pollMs.dispatch } : {}),
          onError,
        },
      } : {}),
      ...(localSetup && connectorCredentials ? {
        setup: ({ db, now: runtimeNow, workspace }: { db: import('@patrick/storage').SqliteDatabase; now: () => Date; workspace?: import('@patrick/storage').MarkdownWorkspaceStore }) => ({
          db,
          now: runtimeNow,
          workspace,
          workspaceDir,
          credentials: connectorCredentials,
          env,
          dataDir,
          accountId,
          domain,
          explicitBackend: options.backend,
          fetchImpl: options.setup?.fetchImpl,
          cliProbes: options.setup?.cliProbes,
        }),
      } : {}),
    };

    runtime = createServiceRuntime({ ...baseAppOptions, ...extraAppOptions });
    admitting = true;

    let closing: Promise<void> | undefined;
    const onSignal = () => {
      void close().finally(() => {
        process.exitCode = 0;
      });
    };

    const uninstallSignals = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };

    if (options.manageSignals) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }

    const close = ({ timeoutMs = 5_000 }: { timeoutMs?: number } = {}): Promise<void> => {
      if (closing) return closing;
      closing = (async () => {
        admitting = false;
        uninstallSignals();
        const serverClosed = new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
        });
        server.closeIdleConnections?.();
        runtime?.stop();
        for (const socket of sockets) {
          socket.end();
        }
        await runtime?.drain({ timeoutMs });
        server.closeAllConnections?.();
        await Promise.race([
          Promise.all([serverClosed, Promise.allSettled([...tasks])]),
          new Promise<void>((resolveTimeout) => {
            const timer = setTimeout(resolveTimeout, timeoutMs);
            timer.unref();
          }),
        ]);
        if (ownsHub && hub) {
          await hub.close();
        }
      })();
      return closing;
    };

    return {
      url: listenerUrl,
      origin,
      host,
      port: address.port,
      dataDir,
      databasePath,
      browserAuthority,
      hub,
      runtime,
      close,
    };
  } catch (error) {
    admitting = false;
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => { server.close(() => resolveClose()); });
    if (runtime) await runtime.drain({ timeoutMs: 2_000 }).catch(() => undefined);
    if (ownsHub && hub) await hub.close().catch(() => undefined);
    throw error;
  }
}

function isDirectMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  startLocalServer({ manageSignals: true })
    .then((handle) => {
      const metaPath = join(handle.dataDir, 'runtime.json');
      const metadata = {
        pid: process.pid,
        url: handle.url,
        origin: handle.origin,
        host: handle.host,
        port: handle.port,
        dataDir: handle.dataDir,
        startedAt: new Date().toISOString(),
      };
      try {
        writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
      } catch {
        // Non-fatal if metadata file cannot be written.
      }
      const cleanupMeta = () => {
        try {
          if (existsSync(metaPath)) {
            const cur = JSON.parse(readFileSync(metaPath, 'utf8')) as { pid?: number };
            if (cur.pid === process.pid) unlinkSync(metaPath);
          }
        } catch {
          // Ignore cleanup errors on exit.
        }
      };
      process.once('exit', cleanupMeta);
      process.stdout.write(
        `PAtrick local service listening on ${handle.url} (origin=${handle.origin}, hub=${handle.hub?.baseUrl ?? 'disabled'}, dataDir=${handle.dataDir})\n`,
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(`Failed to start PAtrick local service: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
