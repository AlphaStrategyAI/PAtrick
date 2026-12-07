import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
      includeNodeModules: true,
      nodeBin: '/opt/node/bin/node',
      createDmg: true,
      adHocSign: false,
      skipCompile: true,
      help: false,
    });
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
