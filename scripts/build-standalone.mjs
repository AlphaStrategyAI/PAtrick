#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB_INDEX = 'apps/web/dist/index.html';
const FEISHU_SDK = '@larksuiteoapi/node-sdk';
const FORMAT = 'patrick-standalone';
const LEGACY_SQLITE = 'LEGACY_SQLITE_UNAVAILABLE';
const LEGACY_SQLITE_MESSAGE = `${LEGACY_SQLITE}: better-sqlite3 not available; built-in node:sqlite is supported`;

const SIDECARS = [
  ['packages/storage/migrations', 'migrations'],
  ['apps/web/dist', 'web/dist'],
  ['packages/executor/harness', 'harness'],
  ['assets/vault-kit', 'assets/vault-kit'],
  ['fixtures/evaluation/product/manifest.json', 'fixtures/evaluation/product/manifest.json'],
  ['deploy/lib/deployment-templates.mjs', 'deploy/lib/deployment-templates.mjs'],
  ['upstream.lock.json', 'upstream.lock.json'],
  ...[
    'patrick-cli.mjs', 'patrick-cli.d.mts', 'install-deps.mjs', 'install-deps.d.mts',
    'doctor.mjs', 'local-backup.mjs', 'install-launchagent.mjs',
  ].map((file) => [`scripts/${file}`, `scripts/${file}`]),
];

function resolveVersion(repoRoot, requested) {
  const version = requested ?? JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version ?? '0.0.0';
  if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) {
    throw new Error(`Invalid standalone version: ${version}`);
  }
  return version;
}

export function parseBuildStandaloneArgs(argv = process.argv.slice(2), env = process.env, repoRoot = REPO_ROOT) {
  const root = resolve(repoRoot);
  const out = {
    repoRoot: root,
    version: resolveVersion(root, env.PATRICK_VERSION?.trim() || undefined),
    outputDir: join(root, 'dist', 'standalone'),
    stageDir: undefined,
    skipWebBuild: false,
    stageOnly: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--skip-web-build') out.skipWebBuild = true;
    else if (arg === '--stage-only') out.stageOnly = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else {
      const equals = arg.indexOf('=');
      const flag = equals < 0 ? arg : arg.slice(0, equals);
      if (flag !== '--output-dir' && flag !== '--stage-dir') throw new Error(`Unknown option: ${arg}`);
      const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
      if (!value?.trim() || (equals < 0 && value.startsWith('--'))) {
        throw new Error(`${flag} requires a directory path`);
      }
      if (flag === '--stage-dir') out.stageDir = resolve(value);
      else out.outputDir = resolve(value);
    }
  }
  if (out.stageDir) out.stageOnly = true;
  return out;
}

function ensureWebBuild(repoRoot, skipWebBuild) {
  const index = join(repoRoot, WEB_INDEX);
  if (!existsSync(index) && !skipWebBuild) {
    const webRoot = join(repoRoot, 'apps/web');
    const viteBin = [webRoot, repoRoot]
      .map((root) => join(root, 'node_modules/vite/bin/vite.js'))
      .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
    if (!viteBin) throw new Error(`Vite CLI (vite/bin/vite.js) missing for ${webRoot}; install workspace dependencies first`);
    execFileSync(process.execPath, [viteBin, 'build'], { cwd: webRoot, stdio: 'inherit' });
  }
  if (!statSync(index, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Web workbench build missing at ${index}; run npm run build -w @patrick/web first`);
  }
}

const optionalFallbacks = new Map([
  ['bufferutil', '/ws/lib/buffer-util.js'],
  ['utf-8-validate', '/ws/lib/validation.js'],
  ['supports-color', '/debug/src/node.js'],
]);

const standaloneStubs = {
  name: 'standalone-runtime-stubs',
  setup(build) {
    build.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: 'better-sqlite3', namespace: 'legacy-sqlite-stub' }));
    build.onLoad({ filter: /.*/, namespace: 'legacy-sqlite-stub' }, () => ({
      contents: `module.exports = function BetterSqlite3() {
        throw Object.assign(new Error(${JSON.stringify(LEGACY_SQLITE_MESSAGE)}), { code: ${JSON.stringify(LEGACY_SQLITE)} });
      };`,
      loader: 'js',
    }));

    // ws and debug already catch missing optional modules and have dependency-free fallbacks.
    // Replace only these guarded requires, otherwise esbuild leaves them external when absent.
    build.onResolve({ filter: /^(bufferutil|utf-8-validate|supports-color)$/ }, (args) => {
      if (args.kind === 'require-call' && args.importer.replaceAll('\\', '/').endsWith(optionalFallbacks.get(args.path))) {
        return { path: args.path, namespace: 'standalone-optional-fallback' };
      }
    });
    build.onLoad({ filter: /.*/, namespace: 'standalone-optional-fallback' }, ({ path }) => ({
      contents: `throw Object.assign(new Error(${JSON.stringify(`Optional standalone dependency omitted: ${path}`)}), { code: 'MODULE_NOT_FOUND' });`,
      loader: 'js',
    }));
  },
};

function contains(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function canonicalPath(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(canonicalPath(dirname(path)), basename(path));
}

function checkStageDir(repoRoot, stageDir) {
  const root = realpathSync(repoRoot);
  const path = canonicalPath(stageDir);
  const protectedPaths = ['.git', 'node_modules', 'apps', 'packages', 'scripts', 'deploy', 'assets', 'fixtures',
    'package.json', 'package-lock.json', 'upstream.lock.json'];
  if (contains(path, root) || protectedPaths.some((entry) => contains(join(root, entry), path))) {
    throw new Error(`Refusing to clear standalone stage directory: ${stageDir}`);
  }
}

function copySidecar(repoRoot, stageDir, from, to) {
  const target = join(stageDir, to);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(repoRoot, from), target, {
    recursive: true,
    filter: (entry) => {
      if (['node_modules', '.git', '.DS_Store'].includes(basename(entry))) return false;
      const stat = lstatSync(entry);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Non-regular standalone asset: ${entry}`);
      return true;
    },
  });
}

function listFiles(stageDir, subdir = '') {
  return readdirSync(join(stageDir, subdir)).sort().flatMap((name) => {
    const path = subdir ? `${subdir}/${name}` : name;
    const stat = lstatSync(join(stageDir, path));
    return stat.isDirectory() ? listFiles(stageDir, path) : [{ path, sizeBytes: stat.size }];
  });
}

export async function stageStandaloneRuntimeTree(options) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const stageDir = resolve(options.stageDir);
  const version = resolveVersion(repoRoot, options.version);
  checkStageDir(repoRoot, stageDir);
  ensureWebBuild(repoRoot, options.skipWebBuild);
  for (const path of ['packages/storage/migrations/manifest.json', 'packages/executor/harness/manifest.json',
    'assets/vault-kit/manifest.json']) {
    if (!statSync(join(repoRoot, path), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required standalone asset missing: ${path}`);
    }
  }

  const { build } = await import('esbuild');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const outfile = join(stageDir, 'server.mjs');
  const { metafile } = await build({
    absWorkingDir: repoRoot,
    entryPoints: ['apps/service/src/server.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    metafile: true,
    banner: { js: "import { createRequire as __patrickCreateRequire } from 'node:module'; const require = __patrickCreateRequire(import.meta.url);" },
    define: { PATRICK_STANDALONE: 'true' },
    plugins: [standaloneStubs],
    external: ['node:*', ...builtinModules, ...builtinModules.map((name) => `node:${name}`), FEISHU_SDK],
  });
  const server = Object.entries(metafile.outputs).find(([path]) => resolve(repoRoot, path) === outfile)?.[1];
  if (!server) throw new Error('Standalone server.mjs missing from esbuild metafile');
  const externals = [...new Set(server.imports.filter((entry) => entry.external).map((entry) => entry.path))].sort();
  const unexpected = externals.filter((name) => !name.startsWith('node:') && !isBuiltin(name) && name !== FEISHU_SDK);
  if (unexpected.length) throw new Error(`Unexpected standalone runtime externals: ${unexpected.join(', ')}`);

  for (const [from, to] of SIDECARS) copySidecar(repoRoot, stageDir, from, to);
  chmodSync(join(stageDir, 'scripts/patrick-cli.mjs'), 0o755);
  writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify({
    name: 'patrick', version, private: true, type: 'module', bin: { patrick: './scripts/patrick-cli.mjs' },
  }, null, 2)}\n`);

  const files = listFiles(stageDir);
  return {
    stageDir, version, externals, files, fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + file.sizeBytes, 0),
  };
}

export async function buildStandaloneBundle(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const outputDir = resolve(options.outputDir ?? join(repoRoot, 'dist', 'standalone'));
  const version = resolveVersion(repoRoot, options.version);
  const stageOnly = Boolean(options.stageDir || options.stageOnly);
  const stageDir = stageOnly ? resolve(options.stageDir ?? join(outputDir, 'patrick')) : undefined;
  const tarball = `patrick-standalone-${version}.tar.gz`;
  const archivePath = join(outputDir, tarball);
  if (options.dryRun) {
    return { ok: true, dryRun: true, version, outputDir, stageOnly, stageDir, archivePath: stageOnly ? undefined : archivePath };
  }
  if (stageDir) {
    const staged = await stageStandaloneRuntimeTree({ ...options, repoRoot, version, stageDir });
    return { ok: true, stageOnly: true, ...staged };
  }

  const scratch = mkdtempSync(join(tmpdir(), 'patrick-standalone-pack-'));
  try {
    const staged = await stageStandaloneRuntimeTree({ ...options, repoRoot, version, stageDir: join(scratch, 'patrick') });
    mkdirSync(outputDir, { recursive: true });
    execFileSync('tar', ['-czf', archivePath, '-C', staged.stageDir, '.'], { stdio: 'inherit' });
    const sha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
    const shaPath = `${archivePath}.sha256`;
    writeFileSync(shaPath, `${sha256}  ${tarball}\n`);
    const manifestPath = join(outputDir, 'manifest.json');
    const manifest = {
      version, format: FORMAT, tarball, sha256, fileCount: staged.fileCount, totalBytes: staged.totalBytes,
      externals: staged.externals, files: staged.files, builtAt: new Date().toISOString(),
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { ok: true, stageOnly: false, archivePath, shaPath, manifestPath, ...manifest };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  try {
    const options = parseBuildStandaloneArgs();
    if (options.help) {
      process.stdout.write([
        'Usage: node scripts/build-standalone.mjs [options]',
        '  --output-dir <dir>  Output directory (default: dist/standalone)',
        '  --stage-dir <dir>   Clear and stage directly into this directory; no tarball',
        '  --skip-web-build    Require an existing apps/web/dist/index.html',
        '  --stage-only        Stage into <output-dir>/patrick; no tarball',
        '  --dry-run           Print the build plan without writing anything',
        '  --help              Show this help',
        '',
      ].join('\n'));
    } else {
      const result = await buildStandaloneBundle(options);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`build:standalone error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
