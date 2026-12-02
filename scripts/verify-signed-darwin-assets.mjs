import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { verifyEmittedRuntimeCandidate } from '../deploy/lib/emitted-release.mjs';
import { admitReadRoot, canonicalize, readRegularFile, RELEASE_LIMITS } from '../deploy/lib/release.mjs';

const architectures = ['arm64', 'x64'];
const usage = 'usage: node scripts/verify-signed-darwin-assets.mjs <trusted-pins.json> <arm64-envelope> <x64-envelope>';

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function readInput(input, limit) {
  const path = resolve(input);
  // The envelope directory is the trusted unit. Its ancestors are shared system
  // directories, so only a substituted ancestor refuses the read.
  return readRegularFile(path, limit, admitReadRoot(dirname(path), { allowAncestorEntriesChange: true }));
}

export async function readDarwinAcceptancePins(pinsPath) {
  const pins = JSON.parse(await readInput(pinsPath, RELEASE_LIMITS.artifactBytes));
  const hasHostPin = !!pins && Object.hasOwn(pins, 'installedHostAcceptanceSha256');
  const hasPilotPin = !!pins && Object.hasOwn(pins, 'providerPilotAcceptanceSha256');
  const hasExecutorPin = !!pins && Object.hasOwn(pins, 'nativeExecutorAcceptanceSha256');
  requireCondition(pins && Object.keys(pins).length === architectures.length + Number(hasHostPin) + Number(hasPilotPin) + Number(hasExecutorPin) &&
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
  return { pins, source, version, hostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance };
}

export async function verifySignedDarwinAssets(pinsPath, arm64Path, x64Path) {
  const assets = [arm64Path, x64Path];
  const { pins, source, version, hostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance } =
    await readDarwinAcceptancePins(pinsPath);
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
  return { status: 'verified-signed-darwin-assets', commit: source.commit, version, assets: receipts,
    ...(hostAcceptance && { installedHostAcceptanceSha256: hostAcceptance.receiptSha256 }),
    ...(providerPilotAcceptance && { providerPilotAcceptanceSha256: providerPilotAcceptance.receiptSha256 }),
    ...(nativeExecutorAcceptance && { nativeExecutorAcceptanceSha256: nativeExecutorAcceptance.receiptSha256 }) };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    requireCondition(args.length === 3 && args.every(arg => arg && !arg.startsWith('-')), usage);
    console.log(JSON.stringify(await verifySignedDarwinAssets(...args), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
