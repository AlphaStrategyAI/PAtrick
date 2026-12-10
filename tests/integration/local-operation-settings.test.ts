import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Json } from '@patrick/contracts';
import {
  settingsControlSchema, settingsDashboardSchema, settingsInspectionSchema, settingsReceiptSchema, settingsValidationSchema,
} from '@patrick/contracts/resources';
import { createCredentialStore } from '@patrick/host';
import { openDatabase } from '@patrick/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { issueCallerSession } from '../../apps/service/src/auth.js';
import { startLocalServer, type LocalServerHandle, type LocalServerOptions } from '../../apps/service/src/server.js';
import { readActiveDeliveryTarget } from '../../apps/service/src/settings/delivery.js';
import { ApiClient } from '../../apps/web/src/api/client.js';
import { closeGitHubMocks, startLoopbackGitHubMock } from '../support/github-loopback-mock.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    await closeGitHubMocks();
  }
});

function tempData() {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-operation-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const backend of ['codex', 'grok', 'dsh']) {
    writeFileSync(join(dir, backend), '#!/bin/sh\nexit 127\n', { mode: 0o700 });
  }
  return dir;
}

async function listen(server: Server): Promise<string> {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind a loopback port');
  return `http://127.0.0.1:${address.port}`;
}

async function startDesk(dataDir: string, options: Partial<LocalServerOptions> = {}) {
  const server = await startLocalServer({
    host: '127.0.0.1', port: 0, dataDir, webDistDir: null, feishu: false, env: { PATH: dataDir },
    ...options,
  });
  cleanups.push(() => server.close());
  const api = deskApi(server);
  await api.enterLocalSession();
  api.authorize((await api.read('getSession')).scope);
  return { server, api };
}

function deskApi(server: LocalServerHandle, authorization?: string) {
  let cookie = '';
  return new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    const target = new URL(String(input), server.url);
    expect(target.origin).toBe(server.url);
    headers.set('origin', server.origin);
    if (authorization) headers.set('authorization', authorization);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(target, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return response;
  });
}

function intent(payload: Json, expectedRevision: number | null = null) {
  return { payload, expected_revision: expectedRevision, client_request_id: crypto.randomUUID() };
}

async function inspect(api: ApiClient) {
  const result = await api.submit('inspectSettings', {}, intent({})) as { data: unknown };
  return settingsInspectionSchema.parse(result.data).records;
}

async function prepareChange(api: ApiClient, draft: Json, revision: number) {
  const validated = await api.submit('validateSettings', {}, intent(draft, revision)) as { data: unknown };
  const proof = settingsValidationSchema.parse(validated.data);
  expect(proof.valid).toBe(true);
  const { challenge_id } = await api.write('createAuthChallenge', {}, { rp_id: '127.0.0.1' }) as { challenge_id: string };
  await api.confirmLocalSession();
  const prepared = await api.submit('prepareSettingsControl', {}, intent({
    draft, validation_id: proof.validation_id, challenge_id,
  }, proof.base_revision)) as { data: unknown };
  const proposal = settingsControlSchema.parse(prepared.data);
  const confirmed = await api.command('confirmControlProposal', { id: proposal.proposal_id }, intent({
    proposal_hash: proposal.proposal_hash, challenge_id,
  }, proposal.base_revision));
  const control = await api.read('getCommand', { id: confirmed.command_id });
  const { control_receipt_id } = control.data as { control_receipt_id: string };
  return async () => {
    const change = await api.command('applySettingsChanges', {}, intent({
      draft, validation_id: proof.validation_id, control_receipt_id,
    }, proposal.object_revision));
    return settingsReceiptSchema.parse((await api.read('getSettingsChange', { id: change.command_id })).data);
  };
}

function activeDelivery(server: LocalServerHandle) {
  const db = openDatabase(server.databasePath);
  try { return readActiveDeliveryTarget(db, 'owner', 'personal'); }
  finally { db.close(); }
}

test('connectivity validation rejects an IPv4 alias and leaves the saved targets intact', async () => {
  const { api } = await startDesk(tempData());
  const draft = {
    operation: 'set_connectivity_targets', domain: 'personal', target: 'connectivity',
    input: { intranet_host: 'private-connectivity.example.test', public_host: 'public-connectivity.example.test' },
  };
  const apply = await prepareChange(api, draft, 0);
  expect(await apply()).toMatchObject({ verified: true, applied_revision: 1 });

  const rejected = await api.submit('validateSettings', {}, intent({ ...draft,
    input: { ...draft.input, intranet_host: '127.1' },
  }, 1)) as { data: unknown };
  expect(settingsValidationSchema.parse(rejected.data).valid).toBe(false);
  const dashboard = settingsDashboardSchema.parse((await api.read('getSettings')).data);
  expect(dashboard.groups.find(({ id }) => id === 'operation')?.operations).toContainEqual(expect.objectContaining({
    operation: draft.operation,
    targets: [expect.objectContaining({ revision: 1, status: 'verified', input: draft.input })],
  }));
});

test('explicit local inspections probe only the verified connectivity hosts, including after restart', async () => {
  const dataDir = tempData();
  const requests: Array<{ path: string | undefined; method: string | undefined }> = [];
  const probeUrl = await listen(createServer((request, response) => {
    requests.push({ path: request.url, method: request.method });
    if (request.url === '/public-after.example.test') {
      response.writeHead(302, { location: '/followed' });
    } else {
      response.writeHead(204);
    }
    response.end();
  }));
  const networkFetch = globalThis.fetch.bind(globalThis);
  const probeTargets: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return networkFetch(url, init);
    probeTargets.push(url.href);
    if (!url.hostname.endsWith('.example.test')) throw new Error('Unexpected outbound request from fixture desk');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    expect(init?.credentials).toBe('omit');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return networkFetch(new URL(`/${url.hostname}`, probeUrl), init);
  });

  const { server, api } = await startDesk(dataDir);
  await inspect(api);
  expect(probeTargets).toEqual([]);
  const change = (intranet: string, publicHost: string, revision: number) => prepareChange(api, {
    operation: 'set_connectivity_targets', domain: 'personal', target: 'connectivity',
    input: { intranet_host: intranet, public_host: publicHost },
  }, revision);
  const firstApply = await change('private-before.example.test', 'public-before.example.test', 0);
  expect(await firstApply()).toMatchObject({ verified: true });
  expect(probeTargets).toEqual([]);
  expect(await inspect(api)).toContainEqual({
    target: 'connectivity', observed: 'intranet private-before.example.test HTTP 204, public public-before.example.test HTTP 204',
  });
  expect(probeTargets).toEqual(['https://private-before.example.test/', 'https://public-before.example.test/']);

  const secondApply = await change('private-after.example.test', 'public-after.example.test', 1);
  expect(await secondApply()).toMatchObject({ verified: true, applied_revision: 2 });
  await server.close();
  probeTargets.length = 0;
  requests.length = 0;
  const restarted = await startDesk(dataDir);
  expect(probeTargets).toEqual([]);
  expect(await inspect(restarted.api)).toContainEqual({
    target: 'connectivity', observed: 'intranet private-after.example.test HTTP 204, public public-after.example.test unreachable',
  });
  expect(probeTargets).toEqual(['https://private-after.example.test/', 'https://public-after.example.test/']);
  expect(requests).toHaveLength(2);
  expect(requests).toEqual(expect.arrayContaining([
    { path: '/private-after.example.test', method: 'HEAD' },
    { path: '/public-after.example.test', method: 'HEAD' },
  ]));
});

test('the local backup CLI captures a verified connectivity setting from the running desk', async () => {
  const dataDir = tempData();
  const { api } = await startDesk(dataDir);
  const apply = await prepareChange(api, {
    operation: 'set_connectivity_targets', domain: 'personal', target: 'connectivity',
    input: { intranet_host: 'intranet-backup.example.test', public_host: 'public-backup.example.test' },
  }, 0);
  expect(await apply()).toMatchObject({ verified: true, applied_revision: 1 });

  const out = join(dataDir, 'backup-fixture');
  const cli = fileURLToPath(new URL('../../scripts/patrick-cli.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'backup', '--data-dir', dataDir, '--out', out, '--keep', '0'], {
    env: { PATRICK_DATA_DIR: dataDir }, encoding: 'utf8',
  });
  const files = readdirSync(out);
  const archive = files.find((name) => /^patrick-\d{8}T\d{6}Z\.db$/u.test(name));
  expect(archive).toBeDefined();
  expect(files.filter((name) => !/^(?:patrick-\d{8}T\d{6}Z\.db|answers-\d{8}T\d{6}Z\.sqlite)(?:-wal|-shm)?$/u.test(name))).toEqual([]);
  const path = join(out, archive!);
  expect(output).toContain(path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const snapshot = new DatabaseSync(path, { readOnly: true });
  try {
    expect(snapshot.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(snapshot.prepare(`SELECT verified_intranet, verified_public, verified_revision
      FROM connectivity_probe_targets WHERE account_id='owner' AND data_domain='personal'`).get()).toEqual({
      verified_intranet: 'intranet-backup.example.test', verified_public: 'public-backup.example.test', verified_revision: 1,
    });
  } finally { snapshot.close(); }
});

test('the hardened server requires separate authentication and registration for local and host capabilities', async () => {
  const dataDir = tempData();
  const local = await startDesk(dataDir);
  const save = await prepareChange(local.api, {
    operation: 'set_connectivity_targets', domain: 'personal', target: 'connectivity',
    input: { intranet_host: 'intranet-hardened.example.test', public_host: 'public-hardened.example.test' },
  }, 0);
  expect(await save()).toMatchObject({ verified: true });
  await local.server.close();
  const server = await startLocalServer({
    host: '127.0.0.1', port: 0, origin: 'https://desk.example.test', profile: 'hardened', bootstrap: true,
    dataDir, webDistDir: null, hub: 'disabled', feishu: false, env: { PATH: dataDir },
  });
  cleanups.push(() => server.close());
  const enter = await fetch(`${server.url}/api/v1/session/local`, {
    method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' }, body: '{}',
  });
  expect(enter.status).toBe(403);
  expect(await enter.json()).toMatchObject({ params: { reason: 'local_entry_unavailable' } });

  const db = openDatabase(server.databasePath);
  let authorization: string;
  try {
    ({ authorization } = issueCallerSession(db, {
      accountId: 'owner', callerId: 'hardened-fixture', domain: 'personal', permissions: ['owner'],
    }, () => new Date(), createCredentialStore(join(dataDir, 'credentials'))));
  } finally { db.close(); }
  const settings = await fetch(`${server.url}/api/v1/settings`, { headers: { authorization } });
  expect(settings.status).toBe(200);
  const { data } = await settings.json() as { data: unknown };
  const operation = settingsDashboardSchema.parse(data).groups.find(({ id }) => id === 'operation');
  for (const name of ['repair_network', 'start_backup', 'start_restore']) {
    expect(operation?.operations).toContainEqual(expect.objectContaining({ operation: name, registered: false, targets: [] }));
  }
  const setup = await fetch(`${server.url}/api/v1/setup/status`, { headers: { authorization } });
  expect(setup.status).toBe(404);

  const networkFetch = globalThis.fetch.bind(globalThis);
  const outbound: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.origin === server.url) return networkFetch(url, init);
    outbound.push(url.href);
    throw new Error('Unexpected outbound request from hardened fixture');
  });
  const api = deskApi(server, authorization);
  api.authorize((await api.read('getSession')).scope);
  expect(await inspect(api)).not.toContainEqual(expect.objectContaining({ target: 'connectivity' }));
  expect(outbound).toEqual([]);
});

test('a rejected PAT rotation leaves the previous GitHub credential usable after restart', async () => {
  const dataDir = tempData();
  const github = await startLoopbackGitHubMock({ owner: 'fixture-owner', repo: 'plans', repoId: 812345 });
  let clock = Date.now();
  const options = { githubFetch: github.fetch, now: () => new Date(clock) };
  const { server, api } = await startDesk(dataDir, options);
  const draft = async (client: ApiClient, token: string) => {
    const staged = await client.write('putSourceCredential', {}, { token }) as { credential_ref: string };
    return {
      operation: 'configure_github_delivery', domain: 'personal', target: 'github',
      input: { repo: 'fixture-owner/plans', repo_id: '812345', base_ref: 'main', write_policy: 'pat-single-branch',
        credential_ref: staged.credential_ref },
    };
  };
  const originalPat = 'fixture-original-pat';
  const firstApply = await prepareChange(api, await draft(api, originalPat), 0);
  expect(await firstApply()).toMatchObject({ phase: 'observed', verified: true, applied_revision: 1 });
  const original = activeDelivery(server);
  expect(original).toMatchObject({ credential_ref: expect.stringMatching(/^conn_/u), config_revision: 1 });
  expect(statSync(join(dataDir, 'credentials', 'sources', original!.credential_ref!)).mode & 0o777).toBe(0o600);

  const secondApply = await prepareChange(api, await draft(api, 'fixture-candidate-pat'), 1);
  github.setRepoId(812346);
  expect(await secondApply()).toMatchObject({ verified: false, issues: ['delivery_target_unavailable'] });
  expect(activeDelivery(server)).toEqual(original);
  expect(readdirSync(join(dataDir, 'credentials', 'sources')).filter((name) => name.startsWith('conn_'))).toEqual([original!.credential_ref]);
  await server.close();

  clock += 11 * 60_000;
  github.setRepoId(812345);
  const restarted = await startDesk(dataDir, options);
  github.calls.length = 0;
  expect(await inspect(restarted.api)).toContainEqual({
    target: 'delivery:github', observed: 'github:fixture-owner/plans reachable (repo 812345)',
  });
  expect(github.calls).toEqual([expect.objectContaining({
    method: 'GET', path: '/repos/fixture-owner/plans', auth: `Bearer ${originalPat}`,
  })]);

  const replacementPat = 'fixture-replacement-pat';
  const replace = await prepareChange(restarted.api, await draft(restarted.api, replacementPat), 1);
  expect(await replace()).toMatchObject({ verified: true, applied_revision: 2 });
  expect(activeDelivery(restarted.server)?.credential_ref).not.toBe(original?.credential_ref);
  github.calls.length = 0;
  await inspect(restarted.api);
  expect(github.calls).toEqual([expect.objectContaining({
    method: 'GET', path: '/repos/fixture-owner/plans', auth: `Bearer ${replacementPat}`,
  })]);
});

test.each(['http-llm', 'pi'] as const)('executor inspection probes the saved %s route without running inference', async (backend) => {
  const dataDir = tempData();
  const fixtureKey = ['fixture', 'ai', 'key'].join('-');
  const authorization = `Bearer ${fixtureKey}`;
  const requests: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined }> = [];
  const modelUrl = await listen(createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(req.method === 'GET' && req.url === '/v1/models' && req.headers.authorization === authorization
      ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
  }));
  const options = { setup: { cliProbes: () => [] } };
  const { server, api } = await startDesk(dataDir, options);
  expect(await inspect(api)).toContainEqual({ target: 'executor:http-llm', observed: 'blocked http-llm not configured' });
  expect(requests).toEqual([]);

  await api.saveSetupAi({ backend, provider: 'custom', model_id: 'fixture-model', protocol: 'openai-chat',
    api_key: fixtureKey, base_url: `${modelUrl}/v1` });
  const target = backend === 'pi' ? 'executor:pi-agent' : 'executor:http-llm';
  expect(await inspect(api)).toContainEqual(expect.objectContaining({
    target, observed: expect.stringContaining('ready openai-chat:fixture-model'),
  }));
  const expected = { method: 'GET', url: '/v1/models', authorization };
  expect(requests).toEqual([expected]);
  await server.close();

  const restarted = await startDesk(dataDir, options);
  expect(await inspect(restarted.api)).toContainEqual(expect.objectContaining({
    target, observed: expect.stringContaining('ready openai-chat:fixture-model'),
  }));
  expect(requests).toEqual([expected, expected]);
});

test('executor inspection honors the executable saved for a local CLI', async () => {
  const dataDir = tempData();
  const command = join(dataDir, 'configured-grok');
  writeFileSync(join(dataDir, 'grok'), '#!/bin/sh\nprintf "grok PATH version\\n"\n', { mode: 0o700 });
  writeFileSync(command, '#!/bin/sh\nprintf "grok %s\\n" "$PATRICK_INSPECTION_FIXTURE"\n', { mode: 0o700 });
  const { api } = await startDesk(dataDir, {
    env: { PATH: dataDir, PATRICK_INSPECTION_FIXTURE: 'saved version' }, setup: { cliProbes: () => [] },
  });
  expect(await inspect(api)).toContainEqual(expect.objectContaining({
    target: 'executor:grok', observed: expect.stringContaining('ready grok PATH version'),
  }));
  await api.saveSetupAi({ backend: 'grok', command });
  expect(await inspect(api)).toContainEqual(expect.objectContaining({
    target: 'executor:grok', observed: expect.stringContaining('ready grok saved version'),
  }));
});

test.each(['pi-rpc', 'acp'] as const)('executor inspection checks the saved %s executable without starting a session', async (backend) => {
  const dataDir = tempData();
  const command = join(dataDir, backend);
  writeFileSync(command, '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 2\nprintf "rpc fixture\\n"\n', { mode: 0o700 });
  const { api } = await startDesk(dataDir, { setup: { cliProbes: () => [] } });
  await api.saveSetupAi({ backend, command });
  expect(await inspect(api)).toContainEqual({ target: `executor:${backend}`, observed: 'ready rpc fixture' });
});

test('executor inspection blocks a model endpoint redirect before forwarding a provider credential', async () => {
  const received: string[] = [];
  const destination = await listen(createServer((request, response) => {
    received.push(request.url ?? '');
    response.writeHead(200).end();
  }));
  const contacted: string[] = [];
  const model = await listen(createServer((request, response) => {
    contacted.push(request.url ?? '');
    response.writeHead(307, { location: `${destination}/would-receive` }).end();
  }));
  const dataDir = tempData();
  const { api } = await startDesk(dataDir, { env: {
    PATH: dataDir, PATRICK_MODEL_BASE_URL: `${model}/v1`, PATRICK_MODEL_ID: 'fixture-model',
    PATRICK_MODEL_API: 'anthropic', PATRICK_MODEL_TOKEN: ['fixture', 'model', 'token'].join('-'), PATRICK_BACKEND: 'http-llm',
  } });
  expect(await inspect(api)).toContainEqual(expect.objectContaining({
    target: 'executor:http-llm', observed: expect.stringMatching(/^blocked /u),
  }));
  expect(contacted).toEqual(['/v1/models']);
  expect(received).toEqual([]);
});
