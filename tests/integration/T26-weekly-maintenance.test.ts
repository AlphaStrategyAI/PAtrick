import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '@patrick/storage';
import { PINNED_HUB_COMMIT, WEEKLY_MAINTENANCE_RULE, WEEKLY_MAINTENANCE_WORKER, type HubClient, type HubJob } from '@patrick/integrations/autoloop/client';
import { createWeeklyMaintenance } from '../../apps/service/src/weekly-maintenance.js';
import { createRuntimeProvisioning, type RuntimeProvisioningInput } from '../../deploy/runtime/composition.js';
import { createInstalledService } from '../../deploy/runtime/service.js';
import { startPinnedHub } from '../contract/pinned-hub.js';

const day = 86_400_000;
const digest = 'a'.repeat(64);

function recordSettingsAndDelegation(db: SqliteDatabase, at: string) {
  db.prepare("INSERT INTO accounts VALUES ('owner',1,1,?)").run(at);
  const command = db.prepare('INSERT INTO command_inbox VALUES (?, ?, ?, ?, ?)');
  const validation = db.prepare(`INSERT INTO settings_validations
    VALUES (?, 'owner', 'caller', 'work', ?, ?, ?, 1, 0, ?, 'scope', ?, 1, ?, ?)`);
  const change = db.prepare(`INSERT INTO settings_changes
    VALUES (?, ?, ?, 'owner', 'caller', 'work', ?, ?, ?, ?, ?, ?)`);
  for (const [id, operation, device, target, phase, verified, effects] of [
    ['repair', 'repair_network', 'registered-mac', 'registered-mac', 'observed', true, [{ item: 'network:repaired' }]],
    ['backup', 'start_backup', 'registered-mac', 'backup', 'observed', true, []],
    ['blocked', 'start_backup', 'registered-mac', 'backup', 'observed', false, []],
    ['pending', 'start_backup', 'registered-mac', 'backup', 'uncertain', false, []],
    ['foreign-device', 'start_backup', 'other-mac', 'backup', 'observed', true, []],
  ] as const) {
    command.run('owner', 'caller', id, id, digest);
    validation.run(`validation-${id}`, operation, target, digest, device, digest, at, at);
    change.run(id, `validation-${id}`, `proof-${id}`, operation, target, phase, JSON.stringify({ verified, effects }), at, at);
  }
  command.run('owner', 'caller', 'staged', 'staged', digest);
  command.run('owner', 'caller', 'applied', 'applied', digest);
  db.prepare(`INSERT INTO control_proposals VALUES
    ('proposal','owner',?,'mandate','delegation.pause','work',1,?,?,?,?)`).run(digest, digest, at, at, at);
  db.prepare(`INSERT INTO control_receipts VALUES
    ('receipt','proposal','owner','caller',1,?,?,?,1,'credential-ref','applied','confirmed',?)`).run(at, digest, digest, at);
  db.prepare(`INSERT INTO delegation_control_proposals VALUES
    ('proposal','staged','owner','caller',1,'work','mandate','{"action":"pause"}',0,1,?,'active',
      'applied','receipt','{"status":"paused","revision":1}',?)`).run(digest, at);
}

test('the pinned Hub delivers a scoped weekly report through registered Service provisioning', async () => {
  const clock = new Date();
  const midnight = Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate());
  const monday = midnight - (clock.getUTCDay() + 6) % 7 * day + 3_600_000;
  const slot = new Date(monday <= +clock ? monday : monday - 7 * day).toISOString();
  const inWeek = new Date(Date.parse(slot) - day).toISOString();
  const hub = await startPinnedHub(undefined, { weeklyMaintenanceAt: slot });
  const root = mkdtempSync(join(tmpdir(), 'patrick-weekly-maintenance-'));
  let service: ReturnType<typeof createInstalledService> | undefined;
  try {
    expect((await hub.client.state()).runs.find((run) => run.rule === WEEKLY_MAINTENANCE_RULE)?.state).toBe('queued');
    expect(await hub.client.claim('regular-worker')).toBeNull();
    const databasePath = join(root, 'service.sqlite');
    const db = openDatabase(databasePath);
    try {
      const standard = db.prepare(`INSERT INTO standards VALUES (?, ?, ?, 2, 2, '1.0', ?, ?)`);
      const adopt = db.prepare(`INSERT INTO adoption_facts VALUES (?, ?, ?, ?, ?, 2, 2, ?, ?, ?)`);
      for (const [key, account, domain, observedAt] of [
        ['verified', 'owner', 'work', inWeek], ['foreign', 'other', 'work', inWeek],
        ['private', 'owner', 'outside', inWeek], ['too-new', 'owner', 'work', slot],
        ['too-old', 'owner', 'work', new Date(Date.parse(slot) - 8 * day).toISOString()],
      ]) {
        standard.run(key, account, domain, observedAt, observedAt);
        adopt.run('fact_' + key, 'cand_' + key, 'rpt_' + key, key, domain, 'intent_' + key, 'event_' + key, observedAt);
      }
      const source = db.prepare(`INSERT INTO source_configs (
        source_id, account_id, data_domain, connector_type, normalized_target, physical_root, scope_json,
        excludes_json, frequency, history, has_trigger_rule, enabled, status, config_revision, schema_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'directory', ?, ?, '{}', '[]', 'manual', 'none', 0, 1, 'enabled', 1, '1.0', ?, ?)`);
      const collect = db.prepare(`INSERT INTO collection_receipts (
        event_id,source_id,config_revision,kind,object_count,observed_at,accepted,reason
      ) VALUES (?, ?, 1, ?, 0, ?, ?, ?)`);
      source.run('local', 'owner', 'work', '/private/owner', '/private/owner', inWeek, inWeek);
      source.run('foreign', 'other', 'work', '/private/other', '/private/other', inWeek, inWeek);
      collect.run('ok', 'local', 'success', inWeek, 1, null);
      collect.run('failed', 'local', 'failure', inWeek, 0, '/private/connection-detail');
      collect.run('foreign-failure', 'foreign', 'failure', inWeek, 0, '/private/other-detail');
      collect.run('too-new', 'local', 'failure', slot, 0, 'not-in-reporting-week');
      recordSettingsAndDelegation(db, inWeek);
    } finally { db.close(); }
    const origin = 'http://localhost';
    const authority = { keyId: 'fixture', sign: async () => '', verify: async () => false };
    const provisioning: RuntimeProvisioningInput = {
      registration: {
        identity: { accountId: 'owner', scopeId: 'scope', domains: ['work'], deviceId: 'registered-mac', configRevision: '1' },
        captureHost: hostname(), serviceUid: process.geteuid!(), profile: 'test', dataRoot: root, minimumFreeBytes: 0,
        origin, rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin },
        operationalHub: { origin: hub.baseUrl, commit: PINNED_HUB_COMMIT },
      },
      service: { databasePath, credentialDirectory: join(root, 'credentials'),
        bindRecoveryOperations: () => ({ root, authority, targets: {} }) },
      worker: { keys: hub.keys, weeklyMaintenanceKey: hub.weeklyMaintenanceKey },
    };
    expect(() => createRuntimeProvisioning({
      ...provisioning, worker: { keys: hub.keys, weeklyMaintenanceKey: hub.keys.worker },
    })).toThrow('OPERATIONAL_HUB_ROLE_KEYS_REQUIRED');
    service = createInstalledService(createRuntimeProvisioning(provisioning));
    const report = await vi.waitFor(async () => {
      const report = (await hub.client.state()).runs.find((run) => run.rule === WEEKLY_MAINTENANCE_RULE);
      expect(report?.state).toBe('done');
      return report!;
    }, { timeout: 6000, interval: 100 });
    expect(report.summary).toContain('升级候选：unknown');
    expect(report.summary).toContain('标准：采纳 1');
    expect(report.summary).toContain('委托：新增 0，暂停 1');
    expect(report.summary).toContain('来源：成功 1，异常 1');
    expect(report.summary).toContain('网络：已核验 0，已修复 1，复核未过 0，待核验 0');
    expect(report.summary).toContain('备份：已核验 1，复核未过 1，待核验 1');
    expect(report.summary).not.toContain('/private/');
    expect((await hub.client.state()).cards).toEqual([]);
  } finally {
    await service?.drain();
    await hub.stop();
    rmSync(hub.home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

function weeklyJob(): HubJob {
  return { run: 23, token: 'run-token', rule: { name: WEEKLY_MAINTENANCE_RULE },
    context: { answers: [], events: [{
      source: 'schedule', type: 'schedule.tick', id: `${WEEKLY_MAINTENANCE_RULE}@2026-11-30T01:00:00.000Z`,
      subject: '', summary: '',
    }] } };
}

function workerDatabase() {
  const root = mkdtempSync(join(tmpdir(), 'patrick-weekly-worker-'));
  const db = openDatabase(join(root, 'service.sqlite'));
  return { db, dispose() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('a lost Hub acknowledgement retries the identical bounded report and missing observations stay unknown', async () => {
  const { db, dispose } = workerDatabase();
  const claim = vi.fn<HubClient['claim']>().mockResolvedValueOnce(weeklyJob()).mockResolvedValue(null);
  const result = vi.fn<HubClient['result']>().mockRejectedValueOnce(new Error('acknowledgement lost')).mockResolvedValue({ rejected: [] });
  const preview = vi.fn(async (packageSha256: string) => ({
    packageSha256, currentSchema: 28, targetSchema: 29, activationAuthorized: false as const,
  }));
  const worker = createWeeklyMaintenance(db, () => new Date('2026-12-01T00:00:00.000Z'), {
    hub: { claim, result, heartbeat: async () => [] },
    scope: { accountId: 'owner', domains: ['work'], deviceId: 'registered-mac' },
    upgrades: { packageSha256s: [digest, digest, 'b'.repeat(64)], preview },
  });
  try {
    worker.start();
    await vi.waitFor(() => expect(result).toHaveBeenCalledTimes(2));
    expect(claim).toHaveBeenCalledWith(WEEKLY_MAINTENANCE_WORKER, expect.any(AbortSignal));
    expect(preview).toHaveBeenCalledTimes(2);
    expect(result.mock.calls[0].slice(0, 3)).toEqual(result.mock.calls[1].slice(0, 3));
    const body = result.mock.calls[1][2];
    expect(body.outcome).toBe('done');
    expect(body.summary).toContain('升级候选：已验签 2，待核验 0');
    expect(body.summary).toContain(`${digest}（schema 28 → 29）`);
    expect(body.summary).toContain('来源：unknown\n网络：unknown\n备份：unknown');
    expect(body.summary!.length).toBeLessThanOrEqual(500);
    expect(db.prepare('SELECT COUNT(*) AS count FROM domain_events').get()).toEqual({ count: 0 });
  } finally {
    worker.stop();
    await worker.join();
    dispose();
  }
});

test('a cancellation at the final Hub heartbeat suppresses the report', async () => {
  const { db, dispose } = workerDatabase();
  const job = weeklyJob();
  const heartbeat = vi.fn<HubClient['heartbeat']>().mockResolvedValueOnce([]).mockResolvedValue([job.run]);
  const result = vi.fn<HubClient['result']>().mockResolvedValue({ rejected: [] });
  const worker = createWeeklyMaintenance(db, () => new Date('2026-12-01T00:00:00.000Z'), {
    scope: { accountId: 'owner', domains: ['work'], deviceId: 'registered-mac' },
    hub: { claim: async () => job, heartbeat, result },
  });
  try {
    worker.start();
    await vi.waitFor(() => expect(result).toHaveBeenCalledOnce());
    expect(result).toHaveBeenCalledWith(job.run, job.token, { outcome: 'cancelled' }, expect.any(AbortSignal));
  } finally {
    worker.stop();
    await worker.join();
    dispose();
  }
});
