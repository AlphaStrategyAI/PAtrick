// Collects the release evidence required by docs/plans/PAtrick技术实现计划.md §8.3.
//
// Collection captures the exit code, output, and output SHA-256 of each executed
// evidence command. Installed-host scenarios require a reviewed receipt.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { admitReadRoot, readRegularFile, RELEASE_LIMITS } from '../deploy/lib/release.mjs';
import { providerPilotEvidenceFile, verifyReviewedPilotTraces } from './check-pilot-traces.mjs';
import { productCoverage, releaseEvidencePlan } from './release-evidence-plan.mjs';
import { installedHostEvidenceFile, verifyInstalledHostEvidence } from './verify-installed-host-evidence.mjs';
import { nativeExecutorEvidenceFile, requireSameAcceptanceHost, verifyNativeExecutorEvidence } from './verify-native-executor-evidence.mjs';
import { readDarwinAcceptancePins } from './verify-signed-darwin-assets.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function digestTree(directory, filter = () => true) {
  const entries = [];
  const walk = (current) => {
    for (const name of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(current, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.isFile() && filter(path)) entries.push(`${path.slice(directory.length)}:${sha256(readFileSync(path))}`);
    }
  };
  walk(directory);
  return sha256(entries.join('\n'));
}

function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

function evaluatePrecondition(precondition) {
  if (!precondition) return false;
  switch (precondition.type) {
    case 'env-absent':
      return !process.env[precondition.name];
    case 'json-status': {
      const document = readJson(join(root, precondition.file));
      const actual = precondition.path.split('.').reduce((value, key) => value?.[key], document);
      return actual === precondition.value;
    }
    default:
      throw new Error(`unknown precondition type: ${precondition.type}`);
  }
}

function runCommand(command, env) {
  const startedAt = Date.now();
  const result = spawnSync(command, {
    cwd: root,
    shell: '/bin/zsh',
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const exitCode = typeof result.status === 'number' ? result.status : -1;
  const output = [
    `$ ${command}`,
    `exit=${exitCode} signal=${result.signal ?? 'none'} durationMs=${durationMs}`,
    result.error ? `error=${result.error.message}` : null,
    '--- stdout ---',
    result.stdout ?? '',
    '--- stderr ---',
    result.stderr ?? '',
  ].filter((line) => line !== null).join('\n');
  return { exitCode, output, durationMs };
}

function versionContext() {
  const migrations = readJson(join(root, 'packages/storage/migrations/manifest.json'));
  const npmVersion = spawnSync('npm', ['-v'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  return {
    code: git('rev-parse', 'HEAD'),
    node: process.version,
    npm: npmVersion,
    platform: `${process.platform}-${process.arch}`,
    osRelease: release(),
    schemaRange: '1..1',
    designInputs: sha256(readFileSync(join(root, 'design-inputs.lock.json'))),
    upstream: sha256(readFileSync(join(root, 'upstream.lock.json'))),
    lockfile: sha256(readFileSync(join(root, 'package-lock.json'))),
    migrations: `${migrations.length}:${sha256(readFileSync(join(root, 'packages/storage/migrations/manifest.json')))}`,
    tests: digestTree(join(root, 'tests')),
    fixtures: digestTree(join(root, 'fixtures')),
  };
}

function parseArguments(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { only: { type: 'string' }, 'darwin-pins': { type: 'string' }, 'installed-host-evidence': { type: 'string' },
      'native-executor-evidence': { type: 'string' } },
  });
  const [release] = positionals;
  const { 'darwin-pins': darwinPins, 'installed-host-evidence': installedHostEvidence,
    'native-executor-evidence': nativeExecutorEvidence } = values;
  if (positionals.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(release) || darwinPins === '' ||
    [installedHostEvidence, nativeExecutorEvidence].some(path => path !== undefined && !(darwinPins && path))) {
    throw new Error('usage: node scripts/collect-release-evidence.mjs <release-id> [--only T00,T01] ' +
      '[--darwin-pins <file> [--installed-host-evidence <dir>] [--native-executor-evidence <dir>]]');
  }
  const only = (values.only ?? '').split(',').map(value => value.trim()).filter(Boolean);
  return { release, only, darwinPins, installedHostEvidence, nativeExecutorEvidence };
}

function bundleReader(path) {
  const directory = resolve(path);
  const admission = admitReadRoot(directory, { allowAncestorEntriesChange: true });
  return relative => readRegularFile(join(directory, relative), RELEASE_LIMITS.artifactBytes, admission);
}

const options = parseArguments(process.argv.slice(2));
const evidenceRoot = join(root, 'release-evidence', options.release);
const versions = versionContext();
const tasks = Object.keys(releaseEvidencePlan)
  .filter((task) => options.only.length === 0 || options.only.includes(task))
  .sort();
const approved = options.darwinPins ? await readDarwinAcceptancePins(options.darwinPins) : undefined;
if (approved && approved.source.commit !== versions.code) throw new Error('Darwin pins candidate commit mismatch');
const installedHost = options.installedHostEvidence
  ? await verifyInstalledHostEvidence(bundleReader(options.installedHostEvidence), { ...approved?.hostAcceptance, commit: versions.code })
  : undefined;
const nativeExecutor = options.nativeExecutorEvidence
  ? await verifyNativeExecutorEvidence(bundleReader(options.nativeExecutorEvidence), { ...approved?.nativeExecutorAcceptance, commit: versions.code })
  : undefined;
if (installedHost && nativeExecutor) requireSameAcceptanceHost(nativeExecutor.host, installedHost.host);
const pilotTracePath = process.env.PATRICK_T25_REVIEWED_TRACES;
const providerPilot = tasks.includes('T25') && pilotTracePath && approved?.providerPilotAcceptance
  ? await verifyReviewedPilotTraces(pilotTracePath, { ...approved.providerPilotAcceptance, commit: versions.code })
  : undefined;
const commandEnvironment = {
  ...process.env,
  PATRICK_EVIDENCE_COMMIT: versions.code,
  ...(installedHost && { PATRICK_T21_REGISTERED_DEVICE_ID: installedHost.deviceId }),
};
// The collection runs against a clean checkout: the runtime build refuses an
// overridden working tree, so the report is staged outside the repository and
// only moved into place once every command has run.
const stagingRoot = mkdtempSync(join(tmpdir(), `patrick-release-evidence-${options.release}-`));

mkdirSync(join(stagingRoot, 'tasks'), { recursive: true });

function writeEvidence(path, bytes) {
  const destination = join(stagingRoot, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
}

if (installedHost && tasks.some(task => releaseEvidencePlan[task].scenarios.some(scenario => scenario.installedHostAcceptance))) {
  for (const [path, bytes] of installedHost.files) writeEvidence(path, bytes);
}
if (providerPilot) {
  for (const [path, bytes] of providerPilot) writeEvidence(path, bytes);
}
if (nativeExecutor && tasks.includes('T09')) {
  for (const [path, bytes] of nativeExecutor.files) writeEvidence(path, bytes);
}

const summary = { scenarios: 0, passed: 0, failed: 0, blocked: 0, pending: 0 };
const collectedTasks = [];

for (const task of tasks) {
  const entry = releaseEvidencePlan[task];
  const scenarios = [];
  for (const scenario of entry.scenarios) {
    process.stdout.write(`${task}/${scenario.id} … `);
    const hostReceipt = scenario.installedHostAcceptance && installedHost?.files.get(installedHostEvidenceFile);
    const pilotReceipt = scenario.providerPilotAcceptance && providerPilot?.get(providerPilotEvidenceFile);
    const executorReceipt = scenario.nativeExecutorAcceptance && nativeExecutor?.files.get(nativeExecutorEvidenceFile);
    const receipt = hostReceipt || pilotReceipt || executorReceipt;
    const missingCommand = !scenario.command && !receipt;
    const blocked = (missingCommand && !scenario.providerPilotAcceptance && !scenario.nativeExecutorAcceptance) ||
      evaluatePrecondition(scenario.blockedBy);
    const pending = !blocked && (missingCommand || evaluatePrecondition(scenario.pendingBy));
    const skip = missingCommand || (blocked && scenario.skipWhenBlocked) || (pending && scenario.skipWhenPending);
    const blockedReason = scenario.blockedReason ?? 'prerequisite missing';
    const pendingReason = scenario.pendingReason ?? 'observation not supplied';
    let run;
    if (skip) run = { exitCode: -1, output: blocked ? blockedReason : pendingReason, durationMs: 0 };
    else if (receipt) run = { exitCode: 0, output: receipt, durationMs: 0 };
    else run = runCommand(scenario.command, commandEnvironment);
    const failed = !skip && run.exitCode !== 0;
    const status = failed ? 'failed' : blocked ? 'blocked' : pending ? 'pending' : 'passed';
    summary.scenarios += 1;
    summary[status] += 1;

    const evidenceFile = hostReceipt ? installedHostEvidenceFile : pilotReceipt ? providerPilotEvidenceFile : executorReceipt ? nativeExecutorEvidenceFile
      : join('evidence', task, `${scenario.id}.log`);
    if (!receipt) writeEvidence(evidenceFile, run.output);

    const record = {
      id: scenario.id,
      command: scenario.command ?? (hostReceipt ? 'verifyInstalledHostEvidence' : pilotReceipt ? 'verifyReviewedPilotTraces'
        : executorReceipt ? 'verifyNativeExecutorEvidence' : 'unavailable'),
      kind: scenario.kind,
      exitCode: run.exitCode,
      status,
      versions,
      evidenceFile,
      evidenceSha256: sha256(run.output),
      durationMs: run.durationMs,
    };
    if (scenario.note) record.note = scenario.note;
    if (status === 'blocked') record.blockedReason = blockedReason;
    if (status === 'pending') record.pendingReason = pendingReason;
    scenarios.push(record);
    process.stdout.write(`${status} (exit ${run.exitCode})\n`);
  }
  const clauses = productCoverage.filter((entry) => entry.tasks.includes(task)).map((entry) => entry.id);
  writeFileSync(join(stagingRoot, 'tasks', `${task}.json`), `${JSON.stringify({
    task,
    completedAt: new Date().toISOString(),
    productClauses: clauses,
    scenarios,
  }, null, 2)}\n`);
  collectedTasks.push(task);
}

writeFileSync(join(stagingRoot, 'manifest.json'), `${JSON.stringify({
  release: options.release,
  generatedAt: new Date().toISOString(),
  versions,
  environment: {
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    host: sha256(process.env.HOSTNAME ?? ''),
  },
  tasks: collectedTasks,
  productCoverage,
  summary,
  note: '缺真实能力时标blocked而非passed；豁免与失败保留在本清单中。',
}, null, 2)}\n`);

rmSync(evidenceRoot, { recursive: true, force: true });
mkdirSync(dirname(evidenceRoot), { recursive: true });
try {
  renameSync(stagingRoot, evidenceRoot);
} catch (error) {
  if (error?.code !== 'EXDEV') throw error;
  cpSync(stagingRoot, evidenceRoot, { recursive: true });
  rmSync(stagingRoot, { recursive: true, force: true });
}
console.log(`\nwrote ${collectedTasks.length} task report(s) to release-evidence/${options.release}`);
console.log(`passed ${summary.passed} · failed ${summary.failed} · blocked ${summary.blocked} · pending ${summary.pending}`);
