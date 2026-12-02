import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { verifyEmittedRuntimeCandidate } from '../deploy/lib/emitted-release.mjs';
import { admitReadRoot, canonicalize, readRegularFile, RELEASE_LIMITS, sha256 } from '../deploy/lib/release.mjs';

const architectures = ['arm64', 'x64'];
const digest = /^[a-f0-9]{64}$/;
const usage = 'usage: node scripts/verify-signed-darwin-assets.mjs <trusted-pins.json> <arm64-envelope> <x64-envelope> [universal-installer.tar.gz]';

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function readInput(input, limit) {
  const path = resolve(input);
  // The envelope directory is the trusted unit. Its ancestors are shared system
  // directories, so only a substituted ancestor refuses the read.
  return readRegularFile(path, limit, admitReadRoot(dirname(path), { allowAncestorEntriesChange: true }));
}

function readInstallerMember(archive, name, maxBuffer) {
  const result = spawnSync('/usr/bin/tar', ['-xOzf', '-', '--', 'bundle/' + name], {
    input: archive, maxBuffer, timeout: 60_000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
  });
  requireCondition(result.status === 0 && !result.error && result.stdout.length > 0, `cannot read installer member ${name}`);
  return result.stdout;
}

async function verifyInstallerArchive(path, approval, release) {
  const { archiveSha256, manifestSha256, entrySha256, publicKey } = approval;
  const archive = await readInput(path, 768 << 20);
  requireCondition(sha256(archive) === archiveSha256, 'installer archive digest mismatch');
  const manifestBytes = readInstallerMember(archive, 'install-manifest.json', 32 << 10);
  requireCondition(sha256(manifestBytes) === manifestSha256, 'installer manifest digest mismatch');
  const signature = readInstallerMember(archive, 'install-manifest.ed25519', 64);
  const key = createPublicKey(publicKey);
  requireCondition(key.asymmetricKeyType === 'ed25519' && signature.length === 64 &&
    verify(null, manifestBytes, key, signature), 'installer signature verification failed');
  const manifest = JSON.parse(manifestBytes);
  const keySha256 = sha256(Buffer.from(key.export({ format: 'jwk' }).x, 'base64url'));
  requireCondition(manifest.format === 'patrick-darwin-installer-v1' && manifest.sourceCommit === release.commit &&
    manifest.version === release.version && canonicalize(manifest.schema ?? null) === canonicalize(release.schema) &&
    manifest.keySha256 === keySha256 && manifest.entrySha256 === entrySha256 &&
    Object.keys(manifest.targets ?? {}).sort().join(',') === architectures.join(','), 'installer manifest differs from the accepted release');
  const entry = readInstallerMember(archive, 'patrick-install', 8 << 20);
  requireCondition(sha256(entry) === entrySha256, 'installer entry digest mismatch');
  for (const arch of architectures) {
    const runtime = readInstallerMember(archive, `${arch}/runtime.signed.json`, RELEASE_LIMITS.packageBytes);
    const member = manifest.targets[arch]?.members?.['runtime.signed.json'];
    requireCondition(member?.sha256 === release.assets[arch].packageSha256 && member.bytes === runtime.length &&
      sha256(runtime) === member.sha256, `installer ${arch} runtime differs from the accepted envelope`);
  }
  return { archiveSha256, manifestSha256, entrySha256 };
}

export async function readDarwinAcceptancePins(pinsPath) {
  const pins = JSON.parse(await readInput(pinsPath, RELEASE_LIMITS.artifactBytes));
  const hasHostPin = !!pins && Object.hasOwn(pins, 'installedHostAcceptanceSha256');
  const hasPilotPin = !!pins && Object.hasOwn(pins, 'providerPilotAcceptanceSha256');
  const hasExecutorPin = !!pins && Object.hasOwn(pins, 'nativeExecutorAcceptanceSha256');
  const hasInstallerPin = !!pins && Object.hasOwn(pins, 'installer');
  requireCondition(pins && Object.keys(pins).length === architectures.length + Number(hasHostPin) + Number(hasPilotPin) +
    Number(hasExecutorPin) + Number(hasInstallerPin) &&
    architectures.every(arch => Object.hasOwn(pins, arch)), 'expected deployment pins for exactly arm64 and x64');
  for (const arch of architectures) {
    const { expected, policy } = pins[arch] ?? {};
    requireCondition(expected?.profile === 'deployment-complete' && expected.target?.os === 'darwin' &&
      expected.target.arch === arch && expected.source?.kind === 'commit' && policy, `invalid ${arch} deployment pins`);
  }
  const { source, version, schema } = pins.arm64.expected;
  requireCondition(version === pins.x64.expected.version &&
    canonicalize(source) === canonicalize(pins.x64.expected.source) &&
    canonicalize(schema) === canonicalize(pins.x64.expected.schema), 'both deployment pins must describe one release');
  const installer = pins.installer;
  if (hasInstallerPin) {
    requireCondition(installer && Object.keys(installer).length === 4 &&
      [installer.archiveSha256, installer.manifestSha256, installer.entrySha256].every(value =>
        typeof value === 'string' && digest.test(value)) &&
      typeof installer.publicKey === 'string' && installer.publicKey.length <= 8192 &&
      installer.publicKey.startsWith('-----BEGIN PUBLIC KEY-----'), 'invalid universal installer pin');
  }
  let hostAcceptance;
  let providerPilotAcceptance;
  let nativeExecutorAcceptance;
  if (hasHostPin || hasPilotPin || hasExecutorPin) {
    const assets = {};
    for (const arch of architectures) {
      const { packageSha256 } = pins[arch].expected;
      const { manifestSha256 } = pins[arch];
      requireCondition(typeof packageSha256 === 'string' && /^[0-9a-f]{64}$/.test(packageSha256),
        `reviewed acceptance requires the exact ${arch} package digest`);
      if (hasExecutorPin || manifestSha256 !== undefined) {
        requireCondition(typeof manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(manifestSha256),
          `reviewed acceptance requires the exact ${arch} manifest digest`);
      }
      assets[arch] = { packageSha256, manifestSha256 };
    }
    if (hasHostPin) {
      const receiptSha256 = pins.installedHostAcceptanceSha256;
      requireCondition(typeof receiptSha256 === 'string' && /^[0-9a-f]{64}$/.test(receiptSha256),
        'invalid installed-host receipt pin');
      hostAcceptance = { receiptSha256, assets };
    }
    if (hasPilotPin) {
      const receiptSha256 = pins.providerPilotAcceptanceSha256;
      requireCondition(typeof receiptSha256 === 'string' && /^[0-9a-f]{64}$/.test(receiptSha256),
        'invalid provider-pilot receipt pin');
      providerPilotAcceptance = { receiptSha256, assets };
    }
    if (hasExecutorPin) {
      const receiptSha256 = pins.nativeExecutorAcceptanceSha256;
      requireCondition(typeof receiptSha256 === 'string' && /^[0-9a-f]{64}$/.test(receiptSha256),
        'invalid native executor receipt pin');
      nativeExecutorAcceptance = { receiptSha256, assets };
    }
  }
  return { pins, source, version, hostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance, installer };
}

export async function verifySignedDarwinAssets(pinsPath, arm64Path, x64Path, installerPath) {
  const assets = [arm64Path, x64Path];
  const { pins, source, version, hostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance, installer } =
    await readDarwinAcceptancePins(pinsPath);
  requireCondition(installerPath === undefined || installer, 'reviewed universal installer pin is required');
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'patrick-signed-assets-'));
  const staging = { withExclusiveReadRoot: read => read(directory) };
  const receipts = {};
  try {
    for (const [index, arch] of architectures.entries()) {
      try {
        const data = await readInput(assets[index], RELEASE_LIMITS.packageBytes);
        const staged = join(directory, arch + '.json');
        await writeFile(staged, data, { flag: 'wx', mode: 0o400 });
        const { expected, policy } = pins[arch];
        const checked = await verifyEmittedRuntimeCandidate(staged, { staging, expected, policy });
        const { packageSha256, manifestSha256, materialSha256, inventorySha256, nativeSha256 } = checked;
        requireCondition(pins[arch].manifestSha256 === undefined || pins[arch].manifestSha256 === manifestSha256,
          'signed manifest differs from reviewed digest');
        receipts[arch] = { packageSha256, manifestSha256, materialSha256, inventorySha256, nativeSha256 };
      } catch (error) {
        throw new Error(`${arch}: ${error.message}`, { cause: error });
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const installerReceipt = installerPath === undefined ? undefined : await verifyInstallerArchive(installerPath, installer, {
    commit: source.commit, version, schema: pins.arm64.expected.schema, assets: receipts,
  });
  return { status: 'verified-signed-darwin-assets', commit: source.commit, version, assets: receipts,
    ...(hostAcceptance && { installedHostAcceptanceSha256: hostAcceptance.receiptSha256 }),
    ...(providerPilotAcceptance && { providerPilotAcceptanceSha256: providerPilotAcceptance.receiptSha256 }),
    ...(nativeExecutorAcceptance && { nativeExecutorAcceptanceSha256: nativeExecutorAcceptance.receiptSha256 }),
    ...(installerReceipt && { installer: installerReceipt }) };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    requireCondition((args.length === 3 || args.length === 4) && args.every(arg => arg && !arg.startsWith('-')), usage);
    console.log(JSON.stringify(await verifySignedDarwinAssets(...args), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
