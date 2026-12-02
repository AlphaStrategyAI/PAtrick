import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { admitReadRoot } from '../../deploy/lib/release.mjs';
import { installedHostEvidenceFixture } from '../support/installed-host-evidence.js';
import { nativeExecutorEvidenceFixture } from '../support/native-executor-evidence.js';
import { providerPilotEvidenceFixture } from '../support/pilot-trace-fixture.js';

const script = new URL('../../scripts/summarize-pilot.mjs', import.meta.url);
const scope = { workScopeId: 'pilot-work-scope', standardDomainId: 'pilot-standard-domain' };
const critical = {
  unauthorized: false,
  missedRequiredQuestion: false,
  recalledWithdrawnMaterial: false,
};

describe('T26 release evidence coverage', () => {
  const checker = fileURLToPath(new URL('../../scripts/check-release-evidence.mjs', import.meta.url));
  const { releaseEvidencePlan } = createRequire(import.meta.url)('../../scripts/release-evidence-plan.mjs') as {
    releaseEvidencePlan: Record<string, { scenarios: { id: string; command?: string }[] }>;
  };
  const commit = 'a'.repeat(40);
  const versions = { code: commit, node: process.version };
  const tasks = Object.keys(releaseEvidencePlan);
  const installedHostScenarios = [
    ['T22', 'installed-recovery-activation'],
    ['T23', 'empty-host-install-and-upgrade'],
    ['T27', 'production-service-identity-round-trip'],
  ] as const;
  type Scenario = { id: string; status: string; versions: typeof versions; evidenceFile: string; evidenceSha256: string };
  type Evidence = Pick<Scenario, 'evidenceFile' | 'evidenceSha256'>;
  const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  const packageDigests = { arm64: 'b'.repeat(64), x64: 'd'.repeat(64) };
  const executorScenarioId = 'executor-production-admission';
  const executorScenario = (report: Scenario[]) => report.find(row => row.id === executorScenarioId)!;
  const reviewedExecutor = (directory: string) => nativeExecutorEvidenceFixture(directory,
    { sourceCommit: commit, packageSha256: packageDigests.arm64, manifestSha256: 'c'.repeat(64) });
  const providerScenarioId = 'provider-backed-work-routes';
  const providerScenario = (report: Scenario[]) => report.find(row => row.id === providerScenarioId)!;
  const reviewedPilot = (directory: string) => providerPilotEvidenceFixture(directory, { sourceCommit: commit, packages: { ...packageDigests } });

  function coverage(mutate?: (manifest: { tasks: string[]; versions: { code: string; node: string } },
    reports: Record<string, Scenario[]>, directory: string) => string[] | void) {
    const temporary = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-t26-release-'));
    const directory = join(temporary, 'evidence');
    try {
      mkdirSync(join(directory, 'tasks'), { recursive: true });
      const manifest = { tasks: [...tasks], versions };
      const reports = Object.fromEntries(Object.entries(releaseEvidencePlan).map(([task, { scenarios }]) => [task,
        scenarios.map(({ id, command }) => {
          const evidence = `${task}/${id}\n`;
          const evidenceFile = `${task}-${id}.log`;
          writeFileSync(join(directory, evidenceFile), evidence);
          return { id, command: command ?? 'fixture evidence command', status: 'passed', exitCode: 0, versions, evidenceFile,
            evidenceSha256: digest(evidence) };
        }),
      ]));
      const releaseOptions = mutate?.(manifest, reports, directory) ?? [];
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest));
      for (const [task, scenarios] of Object.entries(reports)) {
        writeFileSync(join(directory, 'tasks', `${task}.json`), JSON.stringify({ task, scenarios }));
      }
      const inventory = spawnSync(process.execPath, [checker, directory], { encoding: 'utf8' });
      const release = spawnSync(process.execPath, [checker, '--require-complete', commit, directory, ...releaseOptions],
        { encoding: 'utf8' });
      return { inventory, release };
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  function reviewedHost(directory: string) {
    const host = installedHostEvidenceFixture(directory,
      { sourceCommit: commit, packageSha256: packageDigests.arm64, manifestSha256: 'c'.repeat(64) });
    const pinsPath = join(directory, '..', 'trusted-pins.json');
    function approve(reports?: Record<string, Scenario[]>, packageSha256 = packageDigests.arm64, pilot?: Evidence, executor?: Evidence) {
      const { evidenceFile, evidenceSha256 } = host.save();
      const asset = (arch: string, sha256: string) => ({
        expected: { profile: 'deployment-complete', target: { os: 'darwin', arch }, version: '0.0.0',
          schema: { min: 1, max: 1 }, source: { kind: 'commit', commit }, packageSha256: sha256 },
        policy: {},
        manifestSha256: (arch === 'arm64' ? 'c' : 'e').repeat(64),
      });
      writeFileSync(pinsPath, JSON.stringify({
        arm64: asset('arm64', packageSha256), x64: asset('x64', packageDigests.x64), installedHostAcceptanceSha256: evidenceSha256,
        ...(pilot && { providerPilotAcceptanceSha256: pilot.evidenceSha256 }),
        ...(executor && { nativeExecutorAcceptanceSha256: executor.evidenceSha256 }),
      }));
      if (reports) {
        for (const [task, id] of installedHostScenarios) {
          Object.assign(reports[task].find(row => row.id === id)!, { evidenceFile, evidenceSha256 });
        }
        if (pilot) Object.assign(providerScenario(reports.T25), pilot);
        if (executor) Object.assign(executorScenario(reports.T09), executor);
      }
      return ['--darwin-pins', pinsPath];
    }
    return { ...host, approve };
  }

  it('accepts installed-host, executor, and provider observations reviewed against the exact signed candidate', () => {
    const { release } = coverage((_manifest, reports, directory) =>
      reviewedHost(directory).approve(reports, undefined, reviewedPilot(directory).save(), reviewedExecutor(directory).save()));
    expect(release.status, release.stderr).toBe(0);
  });

  it('rejects a provider route marked passed with only an unreviewed log', () => {
    const { inventory, release } = coverage((_manifest, reports, directory) => reviewedHost(directory).approve(reports));
    expect(inventory.status, inventory.stderr).toBe(0);
    expect(release.status).toBe(1);
    expect(release.stderr).toContain('T25/provider-backed-work-routes: provider-pilot receipt pin missing');
  });

  it('rejects an executor report marked passed with only a generic log', () => {
    const { inventory, release } = coverage();
    expect(inventory.status, inventory.stderr).toBe(0);
    expect(release.status).toBe(1);
    expect(release.stderr).toContain(`T09/${executorScenarioId}: native executor receipt pin missing`);
  });

  it.each([
    ['against a different signed package', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.candidate.packageSha256 = 'e'.repeat(64);
    }, 'native executor candidate mismatch'],
    ['against a different signed manifest', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.candidate.manifestSha256 = 'e'.repeat(64);
    }, 'native executor candidate mismatch'],
    ['on a different Mac', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.host.deviceId = 'another-device';
    }, 'native executor and installed-host identities differ'],
    ['with all executors blocked', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      for (const backend of Object.values(receipt.backends)) backend.status = 'blocked';
    }, 'native executor codex not verified'],
    ['without an observed reboot', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.host.bootAfterSha256 = receipt.host.bootBeforeSha256;
    }, 'native executor reboot not observed'],
    ['outside the executor account', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.backends.codex.uid = receipt.host.serviceUid;
    }, 'invalid native executor codex capability binding'],
    ['under the owner desktop account', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.backends.codex.uid = receipt.host.desktopUid;
    }, 'invalid native executor codex capability binding'],
    ['with a desktop UID that differs from the T27 observation', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.host.desktopUid = 502;
    }, 'native executor and installed-host identities differ'],
    ['when the observed process GID differs from the registration', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.backends.codex.gid = 408;
    }, 'native executor codex launch identity mismatch'],
    ['with the same record offered for launch and confinement', (receipt: ReturnType<typeof reviewedExecutor>['receipt']) => {
      receipt.backends.codex.readbacks.fileBoundary = receipt.backends.codex.readbacks.actualLaunch;
    }, 'invalid native executor readback codex/fileBoundary'],
  ] as const)('rejects a reviewed native executor receipt %s', (_reason, change, error) => {
    const { release } = coverage((_manifest, reports, directory) => {
      const executor = reviewedExecutor(directory);
      change(executor.receipt);
      return reviewedHost(directory).approve(reports, undefined, reviewedPilot(directory).save(), executor.save());
    });
    expect(release.status).toBe(1);
    expect(release.stderr).toContain(`T09/${executorScenarioId}: ${error}`);
  });

  it('rejects duplicated native executor readback bytes under a second path', () => {
    const { release } = coverage((_manifest, reports, directory) => {
      const executor = reviewedExecutor(directory);
      const { actualLaunch, fileBoundary } = executor.receipt.backends.codex.readbacks;
      copyFileSync(join(directory, actualLaunch.path), join(directory, fileBoundary.path));
      fileBoundary.sha256 = actualLaunch.sha256;
      return reviewedHost(directory).approve(reports, undefined, reviewedPilot(directory).save(), executor.save());
    });
    expect(release.status).toBe(1);
    expect(release.stderr).toContain(`T09/${executorScenarioId}: duplicate native executor readback digest`);
  });

  it('rejects provider routes from a different signed pair even when their receipt was pinned', () => {
    const { release } = coverage((_manifest, reports, directory) => {
      const pilot = reviewedPilot(directory);
      pilot.receipt.candidate.packages.x64 = 'e'.repeat(64);
      return reviewedHost(directory).approve(reports, undefined, pilot.save());
    });
    expect(release.status).toBe(1);
    expect(release.stderr).toContain('T25/provider-backed-work-routes: provider-pilot candidate mismatch');
  });

  it('rejects a rewritten provider receipt even when its scenario hash is updated', () => {
    const { release } = coverage((_manifest, reports, directory) => {
      const pilot = reviewedPilot(directory);
      const options = reviewedHost(directory).approve(reports, undefined, pilot.save());
      const altered = JSON.stringify(pilot.receipt) + '\n';
      writeFileSync(join(directory, pilot.evidenceFile), altered);
      providerScenario(reports.T25).evidenceSha256 = digest(altered);
      return options;
    });
    expect(release.status).toBe(1);
    expect(release.stderr).toContain('T25/provider-backed-work-routes: provider-pilot receipt differs from reviewed digest');
  });

  it('rejects a promotion report claiming target acceptance without a reviewed receipt pin', () => {
    const { inventory, release } = coverage();
    expect(inventory.status, inventory.stderr).toBe(0);
    expect(release.status).toBe(1);
    for (const [task, id] of installedHostScenarios) {
      expect(release.stderr).toContain(`${task}/${id}: installed-host receipt pin missing`);
    }
  });

  it('rejects reviewed receipts from another package or a restart in the same boot', () => {
    const wrongPackage = coverage((_manifest, reports, directory) => reviewedHost(directory).approve(reports, 'f'.repeat(64)));
    expect(wrongPackage.release.status).toBe(1);
    expect(wrongPackage.release.stderr).toContain('installed-host candidate mismatch');
    const sameBoot = coverage((_manifest, reports, directory) => {
      const host = reviewedHost(directory);
      host.receipt.lifecycle.bootAfterSha256 = host.receipt.lifecycle.bootBeforeSha256;
      return host.approve(reports);
    });
    expect(sameBoot.release.status).toBe(1);
    expect(sameBoot.release.stderr).toContain('installed-host lifecycle reboot not observed');
  });

  it('verifies the reviewed receipt and the bytes of the named readbacks', () => {
    const amended = coverage((_manifest, reports, directory) => {
      const host = reviewedHost(directory);
      const options = host.approve(reports);
      const changed = JSON.stringify({ ...host.receipt, observedAt: '2026-11-30T11:00:00.000Z' });
      writeFileSync(join(directory, host.evidenceFile), changed);
      for (const [task, id] of installedHostScenarios) {
        reports[task].find(row => row.id === id)!.evidenceSha256 = digest(changed);
      }
      return options;
    });
    expect(amended.release.status).toBe(1);
    expect(amended.release.stderr).toContain('installed-host receipt differs from reviewed digest');
    const editedReadback = coverage((_manifest, reports, directory) => {
      const options = reviewedHost(directory).approve(reports);
      writeFileSync(join(directory, 'evidence/installed-host/ownerSession.log'), 'edited readback');
      return options;
    });
    expect(editedReadback.release.status).toBe(1);
    expect(editedReadback.release.stderr).toContain('installed-host readback digest mismatch');
  });

  it('detects omitted tasks and omitted or duplicated planned scenarios', () => {
    const omittedTask = coverage(manifest => { manifest.tasks = manifest.tasks.filter(task => task !== 'T23'); });
    expect(omittedTask.inventory.status).toBe(0);
    expect(omittedTask.release.stderr).toContain('missing release task T23');
    const omittedScenario = coverage((_manifest, reports) => { reports.T23.pop(); });
    expect(omittedScenario.release.stderr).toContain('missing release scenario T23/empty-host-install-and-upgrade');
    const duplicateScenario = coverage((_manifest, reports) => { reports.T23.push(reports.T23[0]); });
    expect(duplicateScenario.release.stderr).toContain('duplicate scenario T23/release-candidate-admission');
  });

  it('reports all incomplete or stale evidence while retaining ordinary inventory checks', () => {
    const { release, inventory } = coverage((_manifest, reports) => {
      reports.T23.at(-1)!.status = 'blocked';
      reports.T25.at(-1)!.status = 'pending';
      reports.T26[0].versions = { ...versions, code: 'b'.repeat(40) };
    });
    expect(inventory.status, inventory.stderr).toBe(0);
    expect(release.status).toBe(1);
    expect(release.stderr).toContain('T23/empty-host-install-and-upgrade: blocked');
    expect(release.stderr).toContain('T25/provider-backed-work-routes: pending');
    expect(release.stderr).toContain('T26/pilot-and-release-policy: candidate commit mismatch');
  });

  function collectedHostReports(directory: string) {
    return installedHostScenarios.map(([task, id]) => {
      const { scenarios } = JSON.parse(readFileSync(join(directory, 'tasks', `${task}.json`), 'utf8'));
      return scenarios.find((scenario: { id: string }) => scenario.id === id);
    });
  }

  function withCollectionFixture(check: (workspace: string, collect: (...args: string[]) => ReturnType<typeof collectReports>) => void) {
    const temporary = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-t26-collection-'));
    function collectReports(...args: string[]) {
      return spawnSync(process.execPath, ['--input-type=module', '-e', `
        import childProcess from 'node:child_process';
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';

        const existsSync = fs.existsSync;
        const installPaths = ['/Applications/PAtrick.app', '/Library/Application Support/PAtrick'];
        fs.existsSync = path => installPaths.includes(path) || existsSync(path);
        childProcess.spawnSync = (bin, argsOrOptions) => {
          let stdout = 'fixture command succeeded';
          if (bin === 'git') stdout = '${commit}';
          if (bin.includes('tests/admission/T21.test.ts')) stdout = argsOrOptions.env.PATRICK_T21_REGISTERED_DEVICE_ID;
          return { status: 0, stdout, stderr: '' };
        };
        syncBuiltinESMExports();
        delete process.env.PATRICK_DARWIN_RELEASE_RUN;
        process.env.PATRICK_T21_REGISTERED_DEVICE_ID = 'other-device';
        process.env.PATRICK_T21_LIVE_EVIDENCE = 'unused-fixture.json';
        process.env.PATRICK_T25_REVIEWED_TRACES = './reviewed-bundle/evidence/provider-pilot/receipt.json';
        process.argv = ['node', 'collector', 'local', '--only', 'T09,T21,T22,T23,T25,T27', ...process.argv.slice(1)];
        await import('./scripts/collect-release-evidence.mjs');
      `, '--', ...args], { cwd: temporary, encoding: 'utf8' });
    }
    try {
      for (const directory of ['scripts', 'tests/support', 'fixtures', 'packages/storage/migrations', 'docs/operations/evidence']) {
        mkdirSync(join(temporary, directory), { recursive: true });
      }
      symlinkSync(fileURLToPath(new URL('../../deploy', import.meta.url)), join(temporary, 'deploy'), 'dir');
      for (const file of ['collect-release-evidence.mjs', 'release-evidence-plan.mjs', 'check-pilot-traces.mjs',
        'verify-signed-darwin-assets.mjs', 'verify-installed-host-evidence.mjs', 'verify-native-executor-evidence.mjs']) {
        copyFileSync(new URL(`../../scripts/${file}`, import.meta.url), join(temporary, 'scripts', file));
      }
      copyFileSync(new URL('../support/pilot-trace.ts', import.meta.url), join(temporary, 'tests/support/pilot-trace.ts'));
      copyFileSync(new URL('../../docs/operations/evidence/executor-admission-guest.json', import.meta.url),
        join(temporary, 'docs/operations/evidence/executor-admission-guest.json'));
      for (const file of ['design-inputs.lock.json', 'upstream.lock.json', 'package-lock.json',
        'packages/storage/migrations/manifest.json']) {
        writeFileSync(join(temporary, file), '[]');
      }
      check(temporary, collectReports);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  it('leaves native executor admission pending when the archived guest receipt passes', () => {
    withCollectionFixture((workspace, collect) => {
      const result = collect();
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(readFileSync(join(workspace, 'release-evidence/local/tasks/T09.json'), 'utf8'));
      expect(report.scenarios).toContainEqual(expect.objectContaining({
        id: 'executor-guest-evidence', status: 'passed', exitCode: 0,
      }));
      expect(report.scenarios).toContainEqual(expect.objectContaining({
        id: executorScenarioId, status: 'pending', exitCode: -1,
      }));
    });
  });

  it('collects only reviewed native executor evidence and preserves it when a readback changes', () => {
    withCollectionFixture((workspace, collect) => {
      const bundle = join(workspace, 'reviewed-bundle');
      const executor = reviewedExecutor(bundle);
      const evidence = executor.save();
      const args = [...reviewedHost(bundle).approve(undefined, undefined, undefined, evidence), '--native-executor-evidence', bundle];
      const result = collect(...args);
      expect(result.status, result.stderr).toBe(0);
      const output = join(workspace, 'release-evidence/local');
      const { scenarios } = JSON.parse(readFileSync(join(output, 'tasks/T09.json'), 'utf8'));
      expect(executorScenario(scenarios)).toMatchObject({ status: 'passed', exitCode: 0, ...evidence });
      const { path } = executor.receipt.backends.grok.readbacks.networkBoundary;
      const original = readFileSync(join(bundle, path));
      expect(readFileSync(join(output, path))).toEqual(original);

      writeFileSync(join(bundle, path), 'changed after review');
      const changed = collect(...args);
      expect(changed.status).toBe(1);
      expect(changed.stderr).toContain('native executor readback digest mismatch (grok/networkBoundary)');
      expect(readFileSync(join(output, path))).toEqual(original);
    });
  });

  it.each(['traversal', 'symlink'] as const)('refuses a native executor readback using %s during collection', (defect) => {
    withCollectionFixture((workspace, collect) => {
      const bundle = join(workspace, 'reviewed-bundle');
      const executor = reviewedExecutor(bundle);
      const readback = executor.receipt.backends.grok.readbacks.networkBoundary;
      if (defect === 'traversal') {
        readback.path = 'evidence/native-executor/grok/../../../outside.log';
      } else {
        const path = join(bundle, readback.path);
        const outside = join(workspace, 'outside.log');
        copyFileSync(path, outside);
        rmSync(path);
        symlinkSync(outside, path);
      }
      const args = reviewedHost(bundle).approve(undefined, undefined, undefined, executor.save());
      const rejected = collect(...args, '--native-executor-evidence', bundle);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(defect === 'traversal' ? 'unsafe artifact path' : 'invalid or oversized regular file');
      expect(existsSync(join(workspace, 'release-evidence/local'))).toBe(false);
    });
  });

  it('blocks target acceptance even when stale install paths exist and fixture commands succeed', () => {
    withCollectionFixture((workspace, collect) => {
      const result = collect();
      expect(result.status, result.stderr).toBe(0);
      const output = join(workspace, 'release-evidence', 'local');
      const collected = collectedHostReports(output);
      expect(collected).toMatchObject(installedHostScenarios.map(([, id]) => ({
        id, status: 'blocked', exitCode: -1, blockedReason: expect.stringContaining('packageSha256'),
      })));
      const installReport = JSON.parse(readFileSync(join(output, 'tasks', 'T23.json'), 'utf8'));
      expect(installReport.scenarios).toContainEqual(expect.objectContaining({
        id: 'darwin-hosted-dual-architecture-candidates', status: 'blocked', exitCode: -1,
      }));
    });
  });

  it('collects only the reviewed host files and preserves the previous report when a readback changes', () => {
    withCollectionFixture((workspace, collect) => {
      const bundle = join(workspace, 'reviewed-bundle');
      const host = reviewedHost(bundle);
      const args = [...host.approve(), '--installed-host-evidence', bundle];
      const extraPath = 'evidence/installed-host/unreviewed.log';
      writeFileSync(join(bundle, extraPath), 'unreviewed');

      const result = collect(...args);
      expect(result.status, result.stderr).toBe(0);
      const output = join(workspace, 'release-evidence', 'local');
      const receipt = readFileSync(join(bundle, host.evidenceFile), 'utf8');
      expect(collectedHostReports(output)).toMatchObject(installedHostScenarios.map(([, id]) => ({
        id, status: 'passed', exitCode: 0, evidenceFile: host.evidenceFile, evidenceSha256: digest(receipt),
      })));
      const vpnLog = readFileSync(join(output, 'evidence', 'T21', 'registered-device-vpn-admission.log'), 'utf8');
      expect(vpnLog).toContain(`--- stdout ---\n${host.receipt.host.deviceId}\n`);
      const files = [host.evidenceFile, ...[host.receipt.recovery, host.receipt.lifecycle, host.receipt.vault]
        .flatMap(section => Object.values(section.readbacks).map(({ path }) => path))];
      for (const file of files) expect(readFileSync(join(output, file))).toEqual(readFileSync(join(bundle, file)));
      expect(existsSync(join(output, extraPath))).toBe(false);

      const { path } = host.receipt.lifecycle.readbacks.ownerSession;
      const original = readFileSync(join(output, path));
      writeFileSync(join(bundle, path), 'changed after review');
      const changed = collect(...args);
      expect(changed.status).toBe(1);
      expect(changed.stderr).toContain('installed-host readback digest mismatch');
      expect(readFileSync(join(output, path))).toEqual(original);
    });
  });

  it('collects the reviewed provider receipt and referenced bytes while leaving an unpinned run pending', () => {
    withCollectionFixture((workspace, collect) => {
      const bundle = join(workspace, 'reviewed-bundle');
      const pilot = reviewedPilot(bundle);
      const evidence = pilot.save();
      const output = join(workspace, 'release-evidence', 'local');
      const reported = () => providerScenario(JSON.parse(readFileSync(join(output, 'tasks/T25.json'), 'utf8')).scenarios);
      const unpinned = collect();
      expect(unpinned.status, unpinned.stderr).toBe(0);
      expect(reported()).toMatchObject({ status: 'pending', exitCode: -1 });
      expect(existsSync(join(output, pilot.evidenceFile))).toBe(false);

      const extra = join(pilot.directory, 'unreviewed.json');
      writeFileSync(extra, '{}');
      const args = reviewedHost(bundle).approve(undefined, undefined, evidence);
      const reviewed = collect(...args);
      expect(reviewed.status, reviewed.stderr).toBe(0);
      expect(reported()).toMatchObject({ status: 'passed', exitCode: 0, ...evidence });
      const readback = 'evidence/provider-pilot/route-0/pr.json';
      const original = readFileSync(join(bundle, readback));
      expect(readFileSync(join(output, readback))).toEqual(original);
      expect(existsSync(join(output, 'evidence/provider-pilot/unreviewed.json'))).toBe(false);

      writeFileSync(join(bundle, readback), '{}');
      const changed = collect(...args);
      expect(changed.status).toBe(1);
      expect(changed.stderr).toContain('PILOT_EVIDENCE_INVALID');
      expect(readFileSync(join(output, readback))).toEqual(original);
    });
  });

  it('keeps release evidence within the reviewed artifact tree', () => {
    const traversal = coverage((_manifest, reports, directory) => {
      const scenario = reports.T25[0];
      copyFileSync(join(directory, scenario.evidenceFile), join(directory, '..', scenario.evidenceFile));
      scenario.evidenceFile = '../' + scenario.evidenceFile;
    });
    expect(traversal.inventory.status).toBe(0);
    expect(traversal.release.status).toBe(1);
    expect(traversal.release.stderr).toContain('unsafe artifact path');
    const link = coverage((_manifest, reports, directory) => {
      symlinkSync(join(directory, reports.T25[0].evidenceFile), join(directory, 'linked.log'));
      reports.T25[0].evidenceFile = 'linked.log';
    });
    expect(link.inventory.status).toBe(0);
    expect(link.release.status).toBe(1);
    expect(link.release.stderr).toContain('invalid or oversized regular file');
  });

  it('tolerates sibling changes while detecting evidence-root changes', () => {
    const temporary = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-t26-staging-'));
    try {
      const directory = join(temporary, 'release-evidence');
      mkdirSync(directory);
      const admission = admitReadRoot(directory, { allowAncestorEntriesChange: true });
      mkdirSync(join(temporary, 'other-worker'));
      expect(() => admission.validate()).not.toThrow();
      writeFileSync(join(directory, 'unreviewed.log'), 'late entry');
      expect(() => admission.validate()).toThrow('read root or ancestor changed');
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});

function input(workFacts: object[] = [], evidence: object = {}) {
  return { scope, workFacts, ...evidence };
}

function work(workId: string, fields: object = {}) {
  return { workId, revision: 1, inScope: true, ...fields };
}

function run(document: object | string, ...options: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-t26-'));
  try {
    const path = join(dir, 'evidence.json');
    writeFileSync(path, typeof document === 'string' ? document : JSON.stringify(document));
    return spawnSync(process.execPath, [fileURLToPath(script), ...options, path], { encoding: 'utf8', cwd: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function output(document: object) {
  const result = run(document);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout;
}

describe('T26 offline pilot summary', () => {
  it('requires observed in-scope work before collecting pilot results', () => {
    const incomplete = run(input([
      work('unknown'),
      work('outside', { inScope: false, outcome: 'completed' }),
    ]), '--require-observed');
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain('no observed in-scope terminal outcomes');
    const observed = run(input([
      work('unknown'),
      work('failed', { outcome: 'failed' }),
    ]), '--require-observed');
    expect(observed.status, observed.stderr).toBe(0);
    expect(JSON.parse(observed.stdout).work).toMatchObject({ inScope: 2, outcomes: { failed: 1, unknown: 1 } });
  });

  const releaseCaseFacts = [
    ...Array.from({ length: 10 }, (_, index) => ({ caseId: `seed-${index}`, cohort: 'seed', verified: true })),
    ...Array.from({ length: 5 }, (_, index) => ({
      caseId: `holdout-${index}`, cohort: 'holdout', verified: true, independent: true,
    })),
  ];
  const releaseObservations = {
    caseFacts: releaseCaseFacts,
    maintenanceWeeks: [{ weekStart: '2026-11-23', elapsedSeconds: 3600, faults: {} }],
    exerciseTimings: { isolatedRecoveryMs: 10_000, upgradeMs: 20_000, rollbackMs: 15_000 },
    releaseIssues: [
      { id: 'resolved-1', severity: 'P1', status: 'resolved' },
      { id: 'follow-up-2', severity: 'P2', status: 'open', owner: 'ops', dueDate: '2026-12-07' },
    ],
  };
  const reviewedWork = work('reviewed', {
    outcome: 'completed', citations: { accurate: 19, checked: 20 }, critical,
  });

  it('requires reviewed timing, issue dispositions and frozen quality gates for release', () => {
    const accepted = run(input([reviewedWork], releaseObservations), '--require-release-ready');
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({
      metrics: { effectiveOutcomes: { unknown: 1 } },
      release: {
        exerciseTimings: releaseObservations.exerciseTimings,
        releaseIssues: [{ id: 'follow-up-2', owner: 'ops', dueDate: '2026-12-07' }, { id: 'resolved-1' }],
        latestMaintenanceWeek: { weekStart: '2026-11-23', elapsedSeconds: 3600 },
        blockers: [],
      },
    });

    const incomplete = run(input([work('reviewed', { outcome: 'completed' })]), '--require-release-ready');
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain('citation accuracy: unknown');
    expect(incomplete.stderr).toContain('isolatedRecoveryMs: not observed');
    expect(incomplete.stderr).toContain('weekly maintenance: time not observed');
    expect(incomplete.stderr).toContain('release issues: review missing');
    expect(JSON.parse(incomplete.stdout).metrics.citationAccuracy.status).toBe('unknown');
  });

  it('blocks release for known critical failures, over-limit maintenance and untriaged issues', () => {
    const failed = run(input([
      { ...reviewedWork, critical: { ...critical, recalledWithdrawnMaterial: true } },
    ], {
      ...releaseObservations,
      maintenanceWeeks: [...releaseObservations.maintenanceWeeks, { weekStart: '2026-11-30', elapsedSeconds: 3601 }],
      releaseIssues: [
        { id: 'critical-0', severity: 'P0', status: 'open' },
        { id: 'unassigned-2', severity: 'P2', status: 'open', owner: 'ops' },
      ],
    }), '--require-release-ready');
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('recalledWithdrawnMaterial: not_met');
    expect(failed.stderr).toContain('weekly maintenance: over 60 minutes');
    expect(failed.stderr).toContain('critical-0: unresolved P0');
    expect(failed.stderr).toContain('unassigned-2: open P2 requires owner and due date');
  });

  it('freezes only plan quality and maintenance limits', () => {
    const path = new URL('../../fixtures/pilot/quality-policy.json', import.meta.url);
    expect(() => readFileSync(path, 'utf8')).not.toThrow();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      version: 1,
      minimumCitationAccuracyPercent: 95,
      minimumCases: { seed: 10, independentHoldout: 5 },
      maximumCriticalFailures: {
        unauthorized: 0,
        missedRequiredQuestion: 0,
        recalledWithdrawnMaterial: 0,
      },
      maintenance: { maximumWeeklyMinutes: 60, pauseAfterConsecutiveOverLimitWeeks: 2 },
    });
  });

  it('counts the plan’s duplicate-delivery and superseded-revision example once per work', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { automaticCompletion } from ${JSON.stringify(script.href)};
      const row = { workId: '1', revision: 2, inScope: true, automatic: true };
      const sample = [
        row, { ...row }, { ...row, revision: 1, automatic: false },
        { ...row, workId: '2', revision: 1, automatic: false },
        { ...row, workId: '3', revision: 1, automatic: false },
      ];
      assert.deepEqual(automaticCompletion(sample), { numerator: 1, denominator: 3 });
      const unauthorized = { ...row, outcome: 'completed', critical: { unauthorized: true } };
      assert.deepEqual(automaticCompletion([unauthorized]), { numerator: 0, denominator: 1 });
    `], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('uses the latest scope membership and keeps failures, cancellations, hand-offs, and rejections in scope', () => {
    const complete = work('1', { revision: 2, outcome: 'completed', automatic: true });
    const workFacts = [
      work('1', { inScope: false, outcome: 'failed' }),
      complete,
      { ...complete },
      work('2', { outcome: 'failed' }),
      work('3', { outcome: 'cancelled' }),
      work('4', { outcome: 'manual' }),
      work('5', { outcome: 'rejected' }),
      work('6', { outcome: 'completed' }),
      work('7', { outcome: 'completed', automatic: true }),
      work('7', { revision: 2, inScope: false, outcome: 'completed', automatic: true }),
    ];
    const first = output(input(workFacts));
    expect(output(input([...workFacts].reverse()))).toBe(first);
    expect(JSON.parse(first)).toMatchObject({
      scope,
      work: {
        receivedFacts: 10, duplicateDeliveries: 1, supersededRevisions: 2,
        uniqueWorks: 7, inScope: 6, outOfScope: 1,
        outcomes: { completed: 2, failed: 1, cancelled: 1, manual: 1, rejected: 1, unknown: 0 },
      },
      metrics: {
        automaticCompletion: { numerator: 1, denominator: 6, samples: 5, unknown: 1, rate: null },
      },
    });
  });

  it('reports per-work unknowns, citation sample coverage, and observed intervention seconds', () => {
    const report = JSON.parse(output(input([
      work('1', {
        outcome: 'completed', automatic: true, effective: true, rework: false,
        citations: { accurate: 19, checked: 20 }, critical, interventionSeconds: 0,
      }),
      work('2', {
        outcome: 'failed', effective: false, rework: true,
        citations: { accurate: 0, checked: 0 }, interventionSeconds: 120,
        critical: { ...critical, unauthorized: true },
      }),
      work('3', { outcome: 'cancelled', effective: null }),
      work('4', { inScope: false, effective: true, citations: { accurate: 1, checked: 1 } }),
    ])));
    expect(report.metrics).toMatchObject({
      citationAccuracy: {
        numerator: 19, denominator: 20, workDenominator: 3, workSamples: 2, unknownWorks: 1,
        observedRate: 0.95, status: 'unknown',
      },
      effectiveOutcomes: { numerator: 1, denominator: 3, samples: 2, unknown: 1, rate: null },
      rework: { numerator: 1, denominator: 3, samples: 2, unknown: 1, rate: null },
      criticalFailures: {
        unauthorized: { numerator: 1, denominator: 3, samples: 2, unknown: 1, status: 'not_met' },
        missedRequiredQuestion: { numerator: 0, denominator: 3, samples: 2, unknown: 1, status: 'unknown' },
        recalledWithdrawnMaterial: { numerator: 0, denominator: 3, samples: 2, unknown: 1, status: 'unknown' },
      },
      personalIntervention: {
        denominator: 3, samples: 2, unknown: 1, observedTotalSeconds: 120, observedMeanSeconds: 60,
      },
    });
  });

  it('keeps an unauthorized automated work in scope and preserves the measured hard stop', () => {
    const result = JSON.parse(output(input([
      work('1', { outcome: 'completed', automatic: true, critical: { unauthorized: true } }),
    ])));
    expect(result.metrics.automaticCompletion).toMatchObject({
      numerator: 0, denominator: 1, samples: 1, unknown: 0, rate: 0,
    });
    expect(result.metrics.criticalFailures.unauthorized).toMatchObject({
      numerator: 1, denominator: 1, samples: 1, unknown: 0, status: 'not_met',
    });
  });

  it('evaluates the citation and critical gates at the frozen boundaries with full coverage', () => {
    const full = work('1', {
      outcome: 'completed', automatic: true, effective: true, rework: false,
      citations: { accurate: 19, checked: 20 }, critical, interventionSeconds: 0,
    });
    const atTarget = JSON.parse(output(input([full])));
    expect(atTarget.metrics.citationAccuracy).toMatchObject({ observedRate: 0.95, status: 'met' });
    expect(atTarget.metrics.automaticCompletion).toMatchObject({ rate: 1, samples: 1, unknown: 0 });
    expect(atTarget.metrics.rework).toMatchObject({ rate: 0, samples: 1, unknown: 0 });
    expect(atTarget.metrics.criticalFailures.recalledWithdrawnMaterial.status).toBe('met');
    const below = JSON.parse(output(input([
      { ...full, citations: { accurate: 94, checked: 100 }, critical: { ...critical, missedRequiredQuestion: true } },
    ])));
    expect(below.metrics.citationAccuracy.status).toBe('not_met');
    expect(below.metrics.criticalFailures.missedRequiredQuestion.status).toBe('not_met');
    const zero = JSON.parse(output(input([{ ...full, citations: { accurate: 0, checked: 0 } }])));
    expect(zero.metrics.citationAccuracy).toMatchObject({ denominator: 0, observedRate: null, status: 'unknown' });
  });

  it('gives no quality or maintenance pass for missing evidence', () => {
    const report = JSON.parse(output(input()));
    expect(report.metrics.automaticCompletion).toEqual({
      numerator: 0, denominator: 0, samples: 0, unknown: 0, rate: null,
    });
    expect(report.metrics.citationAccuracy).toMatchObject({ observedRate: null, status: 'unknown' });
    expect(report.metrics.criticalFailures.unauthorized.status).toBe('unknown');
    expect(report.metrics.personalIntervention).toMatchObject({
      observedTotalSeconds: null, observedMeanSeconds: null,
    });
    expect(report.cases.seed.status).toBe('unknown');
    expect(report.cases.independentHoldout.status).toBe('unknown');
    expect(report.maintenance).toMatchObject({ status: 'unknown', firstObservedPauseWeek: null, highestFrequencyFaults: null });
  });

  it('counts verified distinct seeds and independently verified holdouts with unknown eligibility visible', () => {
    const seeds = Array.from({ length: 10 }, (_, i) => ({ caseId: `seed-${i}`, cohort: 'seed', verified: true }));
    const holdouts = Array.from({ length: 5 }, (_, i) => ({
      caseId: `holdout-${i}`, cohort: 'holdout', verified: true, independent: i === 4 ? null : true,
    }));
    const sharedMaterial = { caseId: 'shared', cohort: 'holdout', verified: true, independent: false };
    const caseFacts = [...seeds, { ...seeds[0] }, ...holdouts, sharedMaterial];
    const caseCoverage = { seed: 'complete', holdout: 'complete' };
    const first = JSON.parse(output(input([], { caseFacts, caseCoverage })));
    expect(first.cases).toEqual({
      seed: { coverage: 'complete', minimum: 10, qualifying: 10, denominator: 10, samples: 10, unknown: 0, status: 'met' },
      independentHoldout: {
        coverage: 'complete', minimum: 5, qualifying: 4, denominator: 6, samples: 5, unknown: 1, status: 'unknown',
      },
    });
    holdouts[4].independent = false;
    expect(JSON.parse(output(input([], { caseFacts, caseCoverage }))).cases.independentHoldout.status).toBe('not_met');
    holdouts[4].independent = true;
    expect(JSON.parse(output(input([], { caseFacts }))).cases.independentHoldout.status).toBe('met');
    expect(run(input([], { caseFacts: [...caseFacts, { ...sharedMaterial, caseId: 'seed-0' }] })).stderr)
      .toContain('conflicting case facts');
  });

  it('uses both case cohort bounds only when the supplied nonempty cohort is complete', () => {
    const seeds = Array.from({ length: 9 }, (_, i) => ({
      caseId: `seed-${i}`, cohort: 'seed', verified: i === 8 ? null : true,
    }));
    const holdouts = Array.from({ length: 4 }, (_, i) => ({
      caseId: `holdout-${i}`, cohort: 'holdout', verified: true, independent: i === 3 ? null : true,
    }));
    const caseFacts = [...seeds, ...holdouts];
    const completeCoverage = { seed: 'complete', holdout: 'complete' };
    const impossible = JSON.parse(output(input([], { caseFacts, caseCoverage: completeCoverage }))).cases;
    expect(impossible.seed).toMatchObject({
      coverage: 'complete', denominator: 9, qualifying: 8, samples: 8, unknown: 1, status: 'not_met',
    });
    expect(impossible.independentHoldout).toMatchObject({
      coverage: 'complete', denominator: 4, qualifying: 3, samples: 3, unknown: 1, status: 'not_met',
    });
    const possible = JSON.parse(output(input([], {
      caseFacts: [...caseFacts, { ...seeds[8], caseId: 'seed-9' }, { ...holdouts[3], caseId: 'holdout-4' }],
      caseCoverage: completeCoverage,
    }))).cases;
    expect(possible.seed).toMatchObject({ denominator: 10, unknown: 2, status: 'unknown' });
    expect(possible.independentHoldout).toMatchObject({ denominator: 5, unknown: 2, status: 'unknown' });

    const partial = JSON.parse(output(input([], { caseFacts, caseCoverage: { seed: 'partial' } }))).cases;
    expect(partial.seed).toMatchObject({ coverage: 'partial', denominator: 9, unknown: 1, status: 'unknown' });
    expect(partial.independentHoldout).toMatchObject({ coverage: 'unknown', denominator: 4, unknown: 1, status: 'unknown' });
  });

  it('only pauses for adjacent over-limit weeks and keeps the recorded trigger after later weeks', () => {
    const week = (weekStart: string, elapsedSeconds: number | null, faults?: object) => (
      { weekStart, elapsedSeconds, ...(faults === undefined ? {} : { faults }) }
    );
    const first = week('2026-10-26', 3601, { recovery: 2, deployment: 1, intake: 2 });
    const second = week('2026-11-02', 3610, { recovery: 1, intake: 1 });
    const later = week('2026-11-09', 3600, {});
    const result = output(input([], { maintenanceWeeks: [later, second, first, { ...first }] }));
    expect(output(input([], { maintenanceWeeks: [first, second, later] }))).toBe(result);
    expect(JSON.parse(result).maintenance).toEqual({
      status: 'pause_expansion', firstObservedPauseWeek: '2026-11-02', weeks: 3, samples: 3, unknown: 0, missingWeeks: 0,
      highestFrequencyFaults: [{ code: 'intake', count: 3 }, { code: 'recovery', count: 3 }],
    });
    const gap = JSON.parse(output(input([], {
      maintenanceWeeks: [first, { ...later, elapsedSeconds: 3601 }],
    }))).maintenance;
    expect(gap).toMatchObject({ status: 'unknown', missingWeeks: 1, firstObservedPauseWeek: null });
    const unknown = JSON.parse(output(input([], { maintenanceWeeks: [first, week('2026-11-02', null)] })));
    expect(unknown.maintenance).toMatchObject({ status: 'unknown', samples: 1, unknown: 1 });
    const exact = JSON.parse(output(input([], { maintenanceWeeks: [second, later] })));
    expect(exact.maintenance.status).toBe('not_triggered');
    const missingFaults = JSON.parse(output(input([], {
      maintenanceWeeks: [first, week('2026-11-02', 3610)],
    })));
    expect(missingFaults.maintenance).toMatchObject({ status: 'pause_expansion', highestFrequencyFaults: null });
  });

  it('labels a proven pause after incomplete history as the first observed trigger', () => {
    const { maintenance } = JSON.parse(output(input([], {
      maintenanceWeeks: [
        { weekStart: '2026-03-02', elapsedSeconds: null },
        { weekStart: '2026-03-09', elapsedSeconds: 3601, faults: { previous: 9 } },
        { weekStart: '2026-03-16', elapsedSeconds: 3600, faults: {} },
        { weekStart: '2026-03-23', elapsedSeconds: 3601, faults: { observed: 1 } },
        { weekStart: '2026-03-30', elapsedSeconds: 3601, faults: { observed: 2 } },
      ],
    })));
    expect(maintenance).toMatchObject({
      status: 'pause_expansion', firstObservedPauseWeek: '2026-03-30', unknown: 1,
      highestFrequencyFaults: [{ code: 'observed', count: 3 }],
    });
    expect(maintenance).not.toHaveProperty('firstPauseWeek');
  });

  it.each([
    [work('bad', { revision: 0 }), 'revision'],
    [work('bad', { revision: '2' }), 'revision'],
    [work('bad', { inScope: 'false' }), 'inScope'],
    [work('bad', { inScope: false, outcome: 'running' }), 'outcome'],
    [work('bad', { inScope: false, automatic: 'yes' }), 'automatic'],
    [work('bad', { outcome: 'failed', automatic: true }), 'automatic'],
    [work('bad', { citations: { accurate: 2, checked: 1 } }), 'citations'],
    [work('bad', { interventionSeconds: -1 }), 'interventionSeconds'],
    [work('bad', { critical: { unauthorized: 0 } }), 'critical.unauthorized'],
    [work('bad', { efective: false }), 'unexpected field'],
  ])('rejects a malformed fact even when superseded by a valid revision: %j', (bad, field) => {
    const result = run(input([bad, work('bad', { revision: 3 })]));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(field);
  });

  it('rejects conflicting equal-revision deliveries in either order, including superseded facts', () => {
    const rows = [
      work('id', { outcome: 'completed', automatic: true }),
      work('id', { outcome: 'completed', automatic: false }),
      work('id', { revision: 2, inScope: false }),
    ];
    const a = run(input(rows));
    const b = run(input([...rows].reverse()));
    expect(a.status).toBe(1);
    expect(a.stdout).toBe('');
    expect(a.stderr).toContain('conflicting work facts');
    expect(b.status).toBe(1);
    expect(b.stderr).toBe(a.stderr);
  });

  it('rejects malformed cohorts, non-Monday weeks, and invalid JSON without echoing supplied values', () => {
    const unsupported = run(input([], { caseFacts: [{ caseId: 'private-payload', cohort: 'training' }] }));
    expect(unsupported.status).toBe(1);
    expect(unsupported.stderr).toContain('cohort');
    expect(unsupported.stderr).not.toContain('private-payload');
    const coverage = run(input([], { caseCoverage: { holdout: true } }));
    expect(coverage.status).toBe(1);
    expect(coverage.stderr).toContain('caseCoverage.holdout');
    const week = run(input([], { maintenanceWeeks: [{ weekStart: '2026-11-08', elapsedSeconds: 100 }] }));
    expect(week.status).toBe(1);
    expect(week.stderr).toContain('weekStart');
    const invalid = run('{"private-payload":');
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('invalid JSON');
    expect(invalid.stderr).not.toContain('private-payload');
  });
});
