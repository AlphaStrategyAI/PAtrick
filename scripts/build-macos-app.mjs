#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stagePortableRuntimeTree } from './package-portable-runtime.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function parseBuildMacosAppArgs(argv = process.argv.slice(2)) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const out = {
    outDir: join(REPO_ROOT, 'dist', 'macos'),
    version: process.env.PATRICK_VERSION?.trim() || pkg.version || '0.0.0',
    arch: process.arch,
    bundleRuntime: false,
    standalone: false,
    includeNodeModules: false,
    nodeBin: '',
    createDmg: false,
    adHocSign: true,
    skipCompile: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--bundle-runtime') out.bundleRuntime = true;
    else if (arg === '--standalone') {
      out.standalone = true;
      out.bundleRuntime = true;
    }
    else if (arg === '--include-node-modules') out.includeNodeModules = true;
    else if (arg === '--dmg') out.createDmg = true;
    else if (arg === '--ad-hoc-sign') out.adHocSign = true;
    else if (arg === '--no-sign') out.adHocSign = false;
    else if (arg === '--skip-compile') out.skipCompile = true;
    else if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--out requires a directory path');
      out.outDir = resolve(value);
    } else if (arg === '--version' || arg.startsWith('--version=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--version requires a value');
      out.version = value.trim();
    } else if (arg === '--arch' || arg.startsWith('--arch=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--arch requires a value');
      out.arch = value.trim();
    } else if (arg === '--node-bin' || arg.startsWith('--node-bin=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--node-bin requires a file or runtime directory');
      out.nodeBin = resolve(value);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  assertTargetArchitecture(out.arch);
  return out;
}

export function buildInfoPlist({
  version = '0.0.0',
  bundleId = 'ai.alphastrategy.patrick.menubar',
  executableName = 'PAtrickMenuBar',
  displayName = 'PAtrick',
  minimumSystemVersion = '13.0',
} = {}) {
  const shortVersion = xmlEscape(version.replace(/[^0-9A-Za-z._-]/g, '-'));
  const bundleVer = xmlEscape(version.split('+')[0] || '0.0.0');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${xmlEscape(displayName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${xmlEscape(executableName)}</string>`,
    '  <key>CFBundleIdentifier</key>',
    `  <string>${xmlEscape(bundleId)}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${xmlEscape(displayName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${shortVersion}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${bundleVer}</string>`,
    '  <key>LSMinimumSystemVersion</key>',
    `  <string>${xmlEscape(minimumSystemVersion)}</string>`,
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '  <key>NSAppTransportSecurity</key>',
    '  <dict>',
    '    <key>NSAllowsLocalNetworking</key>',
    '    <true/>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function resolveNodeSourceFile(nodeBinInput) {
  if (!nodeBinInput) return null;
  const candidate = resolve(nodeBinInput);
  if (!existsSync(candidate)) {
    throw new Error(`NODE_BIN_NOT_FOUND:${candidate}`);
  }
  const st = statSync(candidate);
  if (st.isDirectory()) {
    const inside = join(candidate, 'bin', 'node');
    if (!existsSync(inside)) {
      throw new Error(`NODE_BIN_NOT_FOUND:${inside}`);
    }
    return inside;
  }
  return candidate;
}

function assertTargetArchitecture(arch) {
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS architecture: ${arch} (expected arm64 or x64)`);
  }
}

function machArchitecture(cpu) {
  if (cpu === 0x0100000c) return 'arm64';
  if (cpu === 0x01000007) return 'x64';
  return `Mach-O CPU 0x${cpu.toString(16)}`;
}

function inspectNodeHeader(header) {
  if (header.length < 4) return null;
  const magic = header.readUInt32BE(0);
  if (magic === 0xfeedfacf || magic === 0xcffaedfe) {
    if (header.length < 32) throw new Error('truncated Mach-O 64-bit header');
    const cpu = magic === 0xfeedfacf ? header.readUInt32BE(4) : header.readUInt32LE(4);
    return { format: 'Mach-O', architectures: [machArchitecture(cpu)] };
  }
  if ([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic)) {
    const littleEndian = magic === 0xbebafeca || magic === 0xbfbafeca;
    const stride = magic === 0xcafebabf || magic === 0xbfbafeca ? 32 : 20;
    const read = (at) => littleEndian ? header.readUInt32LE(at) : header.readUInt32BE(at);
    const count = header.length >= 8 ? read(4) : 0;
    if (count === 0 || 8 + stride * count > header.length) {
      throw new Error('invalid Mach-O universal slice table');
    }
    const architectures = Array.from({ length: count }, (_, i) => machArchitecture(read(8 + stride * i)));
    return { format: 'Mach-O', architectures };
  }
  if (magic === 0x7f454c46) {
    if (header.length < 20 || ![1, 2].includes(header[5])) throw new Error('invalid ELF header');
    const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
    const arch = machine === 0xb7 ? 'arm64' : machine === 0x3e ? 'x64' : `ELF machine 0x${machine.toString(16)}`;
    return { format: 'ELF', architectures: [arch] };
  }
  return null;
}

function assertNodeBinaryArchitecture(file, arch, skipCompile) {
  if (!statSync(file).isFile()) throw new Error(`Node binary is not a regular file: ${file}`);
  const header = Buffer.alloc(4096);
  const fd = openSync(file, 'r');
  let size;
  try {
    size = readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  let detected;
  try {
    detected = inspectNodeHeader(header.subarray(0, size));
  } catch (error) {
    throw new Error(`Invalid Node binary ${file}: ${error.message}`, { cause: error });
  }
  if (detected && !detected.architectures.includes(arch)) {
    throw new Error(`Node binary architecture mismatch: expected ${arch}, found ${detected.architectures.join(', ')} (${detected.format}) in ${file}`);
  }
  if (!skipCompile && detected?.format !== 'Mach-O') {
    throw new Error(`Node binary must be Mach-O for a macOS build; found ${detected?.format ?? 'an unknown format'} in ${file}`);
  }
  if (!detected) accessSync(file, constants.R_OK | constants.X_OK);
}

export function buildMacosApp(options = {}) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const outDir = resolve(options.outDir ?? join(REPO_ROOT, 'dist', 'macos'));
  const version = options.version ?? pkg.version ?? '0.0.0';
  const arch = options.arch ?? process.arch;
  assertTargetArchitecture(arch);
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const standalone = Boolean(options.standalone);
  const bundleRuntime = options.bundleRuntime ?? standalone;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const skipCompile = Boolean(options.skipCompile);
  const adHocSign = options.adHocSign !== false;
  const createDmg = Boolean(options.createDmg);
  const nodeSource = resolveNodeSourceFile(options.nodeBin);
  if (nodeSource) assertNodeBinaryArchitecture(nodeSource, arch, skipCompile);

  const swiftSource = join(repoRoot, 'desktop', 'macos', 'PAtrickMenuBar.swift');
  if (!existsSync(swiftSource)) {
    throw new Error(`SWIFT_SOURCE_NOT_FOUND:${swiftSource}`);
  }

  mkdirSync(outDir, { recursive: true });
  const appPath = join(outDir, 'PAtrick.app');
  const contentsDir = join(appPath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  const executablePath = join(macosDir, 'PAtrickMenuBar');
  const infoPlistPath = join(contentsDir, 'Info.plist');

  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });

  writeFileSync(infoPlistPath, buildInfoPlist({ version }), 'utf8');

  let compiled = false;
  if (skipCompile) {
    writeFileSync(executablePath, '#!/bin/sh\necho "PAtrickMenuBar stub (--skip-compile)"\n', { mode: 0o755 });
  } else {
    if (process.platform !== 'darwin') {
      throw new Error('MACOS_BUILD_REQUIRES_DARWIN: real swiftc compilation requires macOS (pass --skip-compile for skeleton staging)');
    }
    execFileSync('/usr/bin/swiftc', [
      '-swift-version',
      '5',
      '-target', `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos13.0`,
      '-O',
      '-warnings-as-errors',
      '-framework',
      'Cocoa',
      swiftSource,
      '-o',
      executablePath,
    ], { stdio: 'inherit', timeout: 120_000 });
    chmodSync(executablePath, 0o755);
    compiled = true;
  }

  let runtimeBundled = false;
  if (bundleRuntime) {
    const appResourcesDir = join(resourcesDir, 'app');
    if (standalone) {
      execFileSync(process.execPath, [
        join(repoRoot, 'scripts', 'build-standalone.mjs'),
        '--stage-dir', appResourcesDir,
        ...(existsSync(join(repoRoot, 'apps', 'web', 'dist', 'index.html')) ? ['--skip-web-build'] : []),
      ], { cwd: repoRoot, stdio: 'inherit' });
    } else {
      stagePortableRuntimeTree({ repoRoot, stageDir: appResourcesDir, includeNodeModules });
    }
    runtimeBundled = true;
  }

  if (nodeSource) {
    const destNodeDir = join(resourcesDir, 'node', 'bin');
    mkdirSync(destNodeDir, { recursive: true });
    const destNodeBin = join(destNodeDir, 'node');
    copyFileSync(nodeSource, destNodeBin);
    chmodSync(destNodeBin, 0o755);
  }

  if (compiled && adHocSign && process.platform === 'darwin') {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath], {
      stdio: 'inherit',
      timeout: 60_000,
    });
  }

  let dmgPath = null;
  let dmgSha256 = null;
  if (createDmg) {
    if (process.platform !== 'darwin') {
      throw new Error('MACOS_DMG_REQUIRES_DARWIN: hdiutil requires macOS');
    }
    const safeVer = version.replace(/[^0-9A-Za-z._-]/g, '-');
    dmgPath = join(outDir, `PAtrick-${safeVer}-macos-${arch}.dmg`);
    rmSync(dmgPath, { force: true });
    const dmgStage = mkdtempSync(join(tmpdir(), 'patrick-dmg-stage-'));
    try {
      cpSync(appPath, join(dmgStage, 'PAtrick.app'), { recursive: true, dereference: false });
      symlinkSync('/Applications', join(dmgStage, 'Applications'));
      execFileSync('/usr/bin/hdiutil', [
        'create',
        '-volname',
        'PAtrick',
        '-srcfolder',
        dmgStage,
        '-ov',
        '-format',
        'UDZO',
        dmgPath,
      ], { stdio: 'inherit', timeout: 120_000 });
    } finally {
      rmSync(dmgStage, { recursive: true, force: true });
    }
    dmgSha256 = createHash('sha256').update(readFileSync(dmgPath)).digest('hex');
    writeFileSync(`${dmgPath}.sha256`, `${dmgSha256}  ${basename(dmgPath)}\n`, 'utf8');
  }

  return {
    appPath,
    executablePath,
    infoPlistPath,
    compiled,
    runtimeBundled,
    dmgPath,
    dmgSha256,
  };
}

function printHelp() {
  process.stdout.write([
    'Usage: node scripts/build-macos-app.mjs [options]',
    '',
    'Options:',
    '  --out <dir>               Output directory (default: dist/macos)',
    '  --version <ver>           Bundle version (default: package.json version)',
    '  --arch <arch>             Target architecture: arm64 or x64 (default: host arch)',
    '  --bundle-runtime          Embed portable PAtrick runtime into Contents/Resources/app',
    '  --standalone              Embed the closed standalone runtime (no node_modules)',
    '  --include-node-modules    Include node_modules inside Contents/Resources/app',
    '  --node-bin <path>         Embed Node binary into Contents/Resources/node/bin/node',
    '  --dmg                     Create draggable .dmg + .sha256 (macOS only)',
    '  --ad-hoc-sign / --no-sign Ad-hoc codesign PAtrick.app (default: on when compiling)',
    '  --skip-compile            Write bundle skeleton without invoking swiftc',
    '',
  ].join('\n'));
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
      || dirname(process.argv[1]).endsWith('.bin');
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const opts = parseBuildMacosAppArgs();
  if (opts.help) {
    printHelp();
  } else {
    const res = buildMacosApp(opts);
    process.stdout.write(`Built ${res.appPath} (compiled=${res.compiled}, runtimeBundled=${res.runtimeBundled})\n`);
    if (res.dmgPath) {
      process.stdout.write(`Created ${res.dmgPath}\nsha256: ${res.dmgSha256}\n`);
    }
  }
}
