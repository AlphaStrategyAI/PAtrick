import type { Hono } from 'hono';
import type { ConnectorCredentialStore } from '@patrick/host';
import type { MarkdownWorkspaceStore, SqliteDatabase } from '@patrick/storage';
import { notifySessionEvent, requireSession } from '../auth.js';
import { ApiError } from '../errors.js';
import {
  adoptDetectedEnvConfig,
  buildSetupStatus,
  clearStoredAiConfig,
  saveStoredAiConfig,
  dismissOnboarding,
  testAiBackendConnection,
  type SetupDetectedCli,
  type SetupSaveAiInput,
} from '../local-setup.js';
import type { LocalWorkBackendConfig } from '../work-orchestrator.js';
import { assertWriteOrigin, handle, readJson } from './http.js';

export type SetupRouteContext = {
  db: SqliteDatabase;
  credentials: ConnectorCredentialStore;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  dataDir: string;
  workspaceDir?: string;
  workspace?: MarkdownWorkspaceStore;
  accountId: string;
  domain: string;
  explicitBackend?: LocalWorkBackendConfig;
  fetchImpl?: typeof fetch;
  cliProbes?: () => Promise<SetupDetectedCli[]> | SetupDetectedCli[];
};

const VALID_BACKENDS = new Set(['pi', 'http-llm', 'pi-rpc', 'acp', 'codex', 'grok', 'dsh']);

function parseSaveInput(body: unknown): SetupSaveAiInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'body' });
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.backend !== 'string' || !VALID_BACKENDS.has(obj.backend)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'backend' });
  }
  return {
    backend: obj.backend as SetupSaveAiInput['backend'],
    preset_id: typeof obj.preset_id === 'string' || obj.preset_id === null ? obj.preset_id : undefined,
    provider: typeof obj.provider === 'string' ? obj.provider : undefined,
    model_id: typeof obj.model_id === 'string' ? obj.model_id : undefined,
    base_url: typeof obj.base_url === 'string' || obj.base_url === null ? obj.base_url : undefined,
    protocol: typeof obj.protocol === 'string' || obj.protocol === null ? obj.protocol : undefined,
    command: typeof obj.command === 'string' || obj.command === null ? obj.command : undefined,
    args: Array.isArray(obj.args) ? obj.args.map(String) : undefined,
    api_key: typeof obj.api_key === 'string' || obj.api_key === null ? obj.api_key : undefined,
    clear_api_key: obj.clear_api_key === true,
  };
}

function parseTestInput(body: unknown): Partial<SetupSaveAiInput> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'body' });
  }
  const obj = body as Record<string, unknown>;
  if (obj.backend !== undefined && (typeof obj.backend !== 'string' || !VALID_BACKENDS.has(obj.backend))) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'backend' });
  }
  return {
    backend: typeof obj.backend === 'string' ? (obj.backend as SetupSaveAiInput['backend']) : undefined,
    preset_id: typeof obj.preset_id === 'string' || obj.preset_id === null ? obj.preset_id : undefined,
    provider: typeof obj.provider === 'string' ? obj.provider : undefined,
    model_id: typeof obj.model_id === 'string' ? obj.model_id : undefined,
    base_url: typeof obj.base_url === 'string' || obj.base_url === null ? obj.base_url : undefined,
    protocol: typeof obj.protocol === 'string' || obj.protocol === null ? obj.protocol : undefined,
    command: typeof obj.command === 'string' || obj.command === null ? obj.command : undefined,
    args: Array.isArray(obj.args) ? obj.args.map(String) : undefined,
    api_key: typeof obj.api_key === 'string' || obj.api_key === null ? obj.api_key : undefined,
    clear_api_key: obj.clear_api_key === true,
  };
}

export function mountSetupRoutes(app: Hono, getContext: () => SetupRouteContext): void {
  app.get('/api/v1/setup/status', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    const ctx = getContext();
    const status = await buildSetupStatus({
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      workspaceDir: ctx.workspaceDir,
      workspace: ctx.workspace,
      accountId: ctx.accountId,
      domain: ctx.domain,
      explicitBackend: ctx.explicitBackend,
      cliProbes: ctx.cliProbes,
    });
    return c.json(status);
  }));

  app.post('/api/v1/setup/test-ai', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    assertWriteOrigin(c.req.raw);
    const ctx = getContext();
    const rawBody = await readJson(c.req.raw);
    const input = parseTestInput(rawBody);
    const result = await testAiBackendConnection(input, {
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      fetchImpl: ctx.fetchImpl,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  }));

  app.put('/api/v1/setup/ai', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    assertWriteOrigin(c.req.raw);
    const ctx = getContext();
    const input = parseSaveInput(await readJson(c.req.raw));
    try {
      saveStoredAiConfig(ctx.db, ctx.credentials, input, ctx.now, ctx.env);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('INVALID_AI_CONFIG')) {
        const reason = error.message.includes('an API key is required') ? 'ai_key_required' : 'ai_config';
        throw new ApiError(422, 'UNPROCESSABLE', { reason, detail: error.message });
      }
      throw error;
    }
    notifySessionEvent({ type: 'projection.updated', account_id: ctx.accountId, domain: ctx.domain });
    const status = await buildSetupStatus({
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      workspaceDir: ctx.workspaceDir,
      workspace: ctx.workspace,
      accountId: ctx.accountId,
      domain: ctx.domain,
      explicitBackend: ctx.explicitBackend,
      cliProbes: ctx.cliProbes,
    });
    return c.json(status);
  }));

  app.delete('/api/v1/setup/ai', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    assertWriteOrigin(c.req.raw);
    const ctx = getContext();
    clearStoredAiConfig(ctx.db, ctx.credentials);
    notifySessionEvent({ type: 'projection.updated', account_id: ctx.accountId, domain: ctx.domain });
    const status = await buildSetupStatus({
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      workspaceDir: ctx.workspaceDir,
      workspace: ctx.workspace,
      accountId: ctx.accountId,
      domain: ctx.domain,
      explicitBackend: ctx.explicitBackend,
      cliProbes: ctx.cliProbes,
    });
    return c.json(status);
  }));

  app.post('/api/v1/setup/dismiss', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    assertWriteOrigin(c.req.raw);
    const ctx = getContext();
    dismissOnboarding(ctx.db, ctx.now);
    const status = await buildSetupStatus({
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      workspaceDir: ctx.workspaceDir,
      workspace: ctx.workspace,
      accountId: ctx.accountId,
      domain: ctx.domain,
      explicitBackend: ctx.explicitBackend,
      cliProbes: ctx.cliProbes,
    });
    return c.json(status);
  }));

  app.post('/api/v1/setup/adopt-env', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    assertWriteOrigin(c.req.raw);
    const ctx = getContext();
    try {
      await adoptDetectedEnvConfig(ctx.db, ctx.credentials, ctx.env, ctx.now);
    } catch (error) {
      if (error instanceof Error && error.message === 'NO_ENV_AI_DETECTED') {
        throw new ApiError(422, 'UNPROCESSABLE', { reason: 'no_env_ai' });
      }
      throw error;
    }
    notifySessionEvent({ type: 'projection.updated', account_id: ctx.accountId, domain: ctx.domain });
    const status = await buildSetupStatus({
      db: ctx.db,
      credentials: ctx.credentials,
      env: ctx.env,
      dataDir: ctx.dataDir,
      workspaceDir: ctx.workspaceDir,
      workspace: ctx.workspace,
      accountId: ctx.accountId,
      domain: ctx.domain,
      explicitBackend: ctx.explicitBackend,
      cliProbes: ctx.cliProbes,
    });
    return c.json(status);
  }));
}
