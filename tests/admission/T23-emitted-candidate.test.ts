import { generateKeyPairSync, randomBytes, sign, verify as verifySignature } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { chmod, chown, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, test as runTest, vi } from 'vitest';
import { applyHostRegistry, planHostRegistry } from '../../deploy/host/registry.js';
import { canonicalize, RELEASE_LIMITS, sha256, verifyRelease } from '../../deploy/lib/release.mjs';
import { createInstalledRootOwner, leased, publishStagedDeployment, readEmittedWriteOutcome, stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate, withPublishedDeployment, withStagedDeployment, withStagedEmittedRuntime } from '../../deploy/lib/emitted-release.mjs';
import { autoloopHub, checkDirectoryAuthority, checkDirectoryDefinition, directoryCommands, deploymentPaths, directoryIdentity, releaseProfile, renderDeploymentTemplates, vaultKitPaths } from '../../deploy/lib/deployment-templates.mjs';
import type { EmittedReleaseExpectation, NativeByteReleaseExpectation, EmittedReleaseTrustPolicy, ExclusiveRuntimeStaging, VerifiedEmittedRuntimeCandidate } from '../../deploy/lib/emitted-release.mjs';
import { inspectEmittedRuntimeMaterial, prepareEmittedRuntimeCandidate, packEmittedRuntimeCandidate } from '../../scripts/pack-runtime.mjs';
import type { EmittedMaterialInput, ExplicitEvidenceInput, PreparedEmittedRuntimeCandidate } from '../../scripts/pack-runtime.mjs';
import { createFirstInstallCli, createInstalledCli } from '../../deploy/runtime/cli.js';
import { createRuntimeProvisioning, ownerBootstrapControlEndpoint, prepareFirstInstallGeneration, requestInstalledOwnerBootstrap, runInstalledRuntimeRole, startSelectedHubRole, startSelectedRuntimeRole, type RuntimeProvisioningInput } from '../../deploy/runtime/composition.js';
import { installReleaseApproval, previewFirstInstall, runFirstInstallRelease, type InstallPreviewEnrollment, type InstallReleaseEnrollment } from '../../deploy/runtime/install-preview.js';
import { createGenerationStore, reserveServiceWriter, type GenerationEnrollment, type GenerationNode, type InstalledGeneration } from '../../deploy/runtime/lifecycle-generation.js';
import { autoloopKernelSha256 } from '../../deploy/runtime/autoloop-kernel.js';
import { createLifecycleJournal } from '../../deploy/runtime/lifecycle-journal.js';
import { startHubProcess, type HubProcess } from '../../deploy/runtime/hub-process.js';
import { createConsultationApi } from '../../packages/domain/src/consultations.js';
import { hubRules, PINNED_HUB_COMMIT } from '../../packages/integrations/autoloop/client.js';
import { openDatabase } from '../../packages/storage/src/database.js';
import { offlineEmittedMaterial, offlineSignedFixture } from '../support/emitted-runtime-fixture.js';
import { readLegacyRuntimeFixture } from '../support/legacy-runtime-fixture.js';
import { installedHostEvidenceFixture } from '../support/installed-host-evidence.js';
import { nativeExecutorEvidenceFixture } from '../support/native-executor-evidence.js';
import { providerPilotEvidenceFixture } from '../support/pilot-trace-fixture.js';

const lowSpace = vi.hoisted(() => ({ path: '' }));
const nodeAncestorChange = vi.hoisted(() => ({ path: '', reads: 0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, lstatSync(path: string, options?: { bigint?: boolean }) {
    const observed = fs.lstatSync(path, options);
    if (path === nodeAncestorChange.path && !options && observed && typeof observed.ctimeMs === 'number' &&
      ++nodeAncestorChange.reads > 1) observed.ctimeMs += 1;
    return observed;
  }, statfsSync(path: string, options?: { bigint?: boolean }) {
    const observed = fs.statfsSync(path, options);
    return path === lowSpace.path && options?.bigint ? { ...observed, bavail: 0n } : observed;
  } };
});

const test = runTest;
let hook: ReturnType<typeof registerHooks>;
let candidateLoads = 0;
let authorizedRuntimePrefix: string | undefined;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ids = ['relocated-node-import', 'service-cli-drain', 'sqlite-migrate-reopen', 'worker-role-readback'];
const entries = ['cli', 'composition', 'service', 'worker'].map(name => 'runtime/' + name + '.mjs');
const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
let temporary: string;
let input: EmittedMaterialInput;
let evidence: ExplicitEvidenceInput;
let policy: EmittedReleaseTrustPolicy;
let expected: EmittedReleaseExpectation;
let prepared: PreparedEmittedRuntimeCandidate;
let receipt: VerifiedEmittedRuntimeCandidate;
let packagePath: string;
let material: Awaited<ReturnType<typeof inspectEmittedRuntimeMaterial>>;
let artifact: string;
let nextRead = Promise.resolve();
const staging: ExclusiveRuntimeStaging = { withExclusiveReadRoot(read) {
  const result = nextRead.then(() => read(temporary));
  nextRead = result.then(() => {}, () => {});
  return result;
} };
const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const signature = (data: Buffer) => ({ keyId: 'fixture', signature: sign(null, data, keys.privateKey).toString('base64') });
const verify = (changes = {}, trust = policy) => verifyEmittedRuntimeCandidate(packagePath, { staging, expected: { ...expected, ...changes }, policy: trust });

function child(argv: string[], cwd = root, executable = process.execPath) {
  const result = spawnSync(executable, argv, { cwd, encoding: 'utf8', timeout: 90_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_PATH: '', NODE_OPTIONS: '' } });
  expect(result.status, String(result.error ?? result.stderr)).toBe(0);
  return result.stdout;
}

async function observe(path: string) {
  const physical = await realpath(path);
  const data = await readFile(physical);
  return { path: physical, sha256: sha256(data), bytes: data.length };
}

async function observePackage(path: string) {
  return { ...await observe(path), version: JSON.parse(await readFile(path, 'utf8')).version };
}

const base = '/fixture/Patrick & Co';
const digest = 'a'.repeat(64);
const registration = {
  instanceRoot: base, controllerSha256: digest, controllerPath: '/fixture/Controllers & Tools/'+digest+'/patrick-host-controller',
  accounts: { caddy: '_proxy', service: '_service', hub: '_hub', worker: '_worker' },
  origin: 'https://patrick.example.test:8443', listener: { host: '::1' as const, port: 43123 },
  certificatePath: base+'/caddy/trust/endpoint & chain.pem', keyPath: base+'/caddy/trust/private-key.ref',
};

// Request tuples only. These Intel and cross-target examples are not build observations.
const arm64Target = { os: 'darwin', arch: 'arm64' } as const;
const intelTarget = { os: 'darwin', arch: 'x64' } as const;
const arm64Host = { os: 'darwin', processArch: 'arm64', machine: 'arm64' } as const;
const intelHost = { os: 'darwin', processArch: 'x64', machine: 'x86_64' } as const;

test.skipIf(!process.env.PATRICK_T25_TEST_RECIPE)('directory recipe approves the observed arm64 host and native target together', async () => {
  const a = JSON.parse(await readFile(process.env.PATRICK_T25_TEST_RECIPE!, 'utf8'));
  expect(() => checkDirectoryAuthority(a, arm64Target, arm64Host)).not.toThrow();
  expect(() => checkDirectoryAuthority(a, arm64Target, intelHost)).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
  expect(() => checkDirectoryAuthority(a, arm64Target, { ...arm64Host, processArch: 'x64' })).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
  expect(() => checkDirectoryAuthority(a, arm64Target, { ...arm64Host, machine: 'x86_64' })).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
  expect(() => checkDirectoryAuthority({ ...a, buildMode: 'cross' }, arm64Target, arm64Host)).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
  expect(() => checkDirectoryAuthority({ ...a, buildHost: intelHost }, arm64Target, arm64Host)).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
  expect(() => checkDirectoryAuthority({ ...a, target: intelTarget }, arm64Target, arm64Host)).toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
});
test.skipIf(!process.env.PATRICK_T25_TEST_RECIPE)('unregistered Intel native and cross-target recipe requests have no approved tool selection', async () => {
  const a = JSON.parse(await readFile(process.env.PATRICK_T25_TEST_RECIPE!, 'utf8'));
  expect(() => directoryCommands('x64')).toThrow('RUNTIME_DIRECTORY_TARGET_UNAPPROVED');
  expect(() => checkDirectoryAuthority(a, intelTarget, arm64Host)).toThrow('RUNTIME_DIRECTORY_TARGET_UNAPPROVED');
  expect(() => checkDirectoryAuthority(a, intelTarget, intelHost)).toThrow('RUNTIME_DIRECTORY_TARGET_UNAPPROVED');
});

// Ordinary section metadata; no modified executable or loader is involved.
test('directory definitions require a concrete file-backed code section and address', () => {
  const segment = { name: '__TEXT', address: 0x1000n, size: 0x1000n, fileOffset: 0n, fileBytes: 0x800n, protection: 5 };
  const section = { segment, segmentName: '__TEXT', name: '__text', address: 0x1200n, size: 0x40n, fileOffset: 0x200n, flags: 0x80000400 };
  const check = (sections = [section], ordinal = 1, value = 0x1210n) =>
    checkDirectoryDefinition(sections, ordinal, value, 0x80n, 0x800n);
  expect(() => check()).not.toThrow();
  expect(() => check([{ ...section, name: '__cstring' }, section], 2, section.address + section.size - 1n)).not.toThrow();
  expect(() => check([], 1)).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([section], 0)).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([section], 1, section.address + section.size)).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([{ ...section, fileOffset: 0x7f0n }])).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([{ ...section, segment: { ...segment, size: 0x100n } }])).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([{ ...section, segmentName: '__DATA' }])).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([{ ...section, fileOffset: 0x201n }])).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
  expect(() => check([{ ...section, segment: { ...segment, protection: 1 } }])).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
});

test('v3 profile keeps legacy defaults and rejects unrecognized versions', () => {
  expect(releaseProfile()).toBe('runtime-only');
  expect(releaseProfile('deployment-complete')).toBe('deployment-complete');
  expect(releaseProfile('deployment-complete-native-v3')).toBe('deployment-complete-native-v3');
  expect(() => releaseProfile('deployment-complete-native-v4' as never)).toThrow(/unsupported release profile/);
});

describe('offline deployment renderer', () => {
  let sources: Parameters<typeof renderDeploymentTemplates>[0];
  beforeAll(async () => {
    const read = (key: keyof typeof deploymentPaths) => readFile(join(root, deploymentPaths[key]));
    sources = { caddy: await read('caddy'), service: await read('service'), hub: await read('hub'), worker: await read('worker') };
  });

  test('renders the enrolled Hub supervisor as a socket-activated job', async () => {
    expect(renderDeploymentTemplates(sources, registration).plists.hubSupervisor).toBeUndefined();
    const rendered = renderDeploymentTemplates(sources, { ...registration, hubSupervisorGid: 502 });
    const directory = await mkdtemp(join(tmpdir(), 'patrick-hub-plist-'));
    try {
      const path = join(directory, 'supervisor.plist');
      await writeFile(path, rendered.plists.hubSupervisor!);
      child(['-lint', path], directory, '/usr/bin/plutil');
      expect(JSON.parse(child(['-convert', 'json', '-o', '-', path], directory, '/usr/bin/plutil'))).toEqual({
        Label: 'com.patrick.autoloop-hub-supervisor',
        ProgramArguments: [registration.controllerPath, 'run-supervisor', 'hub'],
        UserName: 'root', Umask: 63, ProcessType: 'Background', ExitTimeOut: 60,
        Sockets: { HubControl: {
          SockPathName: '/Library/Application Support/PAtrick/controller-v1/hub/supervisor.sock',
          SockPathOwner: 0, SockPathGroup: 502, SockPathMode: 432,
        } },
      });
    } finally { await rm(directory, { recursive: true, force: true }); }
    for (const hubSupervisorGid of [0, -1, 1.5, 0x80000000, '502']) {
      expect(() => renderDeploymentTemplates(sources, { ...registration, hubSupervisorGid } as typeof registration)).toThrow();
    }
  });

  for (const host of ['127.0.0.1', '::1'] as const) {
    test.each([
      ['https://patrick.example.test:80', 43123],
      ['https://patrick.example.test', 443],
      ['https://patrick.example.test:8443', 8443],
    ] as const)('refuses frontend %s with '+host+' upstream port %d', (origin, port) => {
      expect(() => renderDeploymentTemplates(sources, { ...registration, origin, listener: { host, port } })).toThrow();
    });
    test.each(['https://patrick.example.test', 'https://patrick.example.test:8443'])(
      'renders distinct frontend %s and '+host+' upstream', origin => {
        const rendered = renderDeploymentTemplates(sources, { ...registration, origin, listener: { host, port: 43123 } });
        expect(rendered.caddy).toContain(origin + ' {');
        expect(rendered.caddy).toContain((host === '::1' ? '[::1]' : host) + ':43123');
      });
  }
  test('redacts the malformed HTTPS origin in error properties and serialization', () => {
    const marker = 'malformed-origin-fixture-marker';
    let failure: unknown;
    try { renderDeploymentTemplates(sources, { ...registration, origin: 'invalid input ' + marker }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    const error = failure as Error;
    expect.soft(error.message).toBe('invalid deployment HTTPS origin');
    expect.soft(Object.hasOwn(error, 'cause')).toBe(false);
    expect.soft(Object.hasOwn(error, 'input')).toBe(false);
    expect.soft(JSON.stringify(error)).not.toContain(marker);
    for (const key of Reflect.ownKeys(error)) expect.soft(String(Reflect.get(error, key))).not.toContain(marker);
  });
});

describe.skipIf(process.platform !== 'darwin')('Darwin runtime admission', () => {
beforeAll(async () => {
  temporary = await mkdtemp(join(await realpath(tmpdir()), 'emitted-admission-'));
  const prefix = pathToFileURL(temporary).href + '/';
  hook = registerHooks({ load(url, context, next) {
    if (url.startsWith(prefix) && (!authorizedRuntimePrefix || !url.startsWith(authorizedRuntimePrefix))) {
      candidateLoads++;
      throw new Error('candidate module execution during admission');
    }
    return next(url, context);
  } });
  ({ input, evidence, prepared, packagePath, expected, policy, material, artifact } = await buildSignedFixture(temporary));
}, 120_000);

const nativeProfile = 'deployment-complete-native-v3' as const;
const directoryPath = 'native/patrick-directory.node';
const directoryScenario = 'directory-module-info-relocated';
const upstreamHubSource = process.env.PATRICK_T23_AUTOLOOP_SOURCE;
const archivedHubMaterials = process.env.PATRICK_T23_AUTOLOOP_MATERIALS;
const systemSignedInput = process.env.PATRICK_T23_SYSTEM_SIGNED_INPUT;
const darwinInstallTimeoutMs = 480_000;
const roleReportTimeoutMs = 120_000;
async function buildSignedFixture(temporary: string, profile?: 'deployment-complete') {
  const fixture = await buildFixture(temporary, profile);
  return { ...fixture, expected: { ...fixture.expected, ...(profile && { profile }) } };
}

async function buildFixture(temporary: string, profile?: 'deployment-complete' | typeof nativeProfile) {
  const v3 = profile === nativeProfile;
  const git = '/usr/bin/git';
  const commit = child(['--no-replace-objects', 'rev-parse', 'HEAD'], root, git).trim();
  const source = ['--source-root', root, '--source-commit', commit, ...(profile ? ['--profile', profile] : [])];
  const build = join(root, 'scripts/build-runtime.mjs');
  const snapshot = JSON.parse(child([build, 'snapshot', ...source]));
  const built = join(temporary, 'original');
  const artifact = join(temporary, 'relocated');
  const flags = [...(snapshot.changed ? ['--source-snapshot', snapshot.snapshotSha256] : []),
    ...(profile === 'deployment-complete' && upstreamHubSource ? ['--autoloop-root', upstreamHubSource] : []),
    ...(v3 ? ['--directory-authority', process.env.PATRICK_T25_TEST_RECIPE!,
      '--directory-authority-sha256', process.env.PATRICK_T25_TEST_RECIPE_SHA256!, '--node-headers', process.env.PATRICK_T25_NODE_HEADERS_ARCHIVE!] : [])];
  const buildAt = (path: string) => JSON.parse(child([build, 'build', ...source, '--output-root', path, ...flags]));
  const fromArchive = profile === 'deployment-complete' && archivedHubMaterials;
  const first = fromArchive ? undefined : buildAt(built);
  if (fromArchive) await cp(fromArchive, built, { recursive: true });
  const second = v3 ? buildAt(artifact) : undefined;
  if (!v3) await cp(built, artifact, { recursive: true });
  else expect(first.inventorySha256).toBe(second.inventorySha256);
  const metadata = 'metadata/runtime-materials.json';
  const inventory = JSON.parse(await readFile(join(artifact, metadata), 'utf8'));
  type Record = { role: string; bytes: number; path: string };
  const files: Record[] = inventory.files;
  const totals: { [role: string]: { files: number; bytes: number } } = {};
  for (const file of files) {
    totals[file.role] ??= { files: 0, bytes: 0 };
    totals[file.role].files++;
    totals[file.role].bytes += file.bytes;
  }
  const vite = join(root, 'apps/web/node_modules/vite/package.json');
  const fromVite = createRequire(vite);
  const npm = await observe(join(dirname(process.execPath), 'npm'));
  const toolchain = {
    ...(v3 && { directoryBuild: second.directoryBuild, repeatDirectoryBuild: first.directoryBuild, directoryNative: inventory.directoryNative }),
    observed: inventory.observed, source: inventory.source,
    node: await observe(process.execPath), npm: { ...npm, version: child([npm.path, '--global', '--version'], temporary).trim() },
    git: { path: git, version: child(['--version'], root, git).trim() },
    esbuild: await observePackage(join(root, 'node_modules/esbuild/package.json')),
    esbuildBinary: await observe(join(root, 'node_modules/@esbuild', process.platform + '-' + process.arch, 'bin/esbuild')),
    vite: await observePackage(vite), viteEsbuild: await observePackage(fromVite.resolve('esbuild/package.json')),
    viteRollup: await observePackage(fromVite.resolve('rollup/package.json')),
    inventory: await observe(join(artifact, metadata)), repeatInventory: await observe(join(built, metadata)), totals,
    largestRecord: [...files].sort((a, b) => b.bytes - a.bytes)[0],
    native: { ...inventory.native, fileMode: '755', binaryDescription: child(['-b', join(artifact, inventory.native.path)], root, '/usr/bin/file').trim() },
    packages: inventory.packages, packageFiles: files.filter(f => f.path.startsWith('node_modules/')), runtimeFiles: files.filter(f => f.path.startsWith('runtime/')),
  };
  const toolchainPath = join(temporary, 'toolchain.json');
  await writeFile(toolchainPath, bytes(toolchain));
  const lockPath = join(temporary, 'package-lock.json');
  await cp(join(root, 'package-lock.json'), lockPath);
  const input: EmittedMaterialInput = { ...(profile && { profile }), staging, artifactRoot: artifact, version: JSON.parse(await readFile(lockPath, 'utf8')).version,
    target: { os: 'darwin', arch: inventory.observed.arch }, schema: { min: 1, max: 2 },
    expectedSource: inventory.source, expectedInventorySha256: toolchain.inventory.sha256, lockPath,
    toolchain: { path: toolchainPath, sha256: sha256(bytes(toolchain)) } };
  const material = await inspectEmittedRuntimeMaterial(input);
  const runner = join(temporary, 'scenario.mjs');
  await writeFile(runner, scenarioRunner);
  const scenarios = [];
  const logs = [];
  for (const id of v3 ? [...ids, directoryScenario] : ids) {
    const path = join(temporary, id + '.log');
    const argv = ['--permission', '--allow-addons', '--allow-fs-read=' + temporary + '/*', '--allow-fs-write=' + temporary + '/*',
      ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []), runner, id, artifact, material.materialSha256, root];
    const startedUtc = new Date().toISOString();
    const transcript = v3 ? 'SYNTHETIC byte-contract fixture: ' + id + '\n' : child(argv, temporary);
    const endedUtc = new Date().toISOString();
    await writeFile(path, transcript);
    const hash = sha256(Buffer.from(transcript));
    scenarios.push({ id, argv: v3 ? ['synthetic-evidence', id] : [process.execPath, ...argv], cwd: temporary, startedUtc, endedUtc, exitCode: 0, status: 'passed', evidenceSha256: hash });
    logs.push({ id, path, sha256: hash });
  }
  const report = { format: v3 ? 'patrick-emitted-runtime-execution-v2' : 'patrick-emitted-runtime-execution-v1',
    ...(v3 && { directoryNative: inventory.directoryNative,
      directoryHandshake: { format: 'patrick-directory-module', interfaceVersion: 1, napiVersion: 8 } }),
    materialSha256: material.materialSha256, inventorySha256: material.inventorySha256,
    toolchainSha256: material.toolchainSha256, nativeSha256: inventory.native.sha256, observed: inventory.observed, native: inventory.native, entries, scenarios };
  const reportPath = join(temporary, 'report.json');
  await writeFile(reportPath, bytes(report));
  const evidence: ExplicitEvidenceInput = { report: { path: reportPath, sha256: sha256(bytes(report)) }, logs };
  const prepared: PreparedEmittedRuntimeCandidate = await prepareEmittedRuntimeCandidate({ ...input, expectedMaterialSha256: material.materialSha256, evidence });
  const packagePath: string = join(temporary, 'candidate.json');
  const packed = await packEmittedRuntimeCandidate(prepared, { signatures: [signature(Buffer.from(prepared.signingManifestBase64, 'base64'))], outputPath: packagePath, outputStaging: staging });
  const expected: EmittedReleaseExpectation = { version: input.version, target: input.target, schema: input.schema, activeSchema: 1, source: input.expectedSource,
    runtime: { node: process.version, modules: process.versions.modules }, toolchainSha256: material.toolchainSha256, inventorySha256: material.inventorySha256,
    materialSha256: material.materialSha256, packageSha256: packed.packageSha256 };
  const policy: EmittedReleaseTrustPolicy = { keys: [{ id: 'fixture', publicKey }], executionReportSha256: evidence.report.sha256, requiredScenarios: logs.map(log => ({ id: log.id, evidenceSha256: log.sha256 })) };
  return { input, evidence, prepared, packagePath, expected, policy, material, artifact, built };
}

afterAll(async () => {
  hook?.deregister();
  if (temporary) await rm(temporary, { recursive: true, force: true });
  expect(candidateLoads).toBe(0);
});

describe.skipIf(!process.env.PATRICK_T25_TEST_RECIPE)('independently configured local native build and synthetic byte admission', () => {
  let v3: Awaited<ReturnType<typeof buildFixture>>;
  let pins: NativeByteReleaseExpectation;
  beforeAll(async () => {
    const dir = join(temporary, 'native-v3');
    await mkdir(dir);
    v3 = await buildFixture(dir, nativeProfile);
    pins = { ...v3.expected, profile: nativeProfile, directoryAuthoritySha256: process.env.PATRICK_T25_TEST_RECIPE_SHA256!,
      directoryNativeSha256: sha256(await readFile(join(v3.built, directoryPath))) };
  }, 120_000);

  test('v3 binds both genuine build outputs and rejects consumption of its byte receipt', async () => {
    const verifyNative = (expected = pins, policy = v3.policy) =>
      verifyEmittedRuntimeCandidate(v3.packagePath, { staging, expected, policy });
    const checked = await verifyNative();
    const sidecar = JSON.parse(await readFile(v3.input.toolchain.path, 'utf8'));
    expect(sidecar.directoryBuild.buildHost).toEqual(arm64Host);
    expect(sidecar.directoryBuild.authority).toMatchObject({ buildHost: arm64Host, buildMode: 'native', target: arm64Target });
    expect(checked.directoryAuthoritySha256).toBe(sha256(bytes(sidecar.directoryBuild.authority)));
    expect(checked).toMatchObject({ profile: nativeProfile, directoryNativeSha256: pins.directoryNativeSha256,
      nativeSha256: checked.runtime.native.sha256, runtime: { node: 'v26.13.0', modules: '147', napi: '10', directoryNative: {
        path: directoryPath, fileType: 'MH_BUNDLE', architecture: process.arch, interfaceVersion: 1, napiVersion: 8 } } });
    expect(checked.materials.filter(row => row.path.endsWith('.node')).map(row => [row.path, row.role, row.mode])).toEqual([
      [directoryPath, 'directory-diagnostic-addon', '100755'], [checked.runtime.native.path, 'native-addon', '100755']]);
    expect(checked.materials.filter(row => row.path.startsWith('deploy/'))).toHaveLength(5);
    const binary = await readFile(join(v3.built, directoryPath));
    expect(() => directoryIdentity(binary, process.arch === 'arm64' ? 'x64' : 'arm64')).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
    expect(() => directoryIdentity(binary.subarray(0, 32), checked.target.arch)).toThrow('RUNTIME_DIRECTORY_MATERIAL_INVALID');
    const destination = join(temporary, 'native-stage');
    // @ts-expect-error native byte receipts have no staging authority
    await expect(stageVerifiedEmittedRuntime(checked, { staging, destination })).rejects.toThrow(/byte-only/);
    // @ts-expect-error native byte receipts have no published deployment authority
    await expect(withPublishedDeployment(checked, { staging, releasesRoot: temporary }, async () => 0)).rejects.toThrow(/complete deployment/);
    await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const key of ['directoryAuthoritySha256','directoryNativeSha256','materialSha256'] as const)
      await expect(verifyNative({ ...pins, [key]: '0'.repeat(64) })).rejects.toThrow(/independent|expected material/);
    await expect(verifyNative(pins, { ...v3.policy, requiredScenarios: v3.policy.requiredScenarios.filter(s => s.id !== directoryScenario) })).rejects.toThrow(/scenario set/);
    await expect(verifyNative(pins, { ...v3.policy, requiredScenarios: v3.policy.requiredScenarios.map(s =>
      s.id === directoryScenario ? { ...s, evidenceSha256: '0'.repeat(64) } : s) })).rejects.toThrow(/scenario log/);
    await expect(verifyNative(pins, { ...v3.policy, keys: [] })).rejects.toThrow();
    await expect(verify()).resolves.toMatchObject({ profile: 'runtime-only' });
    for (const profile of ['runtime-only', 'deployment-complete'] as const)
      await expect(verifyEmittedRuntimeCandidate(v3.packagePath, { staging, policy: v3.policy, expected: { ...v3.expected, profile } })).rejects.toThrow(/profile/);
    await expect(verifyEmittedRuntimeCandidate(packagePath, { staging, policy, expected: { ...pins, packageSha256: expected.packageSha256 } })).rejects.toThrow(/profile/);
  }, 120_000);

  test('v3 rejects a newly signed synthetic report for the wrong directory material', async () => {
    const envelope = JSON.parse(await readFile(v3.packagePath, 'utf8'));
    const name = 'evidence/runtime-execution.json';
    const file = envelope.files.find((row: { path: string }) => row.path === name);
    const report = JSON.parse(Buffer.from(file.data, 'base64').toString());
    report.directoryNative.sha256 = '0'.repeat(64);
    const raw = bytes(report);
    file.data = raw.toString('base64');
    Object.assign(envelope.manifest.artifacts.find((row: { path: string }) => row.path === name), { bytes: raw.length, sha256: sha256(raw) });
    envelope.signatures = [signature(bytes(envelope.manifest))];
    const encoded = bytes(envelope), copy = join(temporary, 'native-wrong-evidence');
    await writeFile(copy, encoded);
    await expect(verifyEmittedRuntimeCandidate(copy, { staging, expected: { ...pins, packageSha256: sha256(encoded) },
      policy: { ...v3.policy, executionReportSha256: sha256(raw) } })).rejects.toThrow(/execution directory material/);
  }, 60_000);

  test('byte inspection checks the independent target and the observed builder host', async () => {
    await expect(inspectEmittedRuntimeMaterial({ ...v3.input, target: intelTarget })).rejects.toThrow('RUNTIME_DIRECTORY_TARGET_UNAPPROVED');
    const path = v3.input.toolchain.path, original = await readFile(path);
    try {
      const sidecar = JSON.parse(original.toString());
      sidecar.directoryBuild.buildHost = { ...arm64Host, machine: 'x86_64' };
      const raw = bytes(sidecar);
      await writeFile(path, raw);
      await expect(inspectEmittedRuntimeMaterial({ ...v3.input, toolchain: { path, sha256: sha256(raw) } }))
        .rejects.toThrow('RUNTIME_DIRECTORY_RECIPE_TARGET_MISMATCH');
    } finally { await writeFile(path, original); }
  }, 60_000);

  test('standalone v3 verification requires Darwin SQLite metadata', async () => {
    const path = join(v3.artifact, 'metadata/runtime-materials.json');
    const original = await readFile(path);
    const inv = JSON.parse(original.toString());
    inv.native.format = 'elf';
    try {
      await writeFile(path, JSON.stringify(inv));
      const result = spawnSync(process.execPath, [join(root, 'scripts/build-runtime.mjs'), 'verify',
        '--profile', nativeProfile, '--artifact-root', v3.artifact], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('RUNTIME_NATIVE_PLATFORM_MISMATCH');
    } finally { await writeFile(path, original); }
  });

  test('directory build identity binds the inventory after both sidecar inventory observations match', async () => {
    const path = join(v3.artifact, 'metadata/runtime-materials.json'), sidecarPath = v3.input.toolchain.path;
    const [original, originalTool] = await Promise.all([readFile(path), readFile(sidecarPath)]);
    const inv = JSON.parse(original.toString()), tool = JSON.parse(originalTool.toString());
    inv.directoryBuildSha256 = '0'.repeat(64);
    const raw = bytes(inv), sha = sha256(raw);
    for (const observation of [tool.inventory, tool.repeatInventory]) Object.assign(observation, { sha256: sha, bytes: raw.length });
    const sidecar = bytes(tool);
    try {
      await writeFile(path, raw);
      await writeFile(sidecarPath, sidecar);
      await expect(inspectEmittedRuntimeMaterial({ ...v3.input, expectedInventorySha256: sha,
        toolchain: { path: sidecarPath, sha256: sha256(sidecar) } })).rejects.toThrow('directory build identity mismatch');
    } finally { await writeFile(path, original); await writeFile(sidecarPath, originalTool); }
  }, 60_000);

  test('v3 rejects changed role, mode, architecture, version and missing native rows at material inspection', async () => {
    const path = join(v3.artifact, 'metadata/runtime-materials.json');
    const original = await readFile(path);
    const wrong = '0'.repeat(64);
    type Row = { path: string; mode: string; role: string; sha256: string; bytes: number };
    try {
      for (const change of ['role','mode','architecture','missing-directory','missing-sqlite','duplicate','version','unknown-field','toolchain'] as const) {
        const inv = JSON.parse(original.toString());
        const row = inv.files.find((row: Row) => row.path === directoryPath);
        if (change === 'role') row.role = 'native-addon';
        if (change === 'mode') row.mode = '100644';
        if (change === 'architecture') inv.directoryNative.architecture = process.arch === 'arm64' ? 'x64' : 'arm64';
        if (change === 'missing-directory' || change === 'missing-sqlite') inv.files = inv.files.filter((r: Row) => r.path !== (change === 'missing-directory' ? directoryPath : inv.native.path));
        if (change === 'duplicate') inv.files.splice(inv.files.indexOf(row), 0, { ...row });
        if (change === 'version') inv.schemaVersion = 2;
        if (change === 'unknown-field') inv.future = 4;
        if (change === 'toolchain') inv.directoryBuildSha256 = wrong;
        const raw = bytes(inv);
        await writeFile(path, raw);
        const errors = { role: /role.*mode/, mode: /role.*mode/, architecture: /directory native identity/,
          'missing-directory': /missing native material/, 'missing-sqlite': /missing native material/, duplicate: /duplicate/,
          version: /unsupported inventory/, 'unknown-field': /inventory fields/, toolchain: /toolchain inventory mismatch/ };
        await expect(inspectEmittedRuntimeMaterial({ ...v3.input, expectedInventorySha256: sha256(raw) })).rejects.toThrow(errors[change]);
      }
    } finally { await writeFile(path, original); }
    const tool = await readFile(v3.input.toolchain.path);
    try {
      const sidecar = JSON.parse(tool.toString());
      sidecar.repeatDirectoryBuild.objects[0].sha256 = wrong;
      const altered = bytes(sidecar);
      await writeFile(v3.input.toolchain.path, altered);
      await expect(inspectEmittedRuntimeMaterial({ ...v3.input, toolchain: {
        path: v3.input.toolchain.path, sha256: sha256(altered) } })).rejects.toThrow(/repeat directory build mismatch/);
    } finally { await writeFile(v3.input.toolchain.path, tool); }
  }, 120_000);
});

describe('signed deployment material', () => {
let dir: string;
let complete: Awaited<ReturnType<typeof buildSignedFixture>>;
let installController: Promise<{ controllerPath: string; controllerSha256: string }> | undefined;
beforeAll(async () => {
  dir = join(temporary, 'complete');
  await mkdir(dir);
  complete = await buildSignedFixture(dir, 'deployment-complete');
}, 120_000);

async function buildInstallController() {
  const binary = join(dir, 'install-controller');
  child(['--sdk', 'macosx', 'clang++', '-std=c++17', '-Wall', '-Wextra', '-Werror', '-O2',
    join(root, 'deploy/host-controller/main.cc'), '-o', binary], dir, '/usr/bin/xcrun');
  const controllerSha256 = sha256(await readFile(binary));
  const folder = join(dir, controllerSha256);
  await mkdir(folder, { mode: 0o700 });
  const controllerPath = join(folder, 'patrick-host-controller');
  await rename(binary, controllerPath);
  await chmod(controllerPath, 0o555);
  return { controllerPath, controllerSha256 };
}

test.skipIf(!upstreamHubSource)('signed deployment includes the pinned Hub source and refuses an altered closure', async () => {
  const prefix = 'runtime/autoloop-hub/';
  const records = complete.material.materials.filter(({ path }) => path.startsWith(prefix));
  expect(records).toHaveLength(22);
  for (const { path, role, sha256: digest } of records) {
    expect(role).toBe('autoloop-hub-source');
    expect(digest).toBe(sha256(await readFile(join(upstreamHubSource!, path.slice(prefix.length)))));
  }
  const initializer = prefix + 'kernel/evolve.ts';
  const materialPath = join(complete.artifact, initializer);
  const inventoryPath = join(complete.artifact, 'metadata/runtime-materials.json');
  const [original, originalInventory] = await Promise.all([readFile(materialPath), readFile(inventoryPath)]);
  const altered = Buffer.concat([original, Buffer.from('\n')]);
  const inventory = JSON.parse(originalInventory.toString()) as { files: { path: string; bytes: number; sha256: string }[] };
  Object.assign(inventory.files.find(row => row.path === initializer)!, { bytes: altered.length, sha256: sha256(altered) });
  const alteredInventory = bytes(inventory);
  try {
    await writeFile(materialPath, altered);
    await writeFile(inventoryPath, alteredInventory);
    await expect(inspectEmittedRuntimeMaterial({ ...complete.input, expectedInventorySha256: sha256(alteredInventory) }))
      .rejects.toThrow('deployment template profile/mode/content mismatch: ' + initializer);
  } finally {
    await writeFile(materialPath, original);
    await writeFile(inventoryPath, originalInventory);
  }
}, 60_000);

test('legacy profiles keep their own runtime target checks independently of native recipe approval', async () => {
  const other = process.arch === 'arm64' ? intelTarget : arm64Target;
  for (const original of [input, complete.input]) {
    await expect(inspectEmittedRuntimeMaterial({ ...original, target: other })).rejects.toThrow('target/runtime mismatch');
  }
}, 60_000);

test('standalone v2 verification rejects v3 runtime observation fields', async () => {
  const path = join(complete.artifact, 'metadata/runtime-materials.json'), original = await readFile(path);
  const inv = JSON.parse(original.toString());
  inv.observed.napi = '10';
  try {
    await writeFile(path, JSON.stringify(inv));
    const result = spawnSync(process.execPath, [join(root, 'scripts/build-runtime.mjs'), 'verify',
      '--profile', 'deployment-complete', '--artifact-root', complete.artifact], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('RUNTIME_INVENTORY_INVALID');
  } finally { await writeFile(path, original); }
});

test('requires an independent complete profile pin and the genuine deployment stage', async () => {
  await expect(verify({ profile: 'deployment-complete' })).rejects.toThrow(/profile/);
  const options = { staging, expected: complete.expected, policy: complete.policy };
  const checked = await verifyEmittedRuntimeCandidate(complete.packagePath, options);
  expect(checked.profile).toBe('deployment-complete');
  for (const profile of [undefined, 'runtime-only', 'unknown'] as const) {
    await expect(verifyEmittedRuntimeCandidate(complete.packagePath, { ...options,
      expected: { ...complete.expected, profile } as EmittedReleaseExpectation })).rejects.toThrow(/profile/);
  }
  const otherPolicy = { ...options, policy };
  await expect(verifyEmittedRuntimeCandidate(complete.packagePath, otherPolicy)).rejects.toThrow(/report pin/);
  const roles = {
    caddy: ['deploy/Caddyfile', 'caddy-template'],
    service: ['deploy/launchd/com.patrick.service.plist', 'service-launchd-template'],
    hub: ['deploy/launchd/com.patrick.autoloop-hub.plist', 'hub-launchd-template'],
    worker: ['deploy/launchd/com.patrick.autoloop-worker.plist', 'worker-launchd-template'],
  } as const;
  const templates = checked.materials.filter(row => row.path.startsWith('deploy/'));
  expect(templates).toHaveLength(4);
  const destination = join(dir, 'stage');
  const token = await stageVerifiedEmittedRuntime(checked, { staging, destination });
  const v1 = await verify();
  const v1Token = await stageVerifiedEmittedRuntime(v1, { staging, destination: join(dir, 'stage-runtime') });
  let effects = 0;
  const effect = async () => ++effects;
  await expect(withStagedDeployment(v1, v1Token, effect)).rejects.toThrow(/complete deployment profile/);
  await expect(withStagedDeployment({ ...checked }, token, effect)).rejects.toThrow();
  await expect(withStagedDeployment(checked, v1Token, effect)).rejects.toThrow();
  expect(effects).toBe(0);
  expect(token.profile).toBe('deployment-complete');
  await withStagedDeployment(checked, token, async admitted => {
    expect(admitted.profile).toBe('deployment-complete');
    const preflightPath = 'runtime/service-bootstrap-v1.mts';
    const preflightSource = await readFile(join(root, 'deploy/host-controller/service-bootstrap.ts'));
    expect(admitted.servicePreflight).toEqual({ path: join(destination, preflightPath), sha256: sha256(preflightSource) });
    expect(checked.materials).toContainEqual({
      path: preflightPath, role: 'service-bootstrap', mode: '100644',
      bytes: preflightSource.length, sha256: sha256(preflightSource),
    });
    expect(await readFile(admitted.servicePreflight!.path)).toEqual(preflightSource);
    const preflight = spawnSync(process.execPath, ['--no-addons', admitted.servicePreflight!.path], {
      cwd: destination, env: {}, encoding: 'utf8',
    });
    expect([preflight.status, preflight.stdout, preflight.stderr]).toEqual([76, '', '']);
    for (const [key, [path, role]] of Object.entries(roles)) {
      const source = await readFile(join(root, path));
      expect(templates).toContainEqual({ path, role, mode: '100644', bytes: source.length, sha256: sha256(source) });
      const staged = admitted.templates[key as keyof typeof roles];
      expect(staged).toBe(join(destination, path));
      expect(await readFile(staged)).toEqual(source);
    }
    const sources = {
      caddy: await readFile(admitted.templates.caddy), service: await readFile(admitted.templates.service),
      hub: await readFile(admitted.templates.hub), worker: await readFile(admitted.templates.worker),
    };
    const rendered = renderDeploymentTemplates(sources, registration);
    expect(rendered.caddy).toContain('reverse_proxy @registered [::1]:43123');
    expect(rendered.caddy).toContain('https://patrick.example.test:8443 {');
    expect(rendered.caddy).toContain('tls "' + registration.certificatePath + '" "' + registration.keyPath + '"');
    expect(rendered.caddy).not.toMatch(/header_up|@@|localhost|127\.0\.0\.1/);
    expect(rendered.caddyProcess).toEqual({
      account: '_proxy', configPath: base+'/caddy/config/Caddyfile', workingDirectory: base+'/caddy',
      environment: { HOME: base+'/caddy/home', XDG_CONFIG_HOME: base+'/caddy/config', XDG_DATA_HOME: base+'/caddy/data' },
    });
    await writeFile(join(dir, 'Caddyfile'), rendered.caddy);
    for (const role of ['service','hub','worker'] as const) {
      const path = join(dir, role+'.plist');
      await writeFile(path, rendered.plists[role]);
      child(['-lint', path], dir, '/usr/bin/plutil');
      const parsed = JSON.parse(child(['-convert', 'json', '-o', '-', path], dir, '/usr/bin/plutil'));
      const label = 'com.patrick.' + (role === 'service' ? role : 'autoloop-' + role);
      expect(parsed).toEqual({ Label: label, ProgramArguments: [registration.controllerPath, 'run-role', role],
        UserName: registration.accounts[role], WorkingDirectory: base+'/runtime/'+role,
        EnvironmentVariables: { HOME: base+'/runtime/'+role+'/home' }, StandardOutPath: base+'/logs/'+role+'/redacted.stdout.log',
        StandardErrorPath: base+'/logs/'+role+'/redacted.stderr.log', Umask: 63, ProcessType: 'Background', RunAtLoad: true, KeepAlive: true });
    }
    for (const bad of [
      { origin: 'http://patrick.example.test' }, { origin: 'https://patrick.example.test/extra' },
      { origin: 'https://user@patrick.example.test' }, { origin: 'https://*.example.test' },
      { listener: { host: '0.0.0.0', port: 43123 } }, { listener: { host: '::1', port: 0 } },
      { keyPath: registration.certificatePath }, { keyPath: base+'/caddy/trust/../keys/key' },
      { certificatePath: base+'/caddy/trust/\n import evil' }, { instanceRoot: '/fixture/{env.HOME}' },
      { controllerPath: '/bin/sh' }, { controllerPath: '/controllers/CURRENT/'+digest+'/patrick-host-controller' },
      { controllerPath: base+'/'+digest+'/patrick-host-controller' }, { args: ['-c','echo'] },
      { accounts: { ...registration.accounts, service: 'root' } }, { accounts: { ...registration.accounts, worker: registration.accounts.hub } },
    ]) expect(() => renderDeploymentTemplates(sources, { ...registration, ...bad } as typeof registration)).toThrow();
    expect(() => renderDeploymentTemplates({ ...sources, worker: sources.hub }, registration)).toThrow(/content/);
    expect(renderDeploymentTemplates(sources, { ...registration, listener: { host: '127.0.0.1', port: 4431 } }).caddy).toContain('127.0.0.1:4431');
  });
  // A separately provisioned consumer can re-open this explicit pin set and
  // the fixture public key in a fresh process without retaining signing keys.
  await writeFile(join(dir, 'fixture-pins.json'), bytes({ expected: complete.expected, policy: complete.policy }));
}, 120_000);

async function publishFixture(label: string) {
  const releasesRoot = join(dir, label);
  await mkdir(releasesRoot, { mode: 0o700 });
  const options = { staging, expected: complete.expected, policy: complete.policy };
  const checked = await verifyEmittedRuntimeCandidate(complete.packagePath, options);
  const destination = join(dir, label + '-stage');
  const stage = await stageVerifiedEmittedRuntime(checked, { staging, destination });
  const installed = join(releasesRoot, checked.packageSha256);
  await rename(destination, installed);
  return { scope: { staging, releasesRoot }, installed, checked, stage };
}

// The fixture host serializes every lease under its private temporary root.
async function promotionHost(label: string, hubGroup?: number, serviceGroup?: number) {
  const owner = join(dir, label);
  await mkdir(owner, { mode: 0o700 });
  const stagingRoot = join(owner, 'staging');
  const releasesRoot = join(owner, 'releases');
  const archive = join(owner, 'archive');
  await mkdir(stagingRoot);
  await mkdir(releasesRoot);
  await cp(complete.packagePath, archive);
  const hooks: { before?: () => Promise<void>; after?: () => Promise<void> } = {};
  const port = {
    publication: Object.freeze({ stagingRoot, releasesRoot }),
    withExclusiveReadRoot<T>(read: (root: string) => Promise<T>) {
      return staging.withExclusiveReadRoot(async () => {
        await hooks.before?.();
        const result = await read(owner);
        await hooks.after?.();
        return result;
      });
    },
  };
  const pins = { expected: complete.expected, policy: complete.policy };
  const checked = await verifyEmittedRuntimeCandidate(archive, { staging: port, ...pins });
  const destination = join(stagingRoot, 'first');
  const stage = await stageVerifiedEmittedRuntime(checked, { staging: port, destination, hubGroup, serviceGroup });
  return { port, hooks, checked, stage, destination, installed: join(releasesRoot, checked.packageSha256),
    archive, stagingRoot, scope: { staging: port, releasesRoot }, pins };
}

test.skipIf(!upstreamHubSource || !process.getgid?.())('publishes the signed Hub closure with group traversal', async () => {
  const hubGroup = process.getgid!();
  const { checked, stage, scope, installed } = await promotionHost('hub-group-release', hubGroup);
  await publishStagedDeployment(checked, stage);
  await withPublishedDeployment(checked, { ...scope, hubGroup }, async () => {
    for (const directory of ['.', 'runtime', autoloopHub.root, join(autoloopHub.root, 'host')]) {
      const info = await lstat(join(installed, directory));
      expect([info.gid, info.mode & 0o7777]).toEqual([hubGroup, 0o710]);
    }
    expect((await lstat(join(installed, 'deploy'))).mode & 0o7777).toBe(0o700);
  });
  const hubHost = join(installed, autoloopHub.root, 'host');
  await chmod(hubHost, 0o700);
  await expect(withPublishedDeployment(checked, { ...scope, hubGroup }, async () => {}))
    .rejects.toThrow('installed Hub access mismatch');
}, darwinInstallTimeoutMs);

test.skipIf(!upstreamHubSource || !process.getgid?.())('publishes service dependencies with restricted group traversal', async () => {
  const serviceGroup = process.getgid!();
  const { checked, stage, scope, installed } = await promotionHost('service-group-release', undefined, serviceGroup);
  await publishStagedDeployment(checked, stage);
  await withPublishedDeployment(checked, { ...scope, serviceGroup }, async () => {
    for (const directory of ['.', 'runtime', 'web', 'migrations', 'metadata', 'node_modules',
      'assets', 'assets/vault-kit', 'assets/vault-kit/系统视图']) {
      const info = await lstat(join(installed, directory));
      expect([info.gid, info.mode & 0o7777]).toEqual([serviceGroup, 0o710]);
    }
    for (const directory of ['deploy', autoloopHub.root]) {
      expect((await lstat(join(installed, directory))).mode & 0o7777).toBe(0o700);
    }
  });
  await chmod(join(installed, 'web'), 0o700);
  const use = vi.fn();
  await expect(withPublishedDeployment(checked, { ...scope, serviceGroup }, use))
    .rejects.toThrow('installed Service access mismatch');
  expect(use).not.toHaveBeenCalled();
}, darwinInstallTimeoutMs);

async function prepareOwnerLock(root: string, pin: (path: string) => Promise<GenerationNode>) {
  const directory = root + '.owner';
  const lockPath = join(directory, 'lease.sqlite');
  await mkdir(directory, { mode: 0o700 });
  await writeFile(lockPath, '', { mode: 0o600, flag: 'wx' });
  const database = new DatabaseSync(lockPath);
  try { database.exec('PRAGMA user_version = 1'); } finally { database.close(); }
  return pin(lockPath);
}

async function startSystemService(input: {
  root: string;
  hubOwner: { uid: number; gid: number };
  serviceOwner: { uid: number; gid: number };
  serviceEntry: string;
  worker: { uid: number; gid: number; entry: string };
  supervisorEntry(endpoint: string, program: { path: string; sha256: string }, workerEndpoint: string): string;
}) {
  const registry = join(input.root, 'registry');
  const controllerPath = join(input.root, 'controller');
  const endpoint = join(registry, 'service', 'supervisor.sock');
  const workerEndpoint = join(registry, 'worker', 'supervisor.sock');
  const header = join(input.root, 'controller-test.h');
  await writeFile(header, ['#define PATRICK_NATIVE_REGISTRY_TEST 1',
    `constexpr char registry_root[] = ${JSON.stringify(registry)};`,
    'constexpr auto registry_owner = 0U;'].join('\n'), { mode: 0o600, flag: 'wx' });
  child(['--sdk', 'macosx', 'clang++', '-std=c++17', '-Wall', '-Wextra', '-Werror', '-O2', '-include', header,
    join(root, 'deploy/host-controller/main.cc'), '-o', controllerPath], input.root, '/usr/bin/xcrun');
  await chmod(controllerPath, 0o555);
  const program = { path: controllerPath, sha256: sha256(await readFile(controllerPath)) };
  const plan = planHostRegistry({
    registryRoot: registry,
    node: { path: process.execPath, sha256: sha256(await readFile(process.execPath)) },
    roles: {
      service: { ...input.serviceOwner, entry: input.serviceEntry },
      hub: { ...input.hubOwner, entry: 'process.exit(76);' },
      worker: input.worker,
    },
    supervisor: { entry: 'process.exit(76);' },
    serviceSupervisor: { entry: input.supervisorEntry(endpoint, program, workerEndpoint) },
    workerSupervisor: { entry: 'process.exit(78);' },
  });
  await applyHostRegistry(plan);
  const label = `com.patrick.admission.service-runtime.${randomBytes(8).toString('hex')}`;
  const job = 'system/' + label;
  const plist = join(input.root, 'supervisor.plist');
  const errors = join(input.root, 'supervisor.stderr');
  await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${controllerPath}</string><string>run-supervisor</string><string>service-with-worker</string></array>
<key>StandardErrorPath</key><string>${errors}</string>
<key>Sockets</key><dict><key>ServiceControl</key><dict>
<key>SockPathName</key><string>${endpoint}</string>
<key>SockPathOwner</key><integer>0</integer>
<key>SockPathGroup</key><integer>${input.serviceOwner.gid}</integer>
<key>SockPathMode</key><integer>432</integer>
</dict><key>WorkerControl</key><dict>
<key>SockPathName</key><string>${workerEndpoint}</string>
<key>SockPathOwner</key><integer>0</integer>
<key>SockPathGroup</key><integer>${input.worker.gid}</integer>
<key>SockPathMode</key><integer>432</integer>
</dict></dict></dict></plist>`, { mode: 0o600, flag: 'wx' });
  const launchctl = (...args: string[]) => child(args, input.root, '/bin/launchctl');
  launchctl('bootstrap', 'system', plist);
  return { endpoint, workerEndpoint, controllerPath,
    signal() { launchctl('kill', 'SIGTERM', job); },
    stop() { launchctl('bootout', job); },
    errors: () => readFile(errors, 'utf8').catch(() => ''),
  };
}

async function firstInstallFixture(name: string, onTestFinished: (cleanup: () => Promise<void>) => void,
  hubOwner?: NonNullable<InstallPreviewEnrollment['hubOwner']>,
  serviceOwner?: NonNullable<InstallPreviewEnrollment['serviceOwner']>,
  release: { packagePath: string; expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy } = complete) {
  const instanceRoot = hubOwner || serviceOwner ? await mkdtemp('/private/tmp/patrick-independent-role-') : join(dir, name);
  if (hubOwner || serviceOwner) {
    onTestFinished(() => rm(instanceRoot, { recursive: true, force: true }));
    if (hubOwner) await chown(instanceRoot, 0, hubOwner.gid);
    await chmod(instanceRoot, serviceOwner ? 0o711 : 0o710);
  } else {
    await mkdir(instanceRoot, { mode: 0o700 });
  }
  const stores = ['packages', 'releases', 'data', 'history'] as const;
  const pin = async (path: string) => {
    const info = await lstat(path, { bigint: true });
    return { device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
  };
  const storePins = await Promise.all(stores.map(async name => {
    const path = join(instanceRoot, name);
    await mkdir(path, { mode: 0o700 });
    if (hubOwner && (name === 'releases' || name === 'data')) {
      await chown(path, 0, hubOwner.gid);
      await chmod(path, 0o710);
    }
    if (serviceOwner && (name === 'data' || name === 'releases')) await chmod(path, 0o711);
    return [name, await pin(path)];
  }));
  const { expected, policy } = release;
  await cp(release.packagePath, join(instanceRoot, 'packages', expected.packageSha256 + '.json'));
  const identity = { accountId: 'owner', scopeId: 'workspace', deviceId: 'darwin', domains: ['personal'], configRevision: 'r1' };
  const certificate = join(dir, name + '-session.pem');
  const privateKey = join(dir, name + '-session.key');
  child(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', privateKey,
    '-out', certificate, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], dir, '/usr/bin/openssl');
  const ca = await readFile(certificate, 'utf8');
  const bearer = randomBytes(32).toString('hex');
  let requests = 0;
  const endpoint = createServer({ cert: ca, key: await readFile(privateKey) }, (request, response) => {
    requests++;
    if (request.url !== '/api/v1/session' || request.method !== 'GET' || request.headers.authorization !== 'Bearer ' + bearer) {
      response.writeHead(401).end();
      return;
    }
    response.end(JSON.stringify({ schema_version: '1.0', scope: { account_id: identity.accountId, permission_epoch: 1, data_domain: 'personal' },
      data: { account_id: identity.accountId, caller_id: 'web', auth_epoch: 1, domains: identity.domains } }));
  });
  await new Promise<void>((resolve, reject) => { endpoint.once('error', reject); endpoint.listen(0, '127.0.0.1', resolve); });
  onTestFinished(() => new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve())));
  const address = endpoint.address();
  if (!address || typeof address === 'string') throw new Error('fixture endpoint missing');
  const origin = 'https://localhost:' + address.port;
  const uid = process.geteuid!();
  const captureHost = hostname();
  const node = await realpath(process.execPath);
  let loseAck = false;
  let queue: Promise<unknown> = Promise.resolve();
  const enrollment: InstallPreviewEnrollment = {
    installationId: 'first-install', releaseId: 'release', identity, hostname: captureHost, uid, root: instanceRoot,
    firstGenerationId: 'first-generation',
    rootNode: await pin(instanceRoot), stores: Object.fromEntries(storePins), node: { path: node, sha256: sha256(await readFile(node)) },
    expected, policy, targetSchema: expected.activeSchema, reserveBytes: { releases: 1000, data: 1000 },
    ...(hubOwner ? { hubOwner } : {}),
    ...(serviceOwner ? { serviceOwner } : {}),
    deployment: { ...registration, ...(await (installController ??= buildInstallController())),
      instanceRoot, origin, listener: { ...registration.listener, port: address.port === 43123 ? 43124 : 43123 },
      ...(hubOwner ? { accounts: { ...registration.accounts, hub: '_www' }, hubSupervisorGid: hubOwner.gid } : {}),
      ...(serviceOwner ? { accounts: { ...registration.accounts, ...(hubOwner ? { hub: '_www' } : {}),
        service: '_mdnsresponder' }, serviceSupervisorGid: serviceOwner.gid } : {}),
      certificatePath: join(instanceRoot, 'caddy/trust', 'cert.pem'),
      keyPath: join(instanceRoot, 'caddy/trust', 'key.ref') },
    templates: Object.fromEntries(await Promise.all(Object.entries(deploymentPaths).map(async ([role, path]) => [role, await readFile(join(root, path), 'utf8')]))),
    tls: { rpId: new URL(origin).hostname, caSha256: sha256(Buffer.from(ca)) },
    owner: { withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      const run = queue.then(async () => {
        const result = await read(instanceRoot);
        if (loseAck) { loseAck = false; throw new Error('lost owner response'); }
        return result;
      });
      queue = run.catch(() => {});
      return run;
    } },
  };
  const approvals = generateKeyPairSync('ed25519');
  const journal = generateKeyPairSync('ed25519');
  const pem = (key: typeof approvals.publicKey) => key.export({ type: 'spki', format: 'pem' }) as string;
  const installOperations: Record<string, InstallReleaseEnrollment> = {};
  const provisioning = createRuntimeProvisioning({
    registration: { identity, captureHost, serviceUid: uid, minimumFreeBytes: 1, dataRoot: join(instanceRoot, 'data'),
      profile: 'test', origin, rpId: enrollment.tls.rpId, listener: { ...enrollment.deployment.listener, origin } },
    hostCapabilities: { installPreviews: { release: enrollment }, installOperations },
    service: { databasePath: join(instanceRoot, 'data', 'service.sqlite'), credentialDirectory: join(instanceRoot, 'credentials'),
      recoveryRuntime: { attach() { throw new Error('unexpected runtime start'); } },
      bindRecoveryOperations() { throw new Error('unexpected recovery startup'); } },
  });
  const cli = createInstalledCli(provisioning);
  const args = ['install', '--release', 'release'];
  const operationId = 'publish';
  const run = (action: string) => cli.run([...args, '--operation', operationId, '--' + action]);
  const preview = await cli.run(args);
  expect(preview.status, preview.code).toBe('preview');
  expect(preview.installPreview?.firstGenerationId).toBe('first-generation');
  const planSha256 = preview.installPreview!.planSha256;
  const approve = (plan: string, id = operationId, key = approvals.privateKey) => sign(null, installReleaseApproval({
    installationId: enrollment.installationId, releaseId: 'release', planSha256: plan,
  }, id), key).toString('base64');
  const records = () => readdir(join(instanceRoot, 'history'));
  const releaseStore = join(instanceRoot, 'releases');
  const published = join(releaseStore, expected.packageSha256);
  const signer = { signJournal: async (bytes: Uint8Array) => sign(null, bytes, journal.privateKey).toString('base64') };
  const operation = { releaseId: 'release', planSha256, journalKeyId: 'host-controller',
    journalPublicKey: pem(journal.publicKey), approvalPublicKey: pem(approvals.publicKey) };
  return { instanceRoot, identity, expected, policy, pin, enrollment, installOperations, cli, args, run, operation, operationId,
    planSha256, approve, signer, journal, pem, records, releaseStore, published, bearer, ca, origin,
    dropAcknowledgement() { loseAck = true; }, requestCount: () => requests };
}

test('previews the native installation while preserving a retired enrolled directory', async ({ onTestFinished }) => {
  const { enrollment, instanceRoot, pin, planSha256 } = await firstInstallFixture('retired-store', onTestFinished);
  const retired = join(instanceRoot, 'lima');
  await mkdir(retired, { mode: 0o700 });
  await writeFile(join(retired, 'existing-data'), 'preserve');
  expect(await previewFirstInstall(() => enrollment, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_LAYOUT' });
  const legacy = { ...enrollment, stores: { ...enrollment.stores, lima: await pin(retired) },
    reserveBytes: { ...enrollment.reserveBytes, lima: Number.MAX_SAFE_INTEGER } };
  const preview = () => previewFirstInstall(() => legacy, 'release');
  expect(await preview()).toMatchObject({ status: 'preview', planSha256, volumes: [{ roles: ['releases', 'data'] }] });
  const saved = join(dirname(instanceRoot), 'retired-store-saved');
  await rename(retired, saved);
  try {
    expect(await preview()).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_LAYOUT' });
    await mkdir(retired, { mode: 0o700 });
    expect(await preview()).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_LAYOUT' });
    expect(await readFile(join(saved, 'existing-data'), 'utf8')).toBe('preserve');
  } finally {
    await rm(retired, { recursive: true, force: true });
    await rename(saved, retired);
  }
}, darwinInstallTimeoutMs);

test.skipIf(process.arch !== 'arm64' || process.version !== 'v26.13.1')(
  'reads back a published v2 install after acknowledgement loss without admitting a legacy write', async ({ onTestFinished }) => {
    const fixture = await firstInstallFixture('legacy-install-cli', onTestFinished);
    const { instanceRoot, enrollment, operation, operationId, installOperations, journal, approve, run, cli,
      signer, records, published, dropAcknowledgement } = fixture;
    const legacy = readLegacyRuntimeFixture();
    const history = join(instanceRoot, 'history');
    const retired = join(instanceRoot, 'lima');
    const releasesRoot = fixture.releaseStore;
    await mkdir(retired, { mode: 0o700 });
    await writeFile(join(retired, 'original'), 'preserved');
    enrollment.stores.lima = await fixture.pin(retired);
    enrollment.reserveBytes.lima = 1000;
    await unlink(join(instanceRoot, 'packages', fixture.expected.packageSha256 + '.json'));
    const path = join(instanceRoot, 'packages', legacy.expected.packageSha256 + '.json');
    await writeFile(path, legacy.archive);
    enrollment.expected = legacy.expected;
    enrollment.policy = legacy.policy;
    const receipt = await verifyEmittedRuntimeCandidate(path, {
      expected: legacy.expected, policy: legacy.policy, staging: enrollment.owner!,
    });

    // The v2 preview fields and deployment ordering are fixed by the retired installer.
    const templates = { caddy: Buffer.from(enrollment.templates.caddy), service: Buffer.from(enrollment.templates.service),
      hub: Buffer.from(enrollment.templates.hub), worker: Buffer.from(enrollment.templates.worker) };
    const common = {
      installationId: enrollment.installationId, releaseId: enrollment.releaseId, identity: enrollment.identity,
      uid: enrollment.uid, hostname: enrollment.hostname, node: enrollment.node, root: enrollment.root,
      rootNode: enrollment.rootNode, policy: enrollment.policy, expected: enrollment.expected,
      manifestSha256: receipt.manifestSha256, targetSchema: enrollment.targetSchema, deployment: enrollment.deployment,
      renderedSha256: sha256(bytes(renderDeploymentTemplates(templates, enrollment.deployment))),
      required: ['schema-bootstrap', 'fixed-origin-tls', 'owner-passkey', 'authenticated-session'], tls: enrollment.tls,
      firstGenerationId: enrollment.firstGenerationId, autoloopKernelSha256,
    };
    const descriptors = Object.values(deploymentPaths).map(path => receipt.materials.find(row => row.path === path)!);
    const limaDescriptor = receipt.materials.find(row => row.path === 'deploy/lima/executor.yaml')!;
    const { packages, releases, data, history: historyPin } = enrollment.stores;
    const stores = { packages, releases, data, history: historyPin };
    const { lima: limaReserve, ...reserveBytes } = enrollment.reserveBytes;
    const needed = receipt.materials.reduce((total, row) => total + row.bytes, reserveBytes.releases + reserveBytes.data);
    const planSha256 = sha256(bytes({ ...common, format: 'patrick-first-install-preview-v2',
      stores: enrollment.stores, reserveBytes: enrollment.reserveBytes, descriptors: [...descriptors, limaDescriptor],
      volumes: [{ roles: ['releases', 'data', 'lima'], requiredBytes: String(needed + limaReserve!) }] }));
    const newPlanForOldPackage = sha256(bytes({ ...common, format: 'patrick-first-install-preview-v3',
      stores, reserveBytes, descriptors, volumes: [{ roles: ['releases', 'data'], requiredBytes: String(needed) }] }));
    const signedRecords: string[] = [];
    const operationSigner = async (payload: Uint8Array) => {
      signedRecords.push(JSON.parse(Buffer.from(payload).toString()).kind);
      return signer.signJournal(payload);
    };
    function enroll(plan: string) {
      installOperations[operationId] = { ...operation, planSha256: plan, approval: approve(plan), signJournal: operationSigner };
    }
    expect(await cli.run(fixture.args)).toMatchObject({ status: 'blocked', code: 'INSTALL_PREVIEW_PACKAGE' });
    for (const plan of [planSha256, newPlanForOldPackage]) {
      enroll(plan);
      expect(await run('execute')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
      expect(await records()).toEqual([]);
      expect(await readdir(releasesRoot)).toEqual([]);
      expect(signedRecords).toEqual([]);
    }

    const request = { operationId, command: 'install' as const, targetId: 'release', planSha256, expectedGeneration: null };
    const historyNode = await lstat(history);
    const oldRegistration = {
      root: { path: history, device: historyNode.dev, inode: historyNode.ino },
      identity: { ...enrollment.identity, installationId: enrollment.installationId },
      plan: { command: request.command, targetId: request.targetId, planSha256, expectedGeneration: null,
        nextGeneration: null, releaseSha256: legacy.expected.packageSha256 },
      authority: { keyId: operation.journalKeyId, async verify(payload: Uint8Array, signature: string) {
        return verifySignature(null, payload, journal.publicKey, Buffer.from(signature, 'base64'));
      } },
      evidence: { version: 'install-release-v1', async observe(): Promise<never> { throw new Error('fixture seeds only the claim'); } },
    };
    const oldJournal = createLifecycleJournal(() => oldRegistration, { sign: signer.signJournal });
    enroll(planSha256);
    await oldJournal.reserve(request);
    expect(await run('execute')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
    expect(await records()).toHaveLength(1);
    expect((await oldJournal.claim(request)).status).toBe('claimed');
    expect(await run('execute')).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
    expect(await records()).toHaveLength(2);
    expect(await readdir(releasesRoot)).toEqual([]);
    expect(signedRecords).toEqual([]);

    // Recreate the already-published tree from the retained archive under the temporary fixture owner.
    const destination = join(history, '.previously-published');
    await stageVerifiedEmittedRuntime(receipt, { staging: enrollment.owner!, destination });
    const publishedLegacy = join(releasesRoot, legacy.expected.packageSha256);
    await rename(destination, publishedLegacy);
    const publishedNode = await fixture.pin(publishedLegacy);
    const caddy = join(publishedLegacy, deploymentPaths.caddy);
    const caddyBytes = await readFile(caddy);
    await writeFile(caddy, 'changed publication');
    expect(await run('execute')).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
    expect(await records()).toHaveLength(2);
    expect(signedRecords).toEqual([]);
    await writeFile(caddy, caddyBytes);

    dropAcknowledgement();
    expect(await run('execute')).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
    const completed = await run('readback');
    expect(completed).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
    expect((await run('execute')).lifecycleReceipt).toEqual(completed.lifecycleReceipt);
    expect(signedRecords).toEqual(['terminal']);
    expect(await fixture.pin(publishedLegacy)).toEqual(publishedNode);
    expect(await readdir(releasesRoot)).toEqual([legacy.expected.packageSha256]);
    expect(await lstat(published).catch(() => undefined)).toBeUndefined();
    expect(await records()).toHaveLength(3);
    installOperations[operationId] = { ...operation, planSha256, generation: { id: 'first-generation' } };
    expect((await run('readback')).lifecycleReceipt).toEqual(completed.lifecycleReceipt);
    expect(await run('prepare-generation')).toMatchObject({ status: 'blocked', code: 'INSTALL_GENERATION_ADMISSION_FAILED' });
    expect(await readdir(join(instanceRoot, 'data'))).toEqual([]);

    const saved = join(dirname(instanceRoot), 'legacy-install-cli-saved');
    await rename(retired, saved);
    expect(await run('readback')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
    await mkdir(retired, { mode: 0o700 });
    expect(await run('readback')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
    expect(await readFile(join(saved, 'original'), 'utf8')).toBe('preserved');
  }, darwinInstallTimeoutMs);
test('keeps a verified Node binary admitted when an ancestor gains an unrelated entry', async ({ onTestFinished }) => {
  const { enrollment } = await firstInstallFixture('node-ancestor-entry', onTestFinished);
  nodeAncestorChange.path = dirname(dirname(enrollment.node.path));
  nodeAncestorChange.reads = 0;
  try {
    expect(await previewFirstInstall(() => enrollment, 'release')).toMatchObject({ status: 'preview' });
    expect(nodeAncestorChange.reads).toBeGreaterThan(1);
  } finally {
    nodeAncestorChange.path = '';
    nodeAncestorChange.reads = 0;
  }
}, darwinInstallTimeoutMs);

test.skipIf(!upstreamHubSource)('first install initializes Hub from the signed package', async ({ onTestFinished }) => {
  const { args, operation, operationId, installOperations, signer, approve, planSha256, instanceRoot, enrollment } =
    await firstInstallFixture('first-install-packaged-hub', onTestFinished);
  const cli = createFirstInstallCli({
    identity: enrollment.identity, captureHost: enrollment.hostname, serviceUid: enrollment.uid,
    dataRoot: join(instanceRoot, 'data'), minimumFreeBytes: 1, profile: 'Headless',
    origin: enrollment.deployment.origin, rpId: enrollment.tls.rpId,
    installPreviews: { release: enrollment }, installOperations,
  });
  const alteredFolder = join(dir, '0'.repeat(64));
  await mkdir(alteredFolder, { mode: 0o700 });
  const alteredPath = join(alteredFolder, 'patrick-host-controller');
  await cp(enrollment.deployment.controllerPath, alteredPath);
  const altered = { ...enrollment, deployment: { ...enrollment.deployment, controllerPath: alteredPath, controllerSha256: '0'.repeat(64) } };
  expect(await previewFirstInstall(() => altered, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
  const controllerDirectory = dirname(enrollment.deployment.controllerPath);
  await chmod(controllerDirectory, 0o770);
  try {
    expect(await previewFirstInstall(() => enrollment, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
  } finally {
    await chmod(controllerDirectory, 0o700);
  }
  child(['+a', 'everyone allow write', enrollment.deployment.controllerPath], dir, '/bin/chmod');
  try {
    expect(await previewFirstInstall(() => enrollment, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
  } finally {
    child(['-N', enrollment.deployment.controllerPath], dir, '/bin/chmod');
  }
  expect(await readdir(join(instanceRoot, 'data'))).toEqual([]);
  expect(await cli.run(args)).toMatchObject({
    code: 'INSTALL_BOOTSTRAP_PREVIEW', installPreview: { planSha256 },
  });
  const run = (action: string) => cli.run([...args, '--operation', operationId, '--' + action]);
  const invalid = { ...enrollment, hubOwner: { uid: 0, gid: 1 } };
  expect(await previewFirstInstall(() => invalid, 'release'))
    .toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
  const invalidService = { ...enrollment, serviceOwner: { uid: 0, gid: 1 } };
  expect(await previewFirstInstall(() => invalidService, 'release'))
    .toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
  installOperations[operationId] = { ...operation, ...signer, approval: approve(planSha256), generation: { id: 'first-generation' } };
  expect(await run('execute')).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
  expect(await run('readback')).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
  expect(await run('prepare-generation')).toMatchObject({
    status: 'completed', code: 'INSTALL_GENERATION_PREPARED', generationId: 'first-generation',
  });
  const hub = new DatabaseSync(join(instanceRoot, 'data', 'first-generation', 'hub', 'hub.db'), { readOnly: true });
  try {
    expect(hub.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(hub.prepare('SELECT name FROM sqlite_schema WHERE type = ? ORDER BY name').all('table')).toEqual(
      ['facts', 'projection_meta', 'projection_pending', 'projection_refs', 'projections'].map(name => ({ name })));
  } finally { hub.close(); }
}, darwinInstallTimeoutMs);

test.skipIf(!upstreamHubSource || process.geteuid?.() !== 0)(
  'first install assigns the Service data to the registered independent UID', async ({ onTestFinished }) => {
    const account = (name: string) => ({
      uid: Number(child(['-u', name], dir, '/usr/bin/id').trim()),
      gid: Number(child(['-g', name], dir, '/usr/bin/id').trim()),
    });
    const hubOwner = account('_www');
    const serviceOwner = account('_mdnsresponder');
    let release;
    if (systemSignedInput) {
      const { archive, pins } = JSON.parse(systemSignedInput) as { archive: string; pins: string };
      const { expected, policy } = JSON.parse(await readFile(pins, 'utf8')) as {
        expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy;
      };
      expect(expected.packageSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(sha256(await readFile(archive))).toBe(expected.packageSha256);
      release = { packagePath: archive, expected, policy };
    }
    const { instanceRoot, enrollment, expected, policy, identity, pin, published, run, operation, operationId, installOperations,
      signer, approve, planSha256 } =
      await firstInstallFixture('first-install-independent-service', onTestFinished, hubOwner, serviceOwner, release);
    const invalid = { ...enrollment, serviceOwner: { ...serviceOwner, uid: hubOwner.uid } };
    expect(await previewFirstInstall(() => invalid, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
    const workerOwner = account('_networkd');
    function withWorkerGroup(workerSupervisorGid: number) {
      return { ...enrollment, deployment: { ...enrollment.deployment,
        accounts: { ...enrollment.deployment.accounts, worker: '_networkd' }, workerSupervisorGid } };
    }
    const mismatchedWorkerGroup = withWorkerGroup(workerOwner.gid + 1);
    const registeredWorkerGroup = withWorkerGroup(workerOwner.gid);
    expect(await previewFirstInstall(() => mismatchedWorkerGroup, 'release'))
      .toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
    expect(await previewFirstInstall(() => registeredWorkerGroup, 'release'))
      .toMatchObject({ status: 'preview' });
    child(['+a', '_mdnsresponder deny search', instanceRoot], dir, '/bin/chmod');
    try {
      expect(await previewFirstInstall(() => enrollment, 'release')).toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
    } finally {
      child(['-N', instanceRoot], dir, '/bin/chmod');
    }
    const approved = { ...operation, ...signer, approval: approve(planSha256), generation: { id: 'first-generation' } };
    installOperations[operationId] = approved;
    expect(await run('execute')).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
    const readRole = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { accessSync, constants } from 'node:fs';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const release = process.argv[1];
      for (const path of ['runtime/service.mjs', 'web/index.html', 'migrations/manifest.json', 'metadata/runtime-materials.json']) {
        accessSync(join(release, path), constants.R_OK);
        assert.throws(() => accessSync(join(release, path), constants.W_OK), { code: 'EACCES' });
      }
      for (const path of ${JSON.stringify([join(autoloopHub.root, autoloopHub.entry), deploymentPaths.caddy])}) {
        assert.throws(() => accessSync(join(release, path), constants.R_OK), { code: 'EACCES' });
      }
      const service = await import(pathToFileURL(join(release, 'runtime/service.mjs')).href);
      assert.equal(typeof service.runInstalledService, 'function');
    `, published], { ...serviceOwner, cwd: instanceRoot, env: {}, encoding: 'utf8', timeout: 10_000 });
    expect([readRole.status, readRole.error, readRole.stderr]).toEqual([0, undefined, '']);
    const generation = await prepareFirstInstallGeneration(() => enrollment, 'release', operationId, approved, () => {});
    expect(await run('prepare-generation')).toMatchObject({ status: 'completed', code: 'INSTALL_GENERATION_PREPARED' });
    const prepared = join(instanceRoot, 'data', generation.id);
    const serviceData = join(prepared, 'service');
    const entries = ['.', 'service', 'service/service.sqlite', 'service/answers.sqlite', 'hub', 'hub/hub.db'];
    const nodes = await Promise.all(entries.map(path => lstat(join(prepared, path))));
    expect(nodes.map(info => [info.uid, info.mode & 0o7777])).toEqual([
      [0, 0o711], [serviceOwner.uid, 0o700], [serviceOwner.uid, 0o600], [serviceOwner.uid, 0o600],
      [hubOwner.uid, 0o700], [hubOwner.uid, 0o600],
    ]);
    expect(generation.roles.service).toEqual(await pin(serviceData));
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { accessSync, constants } from 'node:fs';
      for (const path of ['service.sqlite', 'answers.sqlite']) {
        const database = new DatabaseSync(path);
        try { database.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; ROLLBACK'); }
        finally { database.close(); }
      }
      for (const path of ['..', '../hub', '../../..']) {
        try { accessSync(path, constants.W_OK); process.exitCode = 1; }
        catch (error) { if (error.code !== 'EACCES') throw error; }
      }
    `], { ...serviceOwner, cwd: serviceData, env: {}, encoding: 'utf8', timeout: 5000 });
    expect([probe.status, probe.error, probe.stderr]).toEqual([0, undefined, '']);

    const control = join(instanceRoot, 'runtime', 'service-control');
    await mkdir(control, { recursive: true, mode: 0o700 });
    const writerPath = join(control, 'writer.sqlite');
    await writeFile(writerPath, '', { mode: 0o600, flag: 'wx' });
    await chown(writerPath, 0, 0);
    const fence = new DatabaseSync(writerPath);
    try { fence.exec('PRAGMA user_version = 1'); } finally { fence.close(); }
    const hubControl = join(instanceRoot, 'runtime', 'hub-control');
    await mkdir(hubControl, { mode: 0o700 });
    const hubWriter = join(hubControl, 'writer.sqlite');
    await writeFile(hubWriter, '', { mode: 0o600, flag: 'wx' });
    const hubFence = new DatabaseSync(hubWriter);
    try { hubFence.exec('PRAGMA user_version = 1'); } finally { hubFence.close(); }
    await chown(hubWriter, hubOwner.uid, hubOwner.gid);
    const key = generateKeyPairSync('ed25519');
    const selected: GenerationEnrollment = {
      installationId: enrollment.installationId, hostId: 'fixture-host', identity, root: instanceRoot,
      target: expected.target, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      rootNode: enrollment.rootNode, stores: enrollment.stores, ownerLockNode: await prepareOwnerLock(instanceRoot, pin),
      hubOwner, releases: [{ expected, policy }], generations: [generation],
      hubRole: { rootNode: await pin(hubControl), lockNode: await prepareOwnerLock(hubControl, pin), writerNode: await pin(hubWriter) },
      serviceRole: { ...serviceOwner, controllerOwned: true, rootNode: await pin(control), writerNode: await pin(writerPath) },
    };
    const store = createGenerationStore(selected, undefined, {
      async signRecord(payload) { return sign(null, payload, key.privateKey).toString('base64'); },
    });
    const order = store.order('select-service', null, generation.id);
    const envelope = canonicalize({ order, signature: sign(null, bytes(order), key.privateKey).toString('base64') });
    expect(await store.select(envelope)).toMatchObject({ current: { order } });

    const socketProbe = createHttpServer();
    socketProbe.listen(0, '127.0.0.1');
    await once(socketProbe, 'listening');
    const listenerAddress = socketProbe.address();
    socketProbe.close();
    await once(socketProbe, 'close');
    if (!listenerAddress || typeof listenerAddress === 'string') throw new Error('fixture endpoint missing');
    const origin = enrollment.deployment.origin;
    const listener = { host: '127.0.0.1', port: listenerAddress.port, origin };
    const handoffKey = generateKeyPairSync('ed25519');
    const handoffPublicKey = handoffKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signingKeyPath = join(control, 'selection-signing.pem');
    await writeFile(signingKeyPath, handoffKey.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    const compositionPath = pathToFileURL(join(published, 'runtime', 'composition.mjs')).href;
    const serviceRegistration = {
      root: selected.root, rootNode: selected.rootNode, installationId: selected.installationId, hostId: selected.hostId,
      identity, captureHost: enrollment.hostname, ...serviceOwner, publicKey: handoffPublicKey,
    };
    const databasePath = join(serviceData, 'service.sqlite');
    const fixtureDatabase = openDatabase(databasePath);
    let requestId: string;
    try {
      const now = () => new Date();
      fixtureDatabase.prepare('INSERT INTO accounts VALUES (?,?,?,?)').run(identity.accountId, 1, 1, now().toISOString());
      fixtureDatabase.prepare('INSERT INTO caller_scopes VALUES (?,?,?,?,NULL)').run(identity.accountId, 'web', 'personal', 'owner');
      const consultation = await createConsultationApi(fixtureDatabase, { now }).createConsultation({
        account_id: identity.accountId, caller_id: 'web', auth_epoch: 1, domains: ['personal'], operations: ['owner'],
      }, {
        client_request_id: 'installed-worker-tick', text: 'Isolated T23 request', data_domain: 'personal', parent_work_id: null,
      });
      requestId = consultation.request_id;
      fixtureDatabase.pragma('journal_mode = DELETE');
    } finally {
      fixtureDatabase.close();
    }
    const workerBootstrap = await build({
      stdin: { resolveDir: root, contents: `
        import { accessSync, constants } from 'node:fs';
        import { runSupervisedWorkerRole } from './deploy/runtime/role-launch.js';
        try {
          accessSync(${JSON.stringify(join(serviceData, 'service.sqlite'))}, constants.R_OK);
          process.exit(77);
        } catch (error) {
          if (error.code !== 'EACCES') throw error;
        }
        await runSupervisedWorkerRole(() => {
          console.log(JSON.stringify({ uid: process.getuid(), gid: process.getgid() }));
          process.kill(process.pid, 'SIGTERM');
        });
      ` },
      bundle: true, write: false, format: 'esm', platform: 'node',
      external: ['./composition.js', './service.js', './worker.js'],
    });
    let hubChecks = 0;
    let reportedCommit = '0'.repeat(40);
    const postedEvents: unknown[] = [];
    const operationalHub = createHttpServer(async (request, response) => {
      if (request.url === '/healthz' && !request.headers.authorization) {
        hubChecks++;
        return response.end(JSON.stringify({ ok: true, commit: reportedCommit }));
      }
      if (request.headers.authorization !== 'Bearer fixture-source') return response.writeHead(401).end();
      if (request.url === '/v1/events' && request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        postedEvents.push(JSON.parse(body).type);
        return response.end(JSON.stringify({ event: 1, duplicate: false, routed: ['咨询'] }));
      }
      if (request.url === '/v1/events/1') {
        return response.end(JSON.stringify({ event: 1, runs: [{ run: 1, rule: '咨询', state: 'queued' }] }));
      }
      return response.writeHead(404).end();
    });
    operationalHub.listen(0, '127.0.0.1');
    await once(operationalHub, 'listening');
    onTestFinished(() => new Promise<void>(done => {
      operationalHub.close(() => done());
      operationalHub.closeAllConnections();
    }));
    const hubAddress = operationalHub.address();
    if (!hubAddress || typeof hubAddress === 'string') throw new Error('fixture Hub endpoint missing');
    const hubOrigin = `http://127.0.0.1:${hubAddress.port}`;
    const service = await startSystemService({
      root: instanceRoot, hubOwner, serviceOwner,
      worker: { ...workerOwner, entry: workerBootstrap.outputFiles[0].text },
      serviceEntry: `
        import { runSupervisedServiceRole } from ${JSON.stringify(compositionPath)};
        const enrolled = ${JSON.stringify(serviceRegistration)};
        const listener = ${JSON.stringify(listener)};
        await runSupervisedServiceRole(enrolled, paths => ({
          registration: {
            identity: enrolled.identity, captureHost: enrolled.captureHost, serviceUid: enrolled.uid,
            profile: 'local', dataRoot: paths.dataRoot, minimumFreeBytes: 0,
            origin: listener.origin, rpId: ${JSON.stringify(enrollment.tls.rpId)}, listener,
            operationalHub: { origin: ${JSON.stringify(hubOrigin)}, commit: ${JSON.stringify(PINNED_HUB_COMMIT)} },
          },
          service: {
            databasePath: paths.databasePath, credentialDirectory: paths.credentialDirectory,
            bindRecoveryOperations() {
              return { root: paths.dataRoot, targets: {}, authority: {
                keyId: 'fixture', async sign() { throw new Error('unexpected recovery signature'); },
                async verify() { return false; },
              } };
            },
          },
          worker: { keys: { owner: 'fixture-owner', worker: 'fixture-worker', source: 'fixture-source' } },
        }), () => console.log(JSON.stringify({ event: 'ready', uid: process.getuid(), gid: process.getgid() })));
      `,
      supervisorEntry(endpoint, program, workerEndpoint) {
        return `
          import { createPrivateKey, sign } from 'node:crypto';
          import { readFileSync } from 'node:fs';
          import { ownerBootstrapControlEndpoint, runSelectedServiceSupervisor } from ${JSON.stringify(compositionPath)};
          const privateKey = createPrivateKey(readFileSync(${JSON.stringify(signingKeyPath)}));
          let rejectNext = true;
          await runSelectedServiceSupervisor(${JSON.stringify(program)}, ${JSON.stringify(endpoint)},
            ${JSON.stringify(selected)}, undefined, { publicKey: ${JSON.stringify(handoffPublicKey)},
              signSelection(bytes) {
                if (rejectNext) {
                  rejectNext = false;
                  throw new Error('FIXTURE_SELECTION_SIGNING_UNAVAILABLE');
                }
                return sign(null, bytes, privateKey).toString('base64');
              } }, ${JSON.stringify(workerEndpoint)},
            { endpoint: ownerBootstrapControlEndpoint(${JSON.stringify(instanceRoot)}) });
        `;
      },
    });
    const ownerEndpoint = ownerBootstrapControlEndpoint(instanceRoot);
    try {
      await vi.waitFor(async () => expect((await lstat(service.endpoint)).isSocket()).toBe(true), { timeout: 5000 });
      expect((await lstat(service.workerEndpoint)).gid).toBe(workerOwner.gid);
      const rejectedStartedAt = performance.now();
      const rejected = spawnSync(service.controllerPath, ['run-role', 'service'], {
        ...serviceOwner, cwd: instanceRoot, env: {}, encoding: 'utf8', timeout: 75_000,
      });
      const rejectedDuration = Math.round(performance.now() - rejectedStartedAt);
      const rejectedCodes = (rejected.stderr ?? '').match(/\b(?:PATRICK_ROLE|INSTALLED_SERVICE)_[A-Z_]+\b/g);
      const rejectedDiagnostic = `Service rejection after ${rejectedDuration}ms: ${rejectedCodes?.join(', ') || 'no role diagnostic'}`;
      expect([rejected.status, rejected.error, rejected.stdout], rejectedDiagnostic).toEqual([1, undefined, '']);
      await vi.waitFor(async () => {
        const failures = (await service.errors()).split('\n')
          .filter(line => line.startsWith('INSTALLED_SERVICE_SUPERVISOR_SESSION_FAILED '));
        expect(failures, rejectedDiagnostic).toHaveLength(1);
        expect(failures[0], rejectedDiagnostic).toMatch(
          /^INSTALLED_SERVICE_SUPERVISOR_SESSION_FAILED SIGN_SELECTION \d+ms FIXTURE_SELECTION_SIGNING_UNAVAILABLE$/,
        );
      }, { timeout: 5000 });
      await expect(lstat(join(control, 'active-session.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await vi.waitFor(async () => {
        const ownerInfo = await lstat(ownerEndpoint);
        expect([ownerInfo.isSocket(), ownerInfo.uid, ownerInfo.mode & 0o7777]).toEqual([true, 0, 0o600]);
      }, { timeout: 5000 });
      await expect(requestInstalledOwnerBootstrap(ownerEndpoint)).resolves.toEqual({
        status: 'unavailable', code: 'OWNER_BOOTSTRAP_UNAVAILABLE',
      });
      await expect(store.select(envelope)).resolves.toMatchObject({ current: { order } });
      const role = spawn(service.controllerPath, ['run-role', 'service'], {
        ...serviceOwner, cwd: instanceRoot, env: {}, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(role, 'close');
      const stdout = createInterface({ input: role.stdout });
      let roleError = '';
      role.stderr.setEncoding('utf8').on('data', (chunk: string) => { roleError += chunk; });
      const serviceUrl = `http://127.0.0.1:${listener.port}`;
      try {
        const [report] = await Promise.race([
          once(stdout, 'line', { signal: AbortSignal.timeout(120_000) }),
          closed.then(() => { throw new Error('service exited before readiness: ' + roleError); }),
        ]);
        expect(JSON.parse(report)).toEqual({ event: 'ready', ...serviceOwner });
        expect((await fetch(`${serviceUrl}/healthz`, { signal: AbortSignal.timeout(3000) })).status).toBe(200);
        expect((await fetch(`${serviceUrl}/`, { signal: AbortSignal.timeout(3000) })).status).toBe(200);
        const firstBootstrap = await requestInstalledOwnerBootstrap(ownerEndpoint);
        expect(firstBootstrap).toMatchObject({ status: 'issued' });
        if (firstBootstrap.status !== 'issued') throw new Error('expected issued owner bootstrap ticket');
        const secondBootstrap = await requestInstalledOwnerBootstrap(ownerEndpoint);
        expect(secondBootstrap).toMatchObject({
          status: 'issued',
          session: firstBootstrap.session,
          selectionSha256: firstBootstrap.selectionSha256,
        });
        if (secondBootstrap.status !== 'issued') throw new Error('expected reissued owner bootstrap ticket');
        expect(secondBootstrap.ticket).not.toBe(firstBootstrap.ticket);
        const revokedChallenge = await fetch(`${serviceUrl}/api/v1/auth/challenge`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-patrick-bootstrap': firstBootstrap.ticket },
          body: JSON.stringify({ rp_id: enrollment.tls.rpId }),
          signal: AbortSignal.timeout(3000),
        });
        expect(revokedChallenge.status).toBe(403);
        const activeChallenge = await fetch(`${serviceUrl}/api/v1/auth/challenge`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'x-patrick-bootstrap': secondBootstrap.ticket },
          body: JSON.stringify({ rp_id: enrollment.tls.rpId }),
          signal: AbortSignal.timeout(3000),
        });
        expect(activeChallenge.status).toBe(200);
        const activeChallengeBody = await activeChallenge.json() as { challenge?: { rp?: { id?: string } } };
        expect(activeChallengeBody.challenge?.rp?.id).toBe(enrollment.tls.rpId);
        expect(hubChecks).toBe(0);
        const workerRole = spawn(service.controllerPath, ['run-role', 'worker'], {
          ...workerOwner, cwd: instanceRoot, env: {}, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let workerOutput = '';
        let workerError = '';
        workerRole.stdout.setEncoding('utf8').on('data', (chunk: string) => { workerOutput += chunk; });
        workerRole.stderr.setEncoding('utf8').on('data', (chunk: string) => { workerError += chunk; });
        try {
          await vi.waitFor(() => expect(hubChecks).toBeGreaterThan(1), { timeout: 10_000 });
          expect(workerOutput).toBe('');
          expect(postedEvents).toEqual([]);
          reportedCommit = PINNED_HUB_COMMIT;
          expect(await once(workerRole, 'close', { signal: AbortSignal.timeout(15_000) }), workerError).toEqual([0, null]);
          expect(JSON.parse(workerOutput)).toEqual(workerOwner);
          expect(postedEvents).toEqual(['consultation.requested']);
        } finally {
          if (workerRole.exitCode === null && workerRole.signalCode === null) workerRole.kill('SIGKILL');
        }
        await expect(store.select(envelope)).rejects.toThrow('INSTALLED_SERVICE_WRITER_BUSY');
        service.signal();
        await expect(Promise.race([closed, delay(35_000, 'timed out', { ref: false })])).resolves.toEqual([0, null]);
        await vi.waitFor(async () => {
          await expect(lstat(join(control, 'active-session.json'))).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(lstat(ownerEndpoint)).rejects.toMatchObject({ code: 'ENOENT' });
        }, { timeout: 5000 });
        await expect(fetch(`${serviceUrl}/healthz`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
        await vi.waitUntil(() => {
          try {
            const writer = reserveServiceWriter(selected, 'selection');
            writer.release();
            return true;
          } catch (error) {
            if (error instanceof Error && error.message === 'INSTALLED_SERVICE_WRITER_BUSY') return false;
            throw error;
          }
        }, { timeout: 5000, message: 'Service writer lock remains held after drain' });
        await expect(store.select(envelope)).resolves.toMatchObject({ current: { order } });
        const observed = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(observed.prepare("SELECT result FROM outbox WHERE event_id = ? AND destination = 'autoloop'")
            .get(`consultation.requested:${requestId}`)).toEqual({ result: 'accepted' });
        } finally { observed.close(); }
      } finally {
        stdout.close();
        if (role.exitCode === null && role.signalCode === null) {
          role.kill('SIGKILL');
          await closed;
        }
      }
    } catch (error) {
      throw new Error([String(error), await service.errors()].filter(Boolean).join('\n'), { cause: error });
    } finally {
      service.stop();
    }
  }, darwinInstallTimeoutMs,
);

test.skipIf(!upstreamHubSource || process.geteuid?.() !== 0)(
  'first install assigns the Hub database to the registered independent UID', async ({ onTestFinished }) => {
    const uid = Number(child(['-u', '_www'], dir, '/usr/bin/id').trim());
    const gid = Number(child(['-g', '_www'], dir, '/usr/bin/id').trim());
    const { instanceRoot, enrollment, expected, policy, identity, pin, published, run, operation, operationId, installOperations,
      signer, approve, planSha256 } =
      await firstInstallFixture('first-install-independent-hub', onTestFinished, { uid, gid });
    const invalid = { ...enrollment, hubOwner: { uid: 0, gid } };
    expect(await previewFirstInstall(() => invalid, 'release'))
      .toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_DEPLOYMENT' });
    const approved = { ...operation, ...signer, approval: approve(planSha256), generation: { id: 'first-generation' } };
    installOperations[operationId] = approved;
    expect(await run('execute')).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
    const generation = await prepareFirstInstallGeneration(() => enrollment, 'release', operationId, approved, () => {});
    expect(generation.id).toBe('first-generation');
    expect(await run('prepare-generation')).toMatchObject({ status: 'completed', code: 'INSTALL_GENERATION_PREPARED' });
    const prepared = join(instanceRoot, 'data', generation.id);
    const nodes = await Promise.all(['.', 'service.sqlite', 'hub', 'hub/hub.db'].map(path => lstat(join(prepared, path))));
    expect(nodes.map(info => [info.uid, info.mode & 0o7777])).toEqual([[0, 0o710], [0, 0o600], [uid, 0o700], [uid, 0o600]]);
    expect([nodes[0]?.gid, nodes[2]?.gid, nodes[3]?.gid]).toEqual([gid, gid, gid]);
    const canAccess = (flag: '-r' | '-w', path: string) => {
      const result = spawnSync('/bin/test', [flag, path], { uid, gid, timeout: 5000 });
      expect(result.error).toBeUndefined();
      return result.status;
    };
    const hubEntry = join(published, autoloopHub.root, autoloopHub.entry);
    expect(canAccess('-r', hubEntry)).toBe(0);
    expect(canAccess('-w', hubEntry)).toBe(1);
    const proxyTemplate = join(published, deploymentPaths.caddy);
    expect((await lstat(proxyTemplate)).isFile()).toBe(true);
    expect(canAccess('-r', proxyTemplate)).toBe(1);
    expect(canAccess('-r', join(instanceRoot, 'packages', expected.packageSha256 + '.json'))).toBe(1);
    expect(canAccess('-r', join(prepared, 'service.sqlite'))).toBe(1);
    expect(canAccess('-w', join(prepared, 'hub', 'hub.db'))).toBe(0);
    const nodeProbe = spawnSync(process.execPath, ['-p', 'JSON.stringify([process.getuid(), process.getgid()])'], {
      uid, gid, cwd: join(prepared, 'hub'), env: {}, encoding: 'utf8', timeout: 5000,
    });
    expect(nodeProbe.status, nodeProbe.error?.message ?? nodeProbe.stderr).toBe(0);
    expect(JSON.parse(nodeProbe.stdout)).toEqual([uid, gid]);

    const runtimeRoot = join(instanceRoot, 'runtime');
    const controlRoot = join(runtimeRoot, 'hub-control');
    for (const directory of [runtimeRoot, controlRoot]) {
      await mkdir(directory, { mode: 0o700 });
      await chown(directory, 0, gid);
      await chmod(directory, 0o710);
    }
    const writerPath = join(controlRoot, 'writer.sqlite');
    await writeFile(writerPath, '', { mode: 0o600, flag: 'wx' });
    const fence = new DatabaseSync(writerPath);
    try { fence.exec('PRAGMA user_version = 1'); } finally { fence.close(); }
    await chown(writerPath, uid, gid);
    function probeWriter() {
      const database = new DatabaseSync(writerPath, { timeout: 0 });
      try { database.exec('BEGIN IMMEDIATE'); } finally { database.close(); }
    }
    const rules = canonicalize(hubRules([process.execPath, '-e', 'process.exit(0)']));
    await writeFile(join(controlRoot, 'rules.json'), rules, { mode: 0o444, flag: 'wx' });
    const key = generateKeyPairSync('ed25519');
    const selected: GenerationEnrollment = {
      installationId: enrollment.installationId, hostId: 'fixture-host', identity, root: instanceRoot,
      target: expected.target, publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      rootNode: enrollment.rootNode, stores: enrollment.stores, ownerLockNode: await prepareOwnerLock(instanceRoot, pin),
      hubOwner: { uid, gid }, releases: [{ expected, policy }], generations: [generation],
      hubRole: { rootNode: await pin(controlRoot), lockNode: await prepareOwnerLock(controlRoot, pin), writerNode: await pin(writerPath) },
    };
    const selectionSigner = {
      async signRecord(payload: Uint8Array) { return sign(null, payload, key.privateKey).toString('base64'); },
    };
    const store = createGenerationStore(selected, undefined, selectionSigner);
    const order = store.order('select-hub', null, generation.id);
    const envelope = canonicalize({ order, signature: sign(null, bytes(order), key.privateKey).toString('base64') });
    await store.select(envelope);
    const probe = createHttpServer();
    await new Promise<void>((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
    const address = probe.address();
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    if (!address || typeof address === 'string') throw new Error('fixture endpoint missing');
    const origin = 'http://127.0.0.1:' + address.port;
    const hubRegistration = {
      rulesSha256: sha256(Buffer.from(rules)), listener: { host: '127.0.0.1' as const, port: address.port }, publicUrl: origin,
    };
    await expect(startSelectedHubRole(selected, undefined, hubRegistration)).rejects.toThrow('INSTALLED_HUB_RULES_DIRECTORY_INVALID');
    await chmod(controlRoot, 0o750);
    const runningStore = createGenerationStore(selected, undefined, selectionSigner);
    const hub = await startSelectedHubRole(selected, undefined, hubRegistration);
    try {
      expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
      const keyFile = await lstat(join(prepared, 'hub', 'master.key'));
      expect([keyFile.uid, keyFile.gid, keyFile.mode & 0o7777]).toEqual([uid, gid, 0o600]);
      expect(probeWriter).toThrow('database is locked');
      await expect(runningStore.select(envelope)).rejects.toThrow('INSTALLED_ROOT_OWNER_BUSY');
    } finally {
      hub.runtime.stop();
      expect(await hub.runtime.drain()).toMatchObject({ state: 'closed' });
    }
    expect(probeWriter).not.toThrow();
    await expect(runningStore.select(envelope)).resolves.toMatchObject({ current: { order } });
  }, darwinInstallTimeoutMs,
);

test.skipIf(!upstreamHubSource)('starts the packaged Hub on the confirmed database and holds its role lock until exit', async ({ onTestFinished }) => {
  const fixture = await firstInstallFixture('selected-packaged-hub', onTestFinished);
  const { instanceRoot, identity, expected, policy, pin, enrollment, run, operation, operationId, installOperations, signer, approve, planSha256 } = fixture;
  const approved = { ...operation, ...signer, approval: approve(planSha256), generation: { id: 'first-generation' } };
  installOperations[operationId] = approved;
  expect(await run('execute')).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED' });
  const generation = await prepareFirstInstallGeneration(() => enrollment, 'release', operationId, approved, () => {});
  const nextRoot = join(instanceRoot, 'data', 'next-generation');
  await cp(join(instanceRoot, 'data', generation.id), nextRoot, { recursive: true });
  const nextGeneration: InstalledGeneration = { ...generation, id: 'next-generation', dataRoot: await pin(nextRoot),
    roles: Object.fromEntries(await Promise.all(Object.keys(generation.roles).map(async role => [role, await pin(join(nextRoot, role))]))) as InstalledGeneration['roles'] };
  const key = generateKeyPairSync('ed25519');
  const { packages, releases, data, history } = enrollment.stores;
  const controlRoot = join(instanceRoot, 'runtime', 'hub-control');
  await mkdir(controlRoot, { mode: 0o700, recursive: true });
  const writerPath = join(controlRoot, 'writer.sqlite');
  await writeFile(writerPath, '', { mode: 0o600 });
  const initializedFence = new DatabaseSync(writerPath);
  try { initializedFence.exec('PRAGMA user_version = 1'); } finally { initializedFence.close(); }
  const rulesInput = hubRules([process.execPath, '-e', 'process.exit(0)']);
  const rules = canonicalize(rulesInput);
  const rulesPath = join(controlRoot, 'rules.json');
  await writeFile(rulesPath, rules, { mode: 0o444 });
  const generationLockRegistration = {
    root: instanceRoot, rootNode: enrollment.rootNode, lockNode: await prepareOwnerLock(instanceRoot, pin),
  };
  const generationLock = createInstalledRootOwner(generationLockRegistration);
  let failAfterVerification: (() => Promise<void>) | undefined;
  const selectionOwner: ExclusiveRuntimeStaging = { withExclusiveReadRoot(read) {
    return leased(generationLock, async lease => {
      const result = await read(lease.root);
      await failAfterVerification?.();
      return result;
    });
  } };
  const selected: GenerationEnrollment = {
    installationId: enrollment.installationId, hostId: 'fixture-host', identity, root: instanceRoot,
    target: expected.target, publicKey: fixture.pem(key.publicKey), rootNode: enrollment.rootNode,
    stores: { packages, releases, data, history },
    hubRole: { rootNode: await pin(controlRoot), lockNode: await prepareOwnerLock(controlRoot, pin), writerNode: await pin(writerPath) },
    releases: [{ expected, policy }], generations: [generation, nextGeneration],
  };
  const store = createGenerationStore(selected, selectionOwner, {
    async signRecord(payload) { return sign(null, payload, key.privateKey).toString('base64'); },
  });
  const busy = createHttpServer((_request, response) => response.end('different listener'));
  await new Promise<void>((resolve, reject) => { busy.once('error', reject); busy.listen(0, '127.0.0.1', resolve); });
  const address = busy.address();
  if (!address || typeof address === 'string') throw new Error('fixture endpoint missing');
  onTestFinished(() => new Promise<void>(resolve => { busy.close(() => resolve()); }));
  const origin = 'http://127.0.0.1:' + address.port;
  const registration = { rulesSha256: sha256(Buffer.from(rules)), listener: { host: '127.0.0.1' as const, port: address.port }, publicUrl: origin };
  const start = () => startSelectedHubRole(selected, selectionOwner, registration);
  await expect(start()).rejects.toThrow('INSTALLED_ROLE_SELECTION_REQUIRED');
  const order = store.order('select-hub', null, generation.id);
  await store.select(canonicalize({ order, signature: sign(null, bytes(order), key.privateKey).toString('base64') }));
  const previousEnrollment = createGenerationStore({ ...selected, hubRole: undefined }, selectionOwner, {
    async signRecord(payload) { return sign(null, payload, key.privateKey).toString('base64'); },
  });
  await expect(previousEnrollment.observe()).resolves.toMatchObject({ current: { order } });
  await expect(startSelectedHubRole(selected, selectionOwner, { ...registration, rulesSha256: '0'.repeat(64) }))
    .rejects.toThrow('INSTALLED_HUB_RULES_INVALID');
  await expect(start()).rejects.toThrow('HUB_PROCESS_BIND_FAILED');
  await new Promise<void>(resolve => { busy.close(() => resolve()); });
  const stopReason = new Error('stop before child acknowledges fencing');
  let startupExit: HubProcess['exited'] | undefined;
  await expect(startHubProcess({
    entry: join(instanceRoot, 'releases', expected.packageSha256, autoloopHub.root, autoloopHub.entry),
    hubHome: join(instanceRoot, 'data', generation.id, 'hub'),
    rulesPath, rulesSha256: registration.rulesSha256, ...registration.listener, publicUrl: origin,
    uid: process.getuid!(), gid: process.getgid!(), commit: PINNED_HUB_COMMIT,
    database: generation.roles['hub/hub.db']!,
    writerFence: { path: writerPath, node: selected.hubRole!.writerNode },
  }, () => {}, runtime => {
    startupExit = runtime.exited;
    runtime.stop(stopReason);
  })).rejects.toBe(stopReason);
  expect(await startupExit).toEqual({ code: 0, signal: null });
  failAfterVerification = async () => {
    expect((await fetch(origin + '/healthz')).status).toBe(503);
    throw new Error('fixture lost launch confirmation');
  };
  try { await expect(start()).rejects.toThrow('fixture lost launch confirmation'); }
  finally { failAfterVerification = undefined; }
  await expect(fetch(origin + '/healthz')).rejects.toThrow();
  const started = await start();
  onTestFinished(async () => { started.runtime.stop(); await started.runtime.drain(); });
  expect(started).toMatchObject({ role: 'hub', generationId: generation.id, packageSha256: expected.packageSha256 });
  expect(started.runtime.read()).toMatchObject({ state: 'running' });
  expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
  const activeDatabasePath = join(instanceRoot, 'data', generation.id, 'hub', 'hub.db');
  await expect(pin(activeDatabasePath)).resolves.toEqual(generation.roles['hub/hub.db']);
  const activeDatabase = new DatabaseSync(activeDatabasePath, { readOnly: true });
  const configuration = activeDatabase.prepare("SELECT data FROM projections WHERE collection = 'config' AND json_extract(data, '$.version') IS NOT NULL ORDER BY json_extract(data, '$.version') DESC LIMIT 1");
  const replacedRules = join(controlRoot, 'replacement.json');
  const original = configuration.get();
  expect(original).toBeDefined();
  try {
    await writeFile(replacedRules, canonicalize({ ...rulesInput, rules: [] }), { mode: 0o444 });
    await rename(replacedRules, rulesPath);
    await delay(750);
    expect(configuration.get()).toEqual(original);
    expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
  } finally {
    activeDatabase.close();
    await writeFile(replacedRules, rules, { mode: 0o444 });
    await rename(replacedRules, rulesPath);
  }
  await expect(start()).rejects.toThrow('INSTALLED_ROOT_OWNER_BUSY');
  const next = store.order('select-next-hub', started.selectionSha256, nextGeneration.id);
  const nextEnvelope = canonicalize({ order: next, signature: sign(null, bytes(next), key.privateKey).toString('base64') });
  await expect(previousEnrollment.select(nextEnvelope)).rejects.toThrow('INSTALLED_HUB_REGISTRATION_REQUIRED');
  await expect(store.select(nextEnvelope)).rejects.toThrow('INSTALLED_ROOT_OWNER_BUSY');
  started.runtime.stop();
  await expect(started.runtime.drain()).resolves.toMatchObject({ state: 'closed' });
  await expect(fetch(origin + '/healthz')).rejects.toThrow();
  const keyPath = join(instanceRoot, 'data', generation.id, 'hub', 'master.key');
  const savedKey = join(controlRoot, 'saved-master-key');
  await rename(keyPath, savedKey);
  try {
    await expect(start()).rejects.toThrow('HUB_PROCESS_MASTER_KEY_INVALID');
    await expect(lstat(keyPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rename(savedKey, keyPath); }
  const nativeRegistry = await mkdtemp('/private/tmp/patrick-hub-');
  onTestFinished(() => rm(nativeRegistry, { recursive: true, force: true }));
  const nativeRole = join(nativeRegistry, 'hub');
  await mkdir(nativeRole, { mode: 0o755, recursive: true });
  const registeredNode = join(nativeRegistry, 'node');
  await cp(process.execPath, registeredNode);
  await chmod(registeredNode, 0o555);
  await writeFile(join(nativeRole, 'account'), `${process.getuid!()}:${process.getgid!()}\n`, { mode: 0o444, flag: 'wx' });
  const controllerInput = JSON.stringify([
    join(instanceRoot, 'releases', expected.packageSha256, 'runtime', 'composition.mjs'),
    join(root, 'deploy', 'lib', 'emitted-release.mjs'),
    selected, generationLockRegistration, registration,
  ]);
  await writeFile(join(nativeRole, 'entry.mjs'), `
    import { once } from 'node:events';
    import { existsSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const [entry, lockModule, enrollment, lockRegistration, registration] = JSON.parse(${JSON.stringify(controllerInput)});
    const { runInstalledHubRole } = await import(pathToFileURL(entry).href);
    const { createInstalledRootOwner, leased } = await import(pathToFileURL(lockModule).href);
    const lock = createInstalledRootOwner(lockRegistration);
    const owner = { withExclusiveReadRoot(read) {
      return leased(lock, async lease => {
        if (existsSync('stop-at-startup')) {
          const deadline = setTimeout(() => process.exit(1), 5000);
          try {
            const stop = once(process, 'SIGINT');
            process.stdout.write(JSON.stringify({ phase: 'selection' }) + '\\n');
            await stop;
          } finally { clearTimeout(deadline); }
        }
        return read(lease.root);
      });
    } };
    try {
      await runInstalledHubRole(enrollment, owner, registration, started => {
        process.stdout.write(JSON.stringify({ pid: started.runtime.read().pid }) + '\\n');
      });
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: String(error?.message) }) + '\\n');
      process.exitCode = 1;
    }
  `, { mode: 0o444, flag: 'wx' });
  const nativeHeader = join(nativeRegistry, 'registration.h');
  await writeFile(nativeHeader, [
    '#define PATRICK_NATIVE_REGISTRY_TEST 1',
    `constexpr char registry_root[] = ${JSON.stringify(nativeRegistry)};`,
    `constexpr auto registry_owner = ${process.geteuid!()}U;`,
  ].join('\n'));
  const controllerPath = join(nativeRegistry, 'patrick-host-controller');
  child(['clang++', '-std=c++17', '-Wall', '-Wextra', '-Werror', '-O2', '-include', nativeHeader,
    join(root, 'deploy', 'host-controller', 'main.cc'), '-o', controllerPath], dir, '/usr/bin/xcrun');
  function probeWriter() {
    const writer = new DatabaseSync(writerPath, { timeout: 0 });
    try { writer.exec('BEGIN IMMEDIATE'); } finally { writer.close(); }
  }
  async function withNativeController(use: (running: {
    controller: ReturnType<typeof spawn>;
    report: { pid?: number; phase?: string; error?: string };
    closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }) => Promise<void>) {
    const controller = spawn(controllerPath, ['run-role', 'hub'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const reports = createInterface({ input: controller.stdout });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      resolve => controller.once('close', (code, signal) => resolve({ code, signal })),
    );
    try {
      const [line] = await Promise.race([
        once(reports, 'line', { signal: AbortSignal.timeout(roleReportTimeoutMs) }),
        closed.then(() => { throw new Error('fixture Hub controller exited before reporting'); }),
      ]);
      await use({ controller, report: JSON.parse(line), closed });
    } finally {
      reports.close();
      controller.kill('SIGKILL');
      await closed;
    }
  }
  async function withNativeHub(use: (running: {
    controller: ReturnType<typeof spawn>;
    pid: number;
    closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }) => Promise<void>) {
    await withNativeController(async ({ controller, report, closed }) => {
      const { pid, error } = report;
      expect(pid !== undefined && Number.isSafeInteger(pid) && pid > 0, error).toBe(true);
      expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
      await use({ controller, pid: pid!, closed });
    });
  }
  const stopAtStartup = join(nativeRole, 'stop-at-startup');
  const selectedArchive = join(instanceRoot, 'packages', expected.packageSha256 + '.json');
  const withheldArchive = join(nativeRegistry, 'withheld-selection.json');
  await writeFile(stopAtStartup, '');
  try {
    await withNativeController(async ({ controller, report, closed }) => {
      expect(report).toEqual({ phase: 'selection' });
      await rename(selectedArchive, withheldArchive);
      try {
        expect(controller.kill('SIGINT')).toBe(true);
        await expect(Promise.race([closed, delay(5000).then(() => 'timed out')])).resolves.toEqual({ code: 0, signal: null });
      } finally { await rename(withheldArchive, selectedArchive); }
      await expect(fetch(origin + '/healthz')).rejects.toThrow();
      probeWriter();
    });
  } finally { await unlink(stopAtStartup); }
  await withNativeHub(async ({ controller, closed }) => {
    expect(controller.kill('SIGTERM')).toBe(true);
    await expect(Promise.race([closed, delay(5000).then(() => 'timed out')])).resolves.toEqual({ code: 0, signal: null });
    await expect(fetch(origin + '/healthz')).rejects.toThrow();
    probeWriter();
  });
  await withNativeHub(async ({ pid, closed }) => {
    process.kill(pid, 'SIGKILL');
    await expect(Promise.race([closed, delay(5000).then(() => 'timed out')])).resolves.toEqual({ code: 1, signal: null });
    probeWriter();
  });
  await withNativeHub(async ({ controller, pid, closed }) => {
    process.kill(pid, 'SIGSTOP');
    try {
      expect(controller.kill('SIGKILL')).toBe(true);
      await closed;
      await expect(store.select(nextEnvelope)).rejects.toThrow('INSTALLED_HUB_WRITER_BUSY');
      const movedControlRoot = controlRoot + '-moved';
      await rename(controlRoot, movedControlRoot);
      try {
        const legacyOrder = previousEnrollment.order('select-without-fence', started.selectionSha256, nextGeneration.id);
        const legacyEnvelope = canonicalize({ order: legacyOrder, signature: sign(null, bytes(legacyOrder), key.privateKey).toString('base64') });
        await expect(previousEnrollment.select(legacyEnvelope)).rejects.toThrow('INSTALLED_HUB_REGISTRATION_REQUIRED');
      } finally { await rename(movedControlRoot, controlRoot); }
    } finally { process.kill(pid, 'SIGCONT'); }
  });
  await vi.waitFor(probeWriter, { timeout: 5000 });
  await expect(store.select(nextEnvelope)).resolves.toMatchObject({ current: { order: next } });
  const restarted = await start();
  onTestFinished(async () => { restarted.runtime.stop(); await restarted.runtime.drain(); });
  expect(restarted.generationId).toBe(nextGeneration.id);
  await expect(pin(join(nextRoot, 'hub', 'hub.db'))).resolves.toEqual(nextGeneration.roles['hub/hub.db']);
  restarted.runtime.stop();
  await expect(restarted.runtime.drain()).resolves.toMatchObject({ state: 'closed' });

  const installed = join(instanceRoot, 'releases', expected.packageSha256);
  authorizedRuntimePrefix = pathToFileURL(installed).href + '/';
  onTestFinished(() => { authorizedRuntimePrefix = undefined; });
  const compositionPath = pathToFileURL(join(installed, 'runtime', 'composition.mjs')).href;
  const composition = await import(compositionPath) as typeof import('../../deploy/runtime/composition.js');
  expect(typeof composition.serveInstalledHubRole).toBe('function');
  const supervisorPin = { path: controllerPath, sha256: sha256(await readFile(controllerPath)) };
  let session: Promise<void> | undefined;
  const socketPath = join(nativeRole, 'supervisor.sock');
  await writeFile(join(nativeRole, 'supervisor-required'), '', { mode: 0o444, flag: 'wx' });
  await unlink(join(nativeRole, 'entry.mjs'));
  await writeFile(join(nativeRole, 'entry.mjs'), `
    import { runSupervisedHubRole } from ${JSON.stringify(pathToFileURL(join(instanceRoot, 'releases',
      expected.packageSha256, 'runtime', 'composition.mjs')).href)};
    await runSupervisedHubRole(() => process.stdout.write(JSON.stringify({ phase: 'supervised' }) + '\\n'));
  `, { mode: 0o444, flag: 'wx' });
  const supervisor = createSocketServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
    session = composition.serveInstalledHubRole(socket, supervisorPin, selected, selectionOwner, registration);
    void session.catch(() => {});
  });
  const listening = once(supervisor, 'listening');
  supervisor.listen(socketPath);
  await listening;
  try {
    await withNativeController(async ({ controller, report, closed }) => {
      expect(report).toEqual({ phase: 'supervised' });
      expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
      expect(probeWriter).toThrow();
      expect(controller.kill('SIGTERM')).toBe(true);
      await expect(Promise.race([closed, delay(5000).then(() => 'timed out')])).resolves.toEqual({ code: 0, signal: null });
      await expect(session).resolves.toBeUndefined();
      await expect(fetch(origin + '/healthz')).rejects.toThrow();
      probeWriter();
    });
    await withNativeController(async ({ controller, report, closed }) => {
      expect(report).toEqual({ phase: 'supervised' });
      expect(probeWriter).toThrow();
      expect(controller.kill('SIGKILL')).toBe(true);
      await expect(closed).resolves.toEqual({ code: null, signal: 'SIGKILL' });
      await expect(session).resolves.toBeUndefined();
      await expect(fetch(origin + '/healthz')).rejects.toThrow();
      probeWriter();
    });
  } finally {
    await new Promise<void>((resolve, reject) => supervisor.close(error => error ? reject(error) : resolve()));
  }

  if (process.env.PATRICK_T23_LAUNCHD_ADMISSION === '1') {
    expect(typeof composition.runInstalledHubSupervisor).toBe('function');
    const supervisorDirectory = join(nativeRegistry, 'hub-supervisor');
    await mkdir(supervisorDirectory, { mode: 0o755 });
    await writeFile(join(supervisorDirectory, 'entry.mjs'), `
      import { runInstalledHubSupervisor } from ${JSON.stringify(compositionPath)};
      import { createInstalledRootOwner, leased } from ${JSON.stringify(pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href)};
      const [program, enrollment, owner, registration] = JSON.parse(${JSON.stringify(JSON.stringify([
        supervisorPin, selected, generationLockRegistration, registration,
      ]))});
      const lock = createInstalledRootOwner(owner);
      await runInstalledHubSupervisor(program, enrollment, {
        withExclusiveReadRoot(read) { return leased(lock, lease => read(lease.root)); },
      }, registration);
    `, { mode: 0o444, flag: 'wx' });
    const domain = `gui/${process.getuid!()}`;
    const label = 'com.patrick.admission.hub-runtime.' + randomBytes(8).toString('hex');
    const job = `${domain}/${label}`;
    const plist = join(nativeRegistry, label + '.plist');
    const stderr = join(nativeRegistry, 'supervisor.stderr');
    await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${controllerPath}</string><string>run-supervisor</string><string>hub</string></array>
<key>StandardErrorPath</key><string>${stderr}</string>
<key>Sockets</key><dict><key>HubControl</key><dict>
<key>SockPathName</key><string>${socketPath}</string>
<key>SockPathGroup</key><integer>${process.getgid!()}</integer>
<key>SockPathMode</key><integer>432</integer>
</dict></dict></dict></plist>`, { mode: 0o600, flag: 'wx' });
    child(['bootstrap', domain, plist], nativeRegistry, '/bin/launchctl');
    try {
      await vi.waitFor(async () => expect((await lstat(socketPath)).isSocket()).toBe(true), { timeout: 5000 });
      const connection = createConnection(socketPath);
      const reports = createInterface({ input: connection });
      const closed = once(connection, 'close');
      void closed.catch(() => {});
      try {
        const [ready] = await Promise.race([
          once(reports, 'line', { signal: AbortSignal.timeout(roleReportTimeoutMs) }),
          closed.then(() => { throw new Error('fixture Hub supervisor disconnected before reporting'); }),
        ]);
        expect(ready).toBe('READY 1 hub');
        expect(await (await fetch(origin + '/healthz')).json()).toEqual({ ok: true, commit: PINNED_HUB_COMMIT });
        expect(probeWriter).toThrow();
        child(['kill', 'SIGTERM', job], nativeRegistry, '/bin/launchctl');
        await expect(Promise.race([closed, delay(10_000).then(() => 'timed out')]))
          .resolves.toEqual([false]);
        await vi.waitFor(probeWriter, { timeout: 10_000 });
        await expect(fetch(origin + '/healthz')).rejects.toThrow();
        await vi.waitFor(() => {
          expect(child(['print', job], nativeRegistry, '/bin/launchctl')).toMatch(/last exit code = 0\b/);
        }, { timeout: 5000 });
      } finally {
        reports.close();
        connection.destroy();
      }
    } catch (error) {
      throw new Error(await readFile(stderr, 'utf8').catch(() => '') || String(error), { cause: error });
    } finally {
      child(['bootout', job], nativeRegistry, '/bin/launchctl');
    }
  }
}, darwinInstallTimeoutMs);

test('first-install CLI publishes only the approved release and reads back the same claim after acknowledgement loss', async ({ onTestFinished }) => {
  const { instanceRoot, identity, expected, policy, pin, enrollment, installOperations, cli, args, run, operation, operationId,
    planSha256, approve, signer, journal, pem, records, releaseStore, published, bearer, ca, origin, dropAcknowledgement, requestCount } =
    await firstInstallFixture('first-install-cli', onTestFinished);
  const ownerLockNode = await prepareOwnerLock(instanceRoot, pin);
  const pinnedEnrollment = { ...enrollment, owner: undefined, ownerLockNode };
  const installedOwner = createInstalledRootOwner({ root: instanceRoot, rootNode: enrollment.rootNode, lockNode: ownerLockNode });
  await leased(installedOwner, async () => {
    await expect(previewFirstInstall(() => pinnedEnrollment, 'release')).resolves.toEqual({ status: 'blocked', code: 'INSTALL_PREVIEW_LEASE' });
  });
  await expect(previewFirstInstall(() => pinnedEnrollment, 'release')).resolves.toMatchObject({ status: 'preview' });
  await expect(runFirstInstallRelease(() => enrollment, 'release', operationId, 'preview' as never,
    { ...operation, ...signer }, () => {})).rejects.toThrow();
  installOperations[operationId] = operation;
  expect(await run('readback')).toMatchObject({ status: 'absent' });
  expect(await run('execute')).toMatchObject({ status: 'unavailable', code: 'INSTALL_RELEASE_APPROVAL_REQUIRED' });
  for (const invalid of [approve('0'.repeat(64)), approve(planSha256, 'other-operation'),
    approve(planSha256, operationId, journal.privateKey)]) {
    installOperations[operationId] = { ...operation, ...signer, approval: invalid };
    expect(await run('execute')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
  }
  installOperations[operationId] = { ...operation, ...signer, approvalPublicKey: operation.journalPublicKey,
    approval: approve(planSha256, operationId, journal.privateKey) };
  expect(await run('execute')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
  installOperations[operationId] = { ...operation, ...signer, approval: approve(planSha256) };
  const dataReserve = enrollment.reserveBytes.data;
  enrollment.reserveBytes.data++;
  expect(await run('execute')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
  enrollment.reserveBytes.data = dataReserve;
  expect(await records()).toEqual([]);
  expect(await readdir(releaseStore)).toEqual([]);
  const approved = installOperations[operationId]!;
  let interruptedTerminal = false;
  installOperations[operationId] = { ...approved, async signJournal(bytes) {
    if (JSON.parse(Buffer.from(bytes).toString()).kind === 'terminal') {
      interruptedTerminal = true;
      throw new Error('terminal signing interrupted');
    }
    return signer.signJournal(bytes);
  } };
  expect(await run('execute')).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
  expect(interruptedTerminal).toBe(true);
  expect(await run('readback')).toMatchObject({ status: 'uncertain' });
  expect(await records()).toHaveLength(2);
  const publishedInode = (await lstat(published)).ino;
  installOperations[operationId] = approved;
  dropAcknowledgement();
  const [first, retry] = await Promise.all([run('execute'), run('execute')]);
  expect(first).toMatchObject({ status: 'uncertain', code: 'LIFECYCLE_OUTCOME_UNCERTAIN' });
  const readback = await run('readback');
  expect(readback).toMatchObject({ status: 'completed', code: 'INSTALL_RELEASE_PUBLISHED', operationId,
    prerequisites: ['schema-bootstrap', 'fixed-origin-tls', 'owner-passkey', 'authenticated-session'] });
  expect(retry.lifecycleReceipt).toEqual(readback.lifecycleReceipt);
  installOperations[operationId] = operation;
  expect((await run('readback')).lifecycleReceipt).toEqual(readback.lifecycleReceipt);
  expect(await readdir(releaseStore)).toEqual([expected.packageSha256]);
  expect((await lstat(published)).ino).toBe(publishedInode);
  expect(await readdir(join(instanceRoot, 'data'))).toEqual([]);
  expect(await readdir(instanceRoot)).not.toContain('lima');
  expect(await records()).toHaveLength(3);

  const prepare = (kernelPath: string | undefined, operationName = operationId, publication: InstallReleaseEnrollment = operation) =>
    prepareFirstInstallGeneration(() => enrollment, 'release', operationName,
      { ...publication, generation: { id: 'first-generation', kernelPath } }, () => {});
  const wrongKernel = join(dir, 'wrong-kernel.ts');
  await writeFile(wrongKernel, 'export function initialize() {}');
  await expect(prepare(wrongKernel, operationId, { ...operation, ...signer })).rejects.toThrow('AUTOLOOP_BOOTSTRAP_SOURCE_INVALID');
  expect(await readdir(join(instanceRoot, 'data'))).toEqual([]);
  expect(await run('prepare-generation')).toMatchObject({ status: 'unavailable', code: 'INSTALL_GENERATION_ENROLLMENT_REQUIRED' });
  const kernelPath = upstreamHubSource ? undefined : process.env.PATRICK_T23_AUTOLOOP_KERNEL;
  const hasHubInitializer = Boolean(kernelPath || upstreamHubSource);
  const dataRoot = join(instanceRoot, 'data', 'first-generation');
  let generation: InstalledGeneration;
  if (hasHubInitializer) {
    await expect(prepare(kernelPath, 'wrong-operation')).rejects.toThrow();
    await expect(prepare(kernelPath, operationId, { ...operation, planSha256: '0'.repeat(64) })).rejects.toThrow();
    expect(await readdir(join(instanceRoot, 'data'))).toEqual([]);
    installOperations[operationId] = { ...operation, generation: { id: 'first-generation', kernelPath } };
    expect(await run('prepare-generation')).toMatchObject({ status: 'unavailable', code: 'INSTALL_GENERATION_SIGNER_REQUIRED' });
    installOperations[operationId] = { ...installOperations[operationId]!, ...signer, generation: { id: 'other-generation', kernelPath } };
    expect(await run('prepare-generation')).toMatchObject({ status: 'blocked', code: 'INSTALL_GENERATION_ADMISSION_FAILED' });
    installOperations[operationId] = { ...installOperations[operationId]!, generation: { id: 'first-generation', kernelPath } };
    lowSpace.path = join(instanceRoot, 'data');
    expect(await run('prepare-generation').finally(() => { lowSpace.path = ''; })).toMatchObject({
      status: 'blocked', code: 'INSTALL_GENERATION_ADMISSION_FAILED',
    });
    const staged = join(instanceRoot, 'data', '.bootstrap-first-generation');
    await mkdir(staged, { mode: 0o700 });
    expect(await run('prepare-generation')).toMatchObject({ status: 'uncertain', code: 'INSTALL_GENERATION_INTERRUPTED' });
    expect(await readdir(staged)).toEqual([]);
    await rm(staged, { recursive: true });
    dropAcknowledgement();
    expect(await run('prepare-generation')).toMatchObject({ status: 'uncertain', code: 'INSTALL_GENERATION_INTERRUPTED' });
    const initializedInode = (await lstat(dataRoot)).ino;
    installOperations[operationId] = { ...operation, generation: { id: 'first-generation' } };
    lowSpace.path = join(instanceRoot, 'data');
    expect(await run('prepare-generation').finally(() => { lowSpace.path = ''; })).toMatchObject({
      action: 'prepare-generation', status: 'completed', code: 'INSTALL_GENERATION_PREPARED',
      operationId, generationId: 'first-generation', prerequisites: ['fixed-origin-tls', 'owner-passkey', 'authenticated-session'],
    });
    expect((await lstat(dataRoot)).ino).toBe(initializedInode);
    generation = await prepare(undefined);
    const readSchema = (name: string, sql: string) => {
      const db = new DatabaseSync(join(dataRoot, name), { readOnly: true });
      try { return db.prepare(sql).all(); } finally { db.close(); }
    };
    const manifest = JSON.parse(await readFile(join(published, 'migrations', 'manifest.json'), 'utf8'));
    expect(readSchema('service.sqlite', 'SELECT file, sha256 FROM schema_migrations ORDER BY position')).toEqual(manifest);
    expect(readSchema('hub/hub.db', 'SELECT name FROM sqlite_schema WHERE type = \'table\' ORDER BY name')).toEqual(
      ['facts', 'projection_meta', 'projection_pending', 'projection_refs', 'projections'].map(name => ({ name })));
    expect(readSchema('answers.sqlite', 'SELECT question_id, card_id, body_json, answer_event_id FROM hub_answers')).toEqual([]);
    expect(await readdir(dataRoot)).toHaveLength(7);
    expect(generation.roles).toHaveProperty(['hub']);
    expect(generation.roles).toHaveProperty(['hub/hub.db']);
    const hubHome = join(dataRoot, 'hub');
    expect(await readdir(hubHome)).toEqual(['hub.db']);
    expect((await lstat(hubHome)).mode & 0o777).toBe(0o700);
    expect(await readdir(dataRoot)).not.toContain('hub.sqlite');
    const hubDb = join(hubHome, 'hub.db');
    const originalHub = await readFile(hubDb);
    const modified = new DatabaseSync(hubDb);
    try { modified.exec("INSERT INTO projections (collection, key, data) VALUES ('cards', 'fixture', '{}')"); }
    finally { modified.close(); }
    try { await expect(prepare(kernelPath)).rejects.toThrow(); }
    finally { await writeFile(hubDb, originalHub); }
    const receiptPath = join(dataRoot, '.patrick-bootstrap.json');
    const originalReceipt = await readFile(receiptPath);
    const savedHubHome = join(dir, 'original-hub-home');
    for (const previousName of ['hub.db', 'hub.sqlite']) {
      const previousReceipt = JSON.parse(originalReceipt.toString()).body;
      const previousDatabase = join(dataRoot, previousName);
      delete previousReceipt.generation.roles.hub;
      for (const record of [previousReceipt.generation.roles, previousReceipt.databaseSha256]) {
        record[previousName] = record['hub/hub.db'];
        delete record['hub/hub.db'];
      }
      await rename(hubHome, savedHubHome);
      await rename(join(savedHubHome, 'hub.db'), previousDatabase);
      try {
        await writeFile(receiptPath, canonicalize({ body: previousReceipt, signature: await signer.signJournal(bytes(previousReceipt)) }));
        const previous = await prepare(undefined);
        expect(previous.roles).toHaveProperty([previousName], generation.roles['hub/hub.db']);
        expect(await readFile(previousDatabase)).toEqual(originalHub);
        await mkdir(hubHome, { mode: 0o700 });
        try { await expect(prepare(undefined)).rejects.toThrow(); }
        finally { await rm(hubHome, { recursive: true }); }
      } finally {
        await rename(previousDatabase, join(savedHubHome, 'hub.db'));
        await rename(savedHubHome, hubHome);
        await writeFile(receiptPath, originalReceipt);
      }
    }
    expect(await records()).toHaveLength(3);
    await expect(lstat(join(instanceRoot, 'current'))).rejects.toMatchObject({ code: 'ENOENT' });
    installOperations[operationId] = operation;
  } else {
    await mkdir(dataRoot, { mode: 0o700 });
    const roles = Object.fromEntries(await Promise.all(
      ['service.sqlite', 'hub.sqlite', 'answers.sqlite', 'credentials', 'blobs', 'projections'].map(async role => {
        const path = join(dataRoot, role);
        if (role.endsWith('.sqlite')) await writeFile(path, '', { mode: 0o600 });
        else await mkdir(path, { mode: 0o700 });
        return [role, await pin(path)];
      }),
    )) as InstalledGeneration['roles'];
    generation = { id: 'first-generation', schema: expected.activeSchema, packageSha256: expected.packageSha256,
      releaseRoot: await pin(published), dataRoot: await pin(dataRoot), roles };
  }
  const generationKey = generateKeyPairSync('ed25519');
  const { packages, releases, data, history } = enrollment.stores;
  const store = createGenerationStore({
    installationId: enrollment.installationId, hostId: 'fixture-host', identity, root: instanceRoot,
    target: expected.target, publicKey: pem(generationKey.publicKey), rootNode: enrollment.rootNode,
    stores: { packages, releases, data, history }, releases: [{ expected, policy }], generations: [generation],
  }, enrollment.owner, {
    async signRecord(payload) { return sign(null, payload, generationKey.privateKey).toString('base64'); },
  });
  await expect(store.observe()).resolves.toEqual({ current: null, pending: null, historical: null });
  const unknownRecord = join(instanceRoot, 'history', 'lifecycle-v1.publish.unrecognized.json');
  await writeFile(unknownRecord, '{}', { mode: 0o600 });
  await expect(store.observe()).rejects.toThrow('GENERATION_BINDING_INVALID');
  await unlink(unknownRecord);
  const order = store.order('select-first', null, generation.id);
  const selection = canonicalize({ order, signature: sign(null, bytes(order), generationKey.privateKey).toString('base64') });
  await expect(store.select(selection)).resolves.toMatchObject({ current: { order }, pending: null });
  await expect(store.observe('select-first')).resolves.toMatchObject({ current: { order }, historical: { order }, pending: null });
  for (const name of hasHubInitializer ? ['hub.sqlite', 'hub.db'] : ['hub.db']) {
    const extraHub = join(dataRoot, name);
    await writeFile(extraHub, '', { flag: 'wx', mode: 0o600 });
    try { await expect(store.observe('select-first')).rejects.toThrow('GENERATION_BINDING_INVALID'); }
    finally { await unlink(extraHub); }
  }
  if (hasHubInitializer) {
    const hubHome = join(dataRoot, 'hub');
    await chmod(hubHome, 0o755);
    try { await expect(store.observe('select-first')).rejects.toThrow('GENERATION_BINDING_INVALID'); }
    finally { await chmod(hubHome, 0o700); }
    const replacedHub = join(dir, 'replaced-hub-home');
    await rename(hubHome, replacedHub);
    await symlink(replacedHub, hubHome);
    try { await expect(store.observe('select-first')).rejects.toThrow('GENERATION_BINDING_INVALID'); }
    finally {
      await unlink(hubHome);
      await rename(replacedHub, hubHome);
    }
  }
  if (hasHubInitializer) await expect(prepare(kernelPath)).rejects.toThrow();
  expect((await run('readback')).lifecycleReceipt).toEqual(readback.lifecycleReceipt);

  expect(requestCount()).toBe(0);
  enrollment.session = { bootstrapPlanSha256: planSha256, ca, callerId: 'web', authEpoch: 1, credentialRevision: 'local-fixture',
    readBearer: async () => bearer };
  const checkSession = () => cli.run([...args, '--check-session']);
  lowSpace.path = join(instanceRoot, 'data');
  const session = await checkSession().finally(() => { lowSpace.path = ''; });
  expect(session).toMatchObject({ action: 'check-session', status: 'completed', code: 'INSTALL_SESSION_OBSERVED',
    installSession: { phase: 'authenticated-session', planSha256, observed: ['fixed-origin-tls', 'authenticated-session'],
      outstanding: ['schema-bootstrap', 'owner-passkey'], activationAuthorized: false, delegationAuthorized: false } });
  for (const privateValue of [bearer, ca, origin, instanceRoot]) expect(JSON.stringify(session)).not.toContain(privateValue);
  expect(requestCount()).toBe(1);
  enrollment.session = { ...enrollment.session, authEpoch: 2 };
  expect(await checkSession()).toMatchObject({ status: 'blocked', code: 'INSTALL_PREVIEW_SESSION' });
  expect(requestCount()).toBe(2);
  expect((await run('readback')).lifecycleReceipt).toEqual(readback.lifecycleReceipt);

  await writeFile(join(published, 'extra-file'), 'modified');
  expect(await run('readback')).toMatchObject({ status: 'blocked', code: 'INSTALL_RELEASE_ADMISSION_FAILED' });
}, upstreamHubSource ? 240_000 : 120_000);

test.each(['owner-lost', 'live-ack-lost'])('reports an actual derived stage mkdir as uncertain on %s', async mode => {
  const owner = join(dir, 'parent-lease-mkdir-' + mode);
  await mkdir(owner, { mode: 0o700 });
  const stagingRoot = join(owner, 'staging'), releasesRoot = join(owner, 'releases'), archive = join(owner, 'archive');
  await mkdir(stagingRoot); await mkdir(releasesRoot); await cp(complete.packagePath, archive);
  const verifier = pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const [root, archive, stagingRoot, releasesRoot, pins, mode] = process.argv.slice(1);
    const destination = join(stagingRoot, 'candidate');
    let signal, resume;
    const started = new Promise(resolve => signal = resolve);
    const continueMkdir = new Promise(resolve => resume = resolve);
    let released = false, lateMkdirs = 0, mkdirAttempts = 0, created = false;
    const original = fs.promises.mkdir;
    fs.promises.mkdir = async function(path, ...args) {
      if (String(path).startsWith(destination) && released) lateMkdirs++;
      if (path === destination) mkdirAttempts++;
      const result = await Reflect.apply(original, this, [path, ...args]);
      if (path === destination) {
        created = true; fs.writeFileSync(join(destination, 'foreign-sentinel'), 'untouched'); signal();
        if (mode === 'owner-lost') await continueMkdir;
        throw Error('mkdir acknowledgement lost');
      }
      return result;
    };
    syncBuiltinESMExports();
    const { leased, deriveRuntimeStaging, verifyEmittedRuntimeCandidate, stageVerifiedEmittedRuntime,
      readEmittedWriteOutcome } = await import(${JSON.stringify(verifier)});
    const owner = { async withExclusiveReadRoot(read) {
      const pending = read(root);
      if (mode !== 'owner-lost') return await pending;
      pending.catch(() => {});
      await started;
      released = true;
      setImmediate(resume);
    } };
    let stageFailure, savedStaging, savedReceipt;
    const run = leased(owner, async parent => {
      const staging = deriveRuntimeStaging(parent, root, { stagingRoot, releasesRoot });
      const checked = await verifyEmittedRuntimeCandidate(archive, { staging, ...JSON.parse(pins) });
      savedStaging = staging; savedReceipt = checked;
      try { await stageVerifiedEmittedRuntime(checked, { staging, destination }); }
      catch (error) {
        stageFailure = error;
        if (mode === 'owner-lost') throw error;
        assert.equal((await readEmittedWriteOutcome(error)).state, 'unavailable');
        const parked = destination + '-preserved';
        fs.renameSync(destination, parked);
        const repeated = await stageVerifiedEmittedRuntime(checked, { staging, destination }).catch(error => error);
        assert.equal(repeated, error);
        const another = deriveRuntimeStaging(parent, root, { stagingRoot, releasesRoot });
        const anotherReceipt = await verifyEmittedRuntimeCandidate(archive, { staging: another, ...JSON.parse(pins) });
        const alternate = await stageVerifiedEmittedRuntime(anotherReceipt, { staging: another, destination }).catch(error => error);
        assert.equal(alternate, error);
        const different = destination + '-different';
        const otherPath = await stageVerifiedEmittedRuntime(anotherReceipt, { staging: another, destination: different }).catch(error => error);
        assert.equal(otherPath, error);
        assert(!fs.existsSync(different));
        const intermediate = deriveRuntimeStaging(parent, root);
        await leased(intermediate, async nestedParent => {
          const nested = deriveRuntimeStaging(nestedParent, root, { stagingRoot, releasesRoot });
          const nestedReceipt = await verifyEmittedRuntimeCandidate(archive, { staging: nested, ...JSON.parse(pins) });
          const deepRetry = await stageVerifiedEmittedRuntime(nestedReceipt, { staging: nested, destination }).catch(error => error);
          assert.equal(deepRetry, error);
        }, true);
        assert(!fs.existsSync(destination));
        assert.equal(fs.readFileSync(join(parked, 'foreign-sentinel'), 'utf8'), 'untouched');
        fs.renameSync(parked, destination);
      }
    }, true);
    if (mode === 'owner-lost') await assert.rejects(run); else await run;
    assert(created && fs.existsSync(destination));
    assert.equal(lateMkdirs, 0);
    assert.equal(stageFailure?.code, 'EMITTED_WRITE_UNCERTAIN');
    assert.equal((await readEmittedWriteOutcome(stageFailure)).state, 'unavailable');
    const inode = fs.lstatSync(destination, { bigint: true }).ino;
    const repeated = await stageVerifiedEmittedRuntime(savedReceipt, { staging: savedStaging, destination }).catch(error => error);
    assert.equal(repeated, stageFailure);
    assert.equal(mkdirAttempts, 1);
    assert.equal(fs.lstatSync(destination, { bigint: true }).ino, inode);
    assert.equal(fs.readFileSync(join(destination, 'foreign-sentinel'), 'utf8'), 'untouched');
  `;
  child(['--input-type=module', '-e', probe, owner, archive, stagingRoot, releasesRoot, JSON.stringify({ expected: complete.expected, policy: complete.policy }), mode]);
}, 120_000);

test('a derived stage rejects an existing foreign directory without claiming or changing it', async () => {
  const owner = join(dir, 'parent-lease-foreign');
  await mkdir(owner, { mode: 0o700 });
  const stagingRoot = join(owner, 'staging'), releasesRoot = join(owner, 'releases'), archive = join(owner, 'archive');
  await mkdir(stagingRoot); await mkdir(releasesRoot); await cp(complete.packagePath, archive);
  const verifier = pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { join } from 'node:path';
    const [root, archive, stagingRoot, releasesRoot, pins] = process.argv.slice(1);
    const destination = join(stagingRoot, 'foreign');
    fs.mkdirSync(destination, { mode: 0o700 });
    fs.writeFileSync(join(destination, 'sentinel'), 'private original');
    const before = fs.lstatSync(destination, { bigint: true });
    const { leased, deriveRuntimeStaging, verifyEmittedRuntimeCandidate, stageVerifiedEmittedRuntime } = await import(${JSON.stringify(verifier)});
    const owner = { async withExclusiveReadRoot(read) { return await read(root); } };
    await leased(owner, async parent => {
      const staging = deriveRuntimeStaging(parent, root, { stagingRoot, releasesRoot });
      const checked = await verifyEmittedRuntimeCandidate(archive, { staging, ...JSON.parse(pins) });
      await assert.rejects(stageVerifiedEmittedRuntime(checked, { staging, destination }), { code: 'EEXIST' });
    }, true);
    assert.equal(fs.lstatSync(destination, { bigint: true }).ino, before.ino);
    assert.deepEqual(fs.readdirSync(destination), ['sentinel']);
    assert.equal(fs.readFileSync(join(destination, 'sentinel'), 'utf8'), 'private original');
  `;
  child(['--input-type=module', '-e', probe, owner, archive, stagingRoot, releasesRoot, JSON.stringify({ expected: complete.expected, policy: complete.policy })]);
}, 120_000);

test.each(['success', 'before-rename-loss', 'after-rename-loss'])('holds the derived owner through publication: %s', async mode => {
  const owner = join(dir, 'parent-lease-publish-' + mode);
  await mkdir(owner, { mode: 0o700 });
  const stagingRoot = join(owner, 'staging'), releasesRoot = join(owner, 'releases'), archive = join(owner, 'archive');
  await mkdir(stagingRoot); await mkdir(releasesRoot); await cp(complete.packagePath, archive);
  const verifier = pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const [root, archive, stagingRoot, releasesRoot, pins, mode] = process.argv.slice(1);
    const destination = join(stagingRoot, 'candidate');
    let signal, resume;
    const triggered = new Promise(resolve => signal = resolve);
    const proceed = new Promise(resolve => resume = resolve);
    let renames = 0, released = false, lateRenames = 0;
    const originalRename = fs.renameSync;
    fs.renameSync = function(from, to) {
      if (from === destination) {
        renames++; if (released) lateRenames++;
        const result = Reflect.apply(originalRename, this, [from, to]);
        if (mode === 'after-rename-loss') { signal(); throw Error('rename acknowledgement lost'); }
        return result;
      }
      return Reflect.apply(originalRename, this, [from, to]);
    };
    syncBuiltinESMExports();
    const { leased, deriveRuntimeStaging, verifyEmittedRuntimeCandidate, stageVerifiedEmittedRuntime,
      publishStagedDeployment, withPublishedDeployment } = await import(${JSON.stringify(verifier)});
    const owner = { async withExclusiveReadRoot(read) {
      const pending = read(root);
      if (mode === 'success') return await pending;
      pending.catch(() => {});
      await triggered; released = true; setImmediate(resume);
    } };
    let failure, staging, checked, token, installed;
    const run = leased(owner, async parent => {
      staging = deriveRuntimeStaging(parent, root, { stagingRoot, releasesRoot });
      checked = await verifyEmittedRuntimeCandidate(archive, { staging, ...JSON.parse(pins) });
      installed = join(releasesRoot, checked.packageSha256);
      token = await stageVerifiedEmittedRuntime(checked, { staging, destination });
      if (mode === 'before-rename-loss') { signal(); await proceed; await new Promise(resolve => setImmediate(resolve)); }
      try {
        await publishStagedDeployment(checked, token);
        assert.equal(await withPublishedDeployment(checked, { staging, releasesRoot }, async value => value.root), installed);
      } catch (error) { failure = error; throw error; }
    }, true);
    if (mode === 'success') await run; else await assert.rejects(run);
    if (mode === 'before-rename-loss') {
      assert.equal(renames, 0); assert.equal(lateRenames, 0);
      assert(fs.existsSync(destination)); assert(!fs.existsSync(installed)); assert(failure);
    } else {
      assert.equal(renames, 1); assert.equal(lateRenames, 0);
      assert(!fs.existsSync(destination)); assert(fs.existsSync(installed));
      if (mode === 'after-rename-loss') {
        assert.equal(failure?.code, 'EMITTED_PUBLICATION_UNCERTAIN');
        await assert.rejects(publishStagedDeployment(checked, token));
        assert.equal(renames, 1);
      }
    }
  `;
  child(['--input-type=module', '-e', probe, owner, archive, stagingRoot, releasesRoot,
    JSON.stringify({ expected: complete.expected, policy: complete.policy }), mode]);
}, 120_000);

test('publishes the exact staged deployment and authenticates its new slot in a fresh process', async () => {
  const { scope, installed, checked, stage, destination, archive } = await promotionHost('promotion');
  const pathsToCheck = ['', ...checked.materials.map(row => row.path)];
  const identities = async (directory: string) => Promise.all(pathsToCheck.map(async path => {
    const info = await lstat(join(directory, path), { bigint: true });
    return [info.dev, info.ino, info.birthtimeNs, info.mode];
  }));
  const before = await identities(destination);
  expect(typeof publishStagedDeployment).toBe('function');
  await expect(publishStagedDeployment(checked, stage)).resolves.toEqual({ path: installed, packageSha256: checked.packageSha256 });
  expect(await identities(installed)).toEqual(before);
  await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(publishStagedDeployment(checked, stage)).rejects.toThrow();
  let staleCalls = 0;
  await expect(withStagedDeployment(checked, stage, async () => ++staleCalls)).rejects.toThrow();
  expect(staleCalls).toBe(0);
  expect(typeof withPublishedDeployment).toBe('function');
  // Only the test host supplies the repository, registered locations, independent pins and public key.
  const verifier = pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href;
  const probe = `
    import { readFile } from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { withPublishedDeployment, verifyEmittedRuntimeCandidate } from ${JSON.stringify(verifier)};
    const [owner, releasesRoot, archive, pins] = process.argv.slice(1);
    let held = false;
    const staging = { async withExclusiveReadRoot(read) {
      if (held) throw Error('nested lease');
      held = true;
      try { return await read(owner); } finally { held = false; }
    } };
    const receipt = await verifyEmittedRuntimeCandidate(archive, { staging, ...JSON.parse(pins) });
    const observed = await withPublishedDeployment(receipt, { staging, releasesRoot }, async deployment => {
      const files = [];
      for (const path of [...Object.values(deployment.entrypoints), ...Object.values(deployment.templates)]) {
        const data = await readFile(path);
        if (!held) throw Error('lease ended during use');
        files.push({ path, sha256: createHash('sha256').update(data).digest('hex') });
      }
      return { ...deployment, files };
    });
    console.log(JSON.stringify(observed));
  `;
  const observed = JSON.parse(child(['--input-type=module', '-e', probe, dirname(archive), scope.releasesRoot, archive,
    JSON.stringify({ expected: complete.expected, policy: complete.policy })]));
  expect(observed).toMatchObject({ root: installed, profile: 'deployment-complete', runtime: checked.runtime,
    packageSha256: checked.packageSha256, materialSha256: checked.materialSha256, inventorySha256: checked.inventorySha256 });
  const paths = [...entries, ...Object.values(deploymentPaths)];
  expect(observed.files).toEqual(paths.map(path => ({ path: join(installed, path), sha256: checked.materials.find(row => row.path === path)?.sha256 })));
}, 120_000);

test('starts installed roles from the confirmed generation and fails closed when the owner loses acknowledgement', async ({ onTestFinished }) => {
  const { port, stage, checked, installed, archive } = await promotionHost('selected-role');
  const instance = dirname(archive);
  await publishStagedDeployment(checked, stage);
  authorizedRuntimePrefix = pathToFileURL(installed).href + '/';
  onTestFinished(() => { authorizedRuntimePrefix = undefined; });
  const pin = async (path: string) => {
    const info = await lstat(path, { bigint: true });
    return { device: String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
  };
  const { expected, policy } = complete;
  const packages = join(instance, 'packages');
  const data = join(instance, 'data');
  const history = join(instance, 'history');
  const dataRoot = join(data, 'first');
  const recoveryRoot = join(dataRoot, 'recovery');
  const servicePath = join(dataRoot, 'service.sqlite');
  const answersPath = join(dataRoot, 'answers.sqlite');
  const uid = process.geteuid!();
  const identity = { accountId: 'owner', scopeId: 'workspace', deviceId: 'darwin', domains: ['personal'], configRevision: 'r1' };
  for (const path of [packages, data, history]) {
    await mkdir(path, { mode: 0o700 });
  }
  await cp(archive, join(packages, expected.packageSha256 + '.json'));
  async function createGeneration(id: string, parent = data, release = installed): Promise<InstalledGeneration> {
    const generationRoot = join(parent, id);
    const files = ['service.sqlite', 'hub/hub.db', 'answers.sqlite'];
    const directories = ['credentials', 'blobs', 'projections', 'hub'];
    await mkdir(generationRoot, { mode: 0o700 });
    for (const name of directories) await mkdir(join(generationRoot, name), { mode: 0o700 });
    for (const name of files) await writeFile(join(generationRoot, name), '', { mode: 0o600 });
    return {
      id, schema: expected.activeSchema, packageSha256: expected.packageSha256,
      releaseRoot: await pin(release), dataRoot: await pin(generationRoot),
      roles: Object.fromEntries(await Promise.all([...files, ...directories]
        .map(async name => [name, await pin(join(generationRoot, name))]))) as InstalledGeneration['roles'],
    };
  }
  const generation = await createGeneration('first');
  const successor = await createGeneration('second');
  await mkdir(recoveryRoot, { mode: 0o700 });
  const signer = generateKeyPairSync('ed25519');
  const enrollment: GenerationEnrollment = {
    installationId: 'fixture-install', hostId: 'fixture-host', identity, root: instance,
    target: expected.target, rootNode: await pin(instance),
    stores: { packages: await pin(packages), releases: await pin(dirname(installed)), history: await pin(history), data: await pin(data) },
    publicKey: signer.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    releases: [{ expected, policy }], generations: [generation, successor],
  };
  const ownerLockNode = await prepareOwnerLock(instance, pin);
  const pinnedEnrollment = { ...enrollment, ownerLockNode };
  const installedOwner = createInstalledRootOwner({ root: instance, rootNode: enrollment.rootNode, lockNode: ownerLockNode });
  let loseAcknowledgement = false;
  let interruptSelection = false;
  let interruptRoleStartup: { when: Promise<void>; reason: string } | undefined;
  const owner: ExclusiveRuntimeStaging = {
    withExclusiveReadRoot<T>(use: (path: string) => Promise<T>) {
      return port.withExclusiveReadRoot(async path => {
        const operation = use(path);
        const interruption = interruptRoleStartup;
        const result = interruption ? await Promise.race([operation, interruption.when.then(() => {
          throw new Error(interruption.reason);
        })]) : await operation;
        if (loseAcknowledgement) throw new Error('fixture owner acknowledgement lost');
        return result;
      });
    },
  };
  const signing = {
    async signRecord(payload: Uint8Array) {
      if (interruptSelection && JSON.parse(Buffer.from(payload).toString()).format === 'patrick-installed-owner-flush-v1') {
        throw new Error('fixture selection confirmation interrupted');
      }
      return sign(null, payload, signer.privateKey).toString('base64');
    },
  };
  const store = createGenerationStore(enrollment, owner, signing);
  const installedStore = createGenerationStore(pinnedEnrollment, undefined, signing);
  const origin = 'http://localhost';
  const attached: Array<Parameters<NonNullable<RuntimeProvisioningInput['service']['recoveryRuntime']>['attach']>[0]['database']> = [];
  const provisioning: RuntimeProvisioningInput = {
    registration: { identity, captureHost: hostname(), serviceUid: uid, minimumFreeBytes: 0, dataRoot,
      profile: 'test', origin, rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin } },
    service: { databasePath: servicePath, credentialDirectory: join(dataRoot, 'credentials'),
      recoveryRuntime: { attach({ database }) { attached.push(database); } },
      bindRecoveryOperations() { return { root: recoveryRoot, authority: {
        keyId: 'fixture', async sign() { throw Error('unused'); }, async verify() { return false; },
      }, targets: {} }; },
    },
  };
  let provisions = 0;
  const launch = (input = provisioning, pinned = false) => startSelectedRuntimeRole(
    pinned ? pinnedEnrollment : enrollment, pinned ? undefined : owner, 'service', context => {
      provisions++;
      expect(context).toMatchObject({ generationId: 'first', packageSha256: generation.packageSha256, dataRoot,
        databasePath: servicePath, localAnswersPath: answersPath, operationalHubPath: join(dataRoot, 'hub/hub.db') });
      return input;
    });
  await expect(launch()).rejects.toThrow('INSTALLED_ROLE_SELECTION_REQUIRED');
  expect(provisions).toBe(0);
  const order = installedStore.order('select-first', null, generation.id);
  const selection = canonicalize({ order, signature: sign(null, bytes(order), signer.privateKey).toString('base64') });
  await leased(installedOwner, async () => {
    await expect(installedStore.select(selection)).rejects.toThrow('INSTALLED_ROOT_OWNER_BUSY');
    await expect(launch(provisioning, true)).rejects.toThrow('INSTALLED_ROOT_OWNER_BUSY');
    expect(provisions).toBe(0);
  });
  await installedStore.select(selection);
  await expect(launch()).rejects.toThrow('GENERATION_BINDING_INVALID');
  expect(provisions).toBe(0);
  await expect(launch({ ...provisioning, service: { ...provisioning.service, databasePath: join(dataRoot, 'hub/hub.db') } }, true))
    .rejects.toThrow('INSTALLED_ROLE_PROVISIONING_MISMATCH');
  expect(attached).toHaveLength(0);
  const started = await launch(provisioning, true);
  try {
    expect(started.role).toBe('service');
    if (started.role !== 'service') throw new Error('fixture service missing');
    expect((await fetch(started.runtime.url + '/')).status).toBe(200);
    expect(await readdir(dataRoot)).not.toContain('service.sqlite.hub');
  } finally { await started.runtime.drain(); }
  expect(attached.map(database => database.open)).toEqual([false]);
  const foregroundEntry = join(dir, 'selected-role-foreground.mjs');
  await writeFile(foregroundEntry, `
    import { once } from 'node:events';
    import { createServer } from 'node:http';
    import { setTimeout as delay } from 'node:timers/promises';
    import { pathToFileURL } from 'node:url';
    const [role, mode, fresh] = process.argv.slice(2);
    const fixture = fresh ? JSON.parse(fresh) : undefined;
    const { runInstalledRuntimeRole } = await import(pathToFileURL(fixture?.entry ?? ${JSON.stringify(join(installed, 'runtime', 'composition.mjs'))}).href);
    const enrollment = fixture?.enrollment ?? ${JSON.stringify(pinnedEnrollment)};
    const registration = ${JSON.stringify(provisioning.registration)};
    const databases = [];
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    let hub;
    try {
      let owner = fixture ? { async withExclusiveReadRoot(use) { return use(enrollment.root); } } : undefined;
      if (mode === 'before-ack') {
        delete enrollment.ownerLockNode;
        owner = { async withExclusiveReadRoot(use) {
          const result = await use(enrollment.root);
          const timeout = setTimeout(() => process.exit(1), 10000);
          try {
            const stop = once(process, 'SIGTERM');
            send({ phase: 'confirmation', databaseOpen: databases[0]?.open });
            await stop;
            while (databases[0]?.open) await delay(20);
            return result;
          } finally { clearTimeout(timeout); }
        } };
      }
      let worker;
      if (role === 'worker') {
        const commit = ${JSON.stringify(PINNED_HUB_COMMIT)};
        hub = createServer((_request, response) => response.end(JSON.stringify({ ok: true, commit })));
        hub.listen(0, '127.0.0.1');
        await once(hub, 'listening');
        registration.operationalHub = { origin: 'http://127.0.0.1:' + hub.address().port, commit };
        worker = { keys: { owner: 'fixture-owner', worker: 'fixture-worker', source: 'fixture-source' } };
      }
      await runInstalledRuntimeRole(enrollment, owner, role, async paths => {
        if (mode === 'before-open') {
          const timeout = setTimeout(() => process.exit(1), 10000);
          try {
            const stop = once(process, 'SIGINT');
            send({ phase: 'provision' });
            await stop;
          } finally { clearTimeout(timeout); }
        }
        return {
          registration: { ...registration, dataRoot: paths.dataRoot },
          worker,
          service: {
            databasePath: paths.databasePath, credentialDirectory: paths.credentialDirectory,
            recoveryRuntime: { attach({ database }) { databases.push(database); } },
            bindRecoveryOperations() { return { root: paths.dataRoot + '/recovery', authority: {
              keyId: 'fixture', async sign() { throw Error('unused'); }, async verify() { return false; },
            }, targets: {} }; },
          },
        };
      }, started => send({ phase: 'running', role: started.role, url: started.runtime.url }));
      send({ phase: 'stopped', databases: databases.map(database => database.open) });
    } catch (error) {
      send({ error: String(error?.message) });
      process.exitCode = 1;
    } finally {
      hub?.close();
    }
  `);
  async function checkForeground(role: 'service' | 'worker', mode: 'before-open' | 'before-ack' | 'running',
    fenced?: { fixture: { entry: string; enrollment: GenerationEnrollment }; whileRunning(): Promise<void> }) {
    const args = [foregroundEntry, role, mode];
    if (fenced) args.push(JSON.stringify(fenced.fixture));
    const foreground = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = createInterface({ input: foreground.stdout });
    const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
      foreground.once('close', (code, signal) => resolve({ code, signal })));
    const reports: Array<{ phase?: string; role?: string; url?: string; databaseOpen?: boolean; error?: string }> = [];
    lines.on('line', line => reports.push(JSON.parse(line)));
    try {
      await Promise.race([
        once(lines, 'line', { signal: AbortSignal.timeout(roleReportTimeoutMs) }),
        completed.then(() => { throw new Error('fixture role exited without a report'); }),
      ]);
      const report = reports[0]!;
      const phase = { 'before-open': 'provision', 'before-ack': 'confirmation', running: 'running' }[mode];
      expect(report.phase, report.error).toBe(phase);
      if (mode === 'running') expect(report.role).toBe(role);
      if (mode === 'before-ack') expect(report.databaseOpen).toBe(true);
      if (report.url) expect((await fetch(report.url)).status).toBe(200);
      await fenced?.whileRunning();
      expect(foreground.kill(mode === 'before-open' ? 'SIGINT' : 'SIGTERM')).toBe(true);
      await expect(Promise.race([completed, delay(10000).then(() => 'timed out')])).resolves.toEqual({ code: 0, signal: null });
      expect(reports.slice(1)).toEqual([{ phase: 'stopped', databases: mode === 'before-open' ? [] : [false] }]);
      if (report.url) await expect(fetch(report.url)).rejects.toThrow();
    } finally {
      lines.close();
      foreground.kill('SIGKILL');
      await completed;
    }
  }
  await checkForeground('service', 'before-open');
  await checkForeground('service', 'running');
  await checkForeground('worker', 'running');
  async function enrollServiceWriter(root: string) {
    const control = join(root, 'runtime', 'service-control');
    const path = join(control, 'writer.sqlite');
    const gid = process.getegid!();
    await mkdir(control, { recursive: true, mode: 0o700 });
    await writeFile(path, '', { mode: 0o600, flag: 'wx' });
    await chown(path, uid, gid);
    const fence = new DatabaseSync(path);
    try { fence.exec('PRAGMA user_version = 1'); } finally { fence.close(); }
    const role = { uid, gid, rootNode: await pin(control), writerNode: await pin(path) };
    return { control, path, role };
  }
  const authorize = (order: ReturnType<typeof installedStore.order>) =>
    canonicalize({ order, signature: sign(null, bytes(order), signer.privateKey).toString('base64') });
  const legacyFence = await enrollServiceWriter(instance);
  const upgradeStore = createGenerationStore({ ...pinnedEnrollment, serviceRole: legacyFence.role }, undefined, signing);
  const legacy = await upgradeStore.observe();
  expect(legacy.current?.order).toEqual(order);
  const upgrade = upgradeStore.order('fenced-upgrade', legacy.current!.sha256, successor.id);
  const legacyHistory = await readdir(history);
  await expect(upgradeStore.select(authorize(upgrade))).rejects.toThrow('INSTALLED_SERVICE_FENCE_REQUIRES_FRESH_INSTALL');
  expect(await readdir(history)).toEqual(legacyHistory);
  expect((await upgradeStore.observe()).current?.sha256).toBe(legacy.current!.sha256);
  await rename(legacyFence.control, legacyFence.control + '.retained');

  const fresh = await promotionHost('fresh-fenced-role');
  await publishStagedDeployment(fresh.checked, fresh.stage);
  authorizedRuntimePrefix = pathToFileURL(fresh.installed).href + '/';
  const freshRoot = dirname(fresh.archive);
  const freshPackages = join(freshRoot, 'packages');
  const freshData = join(freshRoot, 'data');
  const freshHistory = join(freshRoot, 'history');
  for (const path of [freshPackages, freshData, freshHistory]) await mkdir(path, { mode: 0o700 });
  await cp(fresh.archive, join(freshPackages, expected.packageSha256 + '.json'));
  const freshGeneration = await createGeneration('first', freshData, fresh.installed);
  const freshSuccessor = await createGeneration('second', freshData, fresh.installed);
  const freshDataRoot = join(freshData, freshGeneration.id);
  const freshRecovery = join(freshDataRoot, 'recovery');
  await mkdir(freshRecovery, { mode: 0o700 });
  const serviceFence = await enrollServiceWriter(freshRoot);
  const freshEnrollment: GenerationEnrollment = {
    ...enrollment, root: freshRoot, rootNode: await pin(freshRoot), installationId: 'fresh-fixture-install',
    stores: { packages: await pin(freshPackages), releases: await pin(dirname(fresh.installed)),
      history: await pin(freshHistory), data: await pin(freshData) },
    generations: [freshGeneration, freshSuccessor],
  };
  const fencedEnrollment = { ...freshEnrollment, serviceRole: serviceFence.role };
  const fencedStore = createGenerationStore(fencedEnrollment, fresh.port, signing);
  const fencedOrder = fencedStore.order('select-fenced', null, freshGeneration.id);
  const { serviceRoleSha256, ...unbound } = fencedOrder;
  expect(serviceRoleSha256).toMatch(/^[a-f0-9]{64}$/);
  const crossUidStore = createGenerationStore({ ...freshEnrollment, serviceRole: { ...serviceFence.role, uid: uid === 0 ? 1 : 0 } }, fresh.port, signing);
  await expect(crossUidStore.select(authorize(crossUidStore.order('foreign-uid', null, freshGeneration.id))))
    .rejects.toThrow('INSTALLED_SERVICE_CROSS_UID_UNSUPPORTED');
  await expect(fencedStore.select(authorize(unbound))).rejects.toThrow('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
  await expect(createGenerationStore(freshEnrollment, fresh.port, signing).select(authorize(fencedOrder)))
    .rejects.toThrow('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
  expect(await readdir(freshHistory)).toEqual([]);
  const fencedSelection = await fencedStore.select(authorize(fencedOrder));
  await expect(startSelectedRuntimeRole(fencedEnrollment, fresh.port, 'service', () => provisioning))
    .rejects.toThrow('INSTALLED_SERVICE_FOREGROUND_REQUIRED');
  await expect(runInstalledRuntimeRole(fencedEnrollment, fresh.port, 'service', () =>
    ({ ...provisioning, registration: { ...provisioning.registration, profile: 'production' } })))
    .rejects.toThrow('INSTALLED_ROLE_CONTROLLER_REQUIRED');
  const failedOwner: ExclusiveRuntimeStaging = { withExclusiveReadRoot(use) {
    return fresh.port.withExclusiveReadRoot(async path => {
      try { return await use(path); }
      catch { throw new Error('fixture outer lease failed'); }
    });
  } };
  let failedDatabase: { open: boolean } | undefined;
  await expect(runInstalledRuntimeRole(fencedEnrollment, failedOwner, 'service', paths => ({
    registration: { ...provisioning.registration, dataRoot: paths.dataRoot },
    service: {
      databasePath: paths.databasePath, credentialDirectory: paths.credentialDirectory,
      recoveryRuntime: { attach({ database }) { failedDatabase = database; throw new Error('fixture attach failed'); } },
      bindRecoveryOperations: provisioning.service.bindRecoveryOperations,
    },
  }))).rejects.toThrow('fixture outer lease failed');
  expect(failedDatabase?.open).toBe(false);
  const releasedFence = new DatabaseSync(serviceFence.path, { timeout: 0 });
  try { expect(() => releasedFence.exec('BEGIN IMMEDIATE')).not.toThrow(); } finally { releasedFence.close(); }
  const next = authorize(fencedStore.order('fenced-successor', fencedSelection.current!.sha256, freshSuccessor.id));
  await checkForeground('service', 'running', { fixture: {
    entry: join(fresh.installed, 'runtime', 'composition.mjs'), enrollment: fencedEnrollment,
  }, async whileRunning() {
    expect((await fencedStore.observe()).current?.sha256).toBe(fencedSelection.current!.sha256);
    await expect(fencedStore.select(next)).rejects.toThrow('INSTALLED_SERVICE_WRITER_BUSY');
    await expect(runInstalledRuntimeRole(fencedEnrollment, fresh.port, 'service', () => provisioning))
      .rejects.toThrow('INSTALLED_SERVICE_WRITER_BUSY');
    expect((await fencedStore.observe('fenced-successor')).historical).toBeNull();
  } });
  await rename(serviceFence.path, serviceFence.path + '.retained');
  await expect(fencedStore.select(next)).rejects.toThrow('INSTALLED_SERVICE_WRITER_FENCE_INVALID');
  await expect(runInstalledRuntimeRole(fencedEnrollment, fresh.port, 'service', () => provisioning))
    .rejects.toThrow('INSTALLED_SERVICE_WRITER_FENCE_INVALID');
  await rename(serviceFence.path + '.retained', serviceFence.path);
  await expect(fencedStore.select(next)).resolves.toMatchObject({ current: { order: { operationId: 'fenced-successor' } } });
  await rename(serviceFence.control, serviceFence.control + '.retained');
  await expect(runInstalledRuntimeRole(freshEnrollment, fresh.port, 'service', () => provisioning))
    .rejects.toThrow('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
  authorizedRuntimePrefix = pathToFileURL(installed).href + '/';
  const retained = join(dir, 'pinned-role-selection');
  await mkdir(retained, { mode: 0o700 });
  await rename(join(instance, 'current'), join(retained, 'current'));
  for (const record of await readdir(history)) await rename(join(history, record), join(retained, record));
  const legacyOrder = store.order('select-legacy', null, generation.id);
  await store.select(canonicalize({ order: legacyOrder, signature: sign(null, bytes(legacyOrder), signer.privateKey).toString('base64') }));
  await checkForeground('service', 'before-ack');
  loseAcknowledgement = true;
  await expect(launch()).rejects.toThrow('fixture owner acknowledgement lost');
  expect(attached.map(database => database.open)).toEqual([false, false]);
  loseAcknowledgement = false;
  const hubCommit = '45aecbf578289cda72d1fc773dcad069bfe7778b';
  let healthRequested!: () => void;
  const health = new Promise<void>(resolve => { healthRequested = resolve; });
  const hub = createHttpServer((_request, response) => {
    healthRequested();
    setImmediate(() => response.end(JSON.stringify({ ok: true, commit: hubCommit })));
  });
  await new Promise<void>(resolve => hub.listen(0, '127.0.0.1', resolve));
  try {
    const address = hub.address();
    if (!address || typeof address === 'string') throw new Error('fixture hub address missing');
    const workerInput: RuntimeProvisioningInput = {
      ...provisioning,
      registration: { ...provisioning.registration, operationalHub: { origin: `http://127.0.0.1:${address.port}`, commit: hubCommit } },
      worker: { keys: { owner: 'fixture-owner', worker: 'fixture-worker', source: 'fixture-source' } },
    };
    interruptRoleStartup = { when: health, reason: 'fixture owner lost during health check' };
    await expect(startSelectedRuntimeRole(enrollment, owner, 'worker', () => workerInput))
      .rejects.toThrow('fixture owner lost during health check');
    expect(attached).toHaveLength(2);
    interruptRoleStartup = undefined;
    const worker = await startSelectedRuntimeRole(enrollment, owner, 'worker', () => workerInput);
    try {
      if (worker.role !== 'worker') throw new Error('fixture worker missing');
      expect(worker.runtime.read().status).toBe('running');
    } finally { await worker.runtime.drain(); }
    expect(attached.map(database => database.open)).toEqual([false, false, false]);
  } finally {
    interruptRoleStartup = undefined;
    await new Promise<void>((resolve, reject) => hub.close(error => error ? reject(error) : resolve()));
  }
  let databaseOpened!: () => void;
  let releaseDatabase: (() => void) | undefined;
  interruptRoleStartup = {
    when: new Promise<void>(resolve => { databaseOpened = resolve; }),
    reason: 'fixture owner lost before listener bind',
  };
  try {
    const input: RuntimeProvisioningInput = {
      ...provisioning,
      service: { ...provisioning.service, recoveryRuntime: {
        attach({ database }) {
          const original = database.close.bind(database);
          const close = vi.spyOn(database, 'close').mockImplementation(() => { throw new Error('fixture SQLite close failed'); });
          releaseDatabase = () => { close.mockRestore(); if (database.open) original(); };
          databaseOpened();
        },
      } },
    };
    await expect(launch(input)).rejects.toMatchObject({
      message: 'INSTALLED_ROLE_CLEANUP_UNCONFIRMED',
      role: 'service',
      readCleanup: expect.any(Function),
      drainCleanup: expect.any(Function),
    });
  } finally {
    interruptRoleStartup = undefined;
    releaseDatabase?.();
  }
  await expect(launch({ ...provisioning, registration: { ...provisioning.registration, profile: 'production' } }))
    .rejects.toThrow('INSTALLED_ROLE_CONTROLLER_REQUIRED');
  const selected = await store.observe();
  const pending = store.order('interrupted-selection', selected.current!.sha256, successor.id);
  interruptSelection = true;
  await expect(store.select(canonicalize({ order: pending, signature: sign(null, bytes(pending), signer.privateKey).toString('base64') })))
    .rejects.toThrow('GENERATION_SELECTION_UNCERTAIN');
  const attempts = provisions;
  await expect(launch()).rejects.toThrow('INSTALLED_ROLE_SELECTION_REQUIRED');
  expect(provisions).toBe(attempts);
}, darwinInstallTimeoutMs);

test('refuses publication before rename on a foreign token, store, archive or occupied slot', async () => {
  const { port, stage, checked, destination, archive, installed, scope, pins, stagingRoot, hooks } = await promotionHost('promotion-refusals');
  const untrustedKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
  await expect(verifyEmittedRuntimeCandidate(archive, {
    staging: port, ...pins, policy: { ...pins.policy, keys: [{ id: 'fixture', publicKey: untrustedKey }] },
  })).rejects.toThrow(/signature/);
  const again = await verifyEmittedRuntimeCandidate(archive, { staging: port, ...pins });
  const secondary = join(stagingRoot, 'secondary');
  const other = await stageVerifiedEmittedRuntime(again, { staging: port, destination: secondary });
  const runtimeOnly = await verify();
  const runtimeToken = await stageVerifiedEmittedRuntime(runtimeOnly, { staging, destination: join(dir, 'promotion-runtime') });
  await expect(publishStagedDeployment(runtimeOnly, runtimeToken)).rejects.toThrow();
  await expect(publishStagedDeployment({ ...checked }, stage)).rejects.toThrow();
  await expect(publishStagedDeployment(again, stage)).rejects.toThrow();
  await expect(publishStagedDeployment(checked, other)).rejects.toThrow();
  await expect(publishStagedDeployment(checked, { ...stage })).rejects.toThrow();
  await expect(stageVerifiedEmittedRuntime(checked, { staging: { ...port }, destination: secondary + '-cross' })).rejects.toThrow();
  const unregistered = await verifyEmittedRuntimeCandidate(archive, { staging, ...pins });
  const unset = await stageVerifiedEmittedRuntime(unregistered, { staging, destination: join(stagingRoot, 'unenrolled') });
  await expect(publishStagedDeployment(unregistered, unset)).rejects.toThrow();
  const original = await lstat(destination, { bigint: true });
  const unchanged = async () => expect((await lstat(destination, { bigint: true })).ino).toBe(original.ino);
  for (const create of [
    () => mkdir(installed),
    () => writeFile(installed, 'foreign'),
    () => symlink(destination, installed),
  ]) {
    await create();
    const existing = await lstat(installed, { bigint: true });
    await expect(publishStagedDeployment(checked, stage)).rejects.toThrow(/occupied/);
    expect((await lstat(installed, { bigint: true })).ino).toBe(existing.ino);
    await unchanged();
    await rm(installed, { recursive: true });
  }
  const alias = join(dirname(archive), 'alias');
  await symlink(scope.releasesRoot, alias);
  const badScopes = [
    { releasesRoot: stagingRoot, stagingRoot },
    { releasesRoot: dirname(archive), stagingRoot },
    { releasesRoot: scope.releasesRoot, stagingRoot: scope.releasesRoot + '/.' },
    { releasesRoot: alias, stagingRoot },
    { releasesRoot: temporary, stagingRoot },
    { releasesRoot: scope.releasesRoot, stagingRoot: dirname(archive) },
  ];
  for (const publication of badScopes) {
    const invalid = { ...port, publication };
    await expect(verifyEmittedRuntimeCandidate(archive, { staging: invalid, ...pins })).rejects.toThrow();
  }
  const wrongDestination = join(scope.releasesRoot, 'not-a-stage');
  await expect(stageVerifiedEmittedRuntime(checked, { staging: port, destination: wrongDestination })).rejects.toThrow();
  await expect(lstat(wrongDestination)).rejects.toMatchObject({ code: 'ENOENT' });
  await chmod(scope.releasesRoot, 0o777);
  try { await expect(publishStagedDeployment(checked, stage)).rejects.toThrow(); }
  finally { await chmod(scope.releasesRoot, 0o755); }
  hooks.before = async () => {
    await rename(scope.releasesRoot, scope.releasesRoot + '-old');
    await mkdir(scope.releasesRoot);
  };
  await expect(publishStagedDeployment(checked, stage)).rejects.toThrow(/identity/);
  delete hooks.before;
  await rm(scope.releasesRoot, { recursive: true });
  await rename(scope.releasesRoot + '-old', scope.releasesRoot);
  const file = join(secondary, deploymentPaths.caddy);
  await cp(file, file + '.replacement');
  await rename(file + '.replacement', file);
  await expect(publishStagedDeployment(again, other)).rejects.toThrow(/identity/);
  await rename(archive, archive + '-signed');
  await cp(archive + '-signed', archive);
  await expect(publishStagedDeployment(checked, stage)).rejects.toThrow(/identity/);
  await unchanged();
  await expect(lstat(installed)).rejects.toMatchObject({ code: 'ENOENT' });
}, 120_000);

test('preserves a published slot and refuses replay after lost lease completion', async () => {
  const { stage, checked, port, stagingRoot, hooks, destination, installed, scope } = await promotionHost('promotion-uncertain');
  const otherPath = join(stagingRoot, 'second');
  const other = await stageVerifiedEmittedRuntime(checked, { staging: port, destination: otherPath });
  hooks.after = async () => {
    expect((await lstat(installed)).isDirectory()).toBe(true);
    throw new Error('fixture lost completion');
  };
  await expect(publishStagedDeployment(checked, stage)).rejects.toMatchObject({
    code: 'EMITTED_PUBLICATION_UNCERTAIN', path: installed, packageSha256: checked.packageSha256,
  });
  delete hooks.after;
  await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(publishStagedDeployment(checked, stage)).rejects.toThrow();
  await expect(publishStagedDeployment(checked, other)).rejects.toThrow(/occupied/);
  await expect(withStagedDeployment(checked, stage, async () => true)).rejects.toThrow();
  await expect(withPublishedDeployment(checked, scope, async release => release.root)).resolves.toBe(installed);
  expect((await lstat(otherPath)).isDirectory()).toBe(true);
}, 120_000);

test('reports a post-rename physical substitution during publication readback as uncertain', async () => {
  const { checked, stage, destination, installed, scope } = await promotionHost('promotion-substitution');
  const copy = join(dirname(scope.releasesRoot), 'replacement');
  const original = join(destination, deploymentPaths.caddy);
  const target = join(installed, deploymentPaths.caddy);
  await cp(original, copy);
  const replacement = await lstat(copy, { bigint: true });
  // Deliberately violate fixture ownership during readback. A same-byte
  // substitution must fail the stage identity check even when all digests match.
  let exchange: Promise<void> | undefined;
  const watcher = watch(scope.releasesRoot, (_event, name) => {
    if (name === checked.packageSha256 && !exchange) {
      exchange = rename(copy, target);
      exchange.catch(() => {});
    }
  });
  try {
    await expect(publishStagedDeployment(checked, stage)).rejects.toMatchObject({ code: 'EMITTED_PUBLICATION_UNCERTAIN' });
    expect(exchange).toBeDefined();
    await exchange;
  } finally { watcher.close(); }
  expect((await lstat(target, { bigint: true })).ino).toBe(replacement.ino);
  await expect(lstat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(publishStagedDeployment(checked, stage)).rejects.toThrow();
  await expect(withPublishedDeployment(checked, scope, async release => release.root)).resolves.toBe(installed);
}, 120_000);

test('checks device identity and syncs both rename parents, preserving uncertainty on sync failure', async () => {
  const { scope, archive, stagingRoot, pins } = await promotionHost('promotion-durability');
  const verifier = pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href;
  const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { dirname, join } from 'node:path';
    const [archive, stagingRoot, releasesRoot, pins, fault] = process.argv.slice(1);
    const owner = dirname(archive);
    const source = join(stagingRoot, fault);
    const storeId = fs.statSync(releasesRoot, { bigint: true }).ino;
    const sourceParentId = fs.statSync(stagingRoot, { bigint: true }).ino;
    const { lstatSync, renameSync, fsyncSync } = fs;
    let renamed = false;
    const synced = [];
    // Model a second device without mounting a host volume. All bytes, names,
    // descriptor syncs and the following same-volume rename are actual OS I/O.
    fs.lstatSync = function(path, options) {
      const info = lstatSync(path, options);
      if (fault === 'volume' && path === releasesRoot && options?.bigint) info.dev += 1n;
      return info;
    };
    fs.renameSync = function(from, to) {
      renameSync(from, to);
      renamed = true;
    };
    fs.fsyncSync = function(fd) {
      fsyncSync(fd);
      if (renamed) {
        const id = fs.fstatSync(fd, { bigint: true }).ino;
        synced.push(id);
        if (id === storeId) throw new Error('fixture lost store sync acknowledgement');
      }
    };
    syncBuiltinESMExports();
    const { verifyEmittedRuntimeCandidate, stageVerifiedEmittedRuntime, publishStagedDeployment } = await import(${JSON.stringify(verifier)});
    let held = false;
    const staging = { publication: { stagingRoot, releasesRoot }, async withExclusiveReadRoot(work) {
      assert(!held);
      held = true;
      try { return await work(owner); } finally { held = false; }
    } };
    const receipt = await verifyEmittedRuntimeCandidate(archive, { staging, ...JSON.parse(pins) });
    const token = await stageVerifiedEmittedRuntime(receipt, { staging, destination: source });
    const slot = join(releasesRoot, receipt.packageSha256);
    if (fault === 'volume') {
      await assert.rejects(publishStagedDeployment(receipt, token), /same-volume/);
      assert(!renamed && fs.existsSync(source) && !fs.existsSync(slot));
    } else {
      await assert.rejects(publishStagedDeployment(receipt, token), { code: 'EMITTED_PUBLICATION_UNCERTAIN' });
      assert(renamed && !fs.existsSync(source) && fs.existsSync(slot));
      assert.deepEqual(synced.sort(), [sourceParentId, storeId].sort());
      await assert.rejects(publishStagedDeployment(receipt, token), /claimed/);
    }
  `;
  for (const fault of ['volume', 'sync']) child(['--input-type=module', '-e', probe, archive, stagingRoot,
    scope.releasesRoot, JSON.stringify(pins), fault]);
}, 120_000);

test('refuses unbound published deployment receipts, locations and material before use', async () => {
  const { scope, installed, checked } = await publishFixture('published-controls');
  let calls = 0;
  const use = async () => ++calls;
  const open = (releasesRoot: string) => withPublishedDeployment(checked, { staging, releasesRoot }, use);
  await expect(withPublishedDeployment({ ...checked }, scope, use)).rejects.toThrow();
  await expect(withPublishedDeployment(await verify(), scope, use)).rejects.toThrow();
  await expect(withPublishedDeployment(checked, { ...scope, staging: { ...staging } }, use)).rejects.toThrow();
  for (const path of [dirname(temporary), temporary, scope.releasesRoot + '/.']) await expect(open(path)).rejects.toThrow();
  const alias = join(dir, 'store-alias');
  await symlink(scope.releasesRoot, alias);
  await expect(open(alias)).rejects.toThrow();
  await chmod(scope.releasesRoot, 0o777);
  try { await expect(open(scope.releasesRoot)).rejects.toThrow(); }
  finally { await chmod(scope.releasesRoot, 0o700); }

  const wrongSlot = join(scope.releasesRoot, 'another-generation');
  await rename(installed, wrongSlot);
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await symlink(wrongSlot, installed);
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await unlink(installed);
  const upperSlot = join(scope.releasesRoot, checked.packageSha256.toUpperCase());
  await rename(wrongSlot, upperSlot);
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await rename(upperSlot, installed);

  const template = join(installed, deploymentPaths.caddy);
  const original = await readFile(template);
  child(['+a', 'everyone allow readattr', template], dir, '/bin/chmod');
  try { await expect(open(scope.releasesRoot)).rejects.toThrow('unexpected runtime ACL'); }
  finally { child(['-N', template], dir, '/bin/chmod'); }
  await chmod(template, 0o755);
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await chmod(template, 0o644);
  await writeFile(template, Buffer.alloc(original.length));
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await unlink(template);
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  await writeFile(template, original, { mode: 0o644 });
  await writeFile(join(installed, 'unsigned'), 'extra bytes');
  await expect(open(scope.releasesRoot)).rejects.toThrow();
  expect(calls).toBe(0);
}, 120_000);

test('rechecks the published deployment and signed archive through callback settlement', async () => {
  const { scope, installed } = await publishFixture('published-change');
  const archive = join(dir, 'published-archive');
  await cp(complete.packagePath, archive);
  const checked = await verifyEmittedRuntimeCandidate(archive, { staging, expected: complete.expected, policy: complete.policy });
  let calls = 0;
  const use = (change: () => Promise<void>) => withPublishedDeployment(checked, scope, async () => { calls++; await change(); });
  const repaint = async (path: string) => {
    const copy = path + '.new';
    await cp(path, copy);
    await rename(copy, path);
  };
  await expect(use(() => repaint(join(installed, deploymentPaths.caddy)))).rejects.toThrow(/identity|changed/);
  await expect(use(async () => {
    const oldStore = scope.releasesRoot + '-old';
    await rename(scope.releasesRoot, oldStore);
    await mkdir(scope.releasesRoot);
    await rename(join(oldStore, checked.packageSha256), installed);
    throw Error('callback failure');
  })).rejects.toThrow(/identity|changed/);
  await expect(use(() => repaint(archive))).rejects.toThrow(/identity|changed/);
  await expect(use(async () => {})).rejects.toThrow(/identity|changed/);
  expect(calls).toBe(3);
}, 120_000);

test('refuses independently re-signed incomplete, aliased or substituted templates', async () => {
  const candidate = join(dir, 'variant');
  const fixture = { packagePath: complete.packagePath, expected: complete.expected, policy: complete.policy };
  const control = await signedVariant(candidate, false, undefined, fixture);
  expect((await verifyEmittedRuntimeCandidate(candidate, control)).profile).toBe('deployment-complete');
  const reasons = { omit: /missing deployment template/, extra: /deployment template alias/, alias: /missing deployment template/,
    duplicate: /duplicate or ambiguous/, role: /role\/mode mismatch/, mode: /deployment template profile\/mode\/content/,
    substitute: /deployment template profile\/mode\/content/, 'under-web': /deployment template alias/, version: /unsupported inventory/,
    'preflight-substitute': /deployment template profile\/mode\/content mismatch: runtime\/service-bootstrap-v1\.mts/ };
  for (const variant of Object.keys(reasons) as (keyof typeof reasons)[]) {
    const options = await signedVariant(candidate, false, undefined, fixture, variant);
    await expect(verifyEmittedRuntimeCandidate(candidate, options)).rejects.toThrow(reasons[variant]);
  }
  const legacy = await signedVariant(candidate, false, undefined, fixture, 'preflight-legacy');
  const verifiedLegacy = await verifyEmittedRuntimeCandidate(candidate, legacy);
  expect(verifiedLegacy.profile).toBe('deployment-complete');
  expect(verifiedLegacy.materials.some(({ path }) => path === 'runtime/service-bootstrap-v1.mts')).toBe(false);
}, 120_000);

test('checks profile selection for build, capture, material inspection and independent readback', async () => {
  const build = join(root, 'scripts/build-runtime.mjs');
  const source = ['--source-root', root, '--source-commit', expected.source.commit];
  const snapshot = (profile: string) => JSON.parse(child([build, 'snapshot', '--profile', profile, ...source]));
  const v1 = snapshot('runtime-only');
  const v2 = snapshot('deployment-complete');
  expect(v2.files).toBe(v1.files + Object.keys(deploymentPaths).length + 1 + vaultKitPaths.length);
  expect(v2.snapshotSha256).toBe(complete.expected.source.snapshotSha256);
  expect(v2.snapshotSha256).not.toBe(v1.snapshotSha256);
  expect(JSON.parse(child([build, 'verify', '--profile', 'deployment-complete', '--artifact-root', complete.artifact])).profile).toBe('deployment-complete');
  for (const args of [
    ['verify', '--profile', 'runtime-only', '--artifact-root', complete.artifact],
    ['verify', '--profile', 'deployment-complete', '--artifact-root', artifact],
    ['snapshot', '--profile', 'unknown', ...source],
    ['build', ...source, '--profile', 'deployment-complete', '--source-snapshot', v1.snapshotSha256, '--output-root', join(dir,'wrong-output')],
  ]) expect(spawnSync(process.execPath, [build, ...args], { cwd: root, timeout: 30_000 }).status).toBe(1);
  await expect(lstat(join(dir, 'wrong-output'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(inspectEmittedRuntimeMaterial({ ...complete.input, profile: 'runtime-only' })).rejects.toThrow();
  await expect(inspectEmittedRuntimeMaterial({ ...input, profile: 'deployment-complete' })).rejects.toThrow();
  await expect(prepareEmittedRuntimeCandidate({ ...complete.input, expectedMaterialSha256: complete.material.materialSha256, evidence })).rejects.toThrow('execution material binding mismatch');
}, 60_000);
});

test('admits the real material and pins the exact package, manifest and runtime', async () => {
  receipt = await verify();
  expect(receipt.packageSha256).toBe(sha256(await readFile(packagePath)));
  expect(receipt.materialSha256).toBe(material.materialSha256);
  expect(Object.isFrozen(receipt.runtime.native)).toBe(true);
  const signatures = [signature(Buffer.from(prepared.signingManifestBase64, 'base64'))];
  const path = join(temporary, 'repeat.json');
  expect((await packEmittedRuntimeCandidate(prepared, { outputStaging: staging, outputPath: path, signatures })).packageSha256).toBe(receipt.packageSha256);
  await expect(packEmittedRuntimeCandidate(prepared, { outputStaging: staging, outputPath: path, signatures })).rejects.toThrow();
  await expect(packEmittedRuntimeCandidate({ ...prepared }, { outputStaging: staging, outputPath: path, signatures })).rejects.toThrow(/prepared/i);
}, 60_000);

test('requires independent expected identity and evidence policy', async () => {
  const wrong = '0'.repeat(64);
  for (const change of [{ version: '9.9.9' }, { source: { ...expected.source, kind: 'pinned-snapshot', commit: '0'.repeat(40) } },
    { activeSchema: 3 }, { runtime: { ...expected.runtime, modules: '999' } }, { target: { os: 'darwin', arch: 'bogus' } },
    ...['toolchainSha256', 'inventorySha256', 'materialSha256', 'packageSha256'].map(key => ({ [key]: wrong }))]) {
    await expect(verify(change)).rejects.toThrow();
  }
  for (const modified of [{ ...policy, keys: [] }, { ...policy, keys: [{ id: 'other', publicKey }] },
    { ...policy, executionReportSha256: wrong }, { ...policy, requiredScenarios: [] },
    { ...policy, requiredScenarios: [...policy.requiredScenarios, policy.requiredScenarios[0]] },
    { ...policy, requiredScenarios: policy.requiredScenarios.map(s => ({ ...s, evidenceSha256: wrong })) }]) {
    await expect(verify({}, modified)).rejects.toThrow();
  }
}, 60_000);

test('requires genuine receipts under the same port and rechecks all staged identities before effects', async () => {
  const destination = join(temporary, 'stage');
  const options = { staging, destination };
  const verified = await verify();
  for (const fake of [JSON.parse(JSON.stringify(verified)), { ...verified }, { installable: false }]) {
    await expect(stageVerifiedEmittedRuntime(fake, options)).rejects.toThrow();
  }
  await expect(stageVerifiedEmittedRuntime(verified, { ...options, staging: { ...staging } })).rejects.toThrow();
  const staged = await stageVerifiedEmittedRuntime(verified, options);
  let effects = 0;
  const use = async () => ++effects;
  await withStagedEmittedRuntime(verified, staged, async admitted => {
    expect(await readFile(admitted.entrypoints.cli)).toEqual(await readFile(join(artifact, 'runtime/cli.mjs')));
    expect(admitted.root).toBe(destination);
  });
  await withStagedEmittedRuntime(verified, staged, use);
  await expect(withStagedEmittedRuntime(await verify(), staged, use)).rejects.toThrow();
  await expect(withStagedEmittedRuntime(verified, { ...staged }, use)).rejects.toThrow();
  const foreign = await import(pathToFileURL(join(root, 'deploy/lib/emitted-release.mjs')).href + '?isolated-authority');
  await expect(foreign.withStagedEmittedRuntime(verified, staged, use)).rejects.toThrow();
  const path = join(destination, 'runtime/cli.mjs');
  await rename(path, path + '.old');
  await cp(path + '.old', path);
  await unlink(path + '.old');
  await expect(withStagedEmittedRuntime(verified, staged, use)).rejects.toThrow();
  expect(effects).toBe(1);
}, 60_000);

test('bounds disk input and rejects alternate inode links, modes, and unexpected directories', async () => {
  const path = join(artifact, 'runtime/cli.mjs');
  for (const kind of ['symlink', 'hardlink', 'fifo', 'empty', 'oversize', 'mode']) {
    const extra = join(artifact, 'extra');
    if (kind === 'symlink') await symlink(path, extra);
    if (kind === 'hardlink') await link(path, extra);
    if (kind === 'fifo') child([extra], temporary, '/usr/bin/mkfifo');
    if (kind === 'empty') await mkdir(extra);
    if (kind === 'oversize') { await writeFile(extra, ''); await truncate(extra, RELEASE_LIMITS.artifactBytes + 1); }
    if (kind === 'mode') await chmod(path, 0o755);
    try { await expect(inspectEmittedRuntimeMaterial(input)).rejects.toThrow(); }
    finally { if (kind === 'mode') await chmod(path, 0o644); else await rm(extra, { recursive: true }); }
  }
}, 60_000);

// This program runs only in an isolated ordinary-Node child, outside material inspection and admission.
const scenarioRunner = String.raw`
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const [id, artifact, materialSha256, checkout] = process.argv.slice(2);
const dataRoot = await mkdtemp(join(process.cwd(), 'data-'));
const modules = {};
for (const name of ['composition', 'cli', 'service', 'worker']) {
  modules[name] = await import(pathToFileURL(join(artifact, 'runtime', name + '.mjs')));
}
const { openRuntimeDatabase, createRuntimeProvisioning } = modules.composition;
const require = createRequire(join(artifact, 'runtime/composition.mjs'));
const sqliteResolved = require.resolve('better-sqlite3');
assert.ok(sqliteResolved.startsWith(artifact + '/node_modules/'));
await assert.rejects(readFile(join(checkout, 'node_modules/better-sqlite3/package.json')), { code: 'ERR_ACCESS_DENIED' });
const inventory = JSON.parse(await readFile(join(artifact, 'metadata/runtime-materials.json')));
const sqlite = new (require('better-sqlite3'))(':memory:');
const sqliteVersion = sqlite.prepare('select sqlite_version() as v').get().v;
sqlite.close();
assert.equal(sqliteVersion, inventory.native.sqlite);
assert.equal(process.versions.modules, inventory.observed.modules);
assert.equal(process.version, inventory.observed.node);
assert.equal(process.arch, inventory.observed.arch);
assert.equal(process.platform, inventory.observed.platform);
const digest = data => createHash('sha256').update(data).digest('hex');
const nativeSha256 = digest(await readFile(join(artifact, inventory.native.path)));
assert.equal(nativeSha256, inventory.native.sha256);
const outcome = {};
if (id === 'relocated-node-import') {
  for (const [name, fn] of Object.entries({ composition: 'createRuntimeProvisioning', cli: 'createInstalledCli', service: 'runInstalledService', worker: 'runInstalledWorker' })) assert.equal(typeof modules[name][fn], 'function');
  outcome.entries = Object.keys(modules);
} else if (id === 'sqlite-migrate-reopen') {
  const file = join(dataRoot, 'main.sqlite');
  const read = () => {
    const db = openRuntimeDatabase(file);
    const count = db.prepare('select count(*) as n from schema_migrations').get().n;
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    db.close();
    return count;
  };
  outcome.migrations = read();
  assert.ok(outcome.migrations > 0);
  assert.equal(read(), outcome.migrations);
} else {
  const identity = { accountId: 'account-1', scopeId: 'scope-1', domains: ['personal'], deviceId: 'device-1', configRevision: '1' };
  const credentials = join(dataRoot, 'credentials');
  const recoveryRoot = join(dataRoot, 'recovery');
  await mkdir(credentials);
  await mkdir(recoveryRoot);
  const now = new Date().toISOString();
  let database;
  let admission;
  const service = { databasePath: join(dataRoot, 'service.sqlite'), credentialDirectory: credentials,
    recoveryRuntime: { attach(context) {
      database = context.database;
      admission = context.admission;
      database.prepare('INSERT OR IGNORE INTO recovery_domain_gates(data_domain,writer_epoch,status,activation_id,witness_revision,reason,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run('personal', 'epoch', 'open', 'activation', 'witness', 'fixture', now);
      context.admission.admit({ domain: 'personal', writerEpoch: 'epoch', activationId: 'activation', witnessRevision: 'witness' });
    } },
    bindRecoveryOperations() { return { root: recoveryRoot, authority, targets: {} }; },
  };
  const authority = { keyId: 'fixture', async sign() { throw Error('unused'); }, async verify() { return false; } };
  const registration = { identity, captureHost: hostname(), serviceUid: process.geteuid(), profile: 'test', dataRoot,
    minimumFreeBytes: 0, origin: 'http://localhost', rpId: 'localhost', listener: { host: '127.0.0.1', port: 0, origin: 'http://localhost' } };
  if (id === 'service-cli-drain') {
    const token = createRuntimeProvisioning({ registration, service, hostCapabilities: {
      recovery: { root: recoveryRoot, authority, targets: { backup: { identity } } } } });
    outcome.preview = (await modules.cli.createInstalledCli(token).run(['backup', '--preview', '--target', 'backup'])).code;
    assert.equal(outcome.preview, 'RECOVERY_PREVIEW');
    const runtime = modules.service.createInstalledService(token);
    const listener = await modules.service.startServiceListener(runtime, token);
    const home = await fetch(listener.url + '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<title>PAtrick/);
    const challenge = async (ticket) => {
      const response = await fetch(listener.url + '/api/v1/auth/challenge', {
        method: 'POST',
        headers: { origin: registration.origin, 'content-type': 'application/json', 'x-patrick-bootstrap': ticket },
        body: JSON.stringify({ rp_id: registration.rpId }),
      });
      return { status: response.status, body: await response.json() };
    };
    const first = listener.issueOwnerBootstrap();
    assert.ok(Date.parse(first.expires_at) > Date.now());
    const pending = await challenge(first.ticket);
    assert.equal(pending.status, 200);
    assert.equal(pending.body.challenge.user.name, identity.accountId);
    const second = listener.issueOwnerBootstrap();
    const third = listener.issueOwnerBootstrap();
    assert.notEqual(third.ticket, second.ticket);
    assert.equal((await challenge(second.ticket)).status, 403);
    assert.notEqual(database.prepare('SELECT consumed_at FROM auth_challenges WHERE challenge_id = ?')
      .get(pending.body.challenge_id).consumed_at, null);
    assert.deepEqual(database.prepare('SELECT account_id, ticket_hash FROM bootstrap_tickets WHERE consumed_at IS NULL').all(),
      [{ account_id: identity.accountId, ticket_hash: digest(third.ticket) }]);
    admission.revoke('personal');
    assert.throws(() => listener.issueOwnerBootstrap(), /RECOVERY_WRITE_BLOCKED/);
    assert.equal((await challenge(third.ticket)).status, 409);
    admission.admit({ domain: 'personal', writerEpoch: 'epoch', activationId: 'activation', witnessRevision: 'witness' });
    database.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?)')
      .run('registered', identity.accountId, Buffer.from('fixture'), 0, now);
    assert.throws(() => listener.issueOwnerBootstrap(), /OWNER_PASSKEY_ALREADY_REGISTERED/);
    assert.equal((await challenge(third.ticket)).body.params.reason, 'owner_passkey_already_registered');
    database.prepare('DELETE FROM passkey_credentials WHERE credential_id = ?').run('registered');
    const inactiveDatabase = service.databasePath + '.inactive';
    await rename(service.databasePath, inactiveDatabase);
    try {
      const inactive = await challenge(third.ticket);
      assert.equal(inactive.status, 409);
      assert.equal(inactive.body.params.reason, 'owner_bootstrap_unavailable');
    } finally {
      await rename(inactiveDatabase, service.databasePath);
    }
    outcome.drain = await listener.drain({ timeoutMs: 5000 });
    assert.equal(outcome.drain.listener, 'closed');
    assert.equal(outcome.drain.runtime.status, 'closed');
    assert.throws(() => listener.issueOwnerBootstrap(), /OWNER_BOOTSTRAP_UNAVAILABLE/);
  } else {
    assert.equal(id, 'worker-role-readback');
    const commit = '45aecbf578289cda72d1fc773dcad069bfe7778b';
    const events = [];
    const hub = createServer(async (req, res) => {
      if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, commit }));
      assert.equal(req.headers.authorization, 'Bearer fixture-source');
      if (req.url === '/v1/events' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        events.push(JSON.parse(body).type);
        return res.end(JSON.stringify({ event: 1, duplicate: false, routed: ['咨询'] }));
      }
      if (req.url === '/v1/events/1') return res.end(JSON.stringify({ event: 1, runs: [{ run: 1, rule: '咨询', state: 'queued' }] }));
      res.writeHead(404).end();
    });
    hub.listen(0, '127.0.0.1');
    await once(hub, 'listening');
    const token = createRuntimeProvisioning({ registration: { ...registration, operationalHub: { origin: 'http://127.0.0.1:' + hub.address().port, commit } },
      hostCapabilities: {}, service, worker: { keys: { owner: 'fixture-owner', worker: 'fixture-worker', source: 'fixture-source' } } });
    const runtime = modules.service.createInstalledService(token);
    const db = database;
    db.prepare('INSERT INTO accounts VALUES (?,?,?,?)').run(identity.accountId, 1, 1, now);
    db.prepare('INSERT INTO caller_scopes VALUES (?,?,?,?,NULL)').run(identity.accountId, 'web', 'personal', 'owner');
    const secret = 'a'.repeat(48);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(digest(secret), identity.accountId, 'web', 1, new Date(Date.now()+60000).toISOString(), now, 'fixture');
    const payload = { parent_work_id: null, request_scope: { account_id: identity.accountId, caller_id: 'web', data_domain: 'personal', permission_epoch: 1 }, text: 'Finite candidate fixture' };
    const reply = await runtime.app.request('http://localhost/api/v1/consultations', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: ['patrick_session', secret].join('=') },
      body: JSON.stringify({ client_request_id: 'fixture-dispatch', expected_revision: null, payload, payload_hash: digest(JSON.stringify(payload)) }) });
    assert.equal(reply.status, 202, await reply.text());
    const worker = await modules.worker.runInstalledWorker(token);
    const deadline = Date.now()+5000;
    do {
      outcome.outbox = db.prepare("SELECT result FROM outbox WHERE destination='autoloop'").get()?.result;
      if (outcome.outbox) break;
      await wait(15);
    } while (Date.now() < deadline);
    assert.equal(outcome.outbox, 'accepted');
    assert.deepEqual(events, ['consultation.requested']);
    outcome.events = events;
    assert.equal((await worker.drain({ timeoutMs: 5000 })).status, 'closed');
    assert.equal((await runtime.drain({ timeoutMs: 5000 })).status, 'closed');
    await new Promise(done => hub.close(done));
  }
}
console.log(JSON.stringify({ id, materialSha256, inventorySha256: digest(await readFile(join(artifact, 'metadata/runtime-materials.json'))),
  nativeSha256, os: process.platform, arch: process.arch, node: process.version, modules: process.versions.modules, sqliteVersion, sqliteResolved, outcome }));
`;

test('binds even a genuine port to its originally admitted physical root', async () => {
  const privateRoot = join(temporary, 'narrow-root');
  await mkdir(privateRoot, { mode: 0o700 });
  const path = join(privateRoot, 'candidate.json');
  await cp(packagePath, path);
  let currentRoot = privateRoot;
  const port: ExclusiveRuntimeStaging = { withExclusiveReadRoot: read => read(currentRoot) };
  const original = await verifyEmittedRuntimeCandidate(path, { staging: port, expected, policy });
  currentRoot = temporary;
  await expect(stageVerifiedEmittedRuntime(original, { staging: port, destination: join(temporary, 'wider-stage') })).rejects.toThrow(/root|lease/);
}, 60_000);

test('rejects incomplete, duplicate and substituted lease callbacks', async () => {
  const ports: ExclusiveRuntimeStaging[] = [
    { withExclusiveReadRoot: async <T>() => ({} as T) },
    { withExclusiveReadRoot: async <T>(read: (root: string) => Promise<T>) => { await read(temporary); return {} as T; } },
    { withExclusiveReadRoot: async read => { const first = await read(temporary); await read(temporary).catch(() => {}); return first; } },
    { withExclusiveReadRoot: async <T>(read: (root: string) => Promise<T>) => { void read(temporary).catch(() => {}); return {} as T; } },
  ];
  for (const port of ports) await expect(verifyEmittedRuntimeCandidate(packagePath, { staging: port, expected, policy })).rejects.toThrow(/lease|callback/);
}, 60_000);

test('denies signed structural changes and malformed encodings within finite size limits', async () => {
  const encoded = await readFile(packagePath);
  const path = join(temporary, 'malformed.json');
  async function reject(raw: Buffer, message: RegExp) {
    await writeFile(path, raw);
    await expect(verifyEmittedRuntimeCandidate(path, { staging, expected: { ...expected, packageSha256: sha256(raw) }, policy })).rejects.toThrow(message);
  }
  const valid = JSON.parse(encoded.toString('utf8'));
  type Row = { path: string; mode: string; bytes: number; sha256: string; role: string };
  for (const kind of ['empty', 'duplicate', 'altered', 'count', 'noncanonical', 'base64', 'hash', 'source', 'size', 'total', 'files', 'depth', 'path', 'traversal', 'prefix']) {
    const m = structuredClone(valid.manifest);
    const first: Row = m.artifacts[0];
    const envelope = { ...valid, manifest: m, files: [...valid.files], signatures: [...valid.signatures] };
    let pattern = /signature/;
    if (kind === 'empty') envelope.signatures = [];
    if (kind === 'duplicate') envelope.signatures.push(valid.signatures[0]);
    if (kind === 'count') envelope.signatures = Array(17).fill(valid.signatures[0]);
    if (kind === 'altered') envelope.signatures = [{ keyId: 'fixture', signature: Buffer.alloc(64).toString('base64') }];
    if (kind === 'noncanonical') { await reject(Buffer.concat([encoded, Buffer.from('\n')]), /noncanonical/); continue; }
    if (kind === 'base64') { envelope.files[0] = { ...valid.files[0], data: '*' + valid.files[0].data.slice(1) }; pattern = /base64/; }
    if (kind === 'hash') { first.sha256 = '0'.repeat(64); pattern = /hash/; }
    if (kind === 'source') { m.kind = 'source-candidate'; pattern = /manifest/; }
    if (kind === 'size') { first.bytes = RELEASE_LIMITS.artifactBytes + 1; pattern = /byte limit/; }
    if (kind === 'total') { m.artifacts.slice(0, 3).forEach((r: Row) => { r.bytes = RELEASE_LIMITS.artifactBytes; }); pattern = /byte limit/; }
    if (kind === 'files') { m.artifacts = Array(RELEASE_LIMITS.files + 1).fill(first); pattern = /count/; }
    if (kind === 'depth') { first.path = 'a/'.repeat(64) + 'b'; pattern = /path limit/; }
    if (kind === 'path') { first.path = 'a'.repeat(513); pattern = /path limit/; }
    if (kind === 'traversal') { first.path = '../outside'; pattern = /path/; }
    if (kind === 'prefix') {
      const r = m.artifacts.find((r: Row) => r.path.startsWith('web/assets/'));
      r.path = r.path.replace('web/assets/', 'web/Assets/');
      pattern = /directory spelling/;
    }
    if (!['empty','duplicate','altered','count'].includes(kind)) envelope.signatures = [signature(bytes(m))];
    await reject(bytes(envelope), pattern);
  }
  await writeFile(path, '');
  await truncate(path, RELEASE_LIMITS.packageBytes + 1);
  await expect(verifyEmittedRuntimeCandidate(path, { staging, expected, policy })).rejects.toThrow(/file byte limit/);
}, 90_000);

test('rejects missing runtime components and coordinated omissions with a repinned inventory', async () => {
  const inventoryPath = join(artifact, 'metadata/runtime-materials.json');
  const raw = await readFile(inventoryPath);
  const inventory = JSON.parse(raw.toString('utf8'));
  const names = ['runtime-entry','runtime-shared-chunk','storage-migration-manifest','storage-migration','web-entry','web-asset','runtime-package-code','runtime-package-metadata','native-addon'];
  for (const role of names) {
    const row = inventory.files.find((r: {role: string; path: string}) => r.role === role && (role !== 'web-asset' || r.path.endsWith('.js')));
    const file = join(artifact, row.path);
    const content = await readFile(file);
    const changed = bytes({ ...inventory, files: inventory.files.filter((r: { path: string }) => r.path !== row.path) });
    await unlink(file);
    await writeFile(inventoryPath, changed);
    try { await expect(inspectEmittedRuntimeMaterial({ ...input, expectedInventorySha256: sha256(changed) })).rejects.toThrow(/missing|graph|migration|empty runtime directory/i); }
    finally {
      await writeFile(file, content, { mode: parseInt(row.mode.slice(3),8) });
      await writeFile(inventoryPath, raw);
    }
  }
}, 60_000);

test('rejects a repinned native binary with the wrong physical architecture', async () => {
  const inventoryPath = join(artifact, 'metadata/runtime-materials.json');
  const raw = await readFile(inventoryPath);
  const inv = JSON.parse(raw.toString('utf8'));
  const path = join(artifact, inv.native.path);
  const original = await readFile(path);
  const changed = Buffer.from(original);
  changed.writeUInt32LE(0,4);
  const digest = sha256(changed);
  inv.native.sha256 = digest;
  inv.files.find((r: { path: string }) => r.path === inv.native.path).sha256 = digest;
  const encoded = bytes(inv);
  try {
    await writeFile(path, changed);
    await writeFile(inventoryPath, encoded);
    await expect(inspectEmittedRuntimeMaterial({ ...input, expectedInventorySha256: sha256(encoded) })).rejects.toThrow(/native binary/);
  } finally { await writeFile(path, original); await writeFile(inventoryPath, raw); }
}, 60_000);

test('checks report content after independent report hashing and distinguishes evidence from material identity', async () => {
  const changedPath = join(temporary, 'alternate-report.json');
  const original = JSON.parse(await readFile(evidence.report.path, 'utf8'));
  for (const kind of ['material', 'abi', 'failed', 'duplicate', 'log', 'metadata']) {
    const report = structuredClone(original);
    if (kind === 'material') report.materialSha256 = '0'.repeat(64);
    if (kind === 'abi') report.observed.modules = '1';
    if (kind === 'failed') report.scenarios[0].exitCode = 1;
    if (kind === 'duplicate') report.scenarios[0] = report.scenarios[1];
    if (kind === 'log') report.scenarios[0].evidenceSha256 = '0'.repeat(64);
    if (kind === 'metadata') report.scenarios.reverse();
    const raw = bytes(report);
    await writeFile(changedPath, raw);
    const alternate = { ...evidence, report: { path: changedPath, sha256: sha256(raw) } };
    const next = prepareEmittedRuntimeCandidate({ ...input, expectedMaterialSha256: material.materialSha256, evidence: alternate });
    if (kind === 'metadata') {
      const valid = await next;
      expect(valid.materialSha256).toBe(material.materialSha256);
      const packed = await packEmittedRuntimeCandidate(valid, { outputStaging: staging, outputPath: join(temporary,'alternate.json'), signatures: [signature(Buffer.from(valid.signingManifestBase64,'base64'))] });
      expect(packed.packageSha256).not.toBe(expected.packageSha256);
    } else await expect(next).rejects.toThrow(/execution|scenario/);
  }
  const different = { ...input, schema: { min: 1, max: 3 } };
  const actual = await inspectEmittedRuntimeMaterial(different);
  expect(actual.materialSha256).not.toBe(material.materialSha256);
  await expect(prepareEmittedRuntimeCandidate({ ...different, expectedMaterialSha256: actual.materialSha256, evidence })).rejects.toThrow(/execution material/);
}, 90_000);

test('rechecks package, stage and ancestry before and after trusted use', async () => {
  for (const kind of ['ancestor', 'mode', 'new-entry', 'bytes', 'during-use', 'package-inode']) {
    const parent = join(temporary, 'physical-' + kind);
    await mkdir(parent);
    const path = join(parent, 'candidate.json');
    await cp(packagePath, path);
    const verified = await verifyEmittedRuntimeCandidate(path, { staging, expected, policy });
    const dest = join(parent, 'runtime-root');
    const stage = await stageVerifiedEmittedRuntime(verified, { staging, destination: dest });
    const entry = join(dest, 'runtime/cli.mjs');
    if (kind === 'ancestor') {
      await rename(parent, parent + '-old');
      await mkdir(parent);
      await rename(join(parent + '-old', 'runtime-root'), dest);
      await rename(join(parent + '-old', 'candidate.json'), path);
    }
    if (kind === 'mode') await chmod(entry, 0o755);
    if (kind === 'new-entry') await mkdir(join(dest, 'unexpected'));
    if (kind === 'bytes') await writeFile(entry, 'changed');
    if (kind === 'package-inode') { await rename(path, path + '-old'); await cp(path + '-old', path); }
    let entered = 0;
    await expect(withStagedEmittedRuntime(verified, stage, async () => {
      entered++;
      if (kind === 'during-use') await chmod(entry, 0o755);
    })).rejects.toThrow();
    expect(entered).toBe(kind === 'during-use' ? 1 : 0);
  }
}, 90_000);

test('rejects signed evidence from another material and stale pinned transcripts after a fresh signature', async () => {
  const envelope = JSON.parse(await readFile(packagePath, 'utf8'));
  const path = join(temporary, 'stale-evidence.json');
  const name = 'evidence/runtime-execution.json';
  const payload = envelope.files.find((f: { path: string }) => f.path === name);
  const report = JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8'));
  report.materialSha256 = '0'.repeat(64);
  const raw = bytes(report);
  payload.data = raw.toString('base64');
  Object.assign(envelope.manifest.artifacts.find((r: {path: string}) => r.path === name), { bytes: raw.length, sha256: sha256(raw) });
  envelope.signatures = [signature(bytes(envelope.manifest))];
  const encoded = bytes(envelope);
  await writeFile(path, encoded);
  await expect(verifyEmittedRuntimeCandidate(path, { staging, expected: { ...expected, packageSha256: sha256(encoded) },
    policy: { ...policy, executionReportSha256: sha256(raw) } })).rejects.toThrow(/execution material/);
}, 60_000);

test('rejects a genuine source receipt at the emitted stage gate', async () => {
  const source = join(temporary, 'source-fixture');
  const out = join(temporary, 'source-release.json');
  const evidenceDir = join(temporary, 'source-evidence');
  await mkdir(source, {recursive:true});
  await mkdir(evidenceDir);
  await writeFile(join(source,'package.json'), JSON.stringify({name:'fixture',version:'1.2.3'}));
  await writeFile(join(source,'package-lock.json'), JSON.stringify({lockfileVersion:3,packages:{}}));
  const git = (argv: string[]) => child(argv,source,'/usr/bin/git');
  git(['init','-q']); git(['add','.']); git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','source fixture']);
  const commit = git(['rev-parse','HEAD']).trim();
  const transcript = Buffer.from('fixture only');
  await writeFile(join(evidenceDir,'probe.log'),transcript);
  await writeFile(join(evidenceDir,'T25.json'),JSON.stringify({ task:'T25', versions:{ release:'1.2.3',commit,os:'darwin',arch:'arm64' },
    scenarios:[{id:'fixture',command:'fixture',exitCode:0,status:'passed',versions:{fixture:'1'},evidenceFile:'evidence/probe.log',evidenceSha256:sha256(transcript)}] }));
  child([join(root,'scripts/pack-release.mjs'),source,commit,'1.2.3','arm64','1','2',out,evidenceDir]);
  const candidate = JSON.parse(await readFile(out,'utf8'));
  candidate.signatures = [signature(bytes(candidate.manifest))];
  await writeFile(out,bytes(candidate));
  const sourceReceipt = await verifyRelease(out,{readRoot:temporary,expected:{version:'1.2.3',commit,os:'darwin',arch:'arm64',schema:1},
    policy:{ keys:[{id:'fixture',publicKey}],requiredEvidence:['T25']} });
  expect(sourceReceipt.installable).toBe(false);
  await expect(stageVerifiedEmittedRuntime(sourceReceipt as unknown as VerifiedEmittedRuntimeCandidate, { staging, destination: join(temporary,'wrong-kind') })).rejects.toThrow(/verified receipt/);
},60_000);

test('rejects executable provenance or evidence files before signing', async () => {
  await chmod(input.toolchain.path, 0o755);
  try { await expect(inspectEmittedRuntimeMaterial(input)).rejects.toThrow(/mode/); }
  finally { await chmod(input.toolchain.path, 0o644); }
  await chmod(evidence.report.path, 0o755);
  try { await expect(prepareEmittedRuntimeCandidate({ ...input, expectedMaterialSha256: material.materialSha256, evidence })).rejects.toThrow(/mode/); }
  finally { await chmod(evidence.report.path, 0o644); }
});

test('checks the fixed emitted wrapper imports and CSS asset references as data', async () => {
  const invPath = join(artifact, 'metadata/runtime-materials.json');
  const raw = await readFile(invPath);
  for (const kind of ['wrapper','css']) {
    const inv = JSON.parse(raw.toString('utf8'));
    const row = inv.files.find((r: { path:string }) => kind === 'wrapper' ? r.path === 'runtime/cli.mjs' : r.path.endsWith('.css'));
    const path = join(artifact, row.path);
    const original = await readFile(path);
    const altered = Buffer.concat([original,Buffer.from(kind === 'wrapper' ? '\nimport("./undeclared.mjs");\n' : '\n.fixture { background: url(/assets/absent.woff); }\n')]);
    row.bytes = altered.length;
    row.sha256 = sha256(altered);
    const changed = bytes(inv);
    try {
      await writeFile(path, altered);
      await writeFile(invPath, changed);
      await expect(inspectEmittedRuntimeMaterial({...input,expectedInventorySha256:sha256(changed)})).rejects.toThrow(kind === 'wrapper' ? /entry graph/ : /CSS asset/);
    } finally { await writeFile(path,original); await writeFile(invPath,raw); }
  }
},60_000);

test('reprepares the exact pinned inputs after physical relocation with the same detached signature', async () => {
  const moved = join(temporary, 'moved');
  await mkdir(moved, { mode: 0o700 });
  const port: ExclusiveRuntimeStaging = { withExclusiveReadRoot: read => staging.withExclusiveReadRoot(() => read(moved)) };
  const duplicate = async (path: string, name: string) => { const copy = join(moved,name); await cp(path,copy,{recursive:true}); return copy; };
  const relocated = { ...input, staging: port, artifactRoot: await duplicate(artifact,'tree'),
    lockPath: await duplicate(input.lockPath,'lock.json'), toolchain: { ...input.toolchain, path: await duplicate(input.toolchain.path,'tools.json') } };
  const data = { report: { ...evidence.report, path: await duplicate(evidence.report.path,'report.json') },
    logs: await Promise.all(evidence.logs.map(async r => ({ ...r, path: await duplicate(r.path,r.id + '.log') }))) };
  const next = await prepareEmittedRuntimeCandidate({...relocated,expectedMaterialSha256:material.materialSha256,evidence:data});
  const out = await packEmittedRuntimeCandidate(next,{ signatures:[signature(Buffer.from(prepared.signingManifestBase64,'base64'))],
    outputStaging:port,outputPath:join(moved,'packed.json') });
  expect(out.packageSha256).toBe(expected.packageSha256);
},60_000);

test('requires controlled directory permissions through the material and destination ancestry', async () => {
  const inner = join(artifact,'runtime');
  await chmod(inner,0o777);
  try { await expect(inspectEmittedRuntimeMaterial(input)).rejects.toThrow(/ownership|permissions/); }
  finally { await chmod(inner,0o755); }
  const writable = join(temporary,'shared-output');
  await mkdir(writable);
  await chmod(writable,0o777);
  await expect(stageVerifiedEmittedRuntime(await verify(),{staging,destination:join(writable,'stage')})).rejects.toThrow(/ownership|permissions/);
},60_000);

type MaterialRow = { path: string; role: string; mode: string; sha256: string; bytes: number };

// Independently frame a signed contract-test variant. Its new report and all four
// logs explicitly describe a synthetic fixture; they never reuse execution logs.
async function signedVariant(path: string, omitEntry: boolean, requestedNodes?: number,
  fixture = { packagePath, expected, policy }, variant?: 'omit' | 'extra' | 'alias' | 'duplicate' | 'role' | 'mode' |
    'substitute' | 'under-web' | 'version' | 'preflight-legacy' | 'preflight-substitute') {
  const env = JSON.parse(await readFile(fixture.packagePath,'utf8'));
  const manifest = env.manifest;
  const original = manifest.identity;
  const payload = new Map<string, Buffer>(env.files.map((f: {path:string;data:string}) => [f.path, Buffer.from(f.data,'base64')]));
  const descriptors = new Map<string,MaterialRow>((manifest.artifacts as MaterialRow[]).map(r => [r.path,r]));
  const meta = 'metadata/runtime-materials.json';
  const tool = 'provenance/toolchain-observed.json';
  const reportPath = 'evidence/runtime-execution.json';
  const inv = JSON.parse(payload.get(meta)!.toString());
  const observed = JSON.parse(payload.get(tool)!.toString());
  function put(key: string, data: Buffer, role: string) {
    const row = {path:key,role,mode:'100644',bytes:data.length,sha256:sha256(data)};
    payload.set(key,data);
    descriptors.set(key,row);
    return row;
  }
  const runtime = new Map<string,MaterialRow>((original.materials as MaterialRow[]).map(r=>[r.path,r]));
  if (omitEntry) {
    for (const map of [runtime,payload,descriptors]) map.delete('runtime/cli.mjs');
  }
  if (variant) {
    const caddy = 'deploy/Caddyfile';
    const preflight = 'runtime/service-bootstrap-v1.mts';
    const originalRow = runtime.get(caddy)!;
    if (variant === 'omit' || variant === 'alias') {
      for (const map of [runtime,payload,descriptors]) map.delete(caddy);
    }
    if (['alias', 'extra', 'under-web'].includes(variant)) {
      const path = variant === 'alias' ? 'deploy/caddyfile' : variant === 'extra' ? 'deploy/launchd/other.plist' : 'web/fonts/shadow.txt';
      runtime.set(path, put(path, payload.get(deploymentPaths.service)!, variant === 'under-web' ? 'web-asset' : 'service-launchd-template'));
    }
    if (variant === 'role' || variant === 'mode') {
      const row = { ...originalRow, ...(variant === 'role' ? { role: 'service-launchd-template' } : { mode: '100755' }) };
      runtime.set(caddy, row);
      descriptors.set(caddy, row);
    }
    if (variant === 'substitute') runtime.set(caddy, put(caddy, Buffer.from('unregistered.example.test'), originalRow.role));
    if (variant === 'preflight-legacy') {
      for (const map of [runtime, payload, descriptors]) map.delete(preflight);
    }
    if (variant === 'preflight-substitute') {
      const altered = Buffer.concat([payload.get(preflight)!, Buffer.from('\nimport "node:child_process";\n')]);
      runtime.set(preflight, put(preflight, altered, 'service-bootstrap'));
    }
    if (variant === 'version') inv.schemaVersion = 3;
  }
  const nodes = new Set<string>(['.']);
  function count(key:string) {
    for (let p = key; !nodes.has(p); p = dirname(p)) nodes.add(p);
  }
  for (const key of runtime.keys()) count(key);
  for (let n=0; requestedNodes && nodes.size < requestedNodes; n++) {
    const remaining = requestedNodes - nodes.size;
    const prefix = remaining === 1 ? 'web/fonts/' : 'web/fonts/d' + n + '/';
    const key = prefix + 'f' + n + '.txt';
    runtime.set(key,put(key,Buffer.alloc(0),'web-asset'));
    count(key);
  }
  function sorted<T extends {path:string}>(rows: Iterable<T>) {
    return [...rows].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  inv.files = sorted(runtime.values()).filter(r=>r.path!==meta);
  if (variant === 'duplicate') inv.files = sorted([...inv.files, runtime.get('deploy/Caddyfile')!]);
  const inventory = put(meta,bytes(inv),'runtime-inventory');
  runtime.set(meta,inventory);
  observed.totals = {};
  for (const r of inv.files) {
    observed.totals[r.role] ??= {files:0,bytes:0};
    observed.totals[r.role].files++; observed.totals[r.role].bytes += r.bytes;
  }
  observed.runtimeFiles = inv.files.filter((r:MaterialRow)=>r.path.startsWith('runtime/'));
  for (const key of ['inventory','repeatInventory']) Object.assign(observed[key],{sha256:inventory.sha256,bytes:inventory.bytes});
  const toolchain = put(tool,bytes(observed),'toolchain-observation');
  const identity = {...original, materials:sorted(runtime.values()), inventorySha256:inventory.sha256, toolchainSha256:toolchain.sha256};
  const materialSha256 = sha256(bytes(identity));
  const report = JSON.parse(payload.get(reportPath)!.toString());
  Object.assign(report,{materialSha256,inventorySha256:inventory.sha256,toolchainSha256:toolchain.sha256});
  const requiredScenarios = [];
  for (const scenario of report.scenarios) {
    const log = put('evidence/logs/'+scenario.id+'.log',Buffer.from('Synthetic parser test only: '+scenario.id+' '+materialSha256),'execution-log');
    Object.assign(scenario,{argv:['synthetic-parser-fixture'],cwd:'/fixture',startedUtc:'2000-01-01T00:00:00.000Z',endedUtc:'2000-01-01T00:00:00.000Z',evidenceSha256:log.sha256});
    requiredScenarios.push({id:scenario.id,evidenceSha256:log.sha256});
  }
  const execution = put(reportPath,bytes(report),'execution-report');
  Object.assign(manifest,{identity,materialSha256,artifacts:sorted(descriptors.values())});
  env.files = manifest.artifacts.map((r:MaterialRow)=>({path:r.path,data:payload.get(r.path)!.toString('base64')}));
  env.signatures = [signature(bytes(manifest))];
  const raw = bytes(env);
  await writeFile(path,raw);
  return {nodes:nodes.size,expected:{...fixture.expected,materialSha256,inventorySha256:inventory.sha256,toolchainSha256:toolchain.sha256,packageSha256:sha256(raw)},
    policy:{...fixture.policy,executionReportSha256:execution.sha256,requiredScenarios},staging};
}

test('rejects an uncontrolled nested directory before enumerating its empty descendant', async () => {
  const extra = join(artifact,'unchecked');
  await mkdir(join(extra,'nested'),{recursive:true});
  await chmod(extra,0o777);
  try { await expect(inspectEmittedRuntimeMaterial(input)).rejects.toThrow(/directory ownership or permissions/); }
  finally { await rm(extra,{recursive:true}); }
});

test('reconciles the signed omission after refreshing the independent fixture identity and policy',async () => {
  const path = join(temporary,'signed-missing-cli');
  const control = await signedVariant(path,false);
  expect((await verifyEmittedRuntimeCandidate(path,control)).materialSha256).toBe(control.expected.materialSha256);
  const pins = await signedVariant(path,true);
  await expect(verifyEmittedRuntimeCandidate(path,pins)).rejects.toThrow('missing runtime material runtime/cli.mjs');
},60_000);

test('preflights unique staged nodes before receipt or destination creation',async () => {
  const path = join(temporary,'node-boundary');
  const parent = join(temporary,'node-boundary-parent');
  await mkdir(parent);
  const max = RELEASE_LIMITS.evidenceEntries;
  const atLimit = await signedVariant(path,false,max);
  expect(atLimit.nodes).toBe(max);
  expect((await verifyEmittedRuntimeCandidate(path,atLimit)).packageSha256).toBe(atLimit.expected.packageSha256);
  const over = await signedVariant(path,false,max+1);
  expect(over.nodes).toBe(max+1);
  const before = await lstat(parent,{bigint:true});
  const admitted = await verifyEmittedRuntimeCandidate(path,over).catch((error: Error) => error);
  if (!(admitted instanceof Error)) {
    await stageVerifiedEmittedRuntime(admitted,{staging,destination:join(parent,'destination')}).catch(() => {});
  }
  expect((await lstat(parent,{bigint:true})).ctimeNs,'over-limit admission created a destination').toBe(before.ctimeNs);
  expect(admitted).toBeInstanceOf(Error);
  expect((admitted as Error).message).toMatch(/runtime tree entry limit/);
},120_000);

for (const operation of ['pack','stage'] as const) {
  test('recovers '+operation+' output after an external post-callback lease failure',async () => {
    const ownerRoot = join(temporary,'failed-lease-'+operation);
    await mkdir(ownerRoot,{mode:0o700});
    const candidate = join(ownerRoot,'candidate');
    await cp(packagePath,candidate);
    const output = join(ownerRoot,'output');
    let after: ((value: unknown) => Promise<unknown>) | undefined;
    let denied = false;
    let duplicate = false;
    let alternateRoot = '';
    const port: ExclusiveRuntimeStaging = {async withExclusiveReadRoot<T>(read:(root:string)=>Promise<T>) {
      if (denied) throw new Error('fixture lease unavailable');
      return staging.withExclusiveReadRoot(async () => {
        const value = await read(alternateRoot || ownerRoot);
        if (duplicate) { duplicate = false; await read(ownerRoot).catch(() => {}); }
        const action = after;
        after = undefined;
        return action ? await action(value) as T : value;
      });
    }};
    const verified = await verifyEmittedRuntimeCandidate(candidate,{staging:port,expected,policy});
    const signatures = [signature(Buffer.from(prepared.signingManifestBase64,'base64'))];
    const write = () => operation==='pack'
      ? packEmittedRuntimeCandidate(prepared,{signatures,outputPath:output,outputStaging:port})
      : stageVerifiedEmittedRuntime(verified,{staging:port,destination:output});
    async function failure() {
      try { await write(); } catch(error) {return error;}
      throw new Error('expected lease failure');
    }
    for (const mode of ['reject','substitute','duplicate','empty-rejection']) {
      if (mode==='duplicate') duplicate = true;
      else after = async () => {
        if (mode==='reject') throw new Error('release failed');
        if (mode==='empty-rejection') return Promise.reject();
        return {};
      };
      const error = await failure();
      expect(error).toMatchObject({code:'EMITTED_WRITE_ROLLED_BACK'});
      await expect(lstat(output)).rejects.toMatchObject({code:'ENOENT'});
      await write();
      await expect(write()).rejects.toMatchObject({code:'EEXIST'});
      expect((await lstat(output)).isDirectory()).toBe(operation==='stage');
      await rm(output,{recursive:true});
    }
    after = async () => { denied=true; throw new Error('lost lease'); };
    const unknown = await failure();
    expect(unknown).toMatchObject({code:'EMITTED_WRITE_UNCERTAIN'});
    expect(await readEmittedWriteOutcome(unknown)).toMatchObject({state:'unavailable',operation,path:output,packageSha256:expected.packageSha256});
    denied=false;
    alternateRoot=join(temporary,'alternate-root-'+operation);
    await mkdir(alternateRoot,{mode:0o700});
    expect(await readEmittedWriteOutcome(unknown)).toMatchObject({state:'unavailable'});
    alternateRoot='';
    expect(await readEmittedWriteOutcome(unknown)).toMatchObject({state:'owned'});
    expect((await lstat(output)).isDirectory()).toBe(operation==='stage');
    await rm(output,{recursive:true});
    expect(await readEmittedWriteOutcome(unknown)).toMatchObject({state:'absent'});
    const savedRoot = ownerRoot+'-original';
    after = async () => {
      await rename(ownerRoot,savedRoot);
      await mkdir(ownerRoot,{mode:0o700});
      await rename(join(savedRoot,'output'),output);
      throw new Error('same output inode under an exchanged lease root');
    };
    const wrongRoot = await failure();
    expect(wrongRoot).toMatchObject({code:'EMITTED_WRITE_UNCERTAIN'});
    expect(await readEmittedWriteOutcome(wrongRoot)).toMatchObject({state:'unavailable'});
    await rename(output,join(savedRoot,'output'));
    await rm(ownerRoot,{recursive:true});
    await rename(savedRoot,ownerRoot);
    expect(['owned','changed']).toContain((await readEmittedWriteOutcome(wrongRoot)).state);
    await rm(output,{recursive:true});
    after = async () => {
      await rename(output,output+'.original');
      await writeFile(output,'replacement');
      throw new Error('exchanged after lease callback');
    };
    const exchanged = await failure();
    expect(exchanged).toMatchObject({code:'EMITTED_WRITE_UNCERTAIN'});
    expect(await readEmittedWriteOutcome(exchanged)).toMatchObject({state:'changed'});
    expect(await readFile(output,'utf8')).toBe('replacement');
    expect((await lstat(output+'.original')).isDirectory()).toBe(operation==='stage');
    await expect(readEmittedWriteOutcome({...exchanged as object})).rejects.toThrow(/genuine/);
  },90_000);
}

});

runTest('signed deployment verifies and stages only the complete validated Vault kit', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'emitted-offline-kit-'));
  try {
    const { path, port, expected, policy } = await offlineSignedFixture(join(dir, 'kit'), 'arm64', 'deployment-complete', 'complete');
    const verified = await verifyEmittedRuntimeCandidate(path, { staging: port, expected, policy });
    const records = verified.materials.filter(row => row.path.startsWith('assets/vault-kit/'));
    expect(records).toHaveLength(8);
    const destination = join(dir, 'kit', 'stage');
    await stageVerifiedEmittedRuntime(verified, { staging: port, destination });
    for (const row of records) expect(sha256(await readFile(join(destination, row.path)))).toBe(row.sha256);
    await expect(offlineSignedFixture(join(dir, 'partial'), 'arm64', 'deployment-complete', 'partial')).rejects.toThrow(/VAULT_KIT_INCOMPLETE/);
    await expect(offlineSignedFixture(join(dir, 'changed'), 'arm64', 'deployment-complete', 'changed')).rejects.toThrow(/content mismatch/);
    await expect(offlineSignedFixture(join(dir, 'unknown-path'), 'arm64', 'deployment-complete', 'unknown-path')).rejects.toThrow(/unsafe artifact path/);
    await expect(offlineSignedFixture(join(dir, 'runtime-only'), 'arm64', undefined, 'complete')).rejects.toThrow(/profile\/mode\/content mismatch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);

runTest('reads a frozen legacy envelope and requires current inventory before new signing and publication', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'emitted-guest-compat-'));
  try {
    const { archive, expected, policy } = readLegacyRuntimeFixture();
    const path = join(dir, 'legacy.json');
    await writeFile(path, archive);
    const stageRoot = join(dir, 'staging');
    const releasesRoot = join(dir, 'releases');
    await mkdir(stageRoot);
    await mkdir(releasesRoot);
    const staging = { publication: { stagingRoot: stageRoot, releasesRoot }, withExclusiveReadRoot: <T>(use: (root: string) => Promise<T>) => use(dir) };
    const verified = await verifyEmittedRuntimeCandidate(path, { staging, expected, policy });
    expect(verified.materials.filter(row => row.role === 'lima-executor-template')).toHaveLength(1);
    const destination = join(stageRoot, 'legacy');
    const stage = await stageVerifiedEmittedRuntime(verified, { staging, destination });
    await expect(publishStagedDeployment(verified, stage)).rejects.toThrow(/current runtime inventory/);
    expect(await readdir(releasesRoot)).toEqual([]);
    expect(await readFile(path)).toEqual(archive);

    const inspect = (name: string, version: 2 | 4 | 6, guest: boolean, kit: 'complete' | 'missing' = 'complete') =>
      offlineEmittedMaterial(join(dir, name), 'arm64', 'deployment-complete', kit, { version, guest });
    for (const version of [2, 4] as const) {
      const { input, identity, evidence } = await inspect('legacy-v' + version, version, true, version === 2 ? 'missing' : 'complete');
      await expect(prepareEmittedRuntimeCandidate({ ...input, expectedMaterialSha256: identity.materialSha256, evidence }))
        .rejects.toThrow(/current runtime inventory/);
    }
    await expect(inspect('incomplete-previous', 4, false)).rejects.toThrow(/guest|template/);
    await expect(inspect('guest-in-native', 6, true)).rejects.toThrow(/guest|template/);
    await expect(inspect('current-without-vault-kit', 6, false, 'missing')).rejects.toThrow(/VAULT_KIT_INCOMPLETE/);
    const current = await offlineSignedFixture(join(dir, 'current'), 'arm64', 'deployment-complete');
    const admitted = await verifyEmittedRuntimeCandidate(current.path, {
      staging: current.port, expected: current.expected, policy: current.policy,
    });
    expect(admitted.materials.some(row => row.path.startsWith('deploy/lima/'))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);

runTest('verifies an offline signed format fixture and refuses copied capabilities',async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()),'emitted-offline-'));
  try {
    const { path, port, expected, policy } = await offlineSignedFixture(dir, 'arm64');
    const options = {staging:port,expected,policy};
    const verified = await verifyEmittedRuntimeCandidate(path,options);
    expect(verified.materialSha256).toBe(expected.materialSha256);
    await expect(verifyEmittedRuntimeCandidate(path,{...options,policy:{...policy,executionReportSha256:'0'.repeat(64)}})).rejects.toThrow(/report pin/);
    const destination = join(dir,'stage');
    await expect(stageVerifiedEmittedRuntime({...verified},{staging:port,destination})).rejects.toThrow(/genuine/);
    const env = JSON.parse(await readFile(path,'utf8'));
    env.signatures[0].signature = Buffer.alloc(64).toString('base64');
    const invalid = bytes(env);
    await writeFile(path,invalid);
    await expect(verifyEmittedRuntimeCandidate(path,{...options,expected:{...expected,packageSha256:sha256(invalid)}})).rejects.toThrow(/signature verification/);
  } finally {await rm(dir,{recursive:true,force:true});}
},30_000);

runTest('verifies both signed Darwin assets against independent release pins and reports success only for the pair', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'signed-darwin-assets-'));
  try {
    const arm64 = await offlineSignedFixture(join(dir, 'arm64'), 'arm64', 'deployment-complete');
    const x64 = await offlineSignedFixture(join(dir, 'x64'), 'x64', 'deployment-complete');
    const candidatePaths = [arm64.path, x64.path];
    const pins = {
      arm64: { expected: arm64.expected, policy: arm64.policy },
      x64: { expected: x64.expected, policy: x64.policy },
    };
    const pinFile = join(dir, 'trusted-pins.json');
    const assetScript = join(root, 'scripts/verify-signed-darwin-assets.mjs');
    async function verifyAssets(releasePins: unknown, paths = candidatePaths) {
      await writeFile(pinFile, JSON.stringify(releasePins));
      return spawnSync(process.execPath, [assetScript, pinFile, ...paths], { encoding: 'utf8', timeout: 10_000 });
    }
    function rejected(output: Awaited<ReturnType<typeof verifyAssets>>, message: string) {
      expect(output.status, output.stderr).toBe(1);
      expect(output.stdout).toBe('');
      expect(output.stderr).toContain(message);
    }

    const result = await verifyAssets(pins);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'verified-signed-darwin-assets', commit: arm64.expected.source.commit, version: arm64.expected.version,
      assets: {
        arm64: { packageSha256: arm64.expected.packageSha256, materialSha256: arm64.expected.materialSha256 },
        x64: { packageSha256: x64.expected.packageSha256, materialSha256: x64.expected.materialSha256 },
      },
    });
    rejected(await verifyAssets(pins, [x64.path, arm64.path]), 'finished package digest mismatch');
    rejected(await verifyAssets({ arm64: pins.arm64 }), 'exactly arm64 and x64');
    rejected(await verifyAssets({ ...pins, x64: { ...pins.x64, expected: arm64.expected } }), 'invalid x64 deployment pins');
    rejected(await verifyAssets({ ...pins, x64: { ...pins.x64,
      expected: { ...x64.expected, source: { ...x64.expected.source, commit: '2'.repeat(40) } },
    } }), 'one release');
    rejected(await verifyAssets({ ...pins, x64: { ...pins.x64,
      policy: { ...x64.policy, executionReportSha256: '0'.repeat(64) },
    } }), 'execution report pin mismatch');

    const original = await readFile(x64.path);
    const envelope = JSON.parse(original.toString());
    envelope.signatures[0].signature = Buffer.alloc(64).toString('base64');
    const tampered = bytes(envelope);
    const tamperedPath = join(dir, 'tampered.json');
    await writeFile(tamperedPath, tampered);
    rejected(await verifyAssets({ ...pins, x64: { ...pins.x64,
      expected: { ...x64.expected, packageSha256: sha256(tampered) },
    } }, [arm64.path, tamperedPath]), 'detached signature verification failed');
    expect(await readFile(x64.path)).toEqual(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

runTest('promotes the reviewed Darwin pair and universal installer after draft and published readback', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'darwin-promotion-'));
  try {
    const arm64 = await offlineSignedFixture(join(dir, 'arm64'), 'arm64', 'deployment-complete');
    const x64 = await offlineSignedFixture(join(dir, 'x64'), 'x64', 'deployment-complete');
    const pinFile = join(dir, 'pins.json');
    const paths = ['patrick-darwin-arm64.signed.json', 'patrick-darwin-x64.signed.json',
      'patrick-darwin-universal.tar.gz'].map(name => join(dir, name));
    await cp(arm64.path, paths[0]);
    await cp(x64.path, paths[1]);
    const pins = {
      arm64: { expected: arm64.expected, policy: arm64.policy },
      x64: { expected: x64.expected, policy: x64.policy },
    };
    const evidenceRoot = join(dir, 'release-evidence');
    await mkdir(join(evidenceRoot, 'tasks'), { recursive: true });
    const { releaseEvidencePlan } = createRequire(import.meta.url)('../../scripts/release-evidence-plan.mjs') as {
      releaseEvidencePlan: Record<string, { scenarios: {
        id: string; command?: string; installedHostAcceptance?: boolean; providerPilotAcceptance?: boolean; nativeExecutorAcceptance?: boolean;
      }[] }>;
    };
    const commit = arm64.expected.source.commit;
    const version = arm64.expected.version;
    const bundle = join(dir, 'bundle');
    const entry = Buffer.from('universal installer fixture');
    const targets = Object.fromEntries(await Promise.all(['arm64', 'x64'].map(async (arch, index) => {
      await mkdir(join(bundle, arch), { recursive: true });
      const runtime = await readFile(paths[index]);
      await writeFile(join(bundle, arch, 'runtime.signed.json'), runtime);
      return [arch, { members: { 'runtime.signed.json': { sha256: sha256(runtime), bytes: runtime.length } } }];
    })));
    const installerManifest = bytes({
      format: 'patrick-darwin-installer-v1', sourceCommit: commit, version, schema: arm64.expected.schema,
      keySha256: sha256(Buffer.from(keys.publicKey.export({ format: 'jwk' }).x!, 'base64url')),
      entrySha256: sha256(entry), targets,
    });
    await writeFile(join(bundle, 'patrick-install'), entry, { mode: 0o555 });
    await writeFile(join(bundle, 'install-manifest.json'), installerManifest);
    await writeFile(join(bundle, 'install-manifest.ed25519'), sign(null, installerManifest, keys.privateKey));
    child(['-czf', paths[2], '-C', dir, 'bundle'], dir, '/usr/bin/tar');
    const reviewedArchive = await readFile(paths[2]);
    const installer = { archiveSha256: sha256(reviewedArchive), manifestSha256: sha256(installerManifest),
      entrySha256: sha256(entry), publicKey };
    const tag = `v${version}`;
    const versions = { code: commit, node: process.version };
    const manifest = join(evidenceRoot, 'manifest.json');
    const expectedTasks = Object.keys(releaseEvidencePlan);
    const testimony = Buffer.from('synthetic promotion test');
    await writeFile(join(evidenceRoot, 'testimony.log'), testimony);
    const observed = await verifyEmittedRuntimeCandidate(arm64.path, { staging: arm64.port, ...pins.arm64 });
    const observedX64 = await verifyEmittedRuntimeCandidate(x64.path, { staging: x64.port, ...pins.x64 });
    const host = installedHostEvidenceFixture(evidenceRoot, {
      sourceCommit: commit, packageSha256: observed.packageSha256, manifestSha256: observed.manifestSha256,
    });
    const nativeExecutor = nativeExecutorEvidenceFixture(evidenceRoot, {
      sourceCommit: commit, packageSha256: observed.packageSha256, manifestSha256: observed.manifestSha256,
    });
    const providerPilot = providerPilotEvidenceFixture(evidenceRoot, {
      sourceCommit: commit, packages: { arm64: observed.packageSha256, x64: x64.expected.packageSha256 },
    });
    const routeEvidence = providerPilot.save();
    async function writeReviewedReports(manifestSha256: string, installerPin = installer) {
      host.receipt.candidate.manifestSha256 = manifestSha256;
      const hostEvidence = host.save();
      const executorEvidence = nativeExecutor.save();
      await writeFile(pinFile, JSON.stringify({
        arm64: { ...pins.arm64, manifestSha256: observed.manifestSha256 },
        x64: { ...pins.x64, manifestSha256: observedX64.manifestSha256 },
        installer: installerPin,
        installedHostAcceptanceSha256: hostEvidence.evidenceSha256,
        providerPilotAcceptanceSha256: routeEvidence.evidenceSha256, nativeExecutorAcceptanceSha256: executorEvidence.evidenceSha256 }));
      for (const [task, { scenarios }] of Object.entries(releaseEvidencePlan)) {
        await writeFile(join(evidenceRoot, 'tasks', task + '.json'), JSON.stringify({
          task,
          scenarios: scenarios.map(({ id, command, installedHostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance }) => ({
            id, command: command ?? (installedHostAcceptance ? 'verifyInstalledHostEvidence'
              : nativeExecutorAcceptance ? 'verifyNativeExecutorEvidence' : 'verifyReviewedPilotTraces'),
            versions, status: 'passed', exitCode: 0,
            ...(installedHostAcceptance ? hostEvidence : providerPilotAcceptance ? routeEvidence : nativeExecutorAcceptance ? executorEvidence
              : { evidenceFile: 'testimony.log', evidenceSha256: sha256(testimony) }),
          })),
        }));
      }
    }

    const scripts = join(dir, 'scripts');
    await mkdir(scripts);
    await symlink(join(root, 'deploy'), join(dir, 'deploy'));
    for (const file of ['publish-signed-darwin-assets.mjs', 'verify-signed-darwin-assets.mjs',
      'check-release-evidence.mjs', 'release-evidence-plan.mjs', 'verify-installed-host-evidence.mjs',
      'verify-native-executor-evidence.mjs', 'check-pilot-traces.mjs']) {
      await cp(join(root, 'scripts', file), join(scripts, file));
    }
    await mkdir(join(dir, 'tests', 'support'), { recursive: true });
    await cp(join(root, 'tests', 'support', 'pilot-trace.ts'), join(dir, 'tests', 'support', 'pilot-trace.ts'));
    const script = join(scripts, 'publish-signed-darwin-assets.mjs');
    const { promoteDarwinRelease } = await import(script) as {
      promoteDarwinRelease(options: { repo: string; pinFile: string; artifactRoot: string },
        github: (args: string[], output?: string) => string | Promise<string>): Promise<{ status: string; commit: string; tag: string }>;
    };
    const repo = 'fixture/PAtrick';
    const calls: string[] = [];
    const assets = await Promise.all(paths.map(async (path, index) => ({
      id: index + 10, name: path.slice(dir.length + 1), state: 'uploaded', size: (await lstat(path)).size,
    })));
    let release: { id: number; tag_name: string; draft: boolean; target_commitish: string; assets: typeof assets } | undefined;
    let tagCommit: string | undefined;
    let corruptReadback: number | undefined = 1;
    async function github(args: string[], output?: string) {
      const [command, action, endpoint] = args;
      calls.push(args.join(' '));
      if (endpoint === `repos/${repo}/git/matching-refs/tags/${tag}`) {
        return JSON.stringify(tagCommit ? [{ ref: `refs/tags/${tag}`, object: { type: 'commit', sha: tagCommit } }] : []);
      }
      if (endpoint === `repos/${repo}/releases?per_page=100`) return JSON.stringify([release ? [release] : []]);
      if (command === 'release' && action === 'create') {
        expect(args).toContain('--draft');
        expect(args).toContain(commit);
        release = { id: 7, tag_name: tag, draft: true, target_commitish: commit, assets: [] };
        return '';
      }
      if (command === 'release' && action === 'upload') {
        expect(args.slice(0, 3)).toEqual(['release', 'upload', tag]);
        expect(args).not.toContain('--clobber');
        expect(args).toEqual(expect.arrayContaining(paths));
        release!.assets = assets;
        return '';
      }
      if (output && endpoint?.startsWith(`repos/${repo}/releases/assets/`)) {
        const index = assets.findIndex(asset => endpoint.endsWith('/' + asset.id));
        if (corruptReadback === index) await writeFile(output, 'changed readback bytes');
        else await cp(paths[index], output);
        return '';
      }
      if (endpoint === `repos/${repo}/releases/7` && action === '--method=PATCH') {
        expect(args).toContain('draft=false');
        release!.draft = false;
        tagCommit = commit;
        return JSON.stringify(release);
      }
      throw new Error('unexpected GitHub command ' + args.join(' '));
    }
    const promote = () => promoteDarwinRelease({ repo, pinFile, artifactRoot: dir }, github);
    await writeReviewedReports('0'.repeat(64));
    await writeFile(manifest, JSON.stringify({ tasks: expectedTasks, versions }));
    await expect(promote()).rejects.toThrow(/installed-host candidate mismatch/);
    expect(calls).toEqual([]);

    await writeReviewedReports(observed.manifestSha256);
    const reviewedPins = await readFile(pinFile);
    const pinsWithoutInstaller = JSON.parse(reviewedPins.toString());
    delete pinsWithoutInstaller.installer;
    await writeFile(pinFile, JSON.stringify(pinsWithoutInstaller));
    await expect(promote()).rejects.toThrow(/reviewed universal installer pin is required/);
    expect(calls).toEqual([]);
    await writeReviewedReports(observed.manifestSha256, { ...installer, archiveSha256: '0'.repeat(64) });
    await expect(promote()).rejects.toThrow(/installer archive digest mismatch/);
    expect(calls).toEqual([]);
    const wrongPublicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
    await writeReviewedReports(observed.manifestSha256, { ...installer, publicKey: wrongPublicKey });
    await expect(promote()).rejects.toThrow(/installer signature verification failed/);
    expect(calls).toEqual([]);
    const bundledRuntime = join(bundle, 'arm64', 'runtime.signed.json');
    const alteredRuntime = await readFile(bundledRuntime);
    alteredRuntime[0] ^= 1;
    await writeFile(bundledRuntime, alteredRuntime);
    child(['-czf', paths[2], '-C', dir, 'bundle'], dir, '/usr/bin/tar');
    await writeReviewedReports(observed.manifestSha256, { ...installer, archiveSha256: sha256(await readFile(paths[2])) });
    await expect(promote()).rejects.toThrow(/installer arm64 runtime differs from the accepted envelope/);
    expect(calls).toEqual([]);
    await writeFile(paths[2], reviewedArchive);
    await writeFile(pinFile, reviewedPins);

    const launchReadback = join(evidenceRoot, nativeExecutor.receipt.backends.codex.readbacks.actualLaunch.path);
    const originalLaunchReadback = await readFile(launchReadback);
    await writeFile(launchReadback, 'changed after review');
    await expect(promote()).rejects.toThrow(/T09\/executor-production-admission: native executor readback digest mismatch/);
    expect(calls).toEqual([]);
    await writeFile(launchReadback, originalLaunchReadback);

    const launch = nativeExecutor.receipt.backends.codex.readbacks.actualLaunch;
    const originalLaunchPath = launch.path;
    launch.path = 'evidence/native-executor/codex/../../../outside.json';
    await writeReviewedReports(observed.manifestSha256);
    await expect(promote()).rejects.toThrow(/T09\/executor-production-admission: unsafe artifact path/);
    expect(calls).toEqual([]);
    launch.path = originalLaunchPath;
    await writeReviewedReports(observed.manifestSha256);
    const outside = join(dir, 'outside.json');
    await writeFile(outside, originalLaunchReadback);
    await rm(launchReadback);
    await symlink(outside, launchReadback);
    await expect(promote()).rejects.toThrow(/T09\/executor-production-admission: native executor evidence: invalid or oversized regular file/);
    expect(calls).toEqual([]);
    await rm(launchReadback);
    await writeFile(launchReadback, originalLaunchReadback);

    const providerReadback = join(providerPilot.directory, 'route-0', 'pr.json');
    const originalReadback = await readFile(providerReadback);
    await writeFile(providerReadback, '{}');
    await expect(promote()).rejects.toThrow(/T25\/provider-backed-work-routes: PILOT_EVIDENCE_INVALID/);
    expect(calls).toEqual([]);
    await writeFile(providerReadback, originalReadback);

    await writeFile(manifest, JSON.stringify({ tasks: expectedTasks.filter(task => task !== 'T25'), versions }));
    await expect(promote()).rejects.toThrow(/missing release task T25/);
    expect(calls).toEqual([]);

    await writeFile(manifest, JSON.stringify({ tasks: expectedTasks, versions }));
    tagCommit = '2'.repeat(40);
    await expect(promote()).rejects.toThrow(/tag points to a different commit/);
    expect(release).toBeUndefined();
    tagCommit = undefined;

    await expect(promote()).rejects.toThrow(/draft readback.*finished package digest mismatch/);
    expect(release?.draft).toBe(true);
    expect(calls.some(call => call.includes('PATCH'))).toBe(false);
    corruptReadback = 2;
    await expect(promote()).rejects.toThrow(/draft readback.*installer archive digest mismatch/);
    expect(release?.draft).toBe(true);
    expect(calls.some(call => call.includes('PATCH'))).toBe(false);
    corruptReadback = undefined;
    await expect(promote()).resolves.toMatchObject({
      status: 'published', commit, tag, installer: { archiveSha256: installer.archiveSha256 },
    });
    expect(release?.draft).toBe(false);
    expect(calls.filter(call => call.startsWith('release create'))).toHaveLength(1);
    expect(calls.filter(call => call.startsWith('release upload'))).toHaveLength(1);
    expect(calls.filter(call => call.includes('PATCH'))).toHaveLength(1);
    const patch = calls.findIndex(call => call.includes('PATCH'));
    expect(calls.slice(patch + 1).filter(call => call.includes('/releases/assets/'))).toHaveLength(3);
    corruptReadback = 2;
    await expect(promote()).rejects.toThrow(/published readback.*installer archive digest mismatch/);
    corruptReadback = undefined;
    await expect(promote()).resolves.toMatchObject({ status: 'published', commit, tag });
    expect(calls.filter(call => call.includes('PATCH'))).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
