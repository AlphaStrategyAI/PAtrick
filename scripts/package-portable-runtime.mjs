#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const PORTABLE_INCLUDE_PATHS = [
  'package.json',
  'package-lock.json',
  'upstream.lock.json',
  'apps/service',
  'apps/web/package.json',
  'apps/web/dist',
  'packages',
  'scripts',
  'deploy',
  'desktop/macos',
];

export function parsePackPortableArgs(argv = process.argv.slice(2)) {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const out = {
    outDir: join(REPO_ROOT, 'dist', 'portable'),
    version: process.env.PATRICK_VERSION?.trim() || pkg.version || '0.0.0',
    platformTag: `${process.platform}-${process.arch}`,
    includeNodeModules: false,
    skipWebBuild: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--include-node-modules') out.includeNodeModules = true;
    else if (arg === '--skip-web-build') out.skipWebBuild = true;
    else if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--out requires a directory path');
      out.outDir = resolve(value);
    } else if (arg === '--version' || arg.startsWith('--version=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--version requires a value');
      out.version = value.trim();
    } else if (arg === '--platform' || arg.startsWith('--platform=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--platform requires a value');
      out.platformTag = value.trim();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return out;
}

export function stagePortableRuntimeTree(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const stageDir = resolve(options.stageDir);
  const includeNodeModules = Boolean(options.includeNodeModules);

  mkdirSync(stageDir, { recursive: true });
  for (const rel of PORTABLE_INCLUDE_PATHS) {
    const src = join(repoRoot, rel);
    if (!existsSync(src)) continue;
    const dst = join(stageDir, rel);
    mkdirSync(join(dst, '..'), { recursive: true });
    cpSync(src, dst, {
      recursive: true,
      filter: (entryPath) => {
        const name = basename(entryPath);
        if (name === '.DS_Store' || name === '.git') return false;
        if (entryPath.includes('/node_modules') && !includeNodeModules) return false;
        return true;
      },
    });
  }
  if (includeNodeModules && existsSync(join(repoRoot, 'node_modules'))) {
    cpSync(join(repoRoot, 'node_modules'), join(stageDir, 'node_modules'), {
      recursive: true,
      dereference: false,
      filter: (entryPath) => basename(entryPath) !== '.cache',
    });
  }
  if (existsSync(join(stageDir, 'scripts/install.sh'))) {
    chmodSync(join(stageDir, 'scripts/install.sh'), 0o755);
  }
  if (existsSync(join(stageDir, 'scripts/patrick-cli.mjs'))) {
    chmodSync(join(stageDir, 'scripts/patrick-cli.mjs'), 0o755);
  }
}

export function packagePortableRuntime(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const outDir = resolve(options.outDir ?? join(repoRoot, 'dist', 'portable'));
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const version = options.version ?? pkg.version ?? '0.0.0';
  const platformTag = options.platformTag ?? `${process.platform}-${process.arch}`;

  const webIndex = join(repoRoot, 'apps/web/dist/index.html');
  if (!existsSync(webIndex) && !options.skipWebBuild) {
    execFileSync('npm', ['run', 'build', '-w', '@patrick/web'], { cwd: repoRoot, stdio: 'inherit' });
  }
  if (!existsSync(webIndex) && !options.allowMissingWebDist) {
    throw new Error(`Web workbench build missing at ${webIndex}; run npm run build -w @patrick/web first`);
  }

  mkdirSync(outDir, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), 'patrick-portable-pack-'));
  try {
    const bundleRoot = join(scratch, 'patrick');
    stagePortableRuntimeTree({
      repoRoot,
      stageDir: bundleRoot,
      includeNodeModules: Boolean(options.includeNodeModules),
    });
    const archiveName = `patrick-portable-${version}-${platformTag}.tar.gz`;
    const archivePath = join(outDir, archiveName);
    execFileSync('tar', ['-czf', archivePath, '-C', bundleRoot, '.'], { stdio: 'inherit' });
    const bytes = readFileSync(archivePath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const shaPath = `${archivePath}.sha256`;
    writeFileSync(shaPath, `${sha256}  ${archiveName}\n`);
    const stat = statSync(archivePath);
    if (!lstatSync(archivePath).isFile()) {
      throw new Error('ARCHIVE_WRITE_FAILED');
    }
    return {
      ok: true,
      archiveName,
      archivePath,
      shaPath,
      sha256,
      sizeBytes: stat.size,
      includeNodeModules: Boolean(options.includeNodeModules),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  try {
    const parsed = parsePackPortableArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(
        'Usage: node scripts/package-portable-runtime.mjs [options]\n'
        + '  --out <dir>              Output directory (default: dist/portable)\n'
        + '  --version <ver>          Version label in archive filename\n'
        + '  --platform <tag>         Platform tag (default: <os>-<arch>)\n'
        + '  --include-node-modules   Bundle pre-installed node_modules\n'
        + '  --skip-web-build         Do not run npm run build -w @patrick/web automatically\n',
      );
    } else {
      const result = packagePortableRuntime(parsed);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (err) {
    process.stderr.write(`pack:portable error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
