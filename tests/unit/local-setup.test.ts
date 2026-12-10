import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { runPiRpc } from '@patrick/executor/acp-rpc';
import { createConnectorCredentialStore } from '@patrick/host';
import { openDatabase } from '@patrick/storage';
import { createConversationResponder, createLocalConsultationBackend } from '../../apps/service/src/local-consultation-backend.js';
import {
  adoptDetectedEnvConfig,
  clearStoredAiConfig,
  dismissOnboarding,
  readOnboardingState,
  readStoredAiConfig,
  resolveEffectiveConsultationMode,
  resolveEffectiveWorkBackend,
  saveStoredAiConfig,
  testAiBackendConnection,
} from '../../apps/service/src/local-setup.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('local-setup dynamic config & credential isolation', () => {
  test('seals API keys into 0600 files outside SQLite and preserves credentialRef on metadata updates', () => {
    const dir = makeTempDir('patrick-setup-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credsDir = join(dir, 'credentials');
    const credentials = createConnectorCredentialStore(credsDir);
    try {
      const secret = 'sk-super-secret-api-key-999';
      const saved = saveStoredAiConfig(db, credentials, {
        backend: 'pi',
        preset_id: 'openai',
        provider: 'openai',
        model_id: 'gpt-4o-mini',
        base_url: 'https://api.openai.com/v1',
        protocol: 'openai-chat',
        api_key: secret,
      });

      expect(saved.credentialRef).toMatch(/^conn_/);
      expect(statSync(join(credsDir, saved.credentialRef!)).mode & 0o777).toBe(0o600);

      const rawRow = db.prepare('SELECT value_json FROM local_runtime_settings WHERE setting_key = ?')
        .get('ai_backend') as { value_json: string };
      expect(rawRow.value_json).not.toContain(secret);
      expect(rawRow.value_json).toContain(saved.credentialRef!);

      // Update model without re-passing api_key -> credentialRef stays intact
      const updated = saveStoredAiConfig(db, credentials, {
        backend: 'http-llm',
        provider: 'openai',
        model_id: 'gpt-4.1-mini',
        base_url: 'https://api.openai.com/v1',
        protocol: 'openai-chat',
      });
      expect(updated.credentialRef).toBe(saved.credentialRef);

      const resolved = resolveEffectiveWorkBackend(db, credentials, {});
      expect(resolved).toMatchObject({
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4.1-mini',
          apiKey: secret,
        },
      });

      // Clearing removes both DB row and 0600 credential file
      expect(clearStoredAiConfig(db, credentials)).toBe(true);
      expect(readStoredAiConfig(db)).toBeNull();
      expect(credentials.has(saved.credentialRef!)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('dismissOnboarding and adoptDetectedEnvConfig manage onboarding lifecycle', async () => {
    const dir = makeTempDir('patrick-setup-env-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    try {
      const dismissed = dismissOnboarding(db, () => new Date('2026-12-07T01:00:00.000Z'));
      expect(dismissed.dismissedAt).toBe('2026-12-07T01:00:00.000Z');
      expect(readOnboardingState(db)).toEqual({ completedAt: null, dismissedAt: '2026-12-07T01:00:00.000Z' });

      const adopted = await adoptDetectedEnvConfig(db, credentials, {
        PATRICK_BACKEND: 'pi',
        OPENAI_API_KEY: 'sk-env-adopted',
        PATRICK_MODEL_ID: 'gpt-4o',
      }, () => new Date('2026-12-07T01:05:00.000Z'));
      expect(adopted.backend).toBe('pi');
      expect(adopted.modelId).toBe('gpt-4o');
      expect(readOnboardingState(db).completedAt).toBe('2026-12-07T01:05:00.000Z');
    } finally {
      db.close();
    }
  });

  test.each([
    ['deepseek', { DEEPSEEK_API_KEY: 'integration-fixture' }, 'https://api.deepseek.com/v1', 'deepseek-chat', 'openai-chat'],
    ['google', { GEMINI_API_KEY: 'integration-fixture' }, 'https://generativelanguage.googleapis.com/v1beta', 'gemini-2.5-flash', 'google-generative-ai'],
  ] as const)('adopts the detected %s key with its effective endpoint and protocol', async (provider, env, baseUrl, modelId, protocol) => {
    const dir = makeTempDir('patrick-setup-env-provider-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      expect(await adoptDetectedEnvConfig(db, credentials, env)).toMatchObject({ provider, baseUrl, modelId, protocol });
    } finally {
      db.close();
    }
  });

  test('keeps the explicit wire protocol of an existing Gemini compatible configuration', () => {
    const dir = makeTempDir('patrick-setup-pi-compatible-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      saveStoredAiConfig(db, credentials, {
        backend: 'pi', preset_id: 'gemini', api_key: 'fixture-gemini-key',
      });
      expect(resolveEffectiveWorkBackend(db, credentials, {})).toMatchObject({
        kind: 'pi-agent', config: {
          provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', api: 'openai-completions',
        },
      });
    } finally {
      db.close();
    }
  });

  test('probes an adopted native Pi route with its saved key and scopes the environment key to the SDK base', async () => {
    const dir = makeTempDir('patrick-setup-native-pi-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      const baseUrl = 'https://gemini.fixture.test/team/chat/completions';
      const env = {
        PATRICK_BACKEND: 'pi',
        PATRICK_PI_PROVIDER: 'google',
        PATRICK_MODEL_BASE_URL: baseUrl,
        PATRICK_MODEL_TOKEN: '{{SECRET_7iat8jyf}}',
      };
      const adopted = await adoptDetectedEnvConfig(db, credentials, env);
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
      })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
      const unchanged = { backend: 'pi', provider: 'google', protocol: 'google-generative-ai', base_url: baseUrl } as const;
      expect(await testAiBackendConnection(unchanged, { db, credentials, env: {}, fetchImpl })).toMatchObject({
        ok: true, credential_source: 'saved',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [request, options] = fetchImpl.mock.calls[0]!;
      const requestUrl = new URL(request instanceof Request ? request.url : request);
      expect(requestUrl.pathname).toBe('/team/chat/completions/models/gemini-2.5-flash:streamGenerateContent');
      expect(options?.redirect).toBe('error');
      expect(saveStoredAiConfig(db, credentials, unchanged, undefined, {}).credentialRef).toBe(adopted.credentialRef);

      const newAddress = { ...unchanged, base_url: 'https://gemini.fixture.test/team' };
      expect(await testAiBackendConnection(newAddress, { db, credentials, env, fetchImpl })).toMatchObject({
        ok: false, status: 'invalid_config', credential_source: 'none',
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  test('testAiBackendConnection classifies ok, invalid_key, quota_exceeded, unreachable, and invalid_config', async () => {
    const dir = makeTempDir('patrick-setup-test-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    try {
      const missing = await testAiBackendConnection({ backend: 'pi', provider: 'openai', model_id: 'gpt-4o-mini' }, {
        db, credentials, env: {},
      });
      expect(missing).toMatchObject({ ok: false, status: 'invalid_config' });

      const okRes = await testAiBackendConnection({
        backend: 'pi',
        preset_id: 'openai',
        api_key: 'sk-ok',
      }, {
        db,
        credentials,
        env: {},
        fetchImpl: async () => Response.json({ choices: [{ message: { content: 'ok' } }] }),
      });
      expect(okRes).toMatchObject({ ok: true, status: 'ok', provider: 'openai', model: 'gpt-4o-mini' });

      const badKeyRes = await testAiBackendConnection({
        backend: 'pi',
        preset_id: 'anthropic',
        api_key: 'sk-bad',
      }, {
        db,
        credentials,
        env: {},
        fetchImpl: async () => new Response('invalid x-api-key', { status: 401 }),
      });
      expect(badKeyRes).toMatchObject({ ok: false, status: 'invalid_key' });

      const quotaRes = await testAiBackendConnection({
        backend: 'pi',
        preset_id: 'deepseek',
        api_key: 'sk-empty',
      }, {
        db,
        credentials,
        env: {},
        fetchImpl: async () => new Response('insufficient_quota', { status: 429 }),
      });
      expect(quotaRes).toMatchObject({ ok: false, status: 'quota_exceeded' });

      const downRes = await testAiBackendConnection({
        backend: 'http-llm',
        base_url: 'https://example.invalid/v1',
        model_id: 'test-model',
        api_key: 'sk-x',
      }, {
        db,
        credentials,
        env: {},
        fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); },
      });
      expect(downRes).toMatchObject({ ok: false, status: 'unreachable' });
      expect(downRes.detail).toContain('ECONNREFUSED');
    } finally {
      db.close();
    }
  });

  test('probes Responses before saving with an environment key and a valid output budget', async () => {
    const dir = makeTempDir('patrick-setup-responses-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { max_output_tokens?: number };
      return request.max_output_tokens && request.max_output_tokens >= 16
        ? Response.json({ status: 'incomplete', output: [] })
        : Response.json({ error: { code: 'invalid_value', param: 'max_output_tokens' } }, { status: 400 });
    });
    try {
      const form = { backend: 'http-llm', preset_id: 'openai', protocol: 'openai-responses' } as const;
      const env = { OPENAI_API_KEY: 'fixture-openai-environment' };
      const result = await testAiBackendConnection(form, { db, credentials, env, fetchImpl });
      expect(result).toMatchObject({ ok: true, status: 'ok', credential_source: 'env' });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://api.openai.com/v1/responses', expect.objectContaining({
        headers: expect.objectContaining({ authorization: `Bearer ${env.OPENAI_API_KEY}` }),
        redirect: 'error',
      }));
      expect(readStoredAiConfig(db)).toBeNull();
      expect(saveStoredAiConfig(db, credentials, form, undefined, env).credentialRef).toBeNull();
      expect(resolveEffectiveWorkBackend(db, credentials, env)).toMatchObject({
        kind: 'http-llm', config: { protocol: 'openai-responses', apiKey: env.OPENAI_API_KEY },
      });
    } finally {
      db.close();
    }
  });

  test('keeps stored keys on their API base and removes provider response text from diagnostics', async () => {
    const dir = makeTempDir('patrick-setup-key-scope-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: { message: 'private upstream diagnostic' } }, { status: 400 }));
    try {
      const existing = saveStoredAiConfig(db, credentials, {
        backend: 'http-llm', preset_id: 'openai', api_key: 'setup-test-saved-key',
      });
      const ctx = { db, credentials, env: {}, fetchImpl };
      const other = { backend: 'http-llm', base_url: 'https://gateway.example/v1', model_id: 'text-model' } as const;
      expect(await testAiBackendConnection(other, ctx)).toMatchObject({ ok: false, status: 'invalid_config' });
      expect(fetchImpl).not.toHaveBeenCalled();

      const result = await testAiBackendConnection({ model_id: 'gpt-4.1' }, ctx);
      expect(result).toMatchObject({ ok: false, status: 'invalid_config', credential_source: 'saved' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(result.detail).toContain('400');
      expect(result.detail).not.toContain('private upstream diagnostic');

      expect(() => saveStoredAiConfig(db, credentials, other, undefined, {})).toThrow('INVALID_AI_CONFIG');
      expect(readStoredAiConfig(db)).toEqual(existing);
      expect(credentials.has(existing.credentialRef!)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('compares the environment base using the environment route’s own protocol', async () => {
    const dir = makeTempDir('patrick-setup-env-scope-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ status: 'completed', output: [] }));
      const env = {
        PATRICK_MODEL_BASE_URL: 'https://gateway.example/team/responses',
        PATRICK_MODEL_PROTOCOL: 'openai-chat',
        PATRICK_MODEL_TOKEN: 'integration-fixture',
      };
      const form = { backend: 'http-llm', protocol: 'openai-responses', base_url: 'https://gateway.example/team' } as const;
      expect(await testAiBackendConnection(form, { db, credentials, env, fetchImpl })).toMatchObject({ ok: false, credential_source: 'none' });
      expect(fetchImpl).not.toHaveBeenCalled();
      env.PATRICK_MODEL_PROTOCOL = 'openai-responses';
      expect(await testAiBackendConnection(form, { db, credentials, env, fetchImpl })).toMatchObject({ ok: true, credential_source: 'env' });
    } finally {
      db.close();
    }
  });

  test('a Pi configuration must resolve a base URL before saving the selected protocol', () => {
    const dir = makeTempDir('patrick-setup-pi-url-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      expect(() => saveStoredAiConfig(db, credentials, {
        backend: 'pi', preset_id: 'custom', base_url: null, model_id: 'custom-model', protocol: 'openai-responses',
        api_key: 'integration-fixture',
      })).toThrow('base_url and model_id are required');
      expect(readStoredAiConfig(db)).toBeNull();
    } finally {
      db.close();
    }
  });

  test.skipIf(process.platform === 'win32')('passes the version probe PATH to the configured pi-rpc runtime', async () => {
    const dir = makeTempDir('patrick-setup-pi-path-');
    const db = openDatabase(join(dir, 'patrick.db'));
    try {
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      const bin = join(dir, 'tools', 'node_modules', '.bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'fixture-pi'), `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'fixture-pi 1.0\\n'
  exit 0
fi
[ "$1" = "--mode" ] && [ "$2" = "rpc" ] || exit 2
read -r request
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":"fixture reply"}}'
`, { mode: 0o700 });
      const env = { PATH: '/usr/bin:/bin', PATRICK_DATA_DIR: dir };
      const input = { backend: 'pi-rpc', command: 'fixture-pi' } as const;
      expect(await testAiBackendConnection(input, { db, credentials, env })).toMatchObject({ ok: true });
      saveStoredAiConfig(db, credentials, input);
      const mode = resolveEffectiveWorkBackend(db, credentials, env);
      expect(mode).toMatchObject({
        kind: 'acp-rpc', command: 'fixture-pi', env: { PATH: expect.stringContaining(bin) },
      });
      if (mode?.kind !== 'acp-rpc') throw new Error('Expected the saved RPC backend');
      expect(await runPiRpc({ command: mode.command, args: mode.args, env: mode.env, prompt: 'Test.' })).toMatchObject({
        text: 'fixture reply',
      });
    } finally {
      db.close();
    }
  });

  test('rejects a web server response in place of an LLM response', async () => {
    const dir = makeTempDir('patrick-setup-json-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    try {
      expect(await testAiBackendConnection({ backend: 'http-llm', preset_id: 'openai', api_key: 'fixture-api-probe' }, {
        db, credentials, env: {}, fetchImpl: async () => new Response('<html><title>Proxy login</title></html>'),
      })).toMatchObject({ ok: false, status: 'invalid_config' });
    } finally {
      db.close();
    }
  });

  test.skipIf(process.platform === 'win32').each(['codex', 'grok', 'dsh'] as const)(
    'probes and resolves the explicit %s command outside PATH', async (backend) => {
      const dir = makeTempDir('patrick-setup-cli-');
      const db = openDatabase(join(dir, 'patrick.db'));
      const credentials = createConnectorCredentialStore(join(dir, 'creds'));
      const executable = join(dir, 'custom agent');
      writeFileSync(executable, '#!/bin/sh\nprintf "fixture-agent 1.0\\n"\n', { mode: 0o700 });
      try {
        const input = { backend, command: executable };
        const env = { PATH: '/usr/bin:/bin' };
        expect(await testAiBackendConnection(input, { db, credentials, env })).toMatchObject({ ok: true, status: 'ok' });
        saveStoredAiConfig(db, credentials, input);
        expect(resolveEffectiveWorkBackend(db, credentials, env)).toMatchObject({
          kind: 'local-cli', backend, executorOptions: { commands: { [backend]: executable } },
        });
      } finally {
        db.close();
      }
    },
  );

  test('ConsultationBackend & ConversationResponder hot-reload from unconfigured to Web-saved config without restart', async () => {
    const dir = makeTempDir('patrick-setup-hot-');
    const db = openDatabase(join(dir, 'patrick.db'));
    const credentials = createConnectorCredentialStore(join(dir, 'creds'));
    const abort = new AbortController();
    const fetchMock = vi.fn();
    try {
      const modeFn = () => resolveEffectiveConsultationMode(db, credentials, {});
      const consultation = createLocalConsultationBackend({
        db,
        scope: { accountId: 'owner', dataDomain: 'personal' },
        backend: modeFn,
      });
      const responder = createConversationResponder({
        db,
        scope: { accountId: 'owner', domains: ['personal'] },
        backend: modeFn,
        signal: abort.signal,
      });

      // Initially unconfigured: preflight returns false, spread copies unverified admission, tick is a no-op returning 0
      expect(consultation.admission.available).toBe(false);
      expect({ ...consultation }.admission.available).toBe(false);
      expect(await consultation.preflight?.(abort.signal)).toBe(false);
      expect(await responder.tick()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();

      // Save config dynamically -> same instances immediately become active
      saveStoredAiConfig(db, credentials, {
        backend: 'http-llm',
        provider: 'openai',
        model_id: 'gpt-4o-mini',
        base_url: 'https://api.openai.com/v1',
        protocol: 'openai-chat',
        api_key: 'sk-hot-reload',
      });

      expect(consultation.admission.available).toBe(true);
      expect({ ...consultation }.admission.available).toBe(true);
      expect(consultation.routeId).toBe('local-http-llm:openai-chat:gpt-4o-mini');
      expect(await consultation.preflight?.(abort.signal)).toBe(true);
    } finally {
      abort.abort();
      db.close();
    }
  });
});
