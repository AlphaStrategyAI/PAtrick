import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { buildInfoPlist, buildMacosApp, parseBuildMacosAppArgs } from '../../scripts/build-macos-app.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 2 macOS MenuBar app and bundle builder', () => {
  test('parseBuildMacosAppArgs parses output, runtime bundle, node binary, signing, and dmg flags', () => {
    const parsed = parseBuildMacosAppArgs([
      '--out', '/tmp/macos-dist',
      '--version', '2.1.0',
      '--arch', 'arm64',
      '--bundle-runtime',
      '--include-node-modules',
      '--node-bin', '/opt/node/bin/node',
      '--dmg',
      '--no-sign',
      '--skip-compile',
    ]);
    expect(parsed).toEqual({
      outDir: '/tmp/macos-dist',
      version: '2.1.0',
      arch: 'arm64',
      bundleRuntime: true,
      standalone: false,
      includeNodeModules: true,
      nodeBin: '/opt/node/bin/node',
      createDmg: true,
      adHocSign: false,
      skipCompile: true,
      help: false,
    });
  });

  test('--standalone opts into runtime bundling and unsupported target architectures fail', () => {
    expect(parseBuildMacosAppArgs(['--standalone', '--arch=x64']))
      .toMatchObject({ standalone: true, bundleRuntime: true, arch: 'x64' });
    expect(() => parseBuildMacosAppArgs(['--arch=ia32'])).toThrow(/expected arm64 or x64/);
  });

  test('checks thin and universal Mach-O Node architectures before staging', () => {
    const outDir = makeTempDir('patrick-macos-mach-');
    const nodeBin = join(outDir, 'node');
    const thin = Buffer.alloc(32);
    thin.writeUInt32LE(0xfeedfacf, 0);
    thin.writeUInt32LE(0x0100000c, 4);
    writeFileSync(nodeBin, thin);
    expect(() => buildMacosApp({ outDir, nodeBin, arch: 'x64', skipCompile: true }))
      .toThrow(/architecture mismatch: expected x64, found arm64/);
    expect(existsSync(join(outDir, 'PAtrick.app'))).toBe(false);

    const fat = Buffer.alloc(48);
    fat.writeUInt32BE(0xcafebabe, 0);
    fat.writeUInt32BE(2, 4);
    fat.writeUInt32BE(0x0100000c, 8);
    fat.writeUInt32BE(0x01000007, 28);
    writeFileSync(nodeBin, fat);
    for (const arch of ['arm64', 'x64']) {
      const { appPath } = buildMacosApp({ outDir, nodeBin, arch, skipCompile: true });
      expect(readFileSync(join(appPath, 'Contents', 'Resources', 'node', 'bin', 'node'))).toEqual(fat);
    }
  });

  test('accepts a matching ELF Node only for stub staging', () => {
    const outDir = makeTempDir('patrick-macos-elf-');
    const nodeBin = join(outDir, 'node');
    const elf = Buffer.alloc(64);
    elf.writeUInt32BE(0x7f454c46, 0);
    elf[4] = 2;
    elf[5] = 1;
    elf.writeUInt16LE(0x3e, 18);
    writeFileSync(nodeBin, elf);
    expect(() => buildMacosApp({ outDir, nodeBin, arch: 'arm64', skipCompile: true }))
      .toThrow(/architecture mismatch: expected arm64, found x64/);
    expect(() => buildMacosApp({ outDir, nodeBin, arch: 'x64' })).toThrow(/must be Mach-O.*ELF/);
    expect(buildMacosApp({ outDir, nodeBin, arch: 'x64', skipCompile: true }).compiled).toBe(false);
  });

  test('buildInfoPlist emits valid LSUIElement AppKit Info.plist', () => {
    const plist = buildInfoPlist({ version: '1.2.3' });
    expect(plist).toContain('<key>CFBundleIdentifier</key>');
    expect(plist).toContain('<string>ai.alphastrategy.patrick.menubar</string>');
    expect(plist).toContain('<key>CFBundleExecutable</key>');
    expect(plist).toContain('<string>PAtrickMenuBar</string>');
    expect(plist).toContain('<key>LSUIElement</key>');
    expect(plist).toContain('<true/>');
    expect(plist).toContain('<string>1.2.3</string>');
  });

  test('LaunchAgent prints the correct arguments and restart policy in each mode', () => {
    const home = makeTempDir('patrick-launchagent-');
    const script = join(REPO_ROOT, 'scripts/install-launchagent.mjs');
    const printPlist = (...args: string[]) => execFileSync(process.execPath, [
      script, '--print', '--node', '/opt/patrick/node', ...args,
    ], { env: { HOME: home }, encoding: 'utf8', timeout: 10_000 });
    const programArguments = (plist: string) => {
      expect(plist).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
      expect(plist).toMatch(/<\/plist>\s*$/);
      const array = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1];
      expect(array).toBeDefined();
      return [...array!.matchAll(/<string>(.*?)<\/string>/g)].map((match) => match[1]);
    };
    const source = printPlist();
    expect(programArguments(source)).toEqual([
      '/opt/patrick/node', `--env-file-if-exists=${join(REPO_ROOT, '.env')}`, '--import',
      join(REPO_ROOT, 'scripts/ts-loader.mjs'), join(REPO_ROOT, 'apps/service/src/server.ts'),
    ]);
    expect(source).toContain('<key>KeepAlive</key>');
    const standalone = printPlist('--standalone');
    expect(programArguments(standalone)).toEqual(['/opt/patrick/node', join(REPO_ROOT, 'server.mjs')]);
    expect(standalone).toContain('<key>KeepAlive</key>');

    const appPath = join(home, 'PAtrick & Workbench.app');
    mkdirSync(join(appPath, 'Contents/MacOS'), { recursive: true });
    writeFileSync(join(appPath, 'Contents/MacOS/PAtrickMenuBar'), '#!/bin/sh\n', { mode: 0o755 });
    const appBundle = printPlist('--app-bundle', appPath);
    expect(programArguments(appBundle)).toEqual(['/usr/bin/open', '-a', appPath.replace('&', '&amp;')]);
    expect(appBundle).not.toContain('<key>KeepAlive</key>');
    expect(appBundle).not.toContain('<string>-W</string>');
    expect(appBundle).toContain('<key>RunAtLoad</key><true/>');
  });

  test('PAtrickMenuBar.swift includes accessory lifecycle, setup redirect, launchagent toggle, and shutdown hooks', () => {
    const swiftPath = join(REPO_ROOT, 'desktop', 'macos', 'PAtrickMenuBar.swift');
    expect(existsSync(swiftPath)).toBe(true);
    const swift = readFileSync(swiftPath, 'utf8');
    expect(swift).toContain('NSStatusBar');
    expect(swift).toContain('setActivationPolicy(.accessory)');
    expect(swift).toContain('/api/v1/setup/status');
    expect(swift).toContain('/setup');
    expect(swift).toContain('install-launchagent.mjs');
    expect(swift).toContain('runtime.json');
    expect(swift).toContain('PATRICK_AUTO_PORT');
    expect(swift).toContain('terminate()');
  });

  test('buildMacosApp --skip-compile stages PAtrick.app skeleton and bundled runtime across platforms', () => {
    const outDir = makeTempDir('patrick-macos-stub-');
    const result = buildMacosApp({
      outDir,
      version: '0.0.0-stub',
      skipCompile: true,
      bundleRuntime: true,
      includeNodeModules: false,
      nodeBin: process.execPath,
      adHocSign: false,
      createDmg: false,
    });

    expect(result.compiled).toBe(false);
    expect(result.runtimeBundled).toBe(true);
    expect(existsSync(result.infoPlistPath)).toBe(true);
    expect(existsSync(result.executablePath)).toBe(true);
    expect((statSync(result.executablePath).mode & 0o111) !== 0).toBe(true);
    expect(existsSync(join(result.appPath, 'Contents', 'Resources', 'app', 'apps', 'service', 'src', 'server.ts'))).toBe(true);
    expect(existsSync(join(result.appPath, 'Contents', 'Resources', 'node', 'bin', 'node'))).toBe(true);
  });

  test.skipIf(process.platform !== 'darwin')(
    'compiles PAtrickMenuBar.swift with native swiftc into a valid Mach-O executable on macOS',
    () => {
      const outDir = makeTempDir('patrick-macos-real-');
      const result = buildMacosApp({
        outDir,
        version: '0.0.0-ci',
        skipCompile: false,
        bundleRuntime: false,
        adHocSign: false,
        createDmg: false,
      });

      expect(result.compiled).toBe(true);
      expect(existsSync(result.executablePath)).toBe(true);
      expect((statSync(result.executablePath).mode & 0o111) !== 0).toBe(true);
      const bin = readFileSync(result.executablePath);
      expect(bin.length).toBeGreaterThan(1024);
      const magicLE = bin.readUInt32LE(0);
      expect([0xfeedfacf, 0xcffaedfe, 0xbebafeca, 0xcafebabe]).toContain(magicLE);
    },
    120_000,
  );
});
