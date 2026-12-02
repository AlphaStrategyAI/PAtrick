import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { NATIVE_WORK_WORKER, SOURCE_CHANGE_RULE, hubRules, type HubJob } from '../../packages/integrations/autoloop/client.js';
import { createManualNativeWorkWorker, type NativeWorkClaimOptions } from '../../packages/integrations/autoloop/native-work-runtime.js';
import { createDelegationApi, type AdmissionPrincipal } from '../../packages/domain/src/delegation.js';
import { createStandardsApi } from '../../packages/domain/src/standards.js';
import { ledgerPath } from '../../packages/executor/src/ledger.js';
import { openDatabase, type SqliteDatabase } from '../../packages/storage/src/database.js';

const DOMAIN = 'product';
const NOW = '2026-11-16T12:00:00.000Z';
const principal: AdmissionPrincipal = {
  account_id: 'owner', caller_id: 'web', auth_epoch: 1, domains: [DOMAIN], operations: ['owner'],
};

test('native work rules keep the generic runner fail-closed', () => {
  expect(hubRules(['node', 'probe.mjs']).agents.probe).toMatchObject({ worker: 'w1', command: ['node', 'probe.mjs'] });
  expect(hubRules(['node', 'probe.mjs'], { nativeWork: true }).agents.probe).toEqual({
    name: 'Probe', worker: NATIVE_WORK_WORKER, use: 'command', access: 'read',
    command: ['node', '-e', 'process.exit(1)'],
  });
});

test('a current source claim starts once, while a queued generation or admission change does not', async () => {
  const fx = temporaryDatabase();
  const now = () => new Date(NOW);
  try {
    await admit(fx.db, now);
    insertSource(fx.db, 2);
    let starts = 0;
    const results: unknown[] = [];
    const worker = createManualNativeWorkWorker(fx.db, now, {
      hub: fakeHub(sourceJob(2), results),
      scope: { accountId: 'owner', domains: [DOMAIN] },
      async inspect() { return 'ready'; },
      async launch({ principal: caller }, target, grant) {
        starts += 1;
        expect(target).toMatchObject({ workId: 'work-1', generation: 2, dataDomain: DOMAIN });
        expect(grant.work_id).toBe('work-1');
        expect(caller.caller_id).toBe(NATIVE_WORK_WORKER);
        expect(caller.auth_epoch).toBe(1);
        expect(() => ledgerPath(tmpdir(), 'native_dispatch_claim', grant.attempt_id)).not.toThrow();
        return 'started';
      },
    });
    await worker.tick();
    expect(starts).toBe(1);
    expect(results).toEqual([{ outcome: 'done', summary: 'native work finished' }]);

    starts = 0;
    results.length = 0;
    const changedGeneration = createManualNativeWorkWorker(fx.db, now, {
      hub: fakeHub(sourceJob(9), results),
      scope: { accountId: 'owner', domains: [DOMAIN] },
      async inspect() { return 'ready'; },
      async launch() { starts += 1; return 'started'; },
    });
    await changedGeneration.tick();
    expect(starts).toBe(0);
    expect(results).toEqual([{ outcome: 'nothing', summary: 'native work admission changed' }]);

    results.length = 0;
    const changedAdmission = createManualNativeWorkWorker(fx.db, now, {
      hub: fakeHub(sourceJob(2), results),
      scope: { accountId: 'owner', domains: [DOMAIN] },
      async inspect() { return 'changed'; },
      async launch() { starts += 1; return 'started'; },
    });
    await changedAdmission.tick();
    expect(starts).toBe(0);
    expect(results).toEqual([{ outcome: 'nothing', summary: 'native work admission changed' }]);

    results.length = 0;
    const unavailable = createManualNativeWorkWorker(fx.db, now, {
      hub: fakeHub(sourceJob(2), results),
      scope: { accountId: 'owner', domains: [DOMAIN] },
      async inspect() { return 'unavailable'; },
      async launch() { starts += 1; return 'started'; },
    });
    await unavailable.tick();
    expect(starts).toBe(0);
    expect(results).toEqual([]);
  } finally {
    fx.close();
  }
});

test.each(['wrong wire cause', 'other caller grant', 'epoch changed at preflight', 'source paused at preflight'] as const)(
  '%s cannot authorize a first native attempt', async (scenario) => {
    const fx = temporaryDatabase();
    const now = () => new Date(NOW);
    try {
      const delegation = await admit(fx.db, now);
      insertSource(fx.db, 2);
      const job = sourceJob(2);
      if (scenario === 'wrong wire cause') {
        job.context.events[0]!.detail = job.context.events[0]!.detail!.replace('"cause":"evt-source"', '"cause":"other"');
      }
      if (scenario === 'other caller grant') {
        await delegation.authorizeAction({
          work_id: 'work-1', generation: 2, attempt_id: 'attempt-other-caller', phase: 'judgment', next_action: 'judge',
          allowed_effects: [], expires_at: '2026-11-17T00:00:00.000Z',
        });
      }
      const launched: string[] = [];
      const worker = createManualNativeWorkWorker(fx.db, now, {
        hub: fakeHub(job, []),
        scope: { accountId: 'owner', domains: [DOMAIN] },
        async inspect() {
          if (scenario === 'epoch changed at preflight') fx.db.exec("UPDATE accounts SET auth_epoch=2 WHERE account_id='owner'");
          if (scenario === 'source paused at preflight') fx.db.exec("UPDATE source_configs SET status='paused',enabled=0 WHERE source_id='src-1'");
          return 'ready';
        },
        async launch(_db, _target, grant) { launched.push(grant.attempt_id); return 'started'; },
      });
      await worker.tick();
      expect(launched).toEqual([]);
      expect(fx.db.prepare('SELECT COUNT(*) FROM execution_grants WHERE caller_id=?').pluck().get(NATIVE_WORK_WORKER)).toBe(0);
    } finally {
      fx.close();
    }
  },
);

test('settles a Hub cancellation discovered after preflight without starting the native runner', async () => {
  const fx = temporaryDatabase();
  const now = () => new Date(NOW);
  try {
    await admit(fx.db, now);
    insertSource(fx.db, 2);
    const job = sourceJob(2);
    const results: unknown[] = [];
    const worker = createManualNativeWorkWorker(fx.db, now, {
      hub: { ...fakeHub(job, results), async heartbeat() { return [job.run]; } },
      scope: { accountId: 'owner', domains: [DOMAIN] },
      async inspect() { return 'ready'; },
      async launch() { throw new Error('CANCELLED_JOB_LAUNCHED'); },
    });
    await worker.tick();
    expect(worker.errors).toEqual([]);
    expect(results).toEqual([{ outcome: 'cancelled', summary: 'native work cancelled' }]);
  } finally {
    fx.close();
  }
});

function sourceJob(generation: number): HubJob {
  return {
    run: 7, token: 'token', rule: { name: SOURCE_CHANGE_RULE },
    context: { answers: [], events: [{
      source: 'patrick', type: 'source.changed', subject: 'evt-source', id: 'evt-source', summary: 'work.requested',
      detail: JSON.stringify({
        root: 'evt-source', cause: 'evt-source', generation, hops: 0, kind: 'work.requested', stage_key: null, request_id: null,
      }),
    }] },
  };
}

function fakeHub(job: HubJob, results: unknown[]): NativeWorkClaimOptions['hub'] {
  return {
    async claim() { return job; },
    async heartbeat() { return []; },
    async result(_run, _token, body, _signal?) { results.push(body); return { rejected: [] }; },
  };
}

async function admit(db: SqliteDatabase, now: () => Date) {
  const delegation = createDelegationApi(db, principal, { now, domain: DOMAIN });
  await delegation.registerMandateType({
    type_id: 'type-judge', actions: ['judge'], resources: ['work'], effects: [], domains: [DOMAIN],
    risk: 'low', level: 'L1', budget_micros: 5000, config_version: 1,
  });
  const mandate = await delegation.openMandate({
    mandate_id: 'mandate-work-1', type_id: 'type-judge', actions: ['judge'], resources: ['work'], effects: [],
    domains: [DOMAIN], risk: 'low', level: 'L1', budget_micros: 5000, expires_at: '2027-01-01T00:00:00.000Z',
  });
  await delegation.setCapability({
    profile_id: 'cap-work-1', level: 'L2', actions: ['judge'], report_id: 'report-1', report_version: 1, config_version: 1,
  });
  await delegation.ensureJudgmentPolicy();
  await delegation.openWork({
    work_id: 'work-1', generation: 2, mandate_id: mandate.mandate_id, phase: 'judgment', next_action: 'judge', budget_micros: 5000,
  });
  await createStandardsApi(db, principal, { now, domain: DOMAIN }).freezeJudgmentBasis('work-1', 2);
  return delegation;
}

function insertSource(db: SqliteDatabase, generation: number) {
  db.prepare(`INSERT INTO source_configs (
    source_id, account_id, data_domain, connector_type, normalized_target, physical_root, scope_json, excludes_json,
    credential_ref, frequency, history, has_trigger_rule, enabled, status, config_revision, schema_version, created_at, updated_at
  ) VALUES ('src-1','owner',?,'directory','idea','/tmp/patrick-native-claim','[]','[]',NULL,'manual','none',1,1,'enabled',1,'1.0',?,?)`)
    .run(DOMAIN, NOW, NOW);
  db.prepare(`INSERT INTO work_refs (
    work_id, account_id, data_domain, source_id, object_id, root_event_id, cause_event_id, source_revision,
    hub_lane, completion_condition, delivery_ref, generation, revision, schema_version, created_at, updated_at
  ) VALUES ('work-1','owner',?,'src-1','object-1','evt-source','evt-source','rev-1','work','verified-pr',NULL,?,0,'1.0',?,?)`)
    .run(DOMAIN, generation, NOW, NOW);
  db.prepare(`INSERT INTO hub_events (event_id,root,cause,generation,hops,kind,hub_event,created_at)
    VALUES ('evt-source','evt-source','evt-source',?,0,'work.requested',1,?)`).run(generation, NOW);
}

function temporaryDatabase(): { db: SqliteDatabase; close(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-native-claim-'));
  const db = openDatabase(join(dir, 'patrick.sqlite'));
  db.prepare('INSERT INTO accounts VALUES (?,?,?,?)').run('owner', 1, 1, NOW);
  return { db, close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
