import { dirname } from 'node:path';
import type { ConnectorCredentialStore, CredentialStore } from '@patrick/host';
import { httpLlmConfigFromEnv } from '@patrick/executor/http-llm';
import { envWithManagedToolsPath } from '@patrick/executor/local-cli';
import { piAgentConfigFromEnv, piAgentHttpProbeConfig } from '@patrick/executor/pi-agent';
import { probeLocalExecutorReadiness } from '@patrick/executor/readiness';
import { startNativeWorkWorker } from '@patrick/integrations/autoloop/native-work-runtime';
import { PINNED_HUB_COMMIT, assertHubIdentity } from '@patrick/integrations/autoloop/client';
import { createGitHubClient } from '../../../packages/integrations/publisher/github.js';
import {
  createLiveFeishuNotificationPort,
  createLiveFeishuTestOutbound,
  createNativeTransport,
  probeFeishuApp,
} from '../../../packages/integrations/feishu/live-adapter.js';
import { createFeishuWsReceiver } from '../../../packages/integrations/feishu/ws-receiver.js';
import type { FeishuTestOutbound } from '../../../packages/integrations/feishu/outbound.js';
import { notifySessionEvent } from './auth.js';
import { createDirectoryWatcher } from './directory-watcher.js';
import type { LocalRuntimeContribution, LocalRuntimeResources, LocalRuntimeWorker } from './factory.js';
import { createLocalWorkStopSupervisor } from './local-work-stop.js';
import {
  createConversationResponder,
  createLocalConsultationBackend,
  type LocalConsultationMode,
} from './local-consultation-backend.js';
import { resolveEffectiveConsultationMode, resolveEffectiveWorkBackend } from './local-setup.js';
import type { LocalHubHandle } from './local-hub-launcher.js';
import { createNotificationMaintenance } from './notification-maintenance.js';
import { createSourceCollectionWorker } from './source-collection.js';
import { createLocalWorkOrchestrator, type LocalWorkBackendConfig } from './work-orchestrator.js';
import { registerDeliverySettingsOperations, readActiveDeliveryTarget } from './settings/delivery.js';
import type { InspectionLiveCheck } from './settings/inspections.js';
import { createLocalConnectivityInspection } from './settings/network.js';

export type LocalFeishuWiring = {
  credentials: CredentialStore;
  /** Base URL of the workbench shown in notification cards. */
  workbenchBaseUrl?: string;
};

export type LocalRuntimeConfig = {
  accountId: string;
  domain: string;
  hub: LocalHubHandle | null;
  env: NodeJS.ProcessEnv;
  artifactsRoot: string;
  nativeLedgerRoot: string;
  connectorCredentials: ConnectorCredentialStore;
  /** AI backend for work. Defaults to environment detection. */
  backend?: LocalWorkBackendConfig;
  /** GitHub transport for delivery settings and reachability checks (defaults to global fetch). */
  githubFetch?: typeof fetch;
  inspectConnectivity: boolean;
  feishu?: LocalFeishuWiring | null;
  /** Poll overrides so tests and fast local setups need not wait for the default cadence. */
  sourcePollMs?: number;
  workPollMs?: number;
  responderPollMs?: number;
  onError?: (error: unknown) => void;
};

function parseAcpArgs(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* fall back to whitespace split */ }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

/** Resolves the consultation and conversation backend from the work backend choice or the environment. */
export function resolveConsultationMode(
  backend: LocalWorkBackendConfig | undefined,
  env: NodeJS.ProcessEnv,
): LocalConsultationMode | null {
  if (backend?.kind === 'http-llm') {
    const { kind, config, fetch, maxTokens, timeoutMs, maxToolTurns, pricing } = backend;
    return { kind, config, fetch, maxTokens, timeoutMs, maxToolTurns, pricing };
  }
  if (backend?.kind === 'pi-agent') {
    const { kind, config, streamFn, timeoutMs, sessionDir } = backend;
    return { kind, config, streamFn, timeoutMs, sessionDir };
  }
  if (backend?.kind === 'acp-rpc') {
    const { kind, mode, command, args, env, timeoutMs, provider } = backend;
    return { kind, mode, command, args, env, timeoutMs, provider };
  }
  if (backend?.kind === 'local-cli') {
    const { kind, backend: cli, executor, executorOptions, authMode, route, routeToken, timeoutMs } = backend;
    return { kind, backend: cli, executor, executorOptions, authMode, route, routeToken, timeoutMs };
  }
  const effectiveEnv = backend?.kind === 'auto' && backend.env ? backend.env : env;
  const rawPreferred = (backend?.kind === 'auto' && backend.preferredBackend) || effectiveEnv.PATRICK_BACKEND?.trim().toLowerCase();
  if (rawPreferred === 'pi' || rawPreferred === 'pi-agent') {
    const piConfig = piAgentConfigFromEnv(effectiveEnv);
    return piConfig ? { kind: 'pi-agent', config: piConfig } : null;
  }
  if (rawPreferred === 'pi-rpc') {
    return {
      kind: 'acp-rpc',
      mode: 'pi-rpc',
      command: effectiveEnv.PATRICK_PI_RPC_CMD?.trim() || 'pi',
      provider: 'pi-rpc',
    };
  }
  if (rawPreferred === 'acp') {
    const command = effectiveEnv.PATRICK_ACP_CMD?.trim();
    return command
      ? { kind: 'acp-rpc', mode: 'acp', command, args: parseAcpArgs(effectiveEnv.PATRICK_ACP_ARGS), provider: 'acp' }
      : null;
  }
  if (rawPreferred === 'codex' || rawPreferred === 'grok' || rawPreferred === 'dsh') {
    return { kind: 'local-cli', backend: rawPreferred };
  }
  const config = httpLlmConfigFromEnv(effectiveEnv);
  if (config) {
    const options = backend?.kind === 'auto' ? backend.httpOptions : undefined;
    return { kind: 'http-llm', config, ...(options ?? {}) };
  }
  const fallbackPi = piAgentConfigFromEnv(effectiveEnv);
  if (fallbackPi) {
    return { kind: 'pi-agent', config: fallbackPi };
  }
  return null;
}

function secretText(bytes: Uint8Array | null | undefined): string | undefined {
  if (!bytes) return undefined;
  const text = Buffer.from(bytes).toString('utf8').trim();
  return text || undefined;
}

/** Builds the factory callback that wires the whole local personal-desk runtime.
 *
 * It is only passed when the profile trusts the loopback owner, so the hardened composition never
 * sees any of these workers.
 */
export function createLocalRuntime(config: LocalRuntimeConfig): (resources: LocalRuntimeResources) => LocalRuntimeContribution {
  const { accountId, domain, hub, env, connectorCredentials } = config;
  const reportError = (error: unknown) => {
    try { config.onError?.(error); } catch { /* A reporter cannot escape a worker. */ }
  };

  return (resources) => {
    const { db, now, blobs, answerHub, registry, credentials, workspace, signal } = resources;
    const scope = { accountId, domains: [domain] as const };
    const workers: LocalRuntimeWorker[] = [];
    const liveChecks: InspectionLiveCheck[] = [];
    const contribution: { -readonly [K in keyof LocalRuntimeContribution]: LocalRuntimeContribution[K] } = {
      workers,
      liveChecks,
    };
    if (config.inspectConnectivity) liveChecks.push(createLocalConnectivityInspection(db));

    workers.push(createSourceCollectionWorker({
      db, registry, now, signal, pollMs: config.sourcePollMs, onError: reportError,
    }));
    workers.push(createDirectoryWatcher({
      db, registry, signal, resyncMs: config.sourcePollMs, onError: reportError,
      onCollected: () => notifySessionEvent({ type: 'projection.updated', account_id: accountId, domain }),
    }));

    const backendEnv = { ...env, PATRICK_DATA_DIR: dirname(config.artifactsRoot) };
    const dynamicWorkBackend = () => resolveEffectiveWorkBackend(db, connectorCredentials, backendEnv, config.backend);
    const dynamicConsultationMode = () => resolveEffectiveConsultationMode(db, connectorCredentials, backendEnv, config.backend);
    if (hub) {
      const orchestrator = createLocalWorkOrchestrator({
        db, now,
        hub: hub.nativeWorkClient,
        answerHub,
        blobs,
        workspace,
        scope,
        artifactsRoot: config.artifactsRoot,
        ledgerRoot: config.nativeLedgerRoot,
        backend: config.backend ?? { kind: 'auto', env },
        resolveDynamicBackend: dynamicWorkBackend,
        onStateChanged: ({ dataDomain }) => {
          notifySessionEvent({ type: 'projection.updated', account_id: accountId, domain: dataDomain });
        },
        signal,
        intervalMs: config.workPollMs,
        onError: reportError,
      });
      const worker = startNativeWorkWorker(db, now, orchestrator);
      workers.push({
        start: () => worker.start(),
        stop() { worker.stop(); void orchestrator.close(); },
        join: () => worker.join(),
        get errors() { return worker.errors; },
        get active() { return worker.active; },
      });
      contribution.workStopSupervisor = createLocalWorkStopSupervisor({ db, now, orchestrator, signal });
      liveChecks.push({
        target: 'hub',
        async run(checkSignal) {
          if (hub.mode === 'embedded') {
            const probe = await hub.client.health();
            return `embedded single-db engine healthy (${probe.commit.slice(0, 12)})`;
          }
          await assertHubIdentity(hub.baseUrl, PINNED_HUB_COMMIT, checkSignal);
          return `pinned hub ${PINNED_HUB_COMMIT.slice(0, 12)} reachable (${hub.mode})`;
        },
      });
    }

    contribution.consultationBackend = createLocalConsultationBackend({
      db, now, blobs, workspace, scope: { accountId, dataDomain: domain }, backend: dynamicConsultationMode,
    });
    workers.push(createConversationResponder({
      db, now, blobs, workspace, scope, backend: dynamicConsultationMode, signal, intervalMs: config.responderPollMs, onError: reportError,
      onReply: ({ dataDomain }) => {
        notifySessionEvent({ type: 'projection.updated', account_id: accountId, domain: dataDomain });
      },
    }));

    const githubFetch = config.githubFetch ?? globalThis.fetch;
    contribution.settingsHandlers = registerDeliverySettingsOperations({
      db, credentials, now,
      deliveryCredentials: connectorCredentials,
      resolveToken: (ref) => secretText(connectorCredentials.resolveWithFallback(ref, 'GITHUB_TOKEN')),
      fetch: githubFetch,
    });
    liveChecks.push({
      target: 'delivery:github',
      async run(checkSignal) {
        const target = readActiveDeliveryTarget(db, accountId, domain, 'github');
        if (!target) return 'no enabled delivery repository';
        const token = secretText(target.credential_ref
          ? connectorCredentials.resolveWithFallback(target.credential_ref, 'GITHUB_TOKEN')
          : null);
        if (!token) return `github:${target.repo_owner}/${target.repo_name} has no usable credential`;
        const client = createGitHubClient({
          fetch: (input, init) => githubFetch(input, { ...init, signal: checkSignal }),
          authorization: () => token,
        });
        const repoId = await client.resolveRepoId(target.repo_owner, target.repo_name);
        return repoId === target.repo_id
          ? `github:${target.repo_owner}/${target.repo_name} reachable (repo ${repoId})`
          : `github:${target.repo_owner}/${target.repo_name} repository id changed`;
      },
    });

    contribution.executorProbes = (_scope, signal) => {
      const backend = dynamicWorkBackend();
      const cli = backend?.kind === 'local-cli' ? backend.executorOptions : undefined;
      const http = backend?.kind === 'http-llm' ? backend : null;
      const pi = backend?.kind === 'pi-agent' ? piAgentHttpProbeConfig(backend.config) : null;
      const rpc = backend?.kind === 'acp-rpc' && backend.mode !== 'command'
        ? { backend: backend.mode, command: backend.command, env: backend.env } : undefined;
      return probeLocalExecutorReadiness({
        env: envWithManagedToolsPath(cli?.env ?? backendEnv), commands: cli?.commands, rpc,
        httpLlm: http?.config ?? pi, httpBackend: pi ? 'pi-agent' : undefined, fetch: http?.fetch, signal,
      });
    };

    if (config.feishu) {
      const feishuCredentials = config.feishu.credentials;
      const transport = createNativeTransport();
      contribution.feishuProbe = async ({ appId, appSecret }) => {
        const probed = await probeFeishuApp({ appId, appSecret, transport });
        return { tenant_key: probed.tenant_key };
      };
      const outbound: FeishuTestOutbound = createLiveFeishuTestOutbound({ db, credentials: feishuCredentials, transport });
      contribution.feishuTestOutbound = outbound;
      if (hub) {
        workers.push(createNotificationMaintenance(db, now, {
          hub: hub.notificationClient,
          transport: createLiveFeishuNotificationPort({
            db, credentials: feishuCredentials, transport, workbenchBaseUrl: config.feishu.workbenchBaseUrl,
          }),
          credentialUsable: (ref) => feishuCredentials.resolve(ref) !== null,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          scopes: [{ accountId, dataDomain: domain }],
          signal,
          onError: reportError,
        }));
        workers.push(createFeishuReceiverWorker({
          db, credentials: feishuCredentials, hub: answerHub, domain, accountId, now, signal, onError: reportError,
        }));
      }
    }

    return contribution;
  };
}

/** Starts the Feishu long connection when a bound connection exists, and retries while none does. */
function createFeishuReceiverWorker(options: Parameters<typeof createFeishuWsReceiver>[0] & { retryMs?: number }) {
  const receiver = createFeishuWsReceiver(options);
  const retryMs = options.retryMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running: Promise<void> | undefined;
  function attempt() {
    if (stopped) return;
    running = receiver.start().then((result) => {
      if (!result.started && !stopped) {
        timer = setTimeout(attempt, retryMs);
        timer.unref();
      }
    }, (error: unknown) => {
      options.onError?.(error);
      if (!stopped) {
        timer = setTimeout(attempt, retryMs);
        timer.unref();
      }
    });
  }
  return {
    start() { attempt(); },
    stop() { stopped = true; clearTimeout(timer); receiver.stop(); },
    async join() { await running; await receiver.join(); },
    get errors() { return receiver.errors; },
    get active() { return receiver.active; },
  };
}
