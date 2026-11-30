import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { openDatabase, recoveryWriteAllowed } from '@patrick/storage';
import {
  createRecoveryBackup,
  createRecoveryOperations,
  createRecoveryRestorer,
  createRecoveryWithdrawalJournal,
  readLocalWithdrawalJournal,
  readRecoveryDatabase,
  verifyRecoverySet,
} from '../../packages/host/src/recovery/index.js';
import type { RecoveryOperationOutcome, RecoveryOperationStatus } from '../../packages/host/src/recovery/index.js';
import {
  createLocalRecoveryRuntime,
  createRuntimeCli,
  createRuntimeProvisioning,
} from '../../deploy/runtime/composition.js';
import { createInstalledService } from '../../deploy/runtime/service.js';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const emptyHash = sha256('');
const versionLocks = { application: 'patrick-single-host-v1', executor: 'executor-v1' };

function completedOutcome(status: RecoveryOperationStatus): RecoveryOperationOutcome {
  if (status.status !== 'completed') throw new Error(`RECOVERY_OPERATION_NOT_COMPLETED:${status.status}`);
  return status.outcome;
}

function gitHead(): string {
  return execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function macOsVersion(): string {
  if (process.platform !== 'darwin') return `${process.platform}-${process.arch}`;
  try {
    const product = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
    const build = execFileSync('/usr/bin/sw_vers', ['-buildVersion'], { encoding: 'utf8' }).trim();
    return `macOS ${product} (${build})`;
  } catch {
    return `darwin-${process.arch}`;
  }
}

test('single-machine real-host recovery set backup, isolated drill, blocked gates, and verified activation', async () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'patrick-t22-host-'));
  const startedAt = new Date().toISOString();
  const hostName = hostname();
  const uid = process.geteuid?.() ?? 0;
  const writerId = `single-host-${process.arch}`;
  const keys = generateKeyPairSync('ed25519');
  const keyId = 't22-single-host-key';
  const authority = {
    keyId,
    sign: async (bytes: Uint8Array) => sign(null, bytes, keys.privateKey).toString('base64'),
    verify: async (bytes: Uint8Array, signature: string, id: string) =>
      id === keyId && verify(null, bytes, keys.publicKey, Buffer.from(signature, 'base64')),
  };

  const servicePath = join(root, 'live/service.sqlite');
  const hubPath = join(root, 'live/hub.sqlite');
  const credentialsDir = join(root, 'live/credentials');
  const vaultDir = join(root, 'live/vault');
  const recoveryRoot = join(root, 'recovery-sets');
  const operationsRoot = join(root, 'recovery-operations');
  const drillIsolationRoot = join(root, 'drills');
  const activateIsolationRoot = join(root, 'activations');
  mkdirSync(join(root, 'live'), { recursive: true });
  mkdirSync(credentialsDir, { recursive: true });
  mkdirSync(join(vaultDir, '标准修订'), { recursive: true });
  mkdirSync(join(vaultDir, '知识笔记'), { recursive: true });
  for (const dir of [recoveryRoot, operationsRoot, drillIsolationRoot, activateIsolationRoot]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const service = openDatabase(servicePath);
  const hub = openDatabase(hubPath);
  const sqliteVersion = (service.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version;

  try {
    // 1. Open local domain through the single-machine recovery runtime adapter.
    const liveAdmission = createLocalRecoveryRuntime([{ domain: 'personal', writerId }]);
    const liveProvisioning = createRuntimeProvisioning({
      registration: {
        identity: { accountId: 'owner', scopeId: 'single-host-scope', domains: ['personal'], deviceId: writerId, configRevision: '1' },
        captureHost: hostName, serviceUid: uid, profile: 'test', dataRoot: join(root, 'live'), minimumFreeBytes: 0,
        origin: 'http://localhost', rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin: 'http://localhost' },
      },
      service: {
        databasePath: servicePath, credentialDirectory: credentialsDir, recoveryRuntime: liveAdmission,
        bindRecoveryOperations: () => ({ root: operationsRoot, targets: {}, authority }),
      },
    });
    const liveService = createInstalledService(liveProvisioning);
    expect(liveAdmission.outcomes()).toEqual({ personal: 'admitted' });
    await liveService.drain();
    liveAdmission.stop();

    const initialGate = service.prepare(
      'SELECT writer_epoch, status, activation_id, witness_revision FROM recovery_domain_gates WHERE data_domain=?',
    ).get('personal') as { writer_epoch: string; status: string; activation_id: string; witness_revision: string };
    expect(initialGate.status).toBe('open');
    expect(initialGate.witness_revision).toBe(`local:${writerId}`);

    // 2. Seed authentic single-machine domain facts, active web session, Feishu binding, uncertain effect, and withdrawal.
    const stamp = '2026-11-30T08:00:00.000Z';
    for (const db of [service, hub]) {
      db.prepare("INSERT INTO hub_snapshots VALUES ('hub', 12, '{}', ?)").run(stamp);
    }
    service.prepare("INSERT INTO accounts VALUES ('owner', 1, 1, ?)").run(stamp);
    service.prepare(`INSERT INTO sessions VALUES (?, 'owner', 'web', 1, '2027-01-01', ?, 'old-web-cred')`)
      .run(sha256('old-session-token'), stamp);
    service.prepare(`INSERT INTO knowledge_records VALUES
      ('k-keep', 'k-keep', 'owner', 'personal', 1, 'available', '核心标准事实', '保留的原始业务事实', '1.0', ?, ?)`)
      .run(stamp, stamp);
    service.prepare(`INSERT INTO knowledge_records VALUES
      ('k-withdrawn', 'k-withdrawn', 'owner', 'personal', 1, 'withdrawn', '已撤回材料', '受控撤回内容', '1.0', ?, ?)`)
      .run(stamp, stamp);
    service.prepare(`INSERT INTO consultations (request_id, account_id, caller_id, data_domain, parent_work_id,
      result_version, status, domains_json, tools_json, deadline_at, budget_micros, permission_revision,
      cancelled_at, schema_version, created_at, updated_at) VALUES (
      'consult-pending', 'owner', 'web', 'personal', NULL, 0, 'pending', '["personal"]', '[]',
      '2026-12-01', 1000, 1, NULL, '1.0', ?, ?)`).run(stamp, stamp);
    service.prepare(`INSERT INTO notification_intents (
      intent_id, account_id, data_domain, object_id, event_version, kind, channel, auth_epoch, binding_hash, expires_at,
      status, attempts, next_at, lease_until, evidence_hash, updated_at
    ) VALUES ('notif-uncertain', 'owner', 'personal', 'work-1', 1, 'progress', 'feishu', 1, ?, '2027-01-01', 'uncertain', 1, NULL, NULL, NULL, ?)`)
      .run(sha256('feishu-binding'), stamp);
    service.prepare(`INSERT INTO channel_connections VALUES (
      'feishu', 'owner', 'personal', 'app-id', 'tenant-id', 'cred-ref', 1, 1, 4, 2, 3,
      'pairing-old', 'test-old', 'open-owner', 'chat-old', 'ready', 'active', NULL, NULL, '1.0', ?, ?)`).run(stamp, stamp);
    service.prepare(`INSERT INTO channel_pairings VALUES (
      'pairing-old', 'feishu', 'owner', 'personal', ?, '2027-01-01', NULL, 'open-owner', 'chat-old',
      'app-id', 'tenant-id', 1, 1, 3, 4, 2, 'candidate', '1.0', ?)`).run(sha256('pairing-old'), stamp);
    service.prepare(`INSERT INTO channel_tests VALUES (
      'test-old', 'feishu', 'owner', 'personal', ?, 'chat-old', 'verified', 'msg-old', 'ev-old',
      'app-id', 'tenant-id', 1, 1, 'binding-old', 4, 2, NULL, '1.0', ?, ?)`).run(sha256('test-old'), stamp, stamp);

    writeFileSync(join(vaultDir, '标准修订/较新稿.md'), '# 备份时的旧稿');
    writeFileSync(join(vaultDir, '知识笔记/保留事实.md'), '# 原事实笔记');
    service.prepare(`INSERT INTO source_configs VALUES (
      'vault-source', 'owner', 'personal', 'directory', ?, ?, '{}', '[]', NULL, 'daily', 'none', 0, 1, 'enabled', 1, '1.0', ?, ?)`)
      .run(vaultDir, vaultDir, stamp, stamp);
    service.prepare(`INSERT INTO vaults VALUES (
      'vault-primary', 'vault-source', 'owner', 'personal', ?, ?, ?, ?, ?, ?, 1, 1, 'connected', '1.0', ?, ?)`)
      .run(hostName, vaultDir, join(root, 'live'), `${statSync(vaultDir).dev}:${statSync(vaultDir).ino}`, vaultDir, sha256(vaultDir), stamp, stamp);

    // Record a real withdrawal and protect it in the local hash-chained journal.
    service.prepare(`INSERT INTO withdrawal_events VALUES (
      'withdraw-1', 'personal', 'knowledge', 'k-withdrawn', 1, 4, 'owner withdrew sensitive note', ?)`)
      .run(stamp);
    const journal = createRecoveryWithdrawalJournal({ database: service });
    expect(await journal.protectPending('personal', initialGate.writer_epoch)).toBe('protected');
    const withdrawalHead = service.prepare(
      'SELECT sequence AS seq, entry_hash AS hash FROM recovery_withdrawal_log WHERE data_domain=? ORDER BY sequence DESC LIMIT 1',
    ).get('personal') as { seq: number; hash: string };
    expect(withdrawalHead.seq).toBe(1);

    const freeze = {
      async acquire() {
        return {
          cutId: 'single-host-cut-1', ingressFrozen: true, claimsFrozen: true, receiptsFrozen: true,
          effectsFrozen: true, executionTreesStopped: true, uncertainCallsJournaled: true,
          durableHandoff: true, async release() {},
        };
      },
    };
    const scope = {
      setId: 'set-single-host-1',
      domains: [{ domain: 'personal', writerEpoch: initialGate.writer_epoch, withdrawal: withdrawalHead }],
      resources: [{ kind: 'vault' as const, root: vaultDir, domain: 'personal' }],
      versionLocks,
    };
    const identity = { accountId: 'owner', scopeId: 'single-host-scope', domains: ['personal'], deviceId: writerId, configRevision: '1' };

    // 3. Capture verified local RecoverySet through signed operations + verify + doctor readback.
    const operations = createRecoveryOperations({
      root: operationsRoot,
      authority,
      targets: {
        local: {
          identity,
          backup: { options: { root: recoveryRoot, databases: { service, hub }, freeze, authority }, scope },
          drill: {
            recoveryRoot, isolationRoot: drillIsolationRoot, authority, versionLocks,
            survivors: [{ domain: 'personal', root: vaultDir }],
          },
        },
      },
    });

    const backupStarted = performance.now();
    await operations.reserve({ operationId: 'op-backup-1', targetId: 'local', mode: 'backup' });
    const backupOp = await operations.run({ operationId: 'op-backup-1', targetId: 'local', mode: 'backup' });
    const backupElapsedMs = Math.round(performance.now() - backupStarted);
    expect(backupOp.status).toBe('completed');
    const manifestHash = completedOutcome(backupOp).manifestHash;
    const verifiedSet = await verifyRecoverySet(join(recoveryRoot, scope.setId), authority, versionLocks);
    expect(verifiedSet.manifest.protection).toEqual({ status: 'local_only' });
    expect(verifiedSet.manifest.completeness).toEqual({ recoverable: true, gaps: [] });
    expect(verifiedSet.manifestHash).toBe(manifestHash);

    // 4. Modify the Vault after backup to verify newer-draft preservation.
    const newerExistingContent = '# 备份后的较新原稿（必须保留）';
    const newerAddedContent = '# 备份后新增的本地草稿';
    writeFileSync(join(vaultDir, '标准修订/较新稿.md'), newerExistingContent);
    writeFileSync(join(vaultDir, '标准修订/新增草稿.md'), newerAddedContent);

    // 5. Run isolated drill restore via signed operations and verify zero external writes + facts + Feishu reauth + doctor.
    await operations.reserve({ operationId: 'op-drill-1', targetId: 'local', mode: 'drill', manifestHash });
    const drillOp = await operations.run({ operationId: 'op-drill-1', targetId: 'local', mode: 'drill', manifestHash });
    expect(drillOp.status).toBe('completed');
    const drillReceipt = completedOutcome(drillOp).receipt!;
    expect(drillReceipt.mode).toBe('drill');
    expect(drillReceipt.external_writes).toBe(0);
    expect(drillReceipt.channels.feishu).toBe('requires_reauthorization');
    expect(drillReceipt.data_domains.personal.status).toBe('blocked');
    expect(drillReceipt.data_domains.personal.reasons).toContain('drill_mode');
    expect(drillReceipt.conflicts.length).toBeGreaterThanOrEqual(1);

    const vaultHash = sha256('vault-primary');
    expect(readFileSync(join(vaultDir, '标准修订/较新稿.md'), 'utf8')).toBe(newerExistingContent);
    expect(readFileSync(join(vaultDir, '标准修订/新增草稿.md'), 'utf8')).toBe(newerAddedContent);
    expect(readFileSync(join(drillReceipt.directory, `vault/personal/${vaultHash}/标准修订/较新稿.md`), 'utf8')).toBe(newerExistingContent);
    expect(readFileSync(join(drillReceipt.directory, `vault/personal/${vaultHash}/标准修订/新增草稿.md`), 'utf8')).toBe(newerAddedContent);

    const drillDb = new Database(join(drillReceipt.directory, 'databases/service.sqlite'), { readonly: true });
    let drillFactCheck: Record<string, unknown>;
    try {
      const sessions = (drillDb.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
      const channel = drillDb.prepare('SELECT status, transport_mode, channel_incarnation FROM channel_connections').get() as {
        status: string; transport_mode: string; channel_incarnation: number;
      };
      const pairing = drillDb.prepare('SELECT status FROM channel_pairings').get() as { status: string };
      const channelTest = drillDb.prepare('SELECT status FROM channel_tests').get() as { status: string };
      const source = drillDb.prepare('SELECT enabled, status FROM source_configs').get() as { enabled: number; status: string };
      const keptFact = drillDb.prepare("SELECT status, title FROM knowledge_records WHERE knowledge_id='k-keep'").get() as {
        status: string; title: string;
      };
      const withdrawnFact = drillDb.prepare("SELECT status FROM knowledge_records WHERE knowledge_id='k-withdrawn'").get() as {
        status: string;
      };
      const uncertainNotif = drillDb.prepare("SELECT status FROM notification_intents WHERE intent_id='notif-uncertain'").get() as {
        status: string;
      };
      const quarantinedNotif = drillDb.prepare(
        "SELECT row_json FROM recovery_quarantined_records WHERE table_name='notification_intents' AND record_id='notif-uncertain'",
      ).get() as { row_json: string } | undefined;
      const pendingConsult = drillDb.prepare("SELECT status FROM consultations WHERE request_id='consult-pending'").get() as {
        status: string;
      };
      expect(sessions).toBe(0);
      expect(channel.status).toBe('requires_reauthorization');
      expect(channel.transport_mode).toBe('disabled');
      expect(channel.channel_incarnation).not.toBe(4);
      expect(channel.channel_incarnation).not.toBe(5);
      expect(pairing.status).toBe('expired');
      expect(channelTest.status).toBe('expired');
      expect(source).toEqual({ enabled: 0, status: 'paused' });
      expect(keptFact).toEqual({ status: 'available', title: '核心标准事实' });
      expect(withdrawnFact).toEqual({ status: 'withdrawn' });
      expect(uncertainNotif).toEqual({ status: 'blocked' });
      expect(JSON.parse(quarantinedNotif?.row_json ?? '{}')).toMatchObject({ intent_id: 'notif-uncertain', status: 'uncertain' });
      expect(pendingConsult).toEqual({ status: 'pending' });
      drillFactCheck = {
        sessionsRevoked: sessions === 0,
        liveSessionsUntouched: (service.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n === 1,
        feishuStatus: channel.status,
        feishuIncarnationRotated: channel.channel_incarnation !== 4 && channel.channel_incarnation !== 5,
        sourcesPaused: source.enabled === 0 && source.status === 'paused',
        keptFactAvailable: keptFact.status === 'available',
        withdrawnFactExcluded: withdrawnFact.status === 'withdrawn',
        uncertainNotificationQuarantined: uncertainNotif.status === 'blocked' && Boolean(quarantinedNotif),
        pendingConsultationPreserved: pendingConsult.status === 'pending',
      };
    } finally {
      drillDb.close();
    }

    // Verify patrick doctor reads back signed backup and signed isolated drill as ready.
    const doctorProvisioning = createRuntimeProvisioning({
      registration: {
        identity, captureHost: hostName, serviceUid: uid, profile: 'test', dataRoot: join(root, 'live'),
        minimumFreeBytes: 0, origin: 'http://localhost', rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin: 'http://localhost' },
      },
      hostCapabilities: {
        recovery: {
          root: operationsRoot, authority,
          targets: {
            local: {
              identity,
              backup: {
                options: { root: recoveryRoot, databases: { service, hub }, freeze, authority, readDatabase: readRecoveryDatabase },
                scope,
              },
              drill: {
                recoveryRoot, isolationRoot: drillIsolationRoot, authority, versionLocks,
                survivors: [{ domain: 'personal', root: vaultDir }],
              },
            },
          },
        },
        recoveryReadbacks: [{ targetId: 'local', backupOperationId: 'op-backup-1', drillOperationId: 'op-drill-1', manifestHash }],
      },
      operationalRecoveryHub: {
        identity, database: hub, physicalPath: hubPath, readDatabase: readRecoveryDatabase,
      },
      service: {
        databasePath: servicePath, credentialDirectory: credentialsDir,
        recoveryRuntime: { attach() {} },
        bindRecoveryOperations: () => ({ root: operationsRoot, targets: {}, authority }),
      },
    });
    const doctorResult = await createRuntimeCli(doctorProvisioning).run(['doctor']);
    expect(doctorResult.checks?.recovery_backup).toMatchObject({ status: 'ready', evidence: { localSet: 'completed' } });
    expect(doctorResult.checks?.recovery_drill).toMatchObject({ status: 'ready', evidence: { isolatedDrill: 'completed' } });

    // 6. Negative activation gates: must remain closed when writer not stopped, withdrawal chain incomplete, or uncertain effect unreconciled.
    const blockedWriterNotStopped = await createRecoveryRestorer({
      recoveryRoot, isolationRoot: activateIsolationRoot, authority, versionLocks,
      survivors: [{ domain: 'personal', root: vaultDir }],
      localWriter: { async verifyStopped() { return { stopped: false }; } },
      replay: {
        externalAccess: 'read_only',
        async reconcileHub() { return { confirmed: true }; },
        async recoverPendingIngest() { return { confirmed: true }; },
        async reconcileConsultation() { return { confirmed: true }; },
        async reconcileNotification(intentId, ctx) {
          ctx.service.prepare("UPDATE notification_intents SET status='superseded' WHERE intent_id=?").run(intentId);
          return { confirmed: true };
        },
        async rebuildProjections() { return { confirmed: true }; },
      },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet(scope.setId, 'activate');
    expect(blockedWriterNotStopped.external_writes).toBe(0);
    expect(blockedWriterNotStopped.data_domains.personal.status).toBe('blocked');
    expect(blockedWriterNotStopped.data_domains.personal.reasons).toContain('local_writer_not_stopped');
    expect(blockedWriterNotStopped.data_domains.personal.writerEpoch).toBeNull();
    expect(blockedWriterNotStopped.data_domains.personal.activationId).toBeNull();

    const stoppedWriter = { async verifyStopped(domain: string) {
      return { stopped: true, withdrawals: readLocalWithdrawalJournal(service, domain) };
    } };
    const incompleteSet = await createRecoveryBackup({
      root: recoveryRoot, databases: { service, hub }, freeze, authority,
    }).captureRecoverySet({
      ...scope,
      setId: 'set-incomplete-withdrawal',
      domains: [{ domain: 'personal', writerEpoch: initialGate.writer_epoch, withdrawal: { seq: 0, hash: emptyHash } }],
    });
    expect(incompleteSet.manifest.completeness.recoverable).toBe(false);
    expect(incompleteSet.manifest.completeness.gaps).toContain('withdrawal_chain_incomplete:personal');
    const blockedIncompleteWithdrawal = await createRecoveryRestorer({
      recoveryRoot, isolationRoot: activateIsolationRoot, authority, versionLocks,
      localWriter: stoppedWriter,
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet('set-incomplete-withdrawal', 'activate');
    expect(blockedIncompleteWithdrawal.external_writes).toBe(0);
    expect(blockedIncompleteWithdrawal.data_domains.personal.status).toBe('blocked');
    expect(blockedIncompleteWithdrawal.data_domains.personal.reasons).toContain('withdrawal_chain_incomplete:personal');
    expect(blockedIncompleteWithdrawal.data_domains.personal.writerEpoch).toBeNull();

    const blockedUncertainEffect = await createRecoveryRestorer({
      recoveryRoot, isolationRoot: activateIsolationRoot, authority, versionLocks,
      localWriter: stoppedWriter,
      replay: {
        externalAccess: 'read_only',
        async reconcileHub() { return { confirmed: true }; },
        async recoverPendingIngest() { return { confirmed: true }; },
        async reconcileConsultation() { return { confirmed: true }; },
        async reconcileNotification() { return { confirmed: false }; },
        async rebuildProjections() { return { confirmed: true }; },
      },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet(scope.setId, 'activate');
    expect(blockedUncertainEffect.external_writes).toBe(0);
    expect(blockedUncertainEffect.data_domains.personal.status).toBe('blocked');
    expect(blockedUncertainEffect.data_domains.personal.reasons).toContain('reconciliation_incomplete');
    expect(blockedUncertainEffect.data_domains.personal.writerEpoch).toBeNull();

    // 7. Verified single-machine activation with stopped local writer, complete withdrawal chain, and reconciled uncertain effects.
    const reconciled: string[] = [];
    const activated = await createRecoveryRestorer({
      recoveryRoot, isolationRoot: activateIsolationRoot, authority, versionLocks,
      survivors: [{ domain: 'personal', root: vaultDir }],
      localWriter: stoppedWriter,
      replay: {
        externalAccess: 'read_only',
        async reconcileHub(ctx) { expect(ctx.externalAccess).toBe('read_only'); reconciled.push('hub'); return { confirmed: true }; },
        async recoverPendingIngest() { reconciled.push('ingest'); return { confirmed: true }; },
        async reconcileConsultation(requestId) { reconciled.push(`consultation:${requestId}`); return { confirmed: true }; },
        async reconcileNotification(intentId, ctx) {
          ctx.service.prepare("UPDATE notification_intents SET status='superseded' WHERE intent_id=?").run(intentId);
          reconciled.push(`notification:${intentId}`);
          return { confirmed: true };
        },
        async rebuildProjections() { reconciled.push('projections'); return { confirmed: true }; },
      },
      activation: {
        async enableDomain(input) {
          expect(input.writerEpoch).toEqual(expect.any(String));
          expect(input.witnessRevision).toBe(`local:${input.activationId}`);
          reconciled.push('enable_domain');
          return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
        },
      },
    }).restoreRecoverySet(scope.setId, 'activate');

    expect(activated.external_writes).toBe(0);
    expect(activated.channels.feishu).toBe('requires_reauthorization');
    expect(activated.data_domains.personal.status).toBe('open');
    expect(activated.data_domains.personal.writerEpoch).toEqual(expect.any(String));
    expect(activated.data_domains.personal.activationId).toEqual(expect.any(String));
    expect(readFileSync(join(activated.directory, `vault/personal/${vaultHash}/标准修订/较新稿.md`), 'utf8')).toBe(newerExistingContent);
    expect(readFileSync(join(activated.directory, `vault/personal/${vaultHash}/标准修订/新增草稿.md`), 'utf8')).toBe(newerAddedContent);

    // 8. Start the restored database with createLocalRecoveryRuntime and verify it reuses the activated epoch & allows owner bootstrap.
    const restoredServicePath = join(activated.directory, 'databases/service.sqlite');
    const restoredCreds = join(activated.directory, 'credentials');
    mkdirSync(restoredCreds, { recursive: true });
    const restoredRecovery = createLocalRecoveryRuntime([{ domain: 'personal', writerId }]);
    const restoredProvisioning = createRuntimeProvisioning({
      registration: {
        identity, captureHost: hostName, serviceUid: uid, profile: 'test', dataRoot: activated.directory,
        minimumFreeBytes: 0, origin: 'http://localhost', rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin: 'http://localhost' },
      },
      service: {
        databasePath: restoredServicePath, credentialDirectory: restoredCreds, recoveryRuntime: restoredRecovery,
        bindRecoveryOperations: () => ({ root: operationsRoot, targets: {}, authority }),
      },
    });
    const restoredService = createInstalledService(restoredProvisioning);
    let bootstrapIssued = false;
    try {
      expect(restoredRecovery.outcomes()).toEqual({ personal: 'admitted' });
      bootstrapIssued = Boolean(restoredService.issueOwnerBootstrap().ticket);
      expect(bootstrapIssued).toBe(true);
    } finally {
      await restoredService.drain();
      restoredRecovery.stop();
    }

    const verifyRestored = openDatabase(restoredServicePath);
    let postActivationGate: Record<string, unknown>;
    try {
      expect(recoveryWriteAllowed(verifyRestored, 'personal')).toBe(false);
      const gate = verifyRestored.prepare(
        'SELECT status, writer_epoch, activation_id, witness_revision FROM recovery_domain_gates WHERE data_domain=?',
      ).get('personal') as { status: string; writer_epoch: string; activation_id: string; witness_revision: string };
      expect(gate).toEqual({
        status: 'open',
        writer_epoch: activated.data_domains.personal.writerEpoch,
        activation_id: activated.data_domains.personal.activationId,
        witness_revision: `local:${activated.data_domains.personal.activationId}`,
      });
      const notif = verifyRestored.prepare("SELECT status FROM notification_intents WHERE intent_id='notif-uncertain'").get() as { status: string };
      const kept = verifyRestored.prepare("SELECT status FROM knowledge_records WHERE knowledge_id='k-keep'").get() as { status: string };
      const withdrawn = verifyRestored.prepare("SELECT status FROM knowledge_records WHERE knowledge_id='k-withdrawn'").get() as { status: string };
      const channel = verifyRestored.prepare('SELECT status FROM channel_connections').get() as { status: string };
      expect(notif.status).toBe('superseded');
      expect(kept.status).toBe('available');
      expect(withdrawn.status).toBe('withdrawn');
      expect(channel.status).toBe('requires_reauthorization');
      postActivationGate = {
        status: gate.status,
        witnessRevisionMatchesActivation: gate.witness_revision === `local:${activated.data_domains.personal.activationId}`,
        ownerBootstrapIssued: bootstrapIssued,
        uncertainNotificationReconciledTo: notif.status,
        keptFactStatus: kept.status,
        withdrawnFactStatus: withdrawn.status,
        feishuStatus: channel.status,
      };
    } finally {
      verifyRestored.close();
    }

    const evidenceOut = process.env.PATRICK_T22_EVIDENCE_OUT;
    if (evidenceOut) {
      const record = {
        format: 'patrick-t22-single-host-recovery-v1',
        observedAt: startedAt,
        sourceCommit: gitHead(),
        host: {
          os: macOsVersion(),
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          sqlite: sqliteVersion,
        },
        scope: 'single-machine-local-only',
        backup: {
          setId: scope.setId,
          operationId: 'op-backup-1',
          status: backupOp.status,
          protection: verifiedSet.manifest.protection.status,
          recoverable: verifiedSet.manifest.completeness.recoverable,
          manifestHash,
          withdrawalHead,
          elapsedMs: backupElapsedMs,
          doctorStatus: doctorResult.checks?.recovery_backup.status,
        },
        drill: {
          operationId: 'op-drill-1',
          receiptId: drillReceipt.receiptId,
          mode: drillReceipt.mode,
          domainStatus: drillReceipt.data_domains.personal.status,
          reasons: drillReceipt.data_domains.personal.reasons,
          externalWrites: drillReceipt.external_writes,
          conflictsRecorded: drillReceipt.conflicts.length,
          newerDraftPreserved: true,
          elapsedMs: drillReceipt.elapsedMs,
          doctorStatus: doctorResult.checks?.recovery_drill.status,
          checks: drillFactCheck,
        },
        blockedActivationGates: {
          localWriterNotStopped: {
            status: blockedWriterNotStopped.data_domains.personal.status,
            reasons: blockedWriterNotStopped.data_domains.personal.reasons,
            externalWrites: blockedWriterNotStopped.external_writes,
          },
          incompleteWithdrawalChain: {
            manifestRecoverable: incompleteSet.manifest.completeness.recoverable,
            manifestGaps: incompleteSet.manifest.completeness.gaps,
            status: blockedIncompleteWithdrawal.data_domains.personal.status,
            reasons: blockedIncompleteWithdrawal.data_domains.personal.reasons,
            externalWrites: blockedIncompleteWithdrawal.external_writes,
          },
          unreconciledUncertainEffect: {
            status: blockedUncertainEffect.data_domains.personal.status,
            reasons: blockedUncertainEffect.data_domains.personal.reasons,
            externalWrites: blockedUncertainEffect.external_writes,
          },
        },
        activation: {
          receiptId: activated.receiptId,
          receiptSha256: sha256(JSON.stringify(activated)),
          mode: activated.mode,
          domainStatus: activated.data_domains.personal.status,
          externalWrites: activated.external_writes,
          elapsedMs: activated.elapsedMs,
          reconciledStages: reconciled,
          newerDraftPreserved: true,
          postActivationRuntime: postActivationGate,
        },
      };
      writeFileSync(evidenceOut, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    }
  } finally {
    service.close();
    hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});
