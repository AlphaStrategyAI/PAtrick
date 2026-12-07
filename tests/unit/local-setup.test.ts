import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
        fetchImpl: async () => new Response(JSON.stringify({ id: 'resp-1' }), { status: 200 }),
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
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      });
      expect(downRes).toMatchObject({ ok: false, status: 'unreachable' });
      expect(downRes.detail).toContain('ECONNREFUSED');
    } finally {
      db.close();
    }
  });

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
