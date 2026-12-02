import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { installerCaddy, installerNode, runtimeArchives } from '../deploy/installer/runtime-lock.mjs';
import { hasAutoloopHub } from '../deploy/lib/deployment-templates.mjs';
import { requireCurrentRuntimeInventory, verifyEmittedRuntimeCandidate } from '../deploy/lib/emitted-release.mjs';
import { admitReadRoot, canonicalize, readRegularFile, RELEASE_LIMITS, sha256 } from '../deploy/lib/release.mjs';
import { readDarwinAcceptancePins } from './verify-signed-darwin-assets.mjs';

const architectures = ['arm64', 'x64'];
const source = resolve(import.meta.dirname, '../deploy/installer');
const manifestName = 'install-manifest.json';
const signatureName = 'install-manifest.ed25519';
const runtimeName = 'runtime.signed.json';
const controllerName = 'patrick-host-controller';
const entryName = 'patrick-install';
const hash = /^[0-9a-f]{64}$/;
export const installerFiles = Object.freeze({
  node: 192 << 20, caddy: 64 << 20, [controllerName]: 8 << 20,
  [runtimeName]: RELEASE_LIMITS.packageBytes, 'pins.json': 256 << 10, 'sbom.json': 256 << 10,
  'bootstrap.mjs': 512 << 10, 'node.LICENSE': 1 << 20, 'caddy.LICENSE': 1 << 20,
});

const encode = value => Buffer.from(canonicalize(value));
const member = bytes => ({ bytes: bytes.length, sha256: sha256(bytes) });
const commandOptions = { timeout: 60_000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };
const isExecutable = name => ['node', 'caddy', controllerName].includes(name);

function read(path, limit) {
  return readRegularFile(path, limit, admitReadRoot(dirname(path), { allowAncestorEntriesChange: true }));
}

function write(path, data, mode = 0o400) {
  writeFileSync(path, data, { mode, flag: 'wx' });
}

function publicKeyBytes(key) {
  assert.equal(key.asymmetricKeyType, 'ed25519');
  return Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
}

async function readPublicKey(path) {
  const pem = await read(path, 8192);
  assert.ok(pem.toString().startsWith('-----BEGIN PUBLIC KEY-----'), 'installer public key required');
  return createPublicKey(pem);
}

export function buildDarwinInstallerEntry(destination, key) {
  assert.equal(process.platform, 'darwin', 'native macOS builder required');
  const scratch = mkdtempSync(join(destination, '.entry-build-'));
  try {
    const trust = join(scratch, 'Trust.swift');
    write(trust, 'let releaseVerificationKey = "' + publicKeyBytes(key).toString('base64') + '"\n');
    const slices = architectures.map(arch => {
      const slice = join(scratch, arch);
      const cpu = arch === 'arm64' ? arch : 'x86_64';
      execFileSync('/usr/bin/xcrun', ['swiftc', '-O', '-target', cpu + '-apple-macos14.0',
        '-module-cache-path', join(scratch, 'cache'), join(source, 'main.swift'), trust, '-o', slice], commandOptions);
      return slice;
    });
    const entry = join(destination, entryName);
    execFileSync('/usr/bin/lipo', ['-create', ...slices, '-output', entry], commandOptions);
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', '--options', 'runtime',
      '--identifier', 'com.patrick.installer', entry], commandOptions);
    return entry;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function extractArchive(folder, archive, executable) {
  const data = await read(join(folder, archive.name), 64 << 20);
  assert.equal(sha256(data), archive.sha256, 'upstream archive digest ' + executable);
  const extract = (path, limit) => execFileSync('/usr/bin/tar', ['-xOf', '-', path],
    { ...commandOptions, input: data, maxBuffer: limit });
  return { binary: extract(archive.binary, installerFiles[executable]), license: extract(archive.license, 1 << 20) };
}

function measureExecutable(bytes, arch, name) {
  const cpu = arch === 'arm64' ? 0x0100000c : 0x01000007;
  assert.ok(bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf &&
    bytes.readUInt32LE(4) === cpu && bytes.readUInt32LE(12) === 2, 'incorrect Mach-O ' + arch + ' ' + name);
}

export function buildInstallerBootstrap() {
  return buildSync({ entryPoints: [join(source, 'bootstrap.mjs')], bundle: true, platform: 'node', format: 'esm',
    target: 'node26.13', write: false }).outputFiles[0].contents;
}

export async function prepareDarwinInstallerTarget({ input, output, arch, boot, pins, controllerSha256 }) {
  const archive = await read(join(input, runtimeName), installerFiles[runtimeName]);
  const draft = join(output, runtimeName);
  write(draft, archive);
  const staging = { withExclusiveReadRoot: use => use(output) };
  const receipt = await verifyEmittedRuntimeCandidate(draft, { ...pins, staging });
  requireCurrentRuntimeInventory(receipt);
  assert.ok(hasAutoloopHub(receipt.materials.map(file => file.path)), 'signed Autoloop closure required');
  assert.deepEqual({ version: receipt.runtime.node, modules: receipt.runtime.modules }, installerNode);

  const archives = runtimeArchives(arch);
  const node = await extractArchive(input, archives.node, 'node');
  const caddy = await extractArchive(input, archives.caddy, 'caddy');
  const controller = await read(join(input, controllerName), installerFiles[controllerName]);
  assert.equal(sha256(controller), controllerSha256, 'reviewed controller digest ' + arch);
  const binaries = { node: node.binary, caddy: caddy.binary, [controllerName]: controller };
  for (const [name, bytes] of Object.entries(binaries)) measureExecutable(bytes, arch, name);
  const envelope = JSON.parse(archive);
  const toolchain = envelope.files.find(row => row.path === 'provenance/toolchain-observed.json');
  assert.equal(JSON.parse(Buffer.from(toolchain.data, 'base64')).node.sha256, sha256(node.binary), 'executed Node bytes differ');
  const members = { [runtimeName]: member(archive) };
  const bytesByName = {
    ...binaries, 'pins.json': encode(pins), 'bootstrap.mjs': boot,
    'node.LICENSE': node.license, 'caddy.LICENSE': caddy.license,
  };
  for (const [name, data] of Object.entries(bytesByName)) {
    assert.ok(data.length > 0 && data.length <= installerFiles[name], 'installer member size ' + name);
    write(join(output, name), data, isExecutable(name) ? 0o555 : 0o400);
    members[name] = member(data);
  }
  const runtimeSbomSha256 = envelope.manifest.identity.sbomSha256;
  const sqliteSha256 = receipt.nativeSha256;
  const sbom = encode({
    format: 'patrick-darwin-installer-sbom-v1', target: receipt.target, version: receipt.version, source: receipt.source,
    node: { ...installerNode, archive: archives.node, material: members.node, license: members['node.LICENSE'] },
    caddy: { version: installerCaddy, archive: archives.caddy, material: members.caddy, license: members['caddy.LICENSE'] },
    controller: { sourceCommit: receipt.source.commit, material: members[controllerName] },
    runtime: { manifestSha256: receipt.manifestSha256, sbomSha256: runtimeSbomSha256, sqlite: receipt.runtime.native, package: members[runtimeName] },
    bootstrap: members['bootstrap.mjs'],
  });
  write(join(output, 'sbom.json'), sbom);
  members['sbom.json'] = member(sbom);
  return { members, sqliteSha256, runtimeSbomSha256 };
}

export async function prepareDarwinInstaller(inputRoot, reviewPath, output) {
  const review = JSON.parse(await read(reviewPath, 32 << 10));
  const reviewedPath = path => resolve(dirname(reviewPath), path);
  const { pins, version, source: releaseSource } = await readDarwinAcceptancePins(reviewedPath(review.runtimePinsPath));
  const key = await readPublicKey(reviewedPath(review.installerPublicKeyPath));
  const keySha256 = sha256(publicKeyBytes(key));
  assert.ok(architectures.every(arch => hash.test(review.controllerSha256?.[arch] ?? '')), 'both reviewed controller digests required');
  const boot = buildInstallerBootstrap();
  mkdirSync(output, { mode: 0o700 });
  try {
    const targets = {};
    for (const arch of architectures) {
      const destination = join(output, arch);
      mkdirSync(destination, { mode: 0o700 });
      targets[arch] = await prepareDarwinInstallerTarget({ input: join(inputRoot, arch), output: destination, arch,
        boot, pins: pins[arch], controllerSha256: review.controllerSha256[arch] });
    }
    const entry = buildDarwinInstallerEntry(output, key);
    const entrySha256 = sha256(readFileSync(entry));
    const manifest = encode({ format: 'patrick-darwin-installer-v1', sourceCommit: releaseSource.commit,
      version, schema: pins.arm64.expected.schema, keySha256, entrySha256, targets });
    assert.ok(manifest.length <= 32 << 10);
    write(join(output, manifestName), manifest);
    return { status: 'awaiting-signature', manifestSha256: sha256(manifest), entrySha256 };
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

export async function sealDarwinInstaller(draft, approvedHash, publicKeyPath, signaturePath) {
  const manifestBytes = await read(join(draft, manifestName), 32 << 10);
  assert.equal(sha256(manifestBytes), approvedHash, 'reviewed installer manifest digest mismatch');
  const signature = await read(signaturePath, 64);
  const key = await readPublicKey(publicKeyPath);
  assert.ok(signature.length === 64 && verify(null, manifestBytes, key, signature), 'installer signature mismatch');
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.format, 'patrick-darwin-installer-v1');
  assert.equal(manifest.keySha256, sha256(publicKeyBytes(key)));
  assert.equal(sha256(await read(join(draft, entryName), 8 << 20)), manifest.entrySha256, 'reviewed installer executable mismatch');
  assert.deepEqual(Object.keys(manifest.targets).sort(), architectures);
  for (const arch of architectures) {
    const { members } = manifest.targets[arch];
    assert.deepEqual(Object.keys(members).sort(), Object.keys(installerFiles).sort());
    for (const [name, limit] of Object.entries(installerFiles)) {
      const bytes = await read(join(draft, arch, name), limit);
      assert.deepEqual(member(bytes), members[name], arch + ' ' + name);
      if (isExecutable(name)) measureExecutable(bytes, arch, name);
    }
  }
  write(join(draft, signatureName), signature);
  return { status: 'sealed', manifestSha256: approvedHash, entrySha256: manifest.entrySha256 };
}

async function verifyArchives(arch, directory) {
  const archives = Object.values(runtimeArchives(arch));
  assert.deepEqual(readdirSync(directory).sort(), archives.map(archive => archive.name).sort(), 'upstream archive inventory');
  for (const archive of archives) {
    assert.equal(sha256(await read(join(directory, archive.name), 64 << 20)), archive.sha256,
      'upstream archive digest ' + archive.name);
  }
  return { status: 'archives-verified', arch };
}

async function fetchArchives(arch, output) {
  const archives = runtimeArchives(arch);
  mkdirSync(output, { mode: 0o700 });
  try {
    for (const archive of Object.values(archives)) {
      const path = join(output, archive.name);
      execFileSync('/usr/bin/curl', ['-q', '--fail', '--silent', '--show-error', '--location', '--retry', '2',
        '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '15', '--max-time', '120',
        '--retry-max-time', '250', '--max-filesize', String(64 << 20),
        '--output', path, archive.url], { ...commandOptions, timeout: 385_000 });
    }
    return await verifyArchives(arch, output);
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    let result;
    if (command === 'prepare' && args.length === 3) result = await prepareDarwinInstaller(...args.map(path => resolve(path)));
    else if (command === 'seal' && args.length === 4) {
      const [draft, pin, key, signature] = args;
      result = await sealDarwinInstaller(resolve(draft), pin, resolve(key), resolve(signature));
    } else if (command === 'fetch-archives' && args.length === 2) result = await fetchArchives(args[0], resolve(args[1]));
    else if (command === 'verify-archives' && args.length === 2) result = await verifyArchives(args[0], resolve(args[1]));
    else throw new Error('usage: pack-darwin-installer.mjs prepare <inputs> <review.json> <new-draft> | seal <draft> <manifest-sha256> <public-key> <signature> | fetch-archives <arch> <new-output> | verify-archives <arch> <directory>');
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
