import { execFileSync, spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { closeSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { afterEach, expect, test } from 'vitest';
import { openDatabase, type MigrationEntry } from '@patrick/storage';
import { createLocalHubPort, validateLocalHubAnswers } from '@patrick/integrations/autoloop/answers';
import { readOptionalHubView, storeHubView } from '@patrick/integrations/autoloop/observer';
import { readPinnedAutoloopRecoveryDatabase } from '../../packages/host/src/recovery/backup.js';
import { createRecoveryOperations } from '../../packages/host/src/recovery/operations.js';
import { canonicalize, sha256 } from '../../deploy/lib/release.mjs';
import { deriveRuntimeStaging, leased, stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate } from '../../deploy/lib/emitted-release.mjs';
import type { ExclusiveRuntimeStaging } from '../../deploy/lib/emitted-release.mjs';
import { autoloopHub } from '../../deploy/lib/deployment-templates.mjs';
import { createLaunchdLifecycleEvidence, launchdEvidenceId } from '../../deploy/host/launchd.js';
import { createInstalledCli } from '../../deploy/runtime/cli.js';
import { createFirstInstallCli, createRuntimeProvisioning } from '../../deploy/runtime/composition.js';
import { autoloopHubDatabase, autoloopHubDirectory, canRestoreOldRelease, createGenerationReader, createGenerationStore,
  installedUpgradePlanSha256 } from '../../deploy/runtime/lifecycle-generation';
import type { GenerationEnrollment, GenerationOrder, InstalledGeneration, UpgradePreview, UpgradeReleaseEnrollment } from '../../deploy/runtime/lifecycle-generation';
import { createLifecycleJournal, installedLifecycleVolume, type LifecycleRegistration } from '../../deploy/runtime/lifecycle-journal.js';
import { offlineSignedFixture } from '../support/emitted-runtime-fixture.js';
import { readLegacyRuntimeFixture } from '../support/legacy-runtime-fixture.js';

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory(parent: string, name: string) {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700 });
  return path;
}
function node(path: string) {
  const info = lstatSync(path, { bigint: true });
  return { device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
}
type Release = GenerationEnrollment['releases'][number];
function host(releases: Release[] = []) {
  const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'generation-'));
  temporary.push(fixture);
  const root = directory(fixture, 'owner');
  const keys = generateKeyPairSync('ed25519');
  const lock = join(fixture, 'owner.lock');
  const hooks: { before?: () => void; after?: () => void } = {};
  const owner: ExclusiveRuntimeStaging = { async withExclusiveReadRoot(use) {
    const fd = openSync(lock, 'wx', 0o600);
    try { hooks.before?.(); const result = await use(root); hooks.after?.(); return result; }
    finally { closeSync(fd); unlinkSync(lock); }
  } };
  const stores = {
    releases: node(directory(root, 'releases')), packages: node(directory(root, 'packages')),
    data: node(directory(root, 'data')), history: node(directory(root, 'history')),
  };
  const e: GenerationEnrollment = {
    root, rootNode: node(root), stores, installationId: 'test-install', hostId: 'test-host',
    identity: { accountId: 'account', scopeId: 'scope', deviceId: 'device', configRevision: '1', domains: ['personal'] },
    target: { os: 'darwin', arch: 'arm64' }, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    releases, generations: [],
  };
  const signed = (order: GenerationOrder) => canonicalize({
    order, signature: sign(null, Buffer.from(canonicalize(order)), keys.privateKey).toString('base64'),
  });
  const signer = { async signRecord(bytes: Uint8Array) { return sign(null, bytes, keys.privateKey).toString('base64'); } };
  return { fixture, root, lock, hooks, owner, e, signed, signer, privateKey: keys.privateKey };
}
function addGeneration(h: ReturnType<typeof host>, id: string, digest: string, schema: number) {
  const data = directory(join(h.root, 'data'), id);
  function database(role: string) {
    const path = join(data, role);
    const db = new DatabaseSync(path);
    try {
      db.exec('create table generation_marker (id text not null)');
      db.prepare('insert into generation_marker values (?)').run(id);
    } finally { db.close(); }
    return node(path);
  }
  const g: InstalledGeneration = {
    id, schema, packageSha256: digest, releaseRoot: node(join(h.root, 'releases', digest)), dataRoot: node(data),
    roles: { 'service.sqlite': database('service.sqlite'), 'hub.sqlite': database('hub.sqlite'), 'answers.sqlite': database('answers.sqlite'),
      credentials: node(directory(data, 'credentials')), projections: node(directory(data, 'projections')), blobs: node(directory(data, 'blobs')) },
  };
  h.e.generations.push(g);
}
function signedOnlyFixture() {
  // A proposed package with no release evidence must be refused by the real gate.
  const digest = 'a'.repeat(64);
  const draft = { expected: { profile: 'deployment-complete', target: { os: 'darwin', arch: 'arm64' },
    packageSha256: digest, schema: { min: 1, max: 2 } }, policy: {} } as Release;
  const h = host([draft]);
  directory(join(h.root, 'releases'), digest);
  writeFileSync(join(h.root, 'packages', digest + '.json'), '{}');
  addGeneration(h, 'one', digest, 1);
  return h;
}

test('requires exact zero generation writes and both verified prerequisites', () => {
  for (const writesSinceSwitch of [1, -1, '0', null, undefined, NaN, Infinity]) {
    expect(canRestoreOldRelease({ snapshotVerified: true, writerStopped: true, writesSinceSwitch })).toBe(false);
  }
  for (const invalid of [false, 1, 'true', null]) {
    expect(canRestoreOldRelease({ snapshotVerified: invalid, writerStopped: true, writesSinceSwitch: 0 })).toBe(false);
    expect(canRestoreOldRelease({ snapshotVerified: true, writerStopped: invalid, writesSinceSwitch: 0 })).toBe(false);
  }
  expect(canRestoreOldRelease({ snapshotVerified: true, writerStopped: true, writesSinceSwitch: 0 })).toBe(true);
});

test('rejects a partial or stale stored Hub observation during upgrade validation', () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'generation-observer-'));
  temporary.push(root);
  const database = openDatabase(join(root, 'service.sqlite'));
  try {
    expect(readOptionalHubView(database)).toBeUndefined();
    storeHubView(database, { hub_seq: 1, runs: [], cards: [] }, '2026-11-27T00:00:00Z');
    const updateSnapshot = database.prepare("UPDATE hub_snapshots SET snapshot = ? WHERE cursor_name = 'hub_observer'");
    for (const snapshot of [
      { runs: [], cards: [null] },
      { runs: [null], cards: [] },
      { runs: [{ id: 1, rule: 'fixture', state: 'queued', attempts: 0, summary: '', error: '', events: [null] }], cards: [] },
    ]) {
      updateSnapshot.run(JSON.stringify(snapshot));
      expect(() => readOptionalHubView(database)).toThrow('HUB_STATE_INVALID');
    }
    updateSnapshot.run('{"runs":[],"cards":[]}');
    database.exec("UPDATE projection_cursors SET hub_seq = 0 WHERE name = 'hub_observer'");
    expect(() => readOptionalHubView(database)).toThrow('HUB_CURSOR_MISMATCH');
    database.exec("DELETE FROM projection_cursors WHERE name = 'hub_observer'");
    expect(() => readOptionalHubView(database)).toThrow('HUB_VIEW_MISSING');
  } finally { database.close(); }
});

test('rejects unexpected schema objects in the local Answers snapshot', async () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'generation-answers-'));
  temporary.push(root);
  const path = join(root, 'local-answers.sqlite');
  const answers = createLocalHubPort(path);
  try { await answers.accept('question', 1, { choice: 0 }); } finally { answers.close(); }
  const database = new DatabaseSync(path);
  try {
    expect(() => validateLocalHubAnswers(database, () => {})).not.toThrow();
    database.exec('CREATE INDEX unexpected_answer_index ON hub_answers(card_id)');
    expect(() => validateLocalHubAnswers(database, () => {})).toThrow('HUB_ANSWERS_SCHEMA_INVALID');
  } finally { database.close(); }
});

test('checks physical enrollment on authenticated absence, including after root replacement', async () => {
  const h = host();
  const reader = createGenerationReader(h.e, h.owner);
  expect(Object.keys(reader)).toEqual(['observe']);
  await expect(reader.observe()).resolves.toEqual({ current: null, pending: null, historical: null });
  renameSync(h.root, h.root + '-retained');
  cpSync(h.root + '-retained', h.root, { recursive: true });
  await expect(reader.observe()).rejects.toThrow();
  expect(readdirSync(join(h.root + '-retained', 'history'))).toEqual([]);
});

test('refuses pre-existing owner and signer accessors without invoking them', () => {
  const h = host();
  let calls = 0;
  const owner = Object.defineProperty({}, 'withExclusiveReadRoot', { get() { calls++; return h.owner.withExclusiveReadRoot; } });
  const signer = Object.defineProperty({}, 'signRecord', { get() { calls++; return h.signer.signRecord; } });
  expect(() => createGenerationReader(h.e, owner as ExclusiveRuntimeStaging)).toThrow();
  expect(() => createGenerationStore(h.e, h.owner, signer as typeof h.signer)).toThrow();
  expect(calls).toBe(0);
});

test('refuses a changed owner prototype even when the old method is still inherited', async () => {
  const h = host();
  class Owner {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      Object.setPrototypeOf(this, Object.create(Owner.prototype));
      return Reflect.apply(h.owner.withExclusiveReadRoot<T>, h.owner, [read]);
    }
  }
  await expect(createGenerationReader(h.e, new Owner()).observe()).rejects.toThrow();
  expect(readdirSync(join(h.root, 'history'))).toEqual([]);
});

test('refuses an unsigned transition, changed binding, incompatible schema and unverified release', async () => {
  const h = signedOnlyFixture();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const order = store.order('install', null, 'one');
  expect(store.order('Install_2', null, 'one').operationId).toBe('Install_2');
  const good = h.signed(order);
  const forged = signedOnlyFixture().signed(order);
  for (const envelope of [canonicalize(order), forged, h.signed({ ...order, previous: '0'.repeat(64) }),
    h.signed({ ...order, generation: { ...order.generation, packageSha256: 'b'.repeat(64) } }), good]) {
    await expect(store.select(envelope)).rejects.toThrow();
    expect(readdirSync(join(h.root, 'history'))).toEqual([]);
  }
  const incompatible = JSON.parse(JSON.stringify(h.e)) as GenerationEnrollment;
  incompatible.generations[0].schema = 3;
  expect(() => createGenerationStore(incompatible, h.owner, h.signer)).toThrow();
  const changed = JSON.parse(JSON.stringify(h.e)) as GenerationEnrollment;
  changed.identity.domains = ['work'];
  await expect(createGenerationStore(changed, h.owner, h.signer).select(good)).rejects.toThrow();
});

test('preserves a foreign current and an operation authorization substituted for the physical record', async () => {
  const h = signedOnlyFixture();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const signed = h.signed(store.order('install', null, 'one'));
  const pointer = join(h.root, 'current');
  writeFileSync(pointer, signed, { mode: 0o600 });
  const prior = node(pointer);
  await expect(store.select(signed)).rejects.toThrow();
  writeFileSync(join(h.root, 'history/install.json'), signed, { mode: 0o600 });
  await expect(store.observe()).rejects.toThrow();
  expect(node(pointer)).toEqual(prior);
  expect(readFileSync(pointer, 'utf8')).toBe(signed);
  renameSync(pointer, join(h.root, 'foreign-preserved'));
  await expect(store.select(h.signed(store.order('other', null, 'one')))).rejects.toThrow();
  expect(readdirSync(join(h.root, 'history'))).toEqual(['install.json']);
});

test.each(['start', 'stop', 'uninstall'] as const)(
  'reads generation history alongside a retained launchd %s observation', async command => {
    const h = host();
    const path = join(h.root, 'history');
    const root = { path, device: Number(h.e.stores.history.device), inode: Number(h.e.stores.history.inode) };
    const observation = createLaunchdLifecycleEvidence(root, command);
    const planSha256 = 'a'.repeat(64);
    const operationId = `${command}-verified`;
    const key = createPublicKey(h.e.publicKey);
    const registration: LifecycleRegistration = {
      root, identity: { ...h.e.identity, installationId: h.e.installationId },
      plan: { command, targetId: h.e.installationId, expectedGeneration: 'one', planSha256,
        nextGeneration: null, releaseSha256: null },
      authority: { keyId: 'local', async verify(bytes, signature) {
        return verify(null, bytes, key, Buffer.from(signature, 'base64'));
      } },
      evidence: observation.evidence,
    };
    const journal = createLifecycleJournal(() => registration, { sign: h.signer.signRecord });
    const request = { command, operationId, targetId: h.e.installationId, planSha256, expectedGeneration: 'one' };
    await journal.reserve(request);
    const claim = await journal.claim(request);
    if (claim.status !== 'claimed') throw new Error('expected signed claim');
    const evidenceId = launchdEvidenceId(command, operationId);
    const evidencePath = join(path, evidenceId + '.json');
    await observation.record(claim.subject, evidenceId);
    const before = readFileSync(evidencePath);
    const reader = createGenerationReader(h.e, h.owner);
    await expect(reader.observe()).resolves.toEqual({ current: null, pending: null, historical: null });
    await expect(journal.markCompleted(claim.token, evidenceId)).resolves.toMatchObject({ status: 'completed' });
    expect(readFileSync(evidencePath)).toEqual(before);
    writeFileSync(join(path, launchdEvidenceId(command, 'different-operation') + '.json'), before, { mode: 0o600 });
    await expect(reader.observe()).rejects.toThrow();
  },
);

// The complete native release is supplied by the release-evidence job, independently
// of the selection signer. The portable refusal tests above require no native fixture.
const inputs: { archive: string; pins: string; answerReplay?: true; researchCanary?: true }[] =
  JSON.parse(process.env.PATRICK_GENERATION_TEST_RELEASES ?? '[]');
type RegisteredFixtureRelease = { archive: string | Buffer; release: Release };
async function nativeHostWithPackages(publishSuccessor: boolean, registered?: RegisteredFixtureRelease[]) {
  const packages = registered ?? inputs.map(({ archive, pins }) => ({ archive, release: JSON.parse(readFileSync(pins, 'utf8')) as Release }));
  expect(packages).toHaveLength(2);
  const releases = packages.map(({ release }) => release);
  const h = host(releases);
  const stageRoot = directory(h.root, 'staging');
  const staging = { publication: { stagingRoot: stageRoot, releasesRoot: join(h.root, 'releases') },
    withExclusiveReadRoot: h.owner.withExclusiveReadRoot };
  for (const [index, release] of releases.entries()) {
    const digest = release.expected.packageSha256;
    const archive = join(h.root, 'packages', digest + '.json');
    const source = packages[index].archive;
    if (typeof source === 'string') cpSync(source, archive);
    else writeFileSync(archive, source);
    if (!publishSuccessor && index !== 0) break;
    // Seed the physical tree as it existed under the prior installer.
    const receipt = await verifyEmittedRuntimeCandidate(archive, { ...release, staging });
    const destination = join(stageRoot, 'candidate');
    await stageVerifiedEmittedRuntime(receipt, { staging, destination });
    renameSync(destination, join(h.root, 'releases', digest));
    addGeneration(h, index === 0 ? 'one' : 'two', digest, release.expected.activeSchema);
  }
  return h;
}
async function nativeHost() {
  const h = await nativeHostWithPackages(true);
  const successor = h.e.releases[1].expected;
  addGeneration(h, 'three', successor.packageSha256, successor.activeSchema);
  const runtimeModule = join(h.fixture, 'lifecycle-generation.mjs');
  buildSync({ bundle: true, platform: 'node', format: 'esm', target: 'node26', outfile: runtimeModule,
    entryPoints: [fileURLToPath(new URL('../../deploy/runtime/lifecycle-generation.ts', import.meta.url))] });
  return { ...h, runtimeModuleUrl: pathToFileURL(runtimeModule).href };
}

function enrollRemountedVolume(fixture: ReturnType<typeof host>) {
  const { root, e: enrollment } = fixture;
  const controllerPath = join(fixture.fixture, 'controller');
  const source = fileURLToPath(new URL('../../deploy/host-controller/main.cc', import.meta.url));
  execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'clang++', '-std=c++17', '-Wall', '-Wextra', '-Werror',
    '-O2', source, '-o', controllerPath], { cwd: fixture.fixture, timeout: 30_000 });
  const descriptor = openSync(root, 'r');
  try {
    const apfsUuid = execFileSync(controllerPath, ['read-volume-uuid'], {
      stdio: ['ignore', 'pipe', 'pipe', descriptor], encoding: 'utf8', timeout: 5000, env: {},
    }).trim();
    enrollment.volume = { apfsUuid, controllerPath, controllerSha256: sha256(readFileSync(controllerPath)) };
  } finally { closeSync(descriptor); }
  const enrolledDevice = String(BigInt(enrollment.rootNode.device) + 1n);
  const pins = [enrollment.rootNode, ...Object.values(enrollment.stores),
    ...enrollment.generations.flatMap(({ releaseRoot, dataRoot, roles }) => [releaseRoot, dataRoot, ...Object.values(roles)])];
  for (const pin of pins) pin.device = enrolledDevice;
}

async function installedUpgradeFixture(mismatchedStorage?: 'databasePath' | 'credentialDirectory', nativeHub = false,
  releases?: RegisteredFixtureRelease[], pinRetired = false, remountedVolume = false) {
  const h = await nativeHostWithPackages(false, releases);
  const dataRoot = join(h.root, 'data', 'one');
  if (nativeHub) {
    const generation = h.e.generations[0];
    generation.roles[autoloopHubDirectory] = node(directory(dataRoot, autoloopHubDirectory));
    renameSync(join(dataRoot, 'hub.sqlite'), join(dataRoot, autoloopHubDatabase));
    generation.roles[autoloopHubDatabase] = node(join(dataRoot, autoloopHubDatabase));
    delete generation.roles['hub.sqlite'];
  }
  if (remountedVolume) enrollRemountedVolume(h);
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const { current } = await store.select(h.signed(store.order('install', null, 'one')));
  expect(current).not.toBeNull();
  if (pinRetired) {
    const retired = directory(h.root, 'lima');
    writeFileSync(join(retired, 'existing-data'), 'preserve');
    // The original install registrar supplies the retained pin after the generation was signed.
    h.e.retiredLimaNode = node(retired);
  }
  const origin = 'https://preview.example.test:8443';
  const expected = h.e.releases[1].expected;
  const targetSchema = expected.schema.max;
  const input = {
    registration: { identity: h.e.identity, captureHost: hostname(), serviceUid: process.geteuid!(), dataRoot, profile: 'test',
      minimumFreeBytes: 1, origin, rpId: 'preview.example.test',
      listener: { host: '127.0.0.1' as const, port: 8443, origin } },
    upgradePreview: { enrollment: h.e, owner: h.owner, successorSchemas: { [expected.packageSha256]: targetSchema } },
    service: { databasePath: join(dataRoot, 'service.sqlite'), credentialDirectory: join(dataRoot, 'credentials'),
      recoveryRuntime: { attach(): never { throw new Error('unexpected database startup'); } },
      bindRecoveryOperations(): never { throw new Error('unexpected recovery startup'); } },
  };
  if (mismatchedStorage) input.service[mismatchedStorage] = join(dataRoot, 'unselected');
  const cli = createInstalledCli(createRuntimeProvisioning(input));
  const args = ['upgrade', '--release', expected.packageSha256];
  return { ...h, cli, args, current: current!, expected, targetSchema, dataRoot,
    registration: input.registration, upgradePreview: input.upgradePreview };
}

type LegacyCase = 'predecessor' | 'successor';
async function registeredUpgrade(cutFault: boolean | string, legacyCase?: LegacyCase, remountedVolume = false) {
  const legacy = legacyCase && readLegacyRuntimeFixture();
  let packages: RegisteredFixtureRelease[] | undefined;
  if (legacy) {
    const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'generation-candidates-'));
    temporary.push(dir);
    const current = await offlineSignedFixture(join(dir, 'native'), 'arm64', 'deployment-complete');
    const prior = { archive: legacy.archive, release: { expected: legacy.expected, policy: legacy.policy } };
    const native = { archive: current.path, release: { expected: current.expected, policy: current.policy } };
    packages = legacyCase === 'predecessor' ? [prior, native] : [native, prior];
  }
  const successor = legacyCase ? undefined : inputs[1];
  const fixture = await installedUpgradeFixture(undefined, true, packages, legacyCase === 'predecessor', remountedVolume);
  const { expected, targetSchema, current, root, args, owner, e } = fixture;
  const previewResult = await fixture.cli.run(args);
  let preview: UpgradePreview;
  if (legacyCase === 'successor') {
    expect(previewResult).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
    // Retain the exact preview an older controller could already have approved.
    const { manifest } = JSON.parse(legacy!.archive.toString());
    const priorPlan = { installationId: e.installationId, currentGenerationId: current.order.generation.id,
      currentSelectionSha256: current.sha256, currentPackageSha256: current.order.generation.packageSha256,
      currentSchema: current.order.generation.schema, targetSchema, packageSha256: expected.packageSha256,
      manifestSha256: sha256(Buffer.from(canonicalize(manifest))), activationAuthorized: false as const };
    preview = { ...priorPlan, planSha256: sha256(Buffer.from(canonicalize({ format: 'patrick-upgrade-preview-v1', ...priorPlan }))) };
  } else {
    expect(previewResult).toMatchObject({ status: 'preview' });
    preview = previewResult.upgradePreview!;
  }
  const keys = generateKeyPairSync('ed25519');
  const authority = {
    keyId: 'upgrade-fixture',
    async sign(bytes: Uint8Array) { return sign(null, bytes, keys.privateKey).toString('base64'); },
    async verify(bytes: Uint8Array, signature: string, keyId: string) {
      return keyId === this.keyId && verify(null, bytes, keys.publicKey, Buffer.from(signature, 'base64'));
    },
  };
  const operationsRoot = directory(fixture.fixture, 'operations');
  const sets = directory(fixture.fixture, 'sets');
  const handoff = directory(fixture.fixture, 'handoff');
  const credential = 'synthetic same-host credential';
  const projection = 'synthetic retained projection';
  const sourceCredential = join(fixture.dataRoot, 'credentials', 'cred_fixture');
  const retainedBlob = Buffer.from('synthetic retained blob');
  const blobHash = sha256(retainedBlob);
  const blobPath = join('blobs', blobHash.slice(0, 2), blobHash);
  if (successor?.researchCanary) {
    const projectionRoot = directory(join(fixture.dataRoot, 'projections'), 'nested');
    writeFileSync(sourceCredential, credential, { mode: 0o600 });
    writeFileSync(join(projectionRoot, 'retained.json'), projection, { mode: 0o600 });
    directory(join(fixture.dataRoot, 'blobs'), blobHash.slice(0, 2));
    writeFileSync(join(fixture.dataRoot, blobPath), retainedBlob, { mode: 0o644 });
  }
  const migrationsDir = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
  const migrations = JSON.parse(readFileSync(join(migrationsDir, 'manifest.json'), 'utf8')) as MigrationEntry[];
  const service = openDatabase(join(fixture.dataRoot, 'service.sqlite'), { migrationsDir, manifest: migrations.slice(0, -1) });
  const timestamp = '2026-11-27T00:00:00Z';
  if (successor?.researchCanary) service.prepare('INSERT INTO blobs (sha256, byte_length, created_at) VALUES (?, ?, ?)')
    .run(blobHash, retainedBlob.length, timestamp);
  service.prepare(`INSERT INTO domain_events
    (seq, event_id, aggregate_id, aggregate_version, account_id, data_domain, schema_version, payload, created_at)
    VALUES (1, 'retained-event', 'retained-object', 1, 'account', 'personal', '1.0', '{}', '2026-11-27T00:00:00Z')`).run();
  service.prepare(`INSERT INTO answer_intents (
      intent_id, account_id, caller_id, data_domain, client_request_id, command_fingerprint, question_id,
      question_version, work_id, generation, proposal_revision, options_hash, entry, answer_kind, raw_custom,
      missing_json, send_status, hub_card_id, hub_answer_event_id, schema_version, created_at, updated_at
    ) VALUES ('retained-intent', 'account', 'owner', 'personal', 'request', ?, 'retained-question',
      1, 'work', 1, 1, ?, 'web', 'custom', 'retained answer', '[]', 'accepted', 42, 'hub:retained-question:42',
      '1.0', '2026-11-27T00:00:00Z', '2026-11-27T00:00:00Z')`).run('a'.repeat(64), 'b'.repeat(64));
  service.prepare(`INSERT INTO answer_receipts (
      receipt_id, intent_id, account_id, data_domain, question_id, question_version, work_id, generation,
      validity, disposition, hub_answer_event_id, result_revision, missing_json, schema_version, created_at
    ) VALUES ('retained-receipt', 'retained-intent', 'account', 'personal', 'retained-question', 1, 'work', 1,
      'verified', 'proceed', 'hub:retained-question:42', 1, '[]', '1.0', '2026-11-27T00:00:00Z')`).run();
  storeHubView(service, { hub_seq: 1, runs: [], cards: [] }, '2026-11-27T00:00:00Z');
  const hubPath = join(fixture.dataRoot, autoloopHubDatabase);
  const masterKey = Buffer.alloc(32, 7).toString('base64url');
  const masterKeyPath = join(fixture.dataRoot, autoloopHubDirectory, 'master.key');
  if (successor?.researchCanary) writeFileSync(masterKeyPath, masterKey, { mode: 0o600 });
  const initializer = join(root, 'releases', current.order.generation.packageSha256, autoloopHub.root, autoloopHub.initializer);
  const initializerSource = legacyCase === 'successor'
    ? Buffer.from(JSON.parse(legacy!.archive.toString()).files.find(({ path }: { path: string }) =>
      path === autoloopHub.root + '/' + autoloopHub.initializer).data, 'base64')
    : readFileSync(initializer);
  expect(sha256(initializerSource)).toBe(autoloopHub.files[autoloopHub.initializer]);
  const initializerCode = Buffer.from(stripTypeScriptTypes(initializerSource.toString())).toString('base64');
  const { View, evolve } = await import('data:text/javascript;base64,' + initializerCode) as {
    View: new(database: DatabaseSync, seq?: number, next?: Record<string, number>, format?: string) => unknown;
    evolve(view: unknown, facts: unknown[], database: DatabaseSync): void;
  };
  const hubSetup = new DatabaseSync(hubPath);
  try {
    hubSetup.exec('DROP TABLE generation_marker');
    const fact = { version: 1, seq: 1, at: 0, type: 'event',
      changes: [{ table: 'events', key: '1', row: { id: 1, source: 'patrick' } }] };
    evolve(new View(hubSetup, 0, {}, 'fixture-format'), [fact], hubSetup);
    hubSetup.prepare('INSERT INTO facts VALUES (?, ?)').run(1, JSON.stringify(fact));
    if (cutFault === true) hubSetup.exec("DELETE FROM projections WHERE collection = 'events' AND key = '1'");
    if (cutFault === 'empty-log') {
      hubSetup.exec('DELETE FROM facts');
      hubSetup.exec('DELETE FROM projection_meta');
      service.exec("DELETE FROM hub_snapshots WHERE cursor_name = 'hub_observer'");
      service.exec("DELETE FROM projection_cursors WHERE name = 'hub_observer'");
    }
  } finally { hubSetup.close(); }
  const hub = new Database(hubPath, { fileMustExist: true });
  const answersPath = join(handoff, 'local-answers.sqlite');
  const answers = createLocalHubPort(answersPath);
  try {
    await answers.accept('retained-question', 42, { text: cutFault === 'answer-mismatch' ? 'different answer' : 'retained answer' });
  } finally { answers.close(); }
  const answersSnapshot = new DatabaseSync(answersPath);
  try { answersSnapshot.exec('PRAGMA journal_mode = DELETE'); } finally { answersSnapshot.close(); }
  const scope = { setId: 'before-upgrade', domains: [{ domain: 'personal', writerEpoch: 'old',
    withdrawal: { seq: 0, hash: sha256(Buffer.alloc(0)) } }], versionLocks: { source: 'fixture' }, resources: [
    ...(successor?.researchCanary ? [{ kind: 'blob' as const, root: join(fixture.dataRoot, 'blobs') }] : []),
    { kind: 'handoff' as const, root: handoff },
  ] };
  const stagedAnswers = `resources/${scope.resources.length - 1}/local-answers.sqlite`;
  const backupRequest = { operationId: 'backup', targetId: 'cut', mode: 'backup' as const };
  const backup = createRecoveryOperations({ root: operationsRoot, authority, targets: { cut: {
    identity: e.identity, backup: { scope, options: { root: sets, authority, databases: { service, hub },
      readDatabase: readPinnedAutoloopRecoveryDatabase, nativeHubBinding: { database: hub, domains: ['personal'] },
      freeze: { async acquire() { return { cutId: 'drained', ingressFrozen: true, claimsFrozen: true, receiptsFrozen: true,
        effectsFrozen: true, executionTreesStopped: true, uncertainCallsJournaled: true, durableHandoff: true, async release() {} }; } } },
    },
  } } });
  let captured;
  try {
    await backup.reserve(backupRequest);
    captured = await backup.run(backupRequest);
  } finally { service.close(); hub.close(); }
  if (captured.status !== 'completed') throw new Error('missing fixture cut');
  const base = {
    installationId: e.installationId, generationId: current.order.generation.id, selectionSha256: current.sha256,
    upgradeOperationId: 'upgrade', releaseSha256: expected.packageSha256, fenceEpoch: 'fence',
    operationId: backupRequest.operationId, targetId: backupRequest.targetId, setId: scope.setId, cutId: 'drained',
  };
  const nextGeneration = 'successor';
  const planSha256 = installedUpgradePlanSha256(preview.planSha256, nextGeneration, base);
  const request = { operationId: 'upgrade', command: 'upgrade' as const, targetId: expected.packageSha256,
    expectedGeneration: base.generationId, planSha256 };
  const journalPath = join(root, 'history');
  const publicAuthority = { keyId: authority.keyId, verify: authority.verify };
  const journalRoot = (path: string) => {
    const info = lstatSync(path);
    return { path, device: info.dev, inode: info.ino };
  };
  const lifecycle: LifecycleRegistration = {
    root: { ...journalRoot(journalPath), device: Number(e.stores.history.device) },
    volume: installedLifecycleVolume(e, journalPath), identity: { ...e.identity, installationId: e.installationId },
    plan: { command: request.command, targetId: request.targetId, expectedGeneration: request.expectedGeneration, planSha256,
      nextGeneration, releaseSha256: expected.packageSha256 },
    authority: publicAuthority, evidence: { version: 'fixture', async observe(): Promise<never> { throw Error('unexpected terminal'); } },
  };
  const journal = createLifecycleJournal(() => lifecycle, authority);
  await journal.reserve(request);
  const claim = await journal.claim(request);
  if (claim.status !== 'claimed') throw new Error('missing fixture claim');
  const subject = { ...base, planSha256, claimSha256: claim.subject.claimSha256 };
  let fenced = false;
  const cut = {
    subject, lifecycle, journalRoot: journalRoot(operationsRoot), journalAuthority: publicAuthority,
    target: { root: sets, scope, authority: publicAuthority, identity: e.identity, readDatabase: readPinnedAutoloopRecoveryDatabase },
    async readContinuousFence() {
      return fenced ? { subject, status: 'closed_and_fenced' as const, fenceReceiptId: 'closed',
        currentFenceEpoch: subject.fenceEpoch, manifestHash: captured.outcome.manifestHash,
        localAnswersSha256: sha256(readFileSync(join(handoff, 'local-answers.sqlite'))) } : undefined;
    },
  };
  const stagingNode = { ...node(join(root, 'staging')), device: e.stores.releases.device };
  const operation = { enrollment: e, owner, cut, targetSchema, stagingNode };
  const cli = (lifecycleReadback = lifecycle, selection?: UpgradeReleaseEnrollment['selection']) => createFirstInstallCli({
    identity: e.identity, captureHost: hostname(), serviceUid: process.geteuid!(), profile: 'test',
    dataRoot: fixture.dataRoot, minimumFreeBytes: 1, upgradeReleaseOperations: { upgrade: { ...operation, selection } },
    lifecycleReadbacks: { upgrade: lifecycleReadback }, upgradeCutReadbacks: { upgrade: cut },
  });
  const readback = [...args, '--readback', '--operation', 'upgrade'];
  const execute = [...args, '--execute', '--operation', 'upgrade'];
  const prepare = [...args, '--prepare-generation', '--operation', 'upgrade'];
  const publish = [...args, '--publish-generation', '--operation', 'upgrade'];
  const successorRoot = join(root, 'data', nextGeneration);
  const releasePath = join(root, 'releases', expected.packageSha256);
  const pointerBefore = readFileSync(join(root, 'current'));
  const sourceBefore = sha256(readFileSync(join(fixture.dataRoot, 'service.sqlite')));
  expect(await cli().run(execute)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
  expect(lstatSync(releasePath, { throwIfNoEntry: false })).toBeUndefined();
  fenced = true;
  const differentLifecycle = { ...lifecycle, root: journalRoot(operationsRoot) };
  for (const command of [execute, readback]) {
    expect(await cli(differentLifecycle).run(command)).toMatchObject({ status: 'blocked', code: 'HOST_IDENTITY_MISMATCH' });
  }
  const publicationRecord = join(root, 'staging', '.upgrade-upgrade.published.json');
  const admissionBlocked = { status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' };
  if (legacyCase === 'successor') {
    const stageRoot = join(root, 'staging');
    const baseline = readdirSync(stageRoot);
    expect(await cli().run(execute)).toMatchObject(admissionBlocked);
    expect(readdirSync(stageRoot)).toEqual(baseline);
    expect(lstatSync(releasePath, { throwIfNoEntry: false })).toBeUndefined();
    expect(await cli().run(readback)).toMatchObject(admissionBlocked);

    // Reconstruct a publication that the signed claim had already produced before retirement.
    const stage = join(stageRoot, 'historical');
    const candidate = await verifyEmittedRuntimeCandidate(join(root, 'packages', expected.packageSha256 + '.json'),
      { expected, policy: legacy!.policy, staging: owner });
    await stageVerifiedEmittedRuntime(candidate, { staging: owner, destination: stage });
    renameSync(stage, releasePath);
    expect(await cli().run(readback)).toMatchObject(admissionBlocked);
    const receipt = { packageSha256: expected.packageSha256, manifestSha256: candidate.manifestSha256,
      cutManifestSha256: captured.outcome.manifestHash };
    writeFileSync(publicationRecord, canonicalize({ format: 'patrick-upgrade-publication-v1', claimSha256: subject.claimSha256,
      planSha256, fenceReceiptId: 'closed', releaseNode: node(releasePath), receipt }), { mode: 0o600 });
    const history = readFileSync(publicationRecord);
    expect(await cli().run(readback)).toMatchObject({ code: 'UPGRADE_RELEASE_PUBLISHED', upgradeRelease: receipt });
    for (const command of [execute, prepare, publish]) expect(await cli().run(command)).toMatchObject(admissionBlocked);
    expect(readdirSync(stageRoot)).toEqual(['.upgrade-upgrade.published.json']);
    expect(readFileSync(publicationRecord)).toEqual(history);
    expect(readdirSync(join(root, 'data'))).toEqual([base.generationId]);
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    return;
  }
  if (legacyCase === 'predecessor') {
    const retired = join(root, 'lima');
    const saved = join(fixture.fixture, 'saved-lima');
    renameSync(retired, saved);
    for (const state of ['missing', 'replacement']) {
      if (state === 'replacement') mkdirSync(retired, { mode: 0o700 });
      expect(await fixture.cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
      expect(await cli().run(execute)).toMatchObject(admissionBlocked);
      expect(lstatSync(releasePath, { throwIfNoEntry: false })).toBeUndefined();
      expect(readFileSync(join(saved, 'existing-data'), 'utf8')).toBe('preserve');
    }
    rmSync(retired, { recursive: true });
    renameSync(saved, retired);
  }
  expect(await cli().run(readback)).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_PENDING' });
  const published = await cli().run(execute);
  expect(published).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_PUBLISHED', upgradeRelease: {
    packageSha256: expected.packageSha256, manifestSha256: preview.manifestSha256, cutManifestSha256: captured.outcome.manifestHash,
  } });
  const releaseNode = node(releasePath);
  expect(await cli().run(readback)).toMatchObject({ code: 'UPGRADE_RELEASE_PUBLISHED' });
  if (lstatSync(publicationRecord, { throwIfNoEntry: false })) unlinkSync(publicationRecord);
  expect(await cli().run(readback)).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_INTERRUPTED' });
  expect(lstatSync(publicationRecord, { throwIfNoEntry: false })).toBeUndefined();
  expect(await cli().run(execute)).toEqual(published);
  expect(await cli().run(readback)).toMatchObject({ code: 'UPGRADE_RELEASE_PUBLISHED' });
  expect(node(releasePath)).toEqual(releaseNode);
  if (legacyCase === 'predecessor') {
    expect(preview.currentPackageSha256).toBe(legacy!.expected.packageSha256);
    const installedArchive = join(root, 'packages', preview.currentPackageSha256 + '.json');
    expect(readFileSync(installedArchive)).toEqual(legacy!.archive);
    expect(readFileSync(join(root, 'lima', 'existing-data'), 'utf8')).toBe('preserve');
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    return;
  }
  const stagedData = join(root, 'staging', '.upgrade-upgrade.data');
  const prepared = await cli().run(prepare);
  const legacyPreparationPath = join(root, 'staging', '.upgrade-upgrade.prepared.json');
  const preparationPath = successor?.researchCanary ? join(root, 'staging', '.upgrade-upgrade.prepared-canary.json') : legacyPreparationPath;
  if (cutFault && cutFault !== 'selection') {
    expect(prepared).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_INTERRUPTED' });
    expect(await cli().run(prepare)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(lstatSync(preparationPath, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(successorRoot, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    return;
  }
  expect(prepared).toMatchObject({
    status: 'uncertain', code: successor?.researchCanary ? 'UPGRADE_RESEARCH_CANARY_PASSED'
      : successor?.answerReplay ? 'UPGRADE_ANSWER_REPLAYED' : 'UPGRADE_HUB_REPLAYED', generationId: nextGeneration,
  });
  expect(readdirSync(join(root, 'staging')).some(name => name.startsWith('.answer-replay-'))).toBe(false);
  for (const path of ['databases/service.sqlite', 'databases/hub.sqlite', stagedAnswers]) {
    expect(readFileSync(join(stagedData, path))).toEqual(readFileSync(join(sets, scope.setId, path)));
  }
  const stagedNode = node(stagedData);
  const serviceRoot = join(root, 'staging', '.upgrade-upgrade.service');
  const servicePath = join(serviceRoot, 'service.sqlite');
  const serviceNode = node(servicePath);
  expect(prepared).toMatchObject({ upgradePreparationSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const preparation = readFileSync(preparationPath);
  expect(prepared.upgradePreparationSha256).toBe(sha256(preparation));
  expect(JSON.parse(preparation.toString())).toMatchObject({
    format: 'patrick-upgrade-preparation-v1',
    sourceSelectionSha256: current.sha256,
    operationId: 'upgrade',
    generationId: nextGeneration,
    release: { packageSha256: expected.packageSha256, cutManifestSha256: captured.outcome.manifestHash },
    serviceMigrationSha256: sha256(readFileSync(join(serviceRoot, '.patrick-service-migration.json'))),
    replay: successor?.researchCanary ? 'research-canary-passed'
      : successor?.answerReplay ? 'answer-replayed' : 'hub-replayed',
  });
  if (remountedVolume) {
    expect(await cli().run(prepare)).toEqual(prepared);
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    expect(sha256(readFileSync(join(fixture.dataRoot, 'service.sqlite')))).toBe(sourceBefore);
    return;
  }
  if (cutFault === 'selection') {
    const select = [...args, '--select-generation', '--operation', 'upgrade'];
    expect(await cli().run(select)).toMatchObject({ status: 'unavailable', code: 'UPGRADE_SELECTION_ENROLLMENT_REQUIRED' });
    const publication = await cli().run(publish);
    expect(publication).toMatchObject({ code: 'UPGRADE_GENERATION_PUBLISHED' });
    const receipt = JSON.parse(readFileSync(join(successorRoot, '.patrick-upgrade-generation.json'), 'utf8')) as { generation: InstalledGeneration };
    e.generations.push(receipt.generation);
    let holds = 0;
    let revokeDuringSigning = true;
    let throwOnRelease = false;
    const selection: NonNullable<UpgradeReleaseEnrollment['selection']> = {
      preparationSha256: publication.upgradePreparationSha256!, generationSha256: publication.upgradeGenerationSha256!,
      signer: { async signRecord(bytes) {
        if (revokeDuringSigning && JSON.parse(Buffer.from(bytes).toString()).format === 'patrick-installed-selection-record-v1') {
          fenced = false;
        }
        return fixture.signer.signRecord(bytes);
      } },
      async withCutFence(bound, receipt, use) {
        expect(bound).toEqual(subject);
        expect(receipt).toMatchObject({ fenceReceiptId: 'closed', manifestHash: captured.outcome.manifestHash });
        expect(fenced).toBe(true);
        holds++;
        const value = await use(() => { if (!fenced) throw new Error('fixture fence expired'); });
        if (throwOnRelease) throw new Error('fixture fence teardown failed');
        return value;
      },
    };
    const projectionPath = join(successorRoot, 'projections/nested/retained.json');
    writeFileSync(projectionPath, 'substituted before selection');
    expect(await cli(lifecycle, selection).run(select)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    expect(lstatSync(join(root, '.selection-upgrade'), { throwIfNoEntry: false })).toBeUndefined();
    writeFileSync(projectionPath, projection);
    expect(await cli(lifecycle, selection).run(select)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(fenced).toBe(false);
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
    expect(lstatSync(join(root, '.selection-upgrade'), { throwIfNoEntry: false })).toBeUndefined();
    fenced = true;
    revokeDuringSigning = false;
    throwOnRelease = true;
    expect(await cli(lifecycle, selection).run(select)).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_INTERRUPTED' });
    throwOnRelease = false;
    fenced = false;
    writeFileSync(projectionPath, 'new write following selection');
    const selected = await cli(lifecycle, selection).run(select);
    expect(selected).toMatchObject({ status: 'uncertain', code: 'UPGRADE_GENERATION_SELECTED', generationId: nextGeneration,
      upgradePreparationSha256: selection.preparationSha256, upgradeGenerationSha256: selection.generationSha256 });
    const observed = await createGenerationReader(e, owner).observe('upgrade');
    expect(observed).toMatchObject({ pending: null, current: { sha256: selected.selectionSha256,
      order: { previous: current.sha256, generation: receipt.generation } } });
    expect(observed.current?.order).not.toHaveProperty('upgrade');
    expect(holds).toBe(2);
    expect(await cli(lifecycle, { ...selection, generationSha256: 'a'.repeat(64) }).run(select))
      .toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(holds).toBe(2);
    expect(readFileSync(projectionPath, 'utf8')).toBe('new write following selection');
    expect(sha256(readFileSync(join(fixture.dataRoot, 'service.sqlite')))).toBe(sourceBefore);
    const durable = readdirSync(join(root, 'history')).find(name => name.startsWith('upgrade.') && name.endsWith('.durable'));
    expect(durable).toBeDefined();
    unlinkSync(join(root, 'history', durable!));
    expect(await cli(lifecycle, selection).run(select)).toMatchObject({ status: 'uncertain', code: 'UPGRADE_RELEASE_INTERRUPTED' });
    expect(holds).toBe(2);
    return;
  }
  const migrated = new DatabaseSync(servicePath, { readOnly: true });
  try {
    expect(migrated.prepare('SELECT file, sha256 FROM schema_migrations ORDER BY position').all()).toEqual(migrations);
    expect(migrated.prepare('SELECT event_id FROM domain_events ORDER BY seq').all()).toEqual([{ event_id: 'retained-event' }]);
  } finally { migrated.close(); }
  expect(await cli().run(prepare)).toEqual(prepared);
  if (successor?.researchCanary) {
    const legacyPreparation = Buffer.from(canonicalize({ ...JSON.parse(preparation.toString()), replay: 'answer-replayed' }));
    writeFileSync(legacyPreparationPath, legacyPreparation, { mode: 0o600 });
    unlinkSync(preparationPath);
    expect(await cli().run(prepare)).toEqual(prepared);
    expect(readFileSync(legacyPreparationPath)).toEqual(legacyPreparation);
    expect(readFileSync(preparationPath)).toEqual(preparation);
  }
  writeFileSync(preparationPath, Buffer.from(canonicalize({ ...JSON.parse(preparation.toString()), generationId: 'substituted' })));
  expect(await cli().run(prepare)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
  writeFileSync(preparationPath, preparation);
  expect(node(stagedData)).toEqual(stagedNode);
  expect(node(servicePath)).toEqual(serviceNode);
  const interrupted = serviceRoot + '.partial';
  renameSync(serviceRoot, interrupted);
  expect(await cli().run(prepare)).toEqual(prepared);
  expect(node(servicePath)).toEqual(serviceNode);
  expect(lstatSync(interrupted, { throwIfNoEntry: false })).toBeUndefined();
  if (successor?.researchCanary) {
    unlinkSync(masterKeyPath);
    expect(await cli().run(publish)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(lstatSync(successorRoot, { throwIfNoEntry: false })).toBeUndefined();
    writeFileSync(masterKeyPath, masterKey, { mode: 0o600 });
    const publication = await cli().run(publish);
    expect(publication).toMatchObject({ status: 'uncertain', code: 'UPGRADE_GENERATION_PUBLISHED',
      generationId: nextGeneration, upgradePreparationSha256: prepared.upgradePreparationSha256,
      upgradeGenerationSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(readFileSync(join(successorRoot, 'service.sqlite'))).toEqual(readFileSync(servicePath));
    expect(readFileSync(join(successorRoot, autoloopHubDatabase))).toEqual(readFileSync(join(stagedData, 'databases/hub.sqlite')));
    expect(readFileSync(join(successorRoot, autoloopHubDirectory, 'master.key'), 'utf8')).toBe(masterKey);
    expect(readFileSync(join(successorRoot, 'answers.sqlite'))).toEqual(readFileSync(join(stagedData, stagedAnswers)));
    expect(readFileSync(join(successorRoot, blobPath))).toEqual(retainedBlob);
    expect(readFileSync(join(successorRoot, 'credentials/cred_fixture'), 'utf8')).toBe(credential);
    expect(readFileSync(join(successorRoot, 'projections/nested/retained.json'), 'utf8')).toBe(projection);
    expect(node(join(successorRoot, 'credentials/cred_fixture'))).not.toEqual(node(sourceCredential));
    expect(await cli().run(publish)).toEqual(publication);
    const partialGeneration = join(root, 'staging', '.upgrade-upgrade.generation.partial');
    renameSync(successorRoot, partialGeneration);
    unlinkSync(join(partialGeneration, '.patrick-upgrade-generation.json'));
    writeFileSync(join(partialGeneration, 'projections/nested/retained.json'), 'incomplete');
    expect(await cli().run(publish)).toMatchObject({ status: 'uncertain', code: 'UPGRADE_GENERATION_PUBLISHED',
      generationId: nextGeneration });
    expect(readFileSync(join(successorRoot, 'projections/nested/retained.json'), 'utf8')).toBe(projection);
    writeFileSync(join(successorRoot, 'projections/nested/retained.json'), 'substituted');
    expect(await cli().run(publish)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
    expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
  }
  const serviceBytes = readFileSync(servicePath);
  const changedService = new DatabaseSync(servicePath);
  try {
    changedService.prepare('UPDATE domain_events SET payload = ? WHERE seq = 1').run('{"updated":true}');
  } finally { changedService.close(); }
  expect(await cli().run(prepare)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
  writeFileSync(servicePath, serviceBytes);
  writeFileSync(join(stagedData, stagedAnswers), 'changed staged file');
  expect(await cli().run(prepare)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
  expect(readFileSync(join(root, 'current'))).toEqual(pointerBefore);
  expect(sha256(readFileSync(join(fixture.dataRoot, 'service.sqlite')))).toBe(sourceBefore);
  fenced = false;
  expect(await cli().run(readback)).toMatchObject({ status: 'blocked', code: 'UPGRADE_RELEASE_ADMISSION_FAILED' });
}

test.skipIf(inputs.length === 0).each([false, true, 'empty-log', 'answer-mismatch', ...(inputs[1]?.researchCanary ? ['selection'] : [])])(
  'a registered upgrade publishes a signed successor against the frozen cut (cut fault: %s)', fault => registeredUpgrade(fault), 720_000);

test.skipIf(inputs.length === 0 || process.platform !== 'darwin')(
  'prepares a signed upgrade after APFS device renumbering', () => registeredUpgrade(false, undefined, true), 720_000);

test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64').each(['predecessor', 'successor'] as const)(
  'the registered upgrade CLI enforces inventory and retained layout for a frozen legacy %s',
  role => registeredUpgrade(false, role), 120_000);

test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')(
  'the host CLI previews a native upgrade from the verified predecessor without opening the service', async () => {
    const materials = mkdtempSync(join(realpathSync.native(tmpdir()), 'generation-preview-'));
    temporary.push(materials);
    const legacy = readLegacyRuntimeFixture();
    const native = await offlineSignedFixture(join(materials, 'native'), 'arm64', 'deployment-complete');
    const fixture = await installedUpgradeFixture(undefined, true, [
      { archive: legacy.archive, release: { expected: legacy.expected, policy: legacy.policy } },
      { archive: native.path, release: { expected: native.expected, policy: native.policy } },
    ], true);
    const { registration, upgradePreview, args, current, root, dataRoot } = fixture;
    const cli = createFirstInstallCli({ ...registration, upgradePreview });
    const pointer = join(root, 'current');
    const service = join(dataRoot, 'service.sqlite');
    const currentBytes = readFileSync(pointer);
    const serviceDigest = sha256(readFileSync(service));
    const preview = await cli.run(args);
    expect(preview).toMatchObject({ status: 'preview', code: 'UPGRADE_PREVIEW', exitCode: 0,
      upgradePreview: { currentSelectionSha256: current.sha256, currentPackageSha256: legacy.expected.packageSha256,
        packageSha256: native.expected.packageSha256, activationAuthorized: false } });
    expect(preview).toEqual(await fixture.cli.run(args));
    expect(await cli.run([...args, '--execute', '--operation', 'upgrade'])).toMatchObject({ status: 'unavailable' });

    const misplaced = createFirstInstallCli({ ...registration, dataRoot: join(root, 'data'), upgradePreview });
    expect(await misplaced.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
    renameSync(join(root, 'lima'), join(root, 'retained-guest'));
    directory(root, 'lima');
    expect(await cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
    expect(readFileSync(join(root, 'retained-guest', 'existing-data'), 'utf8')).toBe('preserve');
    expect(readFileSync(pointer)).toEqual(currentBytes);
    expect(sha256(readFileSync(service))).toBe(serviceDigest);
  }, 120_000);

test.skipIf(inputs.length === 0)('installed upgrade previews a pinned signed successor from the confirmed generation', async () => {
  const fixture = await installedUpgradeFixture();
  const { cli, args, current, expected, targetSchema, dataRoot, root } = fixture;
  const pointer = join(root, 'current');
  const before = { pointer: node(pointer), current: sha256(readFileSync(pointer)),
    history: readdirSync(join(root, 'history')).sort(), releases: readdirSync(join(root, 'releases')),
    data: readdirSync(join(root, 'data')), service: sha256(readFileSync(join(dataRoot, 'service.sqlite'))) };
  const preview = await cli.run(args);
  expect(preview).toMatchObject({ status: 'preview', code: 'UPGRADE_PREVIEW', exitCode: 0,
    upgradePreview: { currentGenerationId: 'one', currentSelectionSha256: current.sha256,
      currentSchema: current.order.generation.schema, targetSchema,
      packageSha256: expected.packageSha256, planSha256: expect.stringMatching(/^[a-f0-9]{64}$/), activationAuthorized: false } });
  expect(await cli.run(args)).toEqual(preview);
  expect(await cli.run([...args, '--execute', '--operation', 'upgrade'])).toMatchObject({
    status: 'unavailable', code: 'RELEASE_REGISTRATION_REQUIRED', exitCode: 3,
  });
  expect({ pointer: node(pointer), current: sha256(readFileSync(pointer)),
    history: readdirSync(join(root, 'history')).sort(), releases: readdirSync(join(root, 'releases')),
    data: readdirSync(join(root, 'data')), service: sha256(readFileSync(join(dataRoot, 'service.sqlite'))) }).toEqual(before);
}, 90_000);

test.skipIf(inputs.length === 0).each(['databasePath', 'credentialDirectory'] as const)(
  'installed upgrade refuses a mismatched registered %s', async field => {
    const { cli, args } = await installedUpgradeFixture(field);
    expect(await cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
  }, 90_000);

test.skipIf(inputs.length === 0).each(['before', 'after'] as const)(
  'installed upgrade refuses an owner accessor installed %s the read callback', async timing => {
    const { cli, args, owner, hooks } = await installedUpgradeFixture();
    let accessorCalls = 0;
    const original = owner.withExclusiveReadRoot;
    hooks[timing] = () => { Object.defineProperty(owner, 'withExclusiveReadRoot', {
      get() { accessorCalls++; return original; },
    }); };
    expect(await cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
    expect(accessorCalls).toBe(0);
  }, 90_000);

test.skipIf(inputs.length === 0)('installed upgrade blocks while the selected pointer is pending', async () => {
  const { cli, args, root, e } = await installedUpgradeFixture();
  const history = join(root, 'history');
  const marker = readdirSync(history).find(name => name.endsWith('.durable'))!;
  unlinkSync(join(history, marker));
  expect(await cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
  expect(node(join(root, 'current'))).toEqual(node(join(history, 'install.json')));
  expect(readdirSync(join(root, 'releases'))).toEqual([e.releases[0].expected.packageSha256]);
}, 90_000);

test.skipIf(inputs.length === 0)('installed upgrade rejects a substituted signed successor', async () => {
  const { cli, args, root, e, expected } = await installedUpgradeFixture();
  const packages = join(root, 'packages');
  cpSync(join(packages, e.releases[0].expected.packageSha256 + '.json'), join(packages, expected.packageSha256 + '.json'));
  expect(await cli.run(args)).toMatchObject({ status: 'blocked', code: 'UPGRADE_PREVIEW_BLOCKED' });
  expect(readdirSync(join(root, 'releases'))).toEqual([e.releases[0].expected.packageSha256]);
}, 90_000);

test.skipIf(inputs.length === 0)('reads a completed signed generation through its genuine recursive derived owner', async () => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  await store.select(h.signed(store.order('install', null, 'one')));
  let expired!: ExclusiveRuntimeStaging;
  await leased(h.owner, async parent => {
    const child = deriveRuntimeStaging(parent, h.root);
    expired = child;
    const state = await createGenerationReader(h.e, child).observe('install');
    expect(state.current?.order.operationId).toBe('install');
    expect(state.pending).toBeNull();
    await leased(child, async nested => {
      const grandchild = deriveRuntimeStaging(nested, h.root);
      expect((await createGenerationReader(h.e, grandchild).observe('install')).current).toEqual(state.current);
    }, true);
    const forged = { withExclusiveReadRoot: child.withExclusiveReadRoot };
    await expect(createGenerationReader(h.e, forged).observe('install')).rejects.toThrow();
    const unrelated = host();
    await expect(createGenerationReader(unrelated.e, child).observe()).rejects.toThrow();
  }, true);
  await expect(createGenerationReader(h.e, expired).observe('install')).rejects.toThrow();
}, 120_000);

test.skipIf(inputs.length === 0)('keeps a genuine derived selection uncertain when a class signer drifts', async () => {
  const h = await nativeHost();
  let getterCalls = 0, signatures = 0;
  class Signer {
    async signRecord(bytes: Uint8Array) {
      expect(this).toBe(signer);
      signatures++;
      const original = Signer.prototype.signRecord;
      Object.defineProperty(this, 'signRecord', { configurable: true, get() { getterCalls++; return original; } });
      return h.signer.signRecord(bytes);
    }
  }
  const signer = new Signer();
  await leased(h.owner, async parent => {
    const derived = deriveRuntimeStaging(parent, h.root);
    const store = createGenerationStore(h.e, derived, signer);
    const envelope = h.signed(store.order('install', null, 'one'));
    await expect(store.select(envelope)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'install' });
    expect(signatures).toBe(1);
    expect(getterCalls).toBe(0);
    expect(lstatSync(join(h.root, '.selection-install')).size).toBe(0);
    expect(readdirSync(join(h.root, 'history'))).toEqual([]);
  }, true);
}, 120_000);

test.skipIf(inputs.length === 0)('stops the real generation release verifier when its parent owner returns early', async () => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  await store.select(h.signed(store.order('initial', null, 'one')));
  const module = h.runtimeModuleUrl;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const e=JSON.parse(process.argv[1]);
    const archive=join(e.root,'packages',e.generations[0].packageSha256+'.json');
    let start, resume, released=false, lateReads=0, opens=0;
    const entered=new Promise(resolve=>start=resolve);
    const continuing=new Promise(resolve=>resume=resolve);
    const original=fs.promises.open;
    fs.promises.open=async function(path,...args) {
      const handle=await Reflect.apply(original,this,[path,...args]);
      if(path===archive && ++opens===1) {
        const read=handle.read;
        handle.read=async function(...values){if(released) lateReads++;return Reflect.apply(read,this,values);};
        start(); await continuing;
      }
      return handle;
    };
    syncBuiltinESMExports();
    const {createGenerationReader}=await import(${JSON.stringify(module)});
    const owner={async withExclusiveReadRoot(read){const pending=read(e.root);pending.catch(()=>{});await entered;released=true;setImmediate(resume);}};
    await assert.rejects(createGenerationReader(e,owner).observe());
    assert.equal(opens,1);
    assert.equal(lateReads,0);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(h.e)],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}, 120_000);

test.skipIf(inputs.length === 0)('stops generation file writes when the owner exits during a signed history read', async () => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const initial = await store.select(h.signed(store.order('initial', null, 'one')));
  const upgrade = h.signed(store.order('upgrade', initial.current!.sha256, 'two'));
  const rival = h.signed(store.order('rival', initial.current!.sha256, 'three'));
  const privateKey = h.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const module = h.runtimeModuleUrl;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { sign } from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const e=JSON.parse(process.argv[1]), envelope=process.argv[2], key=process.argv[3], rival=process.argv[4];
    const record=join(e.root,'history','initial.json');
    let start, resume, armed=false, intercepted=false, released=false, lateWrites=0;
    const entered=new Promise(resolve=>start=resolve);
    const continuing=new Promise(resolve=>resume=resolve);
    const originalOpen=fs.promises.open, originalWrite=fs.writeFileSync;
    fs.promises.open=async function(path,...args) {
      const handle=await Reflect.apply(originalOpen,this,[path,...args]);
      if(path===record && armed && !intercepted) {
        intercepted=true;
        const close=handle.close;
        handle.close=async function(...values){const result=await Reflect.apply(close,this,values);start();await continuing;return result;};
      }
      return handle;
    };
    fs.writeFileSync=function(...args){if(armed && released) lateWrites++;return Reflect.apply(originalWrite,this,args);};
    syncBuiltinESMExports();
    const {createGenerationStore,createGenerationReader}=await import(${JSON.stringify(module)});
    const owner={async withExclusiveReadRoot(read){const pending=read(e.root);pending.catch(()=>{});await entered;released=true;setImmediate(resume);}};
    const signer={async signRecord(bytes){armed=true;return sign(null,bytes,key).toString('base64');}};
    const failure=await createGenerationStore(e,owner,signer).select(envelope).catch(error=>error);
    assert(intercepted && released);
    assert.equal(lateWrites,0);
    assert.equal(failure.code,'GENERATION_SELECTION_UNCERTAIN');
    const scratch=join(e.root,'.selection-upgrade');
    const before=fs.lstatSync(scratch,{bigint:true});
    assert.equal(before.size,0n);
    const owner2={async withExclusiveReadRoot(read){return await read(e.root);}};
    const readback=await createGenerationReader(e,owner2).observe('upgrade').catch(error=>error);
    assert.equal(readback.code,'GENERATION_SELECTION_UNCERTAIN');
    const repeated=await createGenerationStore(e,owner2,signer).select(envelope).catch(error=>error);
    assert.equal(repeated.code,'GENERATION_SELECTION_UNCERTAIN');
    const competing=await createGenerationStore(e,owner2,signer).select(rival).catch(error=>error);
    assert.equal(competing.code,'GENERATION_SELECTION_UNCERTAIN');
    assert.equal(competing.operationId,'upgrade');
    const global=await createGenerationReader(e,owner2).observe().catch(error=>error);
    assert.equal(global.code,'GENERATION_SELECTION_UNCERTAIN');
    assert.equal(global.operationId,'upgrade');
    const after=fs.lstatSync(scratch,{bigint:true});
    assert.equal(after.ino,before.ino);assert.equal(after.size,before.size);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(h.e), upgrade, privateKey, rival],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const readback = `
    import assert from 'node:assert/strict';
    import { fstatSync, lstatSync } from 'node:fs';
    import { createGenerationReader } from ${JSON.stringify(module)};
    const e=JSON.parse(process.argv[1]), lock=process.argv[2];
    const owner={async withExclusiveReadRoot(read){
      const check=()=>{const a=fstatSync(3,{bigint:true}),b=lstatSync(lock,{bigint:true});
        assert.equal(a.dev,b.dev);assert.equal(a.ino,b.ino);};
      check();try{return await read(e.root);}finally{check();}
    }};
    const reader=createGenerationReader(e,owner);
    await assert.rejects(reader.observe('upgrade'),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    await assert.rejects(reader.observe(),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    process.stdout.write('public-only uncertain');
  `;
  const fd = openSync(h.lock, 'wx', 0o600);
  try {
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', readback,
      JSON.stringify(h.e), h.lock], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 60_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe('public-only uncertain');
    expect(lstatSync(join(h.root, '.selection-upgrade')).size).toBe(0);
  } finally { closeSync(fd); unlinkSync(h.lock); }
}, 120_000);

test.skipIf(inputs.length === 0).each(['file', 'directory', 'symlink'] as const)(
  'preserves a foreign %s at the reserved selection scratch name', async kind => {
  const h = await nativeHost();
  const bootstrap = createGenerationStore(h.e, h.owner, h.signer);
  const first = await bootstrap.select(h.signed(bootstrap.order('initial', null, 'one')));
  const scratch = join(h.root, '.selection-foreign');
  const sentinel = join(h.fixture, 'foreign-sentinel');
  writeFileSync(sentinel, 'outside-content', { mode: 0o600 });
  if (kind === 'file') writeFileSync(scratch, 'foreign-content', { mode: 0o600 });
  if (kind === 'directory') { mkdirSync(scratch, { mode: 0o700 }); writeFileSync(join(scratch, 'sentinel'), 'directory-content'); }
  if (kind === 'symlink') symlinkSync(sentinel, scratch);
  const before = lstatSync(scratch, { bigint: true });
  const history = readdirSync(join(h.root, 'history')).sort();
  let signatures = 0;
  const signer = { async signRecord(bytes: Uint8Array) { signatures++; return h.signer.signRecord(bytes); } };
  const store = createGenerationStore(h.e, h.owner, signer);
  const reader = createGenerationReader(h.e, h.owner);
  await expect(reader.observe('foreign')).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'foreign' });
  await expect(reader.observe()).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'foreign' });
  for (const id of ['foreign', 'other']) {
    await expect(store.select(h.signed(store.order(id, first.current!.sha256, 'two'))))
      .rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'foreign' });
  }
  const after = lstatSync(scratch, { bigint: true });
  expect([after.dev, after.ino, after.mode, after.size]).toEqual([before.dev, before.ino, before.mode, before.size]);
  if (kind === 'file') expect(readFileSync(scratch, 'utf8')).toBe('foreign-content');
  if (kind === 'directory') expect(readFileSync(join(scratch, 'sentinel'), 'utf8')).toBe('directory-content');
  if (kind === 'symlink') expect(readlinkSync(scratch)).toBe(sentinel);
  expect(readFileSync(sentinel, 'utf8')).toBe('outside-content');
  expect(readdirSync(join(h.root, 'history')).sort()).toEqual(history);
  expect(signatures).toBe(0);
}, 120_000);

test.skipIf(inputs.length === 0)('preserves both inodes when an owned selection scratch is replaced during signing', async () => {
  const h = await nativeHost();
  const bootstrap = createGenerationStore(h.e, h.owner, h.signer);
  const first = await bootstrap.select(h.signed(bootstrap.order('initial', null, 'one')));
  const scratch = join(h.root, '.selection-upgrade');
  const retained = join(h.fixture, 'retained-original-scratch');
  let original: ReturnType<typeof node> | undefined;
  let signatures = 0;
  const signer = { async signRecord(bytes: Uint8Array) {
    signatures++;
    original = node(scratch);
    renameSync(scratch, retained);
    writeFileSync(scratch, 'foreign-replacement', { mode: 0o600 });
    return h.signer.signRecord(bytes);
  } };
  const store = createGenerationStore(h.e, h.owner, signer);
  const envelope = h.signed(store.order('upgrade', first.current!.sha256, 'two'));
  const history = readdirSync(join(h.root, 'history')).sort();
  await expect(store.select(envelope)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  expect(signatures).toBe(1);
  expect(node(retained)).toEqual(original);
  expect(lstatSync(retained).size).toBe(0);
  const foreign = node(scratch);
  expect(foreign).not.toEqual(original);
  expect(readFileSync(scratch, 'utf8')).toBe('foreign-replacement');
  await expect(createGenerationReader(h.e, h.owner).observe('upgrade'))
    .rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  await expect(store.select(envelope)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  await expect(store.select(h.signed(store.order('other', first.current!.sha256, 'three'))))
    .rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  expect(signatures).toBe(1);
  expect(node(scratch)).toEqual(foreign);
  expect(node(retained)).toEqual(original);
  expect(readFileSync(scratch, 'utf8')).toBe('foreign-replacement');
  expect(lstatSync(retained).size).toBe(0);
  expect(readdirSync(join(h.root, 'history')).sort()).toEqual(history);
}, 120_000);

test.skipIf(inputs.length === 0).each(['signer-instance', 'signer-prototype', 'owner-instance', 'owner-prototype'] as const)(
  'rejects a class-backed %s accessor installed during a real signature', async kind => {
  const h = await nativeHost();
  let getterCalls = 0, signatures = 0;
  class Owner {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      expect(this).toBe(owner);
      return Reflect.apply(h.owner.withExclusiveReadRoot<T>, h.owner, [read]);
    }
  }
  class Signer {
    async signRecord(bytes: Uint8Array) {
      expect(this).toBe(signer);
      signatures++;
      const object = kind.startsWith('owner') ? (kind.endsWith('instance') ? owner : Owner.prototype)
        : (kind.endsWith('instance') ? signer : Signer.prototype);
      const key = kind.startsWith('owner') ? 'withExclusiveReadRoot' : 'signRecord';
      const original = kind.startsWith('owner') ? Owner.prototype.withExclusiveReadRoot : Signer.prototype.signRecord;
      Object.defineProperty(object, key, { configurable: true, get() { getterCalls++; return original; } });
      return h.signer.signRecord(bytes);
    }
  }
  const owner = new Owner(), signer = new Signer();
  const store = createGenerationStore(h.e, owner, signer);
  const envelope = h.signed(store.order('install', null, 'one'));
  await expect(store.select(envelope)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'install' });
  expect(signatures).toBe(1);
  expect(getterCalls).toBe(0);
  expect(readdirSync(join(h.root, 'history'))).toEqual([]);
  const scratch = join(h.root, '.selection-install');
  const before = node(scratch);
  expect(lstatSync(scratch).size).toBe(0);
  await expect(createGenerationReader(h.e, h.owner).observe('install'))
    .rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'install' });
  await expect(store.select(envelope)).rejects.toThrow();
  expect(getterCalls).toBe(0);
  expect(node(scratch)).toEqual(before);
  expect(lstatSync(scratch).size).toBe(0);
  expect(readdirSync(join(h.root, 'history'))).toEqual([]);
}, 120_000);

test.skipIf(inputs.length === 0)('retains the original class owner and signer receivers for a real selection', async () => {
  const h = await nativeHost();
  let ownerCalls = 0, signatures = 0;
  class Owner {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      expect(this).toBe(owner); ownerCalls++;
      return Reflect.apply(h.owner.withExclusiveReadRoot<T>, h.owner, [read]);
    }
  }
  class Signer {
    async signRecord(bytes: Uint8Array) { expect(this).toBe(signer); signatures++; return h.signer.signRecord(bytes); }
  }
  for (const method of [Owner.prototype.withExclusiveReadRoot, Signer.prototype.signRecord]) {
    for (const key of ['call', 'bind']) Object.defineProperty(method, key, { get() { throw Error('callable metadata accessed'); } });
  }
  const owner = new Owner(), signer = new Signer();
  const store = createGenerationStore(h.e, owner, signer);
  const result = await store.select(h.signed(store.order('install', null, 'one')));
  expect(result.current?.order.operationId).toBe('install');
  expect(result.pending).toBeNull();
  expect(ownerCalls).toBeGreaterThan(0);
  expect(signatures).toBe(2);
}, 120_000);

test.skipIf(inputs.length === 0).each(['owner', 'signer'] as const)(
  'preserves a pending visible selection when class %s changes during completion signing', async kind => {
  const h = await nativeHost();
  let getters = 0, signatures = 0;
  class Owner {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      expect(this).toBe(owner);
      return Reflect.apply(h.owner.withExclusiveReadRoot<T>, h.owner, [read]);
    }
  }
  class Signer {
    async signRecord(bytes: Uint8Array) {
      expect(this).toBe(signer);
      signatures++;
      if (signatures === 2) {
        const target = kind === 'owner' ? owner : signer;
        const key = kind === 'owner' ? 'withExclusiveReadRoot' : 'signRecord';
        const original = kind === 'owner' ? Owner.prototype.withExclusiveReadRoot : Signer.prototype.signRecord;
        Object.defineProperty(target, key, { configurable: true, get() { getters++; return original; } });
      }
      return h.signer.signRecord(bytes);
    }
  }
  const owner = new Owner(), signer = new Signer();
  const store = createGenerationStore(h.e, owner, signer);
  const envelope = h.signed(store.order('install', null, 'one'));
  await expect(store.select(envelope)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'install' });
  expect(signatures).toBe(2);
  expect(getters).toBe(0);
  const history = readdirSync(join(h.root, 'history')).sort();
  expect(history).toEqual(['install.json']);
  const current = node(join(h.root, 'current'));
  const observed = await createGenerationReader(h.e, h.owner).observe('install');
  expect(observed.current?.order.operationId).toBe('install');
  expect(observed.pending?.order.operationId).toBe('install');
  await expect(store.select(envelope)).rejects.toThrow();
  expect(signatures).toBe(2);
  expect(getters).toBe(0);
  expect(node(join(h.root, 'current'))).toEqual(current);
  expect(readdirSync(join(h.root, 'history')).sort()).toEqual(history);
}, 120_000);

test.skipIf(inputs.length === 0)('keeps a created scratch uncertain when open acknowledgement is lost', async () => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const first = await store.select(h.signed(store.order('initial', null, 'one')));
  const envelope = h.signed(store.order('upgrade', first.current!.sha256, 'two'));
  const module = h.runtimeModuleUrl;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const e=JSON.parse(process.argv[1]), envelope=process.argv[2], lock=process.argv[3];
    const scratch=join(e.root,'.selection-upgrade');
    const open=fs.openSync;
    let attempts=0, signatures=0;
    fs.openSync=function(path,...args){
      const fd=Reflect.apply(open,this,[path,...args]);
      if(path===scratch){attempts++;fs.closeSync(fd);throw Error('lost acknowledgement after actual exclusive create');}
      return fd;
    };
    syncBuiltinESMExports();
    const {createGenerationStore,createGenerationReader}=await import(${JSON.stringify(module)});
    const owner={async withExclusiveReadRoot(read){const fd=fs.openSync(lock,'wx',0o600);
      try{return await read(e.root);}finally{fs.closeSync(fd);fs.unlinkSync(lock);}}};
    const signer={async signRecord(){signatures++;throw Error('must not sign');}};
    const store=createGenerationStore(e,owner,signer);
    await assert.rejects(store.select(envelope),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    const before=fs.lstatSync(scratch,{bigint:true});
    assert.equal(before.size,0n);
    await assert.rejects(createGenerationReader(e,owner).observe('upgrade'),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    await assert.rejects(store.select(envelope),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    const after=fs.lstatSync(scratch,{bigint:true});
    assert.equal(after.ino,before.ino);assert.equal(after.size,before.size);
    assert.equal(attempts,1);assert.equal(signatures,0);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(h.e), envelope, h.lock],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}, 120_000);

test.skipIf(inputs.length === 0).each(['visible', 'completion'] as const)(
  'stops generation %s processing when the parent exits during history read', async phase => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const first = await store.select(h.signed(store.order('initial', null, 'one')));
  const envelope = h.signed(store.order('upgrade', first.current!.sha256, 'two'));
  const privateKey = h.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const module = h.runtimeModuleUrl;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { sign } from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const e=JSON.parse(process.argv[1]), envelope=process.argv[2], key=process.argv[3], phase=process.argv[4];
    const record=join(e.root,'history','upgrade.json'), current=join(e.root,'current');
    let start,resume,released=false,renamed=false,intercepted=false,signatures=0,lateSignatures=0,lateReads=0,lateLinks=0;
    const entered=new Promise(resolve=>start=resolve), continuing=new Promise(resolve=>resume=resolve);
    const originalOpen=fs.promises.open, originalRename=fs.renameSync, originalLstat=fs.lstatSync, originalLink=fs.linkSync;
    fs.promises.open=async function(path,...args){
      const handle=await Reflect.apply(originalOpen,this,[path,...args]);
      if(path===record && !intercepted && renamed && signatures===(phase==='visible'?1:2)){
        intercepted=true;
        const close=handle.close;
        handle.close=async function(...values){const result=await Reflect.apply(close,this,values);start();await continuing;return result;};
      }
      return handle;
    };
    fs.renameSync=function(from,to){const result=Reflect.apply(originalRename,this,[from,to]);if(to===current)renamed=true;return result;};
    fs.lstatSync=function(path,...args){if(released && path===current)lateReads++;return Reflect.apply(originalLstat,this,[path,...args]);};
    fs.linkSync=function(from,to){if(released && String(to).endsWith('.durable'))lateLinks++;return Reflect.apply(originalLink,this,[from,to]);};
    syncBuiltinESMExports();
    const {createGenerationStore,createGenerationReader}=await import(${JSON.stringify(module)});
    const owner={async withExclusiveReadRoot(read){const pending=read(e.root);pending.catch(()=>{});await entered;released=true;setImmediate(resume);}};
    const signer={async signRecord(bytes){if(released)lateSignatures++;signatures++;return sign(null,bytes,key).toString('base64');}};
    const failure=await createGenerationStore(e,owner,signer).select(envelope).catch(error=>error);
    assert(intercepted && released && renamed);
    assert.equal(failure.code,'GENERATION_SELECTION_UNCERTAIN');
    assert.equal(lateSignatures,0);assert.equal(lateReads,0);assert.equal(lateLinks,0);
    assert.equal(signatures,phase==='visible'?1:2);
    fs.lstatSync=originalLstat;syncBuiltinESMExports();
    const owner2={async withExclusiveReadRoot(read){return await read(e.root);}};
    const reader=createGenerationReader(e,owner2);
    const observed=await reader.observe('upgrade');
    assert.equal(observed.current.order.operationId,'upgrade');
    assert.equal(observed.pending.order.operationId,'upgrade');
    const before=fs.readdirSync(join(e.root,'history')).sort();
    await assert.rejects(createGenerationStore(e,owner2,signer).select(envelope),{code:'GENERATION_SELECTION_UNCERTAIN',operationId:'upgrade'});
    assert.deepEqual(fs.readdirSync(join(e.root,'history')).sort(),before);
    assert.equal(signatures,phase==='visible'?1:2);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(h.e), envelope, privateKey, phase],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}, 120_000);

test.skipIf(inputs.length === 0)('selects both signed releases and preserves post-upgrade writes across readback and replay', async () => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const install = h.signed(store.order('install', null, 'one'));
  const first = await store.select(install);
  expect(first.current?.order.generation).toEqual(h.e.generations[0]);
  const pointer = join(h.root, 'current');
  const oldNode = node(pointer);
  expect(oldNode).toEqual(node(join(h.root, 'history/install.json')));
  await expect(store.select(h.signed(store.order('INSTALL', first.current!.sha256, 'two')))).rejects.toThrow();
  const upgrade = h.signed(store.order('upgrade', first.current!.sha256, 'two'));
  const rival = h.signed(store.order('rival', first.current!.sha256, 'two'));
  const lockFd = openSync(h.lock, 'wx', 0o600);
  try { await expect(store.select(upgrade)).rejects.toMatchObject({ code: 'EEXIST' }); }
  finally { closeSync(lockFd); unlinkSync(h.lock); }
  h.hooks.after = () => { throw Error('lost controller acknowledgement'); };
  await expect(store.select(upgrade)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  delete h.hooks.after;
  const newNode = node(pointer);
  expect(newNode).toEqual(node(join(h.root, 'history/upgrade.json')));
  expect(newNode).not.toEqual(oldNode);
  expect(node(join(h.root, 'history/install.json'))).toEqual(oldNode);
  const upgradedDatabasePath = join(h.root, 'data', h.e.generations[1].id, 'service.sqlite');
  const upgradedDatabase = new DatabaseSync(upgradedDatabasePath);
  try {
    upgradedDatabase.prepare('insert into generation_marker values (?)').run('post-upgrade-write');
  } finally {
    upgradedDatabase.close();
  }
  const state = await store.observe('install');
  expect(state.current?.order.generation).toEqual(h.e.generations[1]);
  expect(state.historical).toEqual(first.current);
  expect(state.pending).toBeNull();
  for (const g of h.e.generations) {
    const db = new DatabaseSync(join(h.root, 'data', g.id, 'service.sqlite'), { readOnly: true });
    try { expect(db.prepare('select id from generation_marker where id = ?').get(g.id)?.id).toBe(g.id); } finally { db.close(); }
  }
  await expect(store.select(rival)).rejects.toThrow();
  await expect(store.select(h.signed(store.order('back', state.current!.sha256, 'one')))).rejects.toThrow();
  expect(await store.select(install)).toEqual(state);
  expect((await store.select(upgrade)).current).toEqual(state.current);
  expect(node(pointer)).toEqual(newNode);
  const reopenedDatabase = new DatabaseSync(upgradedDatabasePath, { readOnly: true });
  try {
    expect(reopenedDatabase.prepare('select id from generation_marker where id = ?').get('post-upgrade-write')?.id)
      .toBe('post-upgrade-write');
  } finally {
    reopenedDatabase.close();
  }
  const historyNames = readdirSync(join(h.root, 'history'));
  expect(historyNames.filter(name => name.endsWith('.json')).sort()).toEqual(['install.json', 'upgrade.json']);
  expect(historyNames.filter(name => name.endsWith('.durable'))).toHaveLength(2);

  // A fresh ordinary Node process gets a separately provisioned public registration,
  // read access only, and an inherited descriptor for the fixture parent's held lock.
  const enrollment = join(h.fixture, 'enrollment.json');
  writeFileSync(enrollment, JSON.stringify(h.e), { mode: 0o600 });
  const code = `
    import assert from 'node:assert/strict';
    import { fstatSync, lstatSync, readFileSync } from 'node:fs';
    import { createGenerationReader } from ${JSON.stringify(h.runtimeModuleUrl)};
    const [registration, lock] = process.argv.slice(1);
    const e = JSON.parse(readFileSync(registration));
    assert.equal(process.permission.has('fs.write', e.root), false);
    const owner = { async withExclusiveReadRoot(read) {
      const validate = () => {
        const a = fstatSync(3, { bigint: true }), b = lstatSync(lock, { bigint: true });
        assert.equal(a.dev, b.dev); assert.equal(a.ino, b.ino);
      };
      validate(); try { return await read(e.root); } finally { validate(); }
    } };
    console.log(JSON.stringify(await createGenerationReader(e, owner).observe('install')));
  `;
  const fd = openSync(h.lock, 'wx', 0o600);
  try {
    const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-child-process', '--input-type=module',
      '-e', code, enrollment, h.lock], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd], cwd: h.fixture });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(state);
  } finally { closeSync(fd); unlinkSync(h.lock); }
  // A copied signed record stays foreign even if current and history are replaced together.
  const retainedRecord = join(h.root, 'history/upgrade.json');
  const originalRecord = join(h.fixture, 'original-history');
  const originalPointer = join(h.fixture, 'original-current');
  renameSync(retainedRecord, originalRecord);
  renameSync(pointer, originalPointer);
  cpSync(originalRecord, retainedRecord);
  linkSync(retainedRecord, pointer);
  await expect(store.observe()).rejects.toThrow('GENERATION_BINDING_INVALID');
  await expect(store.select(rival)).rejects.toThrow('GENERATION_BINDING_INVALID');
  expect(node(pointer)).toEqual(node(retainedRecord));
  unlinkSync(pointer);
  unlinkSync(retainedRecord);
  renameSync(originalRecord, retainedRecord);
  renameSync(originalPointer, pointer);
  // Lose acknowledgement of the actual durable history link before the pointer rename.
  const interrupted = h.signed(store.order('interrupted', state.current!.sha256, 'three'));
  const failSync = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { sign } from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    import { createGenerationStore } from ${JSON.stringify(h.runtimeModuleUrl)};
    const [registration, envelope, lock] = process.argv.slice(1);
    const e = JSON.parse(fs.readFileSync(registration));
    const sync = fs.fsyncSync;
    let lost = false;
    fs.fsyncSync = fd => {
      sync(fd);
      if (String(fs.fstatSync(fd, { bigint: true }).ino) === e.stores.history.inode) {
        lost = true; throw Error('acknowledgement lost after actual history fsync');
      }
    };
    syncBuiltinESMExports();
    const owner = { async withExclusiveReadRoot(read) {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { return await read(e.root); } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
    } };
    const key = fs.readFileSync(0);
    const signer = { async signRecord(bytes) { return sign(null, bytes, key).toString('base64'); } };
    await assert.rejects(createGenerationStore(e, owner, signer).select(envelope), { code: 'GENERATION_SELECTION_UNCERTAIN' });
    assert(lost);
  `;
  const interruptedProcess = spawnSync(process.execPath, ['--input-type=module', '-e', failSync, enrollment, interrupted, h.lock],
    { encoding: 'utf8', input: h.privateKey.export({ format: 'pem', type: 'pkcs8' }) });
  expect(interruptedProcess.status, interruptedProcess.stderr).toBe(0);
  const pending = await store.observe('interrupted');
  expect(pending.current).toEqual(state.current);
  expect(pending.historical).toBeNull();
  expect(pending.pending?.order.generation).toEqual(h.e.generations[2]);
  await expect(store.select(interrupted)).rejects.toThrow();
  expect(node(pointer)).toEqual(newNode);
  expect(node(join(h.root, '.selection-interrupted'))).toEqual(node(join(h.root, 'history/interrupted.json')));
  const dbPath = join(h.root, 'data/two/service.sqlite');
  renameSync(dbPath, dbPath + '.original');
  cpSync(dbPath + '.original', dbPath);
  await expect(store.observe()).rejects.toThrow();
  unlinkSync(dbPath);
  renameSync(dbPath + '.original', dbPath);
  const file = join(h.root, 'releases', h.e.generations[1].packageSha256, 'deploy/Caddyfile');
  writeFileSync(file, 'replacement');
  await expect(store.observe()).rejects.toThrow();
  expect(node(pointer)).toEqual(newNode);
  expect(node(join(h.root, 'history/install.json'))).toEqual(oldNode);
}, 180_000);


test.skipIf(inputs.length === 0).each(['owner-before-fsync', 'confirmation-before-history-fsync'] as const)(
  'reconciles a real rename across %s failure without repeating publication', async fault => {
  const h = await nativeHost();
  const store = createGenerationStore(h.e, h.owner, h.signer);
  const first = await store.select(h.signed(store.order('install', null, 'one')));
  const upgrade = h.signed(store.order('upgrade', first.current!.sha256, 'two'));
  const enrollment = join(h.fixture, 'enrollment.json');
  writeFileSync(enrollment, JSON.stringify(h.e), { mode: 0o600 });
  const product = h.runtimeModuleUrl;
  const writer = `
    import assert from 'node:assert/strict';
    import { sign } from 'node:crypto';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createGenerationStore } from ${JSON.stringify(product)};
    const [registration, lock, envelope, fault] = process.argv.slice(1);
    const e = JSON.parse(fs.readFileSync(registration));
    const key = fs.readFileSync(0);
    const owner = { async withExclusiveReadRoot(read) {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { return await read(e.root); } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
    } };
    const sync = fs.fsyncSync, rename = fs.renameSync, link = fs.linkSync;
    const counts = { renames: 0, links: 0, syncs: 0, signatures: 0 };
    let failed = false;
    fs.renameSync = (from, to) => { rename(from, to); if (to === e.root + '/current') counts.renames++; };
    fs.linkSync = (from, to) => { link(from, to); counts.links++; };
    fs.fsyncSync = fd => {
      counts.syncs++;
      const inode = String(fs.fstatSync(fd, { bigint: true }).ino);
      const ownerBarrier = fault === 'owner-before-fsync' && inode === e.rootNode.inode;
      const receiptBarrier = fault === 'confirmation-before-history-fsync' && inode === e.stores.history.inode && counts.links === 2;
      if (ownerBarrier || receiptBarrier) {
        assert.equal(counts.renames, 1);
        failed = true;
        throw Error('before actual ' + fault);
      }
      sync(fd);
    };
    syncBuiltinESMExports();
    const signer = { async signRecord(bytes) { counts.signatures++; return sign(null, bytes, key).toString('base64'); } };
    const store = createGenerationStore(e, owner, signer);
    await assert.rejects(store.select(envelope), { code: 'GENERATION_SELECTION_UNCERTAIN' });
    assert(failed);
    assert.equal(counts.renames, 1);
    const before = { ...counts };
    if (fault === 'owner-before-fsync') {
      await assert.rejects(store.select(envelope), { code: 'GENERATION_SELECTION_UNCERTAIN' });
    } else {
      const observed = await store.select(envelope);
      assert.equal(observed.pending, null);
      assert.equal(observed.current.order.operationId, 'upgrade');
    }
    assert.deepEqual(counts, before);
  `;
  const write = spawnSync(process.execPath, ['--input-type=module', '-e', writer, enrollment, h.lock, upgrade, fault],
    { encoding: 'utf8', input: h.privateKey.export({ format: 'pem', type: 'pkcs8' }) });
  expect(write.status, write.stderr).toBe(0);
  const pointer = join(h.root,'current');
  const visible = node(pointer);
  expect(visible).toEqual(node(join(h.root,'history/upgrade.json')));
  const read = `
    import assert from 'node:assert/strict';
    import { readFileSync, fstatSync, lstatSync } from 'node:fs';
    import { createGenerationReader } from ${JSON.stringify(product)};
    const [registration,lock] = process.argv.slice(1);
    const e = JSON.parse(readFileSync(registration));
    assert.equal(process.permission.has('fs.write', e.root), false);
    const owner = { async withExclusiveReadRoot(use) {
      const held = fstatSync(3,{bigint:true});
      const guard = () => {
        const named = lstatSync(lock,{bigint:true});
        assert.equal(named.ino,held.ino); assert.equal(named.dev,held.dev);
      };
      guard(); try { return await use(e.root); } finally { guard(); }
    } };
    console.log(JSON.stringify(await createGenerationReader(e,owner).observe('upgrade')));
  `;
  const fd = openSync(h.lock, 'wx', 0o600);
  try {
    const child = spawnSync(process.execPath, ['--permission','--allow-fs-read=*','--allow-child-process','--input-type=module','-e',read,enrollment,h.lock],
      {encoding:'utf8',stdio:['ignore','pipe','pipe',fd]});
    expect(child.status,child.stderr).toBe(0);
    const state = JSON.parse(child.stdout);
    expect(state.current.order.generation.id).toBe('two');
    if (fault === 'owner-before-fsync') {
      expect(state.pending?.sha256).toBe(state.current.sha256);
      expect(state.historical).toBeNull();
    } else {
      expect(state.pending).toBeNull();
      expect(state.historical).toEqual(state.current);
    }
  } finally { closeSync(fd); unlinkSync(h.lock); }
  const history = join(h.root, 'history');
  if (fault === 'confirmation-before-history-fsync') {
    // A valid visible confirmation proves the earlier pointer barrier. Its own
    // directory entry can still disappear; retain uncertainty if it does.
    const markers = readdirSync(history).filter(name => name.endsWith('.durable'));
    const oldName = markers.find(name => name.startsWith('install.'))!;
    const newName = markers.find(name => name.startsWith('upgrade.'))!;
    const marker = join(history, newName);
    expect(node(marker)).toEqual(visible);
    const held = join(h.fixture, 'held-confirmation');
    renameSync(marker, held);
    cpSync(held, marker);
    await expect(store.observe('upgrade')).rejects.toThrow();
    unlinkSync(marker);
    const crossed = join(history, oldName.replace('install.', 'upgrade.'));
    renameSync(held, crossed);
    await expect(store.observe('upgrade')).rejects.toThrow();
    unlinkSync(crossed);
  }
  const before = readdirSync(history).sort();
  await expect(store.select(upgrade)).rejects.toMatchObject({ code: 'GENERATION_SELECTION_UNCERTAIN', operationId: 'upgrade' });
  const uncertain = await store.observe('upgrade');
  expect(uncertain.pending?.sha256).toBe(uncertain.current?.sha256);
  expect(uncertain.historical).toBeNull();
  await expect(store.select(h.signed(store.order('later', uncertain.current!.sha256, 'three')))).rejects.toThrow();
  expect(readdirSync(history).sort()).toEqual(before);
  expect(node(pointer)).toEqual(visible);
}, 120_000);
