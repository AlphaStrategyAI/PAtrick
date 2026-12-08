#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_AUTOLOOP_REPO = 'https://github.com/KKKKhazix/agent-autoloop.git';
const DEFAULT_DSH_REPO = 'https://github.com/deepseek-ai/deepseek-harness.git';
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const KNOWN_CLIS = new Set(['codex', 'grok', 'dsh']);

/**
 * Returns the managed tools bin directory under the given PAtrick data directory.
 */
export function resolveManagedToolsBin(dataDir) {
  return join(resolve(dataDir), 'tools', 'node_modules', '.bin');
}

/**
 * Parses CLI flags for `scripts/install-deps.mjs`.
 */
export function parseInstallDepsArgs(argv = process.argv.slice(2)) {
  const options = {
    checkOnly: false,
    dataDir: undefined,
    skipNpm: false,
    skipWebBuild: false,
    skipHub: true,
    rebuild: false,
    repair: false,
    withCli: [],
    withFeishu: false,
    offline: false,
    hubSource: undefined,
    hubTarballUrl: undefined,
    hubRepoUrl: undefined,
    json: false,
    quietOnOk: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check' || arg === '--check-only') options.checkOnly = true;
    else if (arg === '--skip-npm') options.skipNpm = true;
    else if (arg === '--skip-web-build') options.skipWebBuild = true;
    else if (arg === '--skip-hub') options.skipHub = true;
    else if (arg === '--with-hub') options.skipHub = false;
    else if (arg === '--repair') options.repair = true;
    else if (arg === '--rebuild') options.rebuild = true;
    else if (arg === '--with-feishu') options.withFeishu = true;
    else if (arg === '--offline') options.offline = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--quiet-on-ok') options.quietOnOk = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--data-dir requires a path');
      options.dataDir = value;
    } else if (arg === '--with-cli' || arg.startsWith('--with-cli=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--with-cli requires a comma-separated list');
      for (const item of value.split(',')) {
        const cli = item.trim();
        if (cli) options.withCli.push(cli);
      }
    } else if (arg === '--hub-source' || arg.startsWith('--hub-source=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--hub-source requires a path');
      options.hubSource = value;
    } else if (arg === '--hub-tarball-url' || arg.startsWith('--hub-tarball-url=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--hub-tarball-url requires a URL');
      options.hubTarballUrl = value;
    } else if (arg === '--hub-repo' || arg.startsWith('--hub-repo=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!value) throw new Error('--hub-repo requires a URL');
      options.hubRepoUrl = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (options.repair && options.skipNpm) throw new Error('--repair cannot be combined with --skip-npm');
  for (const cli of options.withCli) {
    if (!KNOWN_CLIS.has(cli)) {
      throw new Error(`Unknown CLI in --with-cli: ${cli} (expected codex, grok, or dsh)`);
    }
  }
  return options;
}

function parseSemver(version) {
  const cleaned = String(version ?? '').trim().replace(/^v/, '').split('-')[0];
  const parts = cleaned.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function commandExistsAndVersion(cmd, args = ['--version'], env = process.env) {
  const probe = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 8000,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (probe.error) return null;
  if (probe.status !== 0 && cmd !== 'tar') return null;
  const line = `${probe.stdout ?? ''}${probe.stderr ?? ''}`
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return (line || 'installed').slice(0, 80);
}

function resolveEnvWithManagedBin(dataDir, baseEnv = process.env) {
  const binDir = resolveManagedToolsBin(dataDir);
  if (!existsSync(binDir)) return baseEnv;
  const currentPath = baseEnv.PATH ?? '';
  const parts = currentPath.split(':').filter(Boolean);
  if (parts.includes(binDir)) return baseEnv;
  return {
    ...baseEnv,
    PATH: currentPath ? `${currentPath}:${binDir}` : binDir,
  };
}

function runCommand(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 300_000,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) {
    throw new Error(`${cmd} ${args.join(' ')} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(commandFailure(cmd, args, res));
  }
  return res;
}

function readUpstreamLock(repoRoot) {
  const lockPath = join(repoRoot, 'upstream.lock.json');
  const effectivePath = existsSync(lockPath) ? lockPath : join(DEFAULT_REPO_ROOT, 'upstream.lock.json');
  return JSON.parse(readFileSync(effectivePath, 'utf8'));
}

async function loadAutoloopPin(repoRoot) {
  const templatePath = join(repoRoot, 'deploy/lib/deployment-templates.mjs');
  const effectivePath = existsSync(templatePath)
    ? templatePath
    : join(DEFAULT_REPO_ROOT, 'deploy/lib/deployment-templates.mjs');
  const mod = await import(pathToFileURL(effectivePath).href);
  const lock = readUpstreamLock(repoRoot);
  const lockHub = lock.repos?.['agent-autoloop'];
  if (!lockHub?.commit || !mod.autoloopHub?.commit) {
    throw new Error('HUB_PIN_MISSING: upstream.lock.json or deployment-templates.mjs lacks agent-autoloop pin');
  }
  if (lockHub.commit !== mod.autoloopHub.commit) {
    throw new Error(
      `HUB_PIN_MISMATCH: upstream.lock.json (${lockHub.commit}) != deployment-templates (${mod.autoloopHub.commit})`,
    );
  }
  return {
    hub: mod.autoloopHub,
    lock,
    repoUrl: lockHub.remote || lockHub.repository || lockHub.url || DEFAULT_AUTOLOOP_REPO,
  };
}

function assertSafeRelativePath(rel) {
  if (!rel || isAbsolute(rel) || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`AUTOLOOP_SOURCE_UNSAFE_PATH: ${rel}`);
  }
}

function assertNoSymlinkInSubtree(rootDir, rel) {
  const resolvedRoot = realpathSync(rootDir);
  const parts = rel.split('/');
  let cur = rootDir;
  for (const part of parts) {
    cur = join(cur, part);
    const stat = lstatSync(cur);
    if (stat.isSymbolicLink()) {
      throw new Error(`AUTOLOOP_SOURCE_SYMLINK_FORBIDDEN: ${rel}`);
    }
  }
  const resolvedFile = realpathSync(join(rootDir, rel));
  const relBack = relative(resolvedRoot, resolvedFile);
  if (!relBack || relBack.startsWith('..') || isAbsolute(relBack) || relBack.split(sep).includes('..')) {
    throw new Error(`AUTOLOOP_SOURCE_PATH_ESCAPE: ${rel}`);
  }
}

/**
 * Verifies every pinned file and SHA-256 digest inside a candidate agent-autoloop checkout.
 */
export function verifyAutoloopHubDirectory(dir, hub) {
  const problems = [];
  if (!existsSync(dir)) {
    return { ok: false, problems: [`missing directory ${dir}`] };
  }
  for (const [rel, expectedDigest] of Object.entries(hub.files ?? {})) {
    try {
      assertSafeRelativePath(rel);
      const target = join(dir, rel);
      if (!existsSync(target)) {
        problems.push(`missing ${rel}`);
        continue;
      }
      assertNoSymlinkInSubtree(dir, rel);
      const stat = lstatSync(target);
      if (!stat.isFile()) {
        problems.push(`not a regular file: ${rel}`);
        continue;
      }
      const actualDigest = sha256Buffer(readFileSync(target));
      if (actualDigest !== expectedDigest) {
        problems.push(`digest mismatch: ${rel} (expected ${expectedDigest.slice(0, 12)}, got ${actualDigest.slice(0, 12)})`);
      }
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { ok: problems.length === 0, problems };
}

function deriveTarballUrl(repoUrl, commit) {
  const cleaned = String(repoUrl || DEFAULT_AUTOLOOP_REPO).replace(/\/+$/, '').replace(/\.git$/, '');
  return `${cleaned}/archive/${commit}.tar.gz`;
}

function assertAllowedDownloadUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_DOWNLOAD_URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'https:') return parsed;
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname)) {
    return parsed;
  }
  throw new Error(`INSECURE_DOWNLOAD_URL: ${rawUrl} (HTTPS required except localhost/loopback)`);
}

async function downloadToFile(urlString, destinationPath) {
  const url = assertAllowedDownloadUrl(urlString);
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`HTTP_${response.status} downloading ${urlString}`);
  }
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_TARBALL_BYTES) {
    throw new Error(`DOWNLOAD_TOO_LARGE: ${contentLength} bytes exceeds ${MAX_TARBALL_BYTES}`);
  }
  const chunks = [];
  let total = 0;
  if (!response.body) {
    const arr = Buffer.from(await response.arrayBuffer());
    if (arr.length > MAX_TARBALL_BYTES) {
      throw new Error(`DOWNLOAD_TOO_LARGE: ${arr.length} bytes exceeds ${MAX_TARBALL_BYTES}`);
    }
    writeFileSync(destinationPath, arr, { mode: 0o600 });
    return arr.length;
  }
  for await (const chunk of response.body) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_TARBALL_BYTES) {
      throw new Error(`DOWNLOAD_TOO_LARGE: >${MAX_TARBALL_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  writeFileSync(destinationPath, Buffer.concat(chunks), { mode: 0o600 });
  return total;
}

function promoteStagedDirectory(stageDir, targetDir) {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const backupDir = join(parent, `.autoloop-hub-old-${process.pid}-${Date.now()}`);
  let movedOld = false;
  try {
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir);
      movedOld = true;
    }
    renameSync(stageDir, targetDir);
    if (movedOld) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedOld && !existsSync(targetDir) && existsSync(backupDir)) {
      try {
        renameSync(backupDir, targetDir);
      } catch {
        // leave recovery state untouched if rollback fails
      }
    }
    throw err;
  }
}

/**
 * Checks or installs the pinned `agent-autoloop` checkout into `<dataDir>/autoloop-hub-src`.
 */
export async function ensurePinnedAutoloopHub(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR?.trim() ?? join(homedir(), '.patrick', 'local'));
  const targetDir = join(dataDir, 'autoloop-hub-src');
  const { hub, repoUrl: lockRepoUrl } = await loadAutoloopPin(repoRoot);
  const explicitSource = options.hubSource ?? env.PATRICK_AUTOLOOP_SRC?.trim() ?? undefined;
  const effectiveRepoUrl = options.hubRepoUrl ?? env.PATRICK_AUTOLOOP_REPO_URL?.trim() ?? lockRepoUrl;
  const explicitTarballUrl = options.hubTarballUrl ?? env.PATRICK_AUTOLOOP_TARBALL_URL?.trim() ?? undefined;

  if (options.checkOnly) {
    const candidates = [explicitSource, targetDir, '/tmp/agent-autoloop'].filter(Boolean).map((p) => resolve(p));
    for (const candidate of candidates) {
      if (existsSync(join(candidate, hub.entry))) {
        const verification = verifyAutoloopHubDirectory(candidate, hub);
        if (verification.ok) {
          return {
            ok: true,
            status: 'present',
            source: candidate,
            commit: hub.commit,
            method: 'verified-local',
          };
        }
        return {
          ok: false,
          status: 'corrupt',
          source: candidate,
          commit: hub.commit,
          error: `AUTOLOOP_SOURCE_DIGEST_MISMATCH: ${verification.problems.join('; ')}`,
        };
      }
    }
    return {
      ok: false,
      status: 'missing',
      source: targetDir,
      commit: hub.commit,
      error: `pinned agent-autoloop checkout missing at ${targetDir} (run npm run setup)`,
    };
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // Reuse already verified targetDir unless rebuild forced or explicit source/tarball override was given.
  if (!options.rebuild && !explicitSource && !explicitTarballUrl && existsSync(join(targetDir, hub.entry))) {
    const existing = verifyAutoloopHubDirectory(targetDir, hub);
    if (existing.ok) {
      return {
        ok: true,
        status: 'cached',
        source: targetDir,
        commit: hub.commit,
        method: 'cached',
      };
    }
  }

  // Copy/verify from explicit source (or reusable /tmp cache if allowed) without hitting network.
  const localCandidates = explicitTarballUrl
    ? []
    : explicitSource
      ? [resolve(explicitSource)]
      : [targetDir, '/tmp/agent-autoloop'].map((p) => resolve(p));

  for (const candidate of localCandidates) {
    if (!existsSync(candidate)) {
      if (explicitSource) {
        throw new Error(`AUTOLOOP_SOURCE_NOT_FOUND: ${candidate}`);
      }
      continue;
    }
    const check = verifyAutoloopHubDirectory(candidate, hub);
    if (!check.ok) {
      if (explicitSource) {
        throw new Error(`AUTOLOOP_SOURCE_DIGEST_MISMATCH: ${check.problems.join('; ')}`);
      }
      continue;
    }
    if (resolve(candidate) === resolve(targetDir) && !options.rebuild) {
      return {
        ok: true,
        status: 'cached',
        source: targetDir,
        commit: hub.commit,
        method: 'cached',
      };
    }
    const stageParent = mkdtempSync(join(dataDir, '.autoloop-hub-stage-'));
    try {
      const stageDir = join(stageParent, 'hub');
      cpSync(candidate, stageDir, { recursive: true, dereference: false });
      const stageCheck = verifyAutoloopHubDirectory(stageDir, hub);
      if (!stageCheck.ok) {
        throw new Error(`AUTOLOOP_SOURCE_DIGEST_MISMATCH: ${stageCheck.problems.join('; ')}`);
      }
      promoteStagedDirectory(stageDir, targetDir);
      return {
        ok: true,
        status: 'installed',
        source: targetDir,
        commit: hub.commit,
        method: 'local-copy',
      };
    } finally {
      rmSync(stageParent, { recursive: true, force: true });
    }
  }

  if (options.offline) {
    throw new Error(
      `OFFLINE_HUB_UNAVAILABLE: pinned agent-autoloop (${hub.commit}) is not cached at ${targetDir} and --offline is set`,
    );
  }

  const stageParent = mkdtempSync(join(dataDir, '.autoloop-hub-stage-'));
  try {
    const tarballUrl = explicitTarballUrl ?? deriveTarballUrl(effectiveRepoUrl, hub.commit);
    const archivePath = join(stageParent, 'hub.tar.gz');
    const stageDir = join(stageParent, 'hub');
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });

    let downloadMethod = 'tarball';
    let tarballTransportError = null;
    try {
      await downloadToFile(tarballUrl, archivePath);
      runCommand('tar', ['-xzf', archivePath, '-C', stageDir, '--strip-components=1'], {
        capture: true,
        env,
      });
    } catch (err) {
      // Only fall back to git if no explicit tarball URL was supplied and failure is transport/extract.
      if (explicitTarballUrl) {
        throw err;
      }
      tarballTransportError = err;
    }

    if (tarballTransportError) {
      downloadMethod = 'git-clone';
      rmSync(stageDir, { recursive: true, force: true });
      runCommand('git', ['clone', '--no-checkout', effectiveRepoUrl, stageDir], {
        capture: true,
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      });
      runCommand('git', ['-C', stageDir, 'checkout', '--detach', hub.commit], {
        capture: true,
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      });
    }

    const check = verifyAutoloopHubDirectory(stageDir, hub);
    if (!check.ok) {
      throw new Error(`AUTOLOOP_SOURCE_DIGEST_MISMATCH: ${check.problems.join('; ')}`);
    }
    promoteStagedDirectory(stageDir, targetDir);
    return {
      ok: true,
      status: 'installed',
      source: targetDir,
      commit: hub.commit,
      method: downloadMethod,
    };
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
}

/**
 * Checks or installs optional CLI/integration packages into `<dataDir>/tools`.
 */
export async function ensureManagedToolPackages(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR?.trim() ?? join(homedir(), '.patrick', 'local'));
  const lock = readUpstreamLock(repoRoot);
  const dshLock = lock.repos?.['deepseek-harness'];
  const lockedDshCommit = dshLock?.commit ?? 'e8f7b93a344964de3dca1ace9e72b6e4d6de87cb';
  const dshRepoUrl = (dshLock?.remote || dshLock?.repository || dshLock?.url || DEFAULT_DSH_REPO).replace(/\/+$/, '');
  const dshGitUrl = dshRepoUrl.endsWith('.git') ? dshRepoUrl : `${dshRepoUrl}.git`;

  const requestedClis = [...new Set((options.withCli ?? []).map((c) => c.trim()).filter(Boolean))];
  for (const cli of requestedClis) {
    if (!KNOWN_CLIS.has(cli)) {
      throw new Error(`Unknown CLI: ${cli}`);
    }
  }

  const toolsDir = join(dataDir, 'tools');
  const toolsBin = resolveManagedToolsBin(dataDir);
  const effectiveEnv = resolveEnvWithManagedBin(dataDir, env);
  const packageSpecs = options.packageSpecOverrides ?? {};
  const specs = {
    codex: packageSpecs.codex ?? '@openai/codex',
    dsh: packageSpecs.dsh ?? `git+${dshGitUrl}#${lockedDshCommit}`,
    feishu: packageSpecs.feishu ?? '@larksuiteoapi/node-sdk',
  };

  const results = [];
  const toInstall = [];

  for (const cli of requestedClis) {
    if (cli === 'grok') {
      const existing = commandExistsAndVersion('grok', ['--version'], effectiveEnv);
      if (existing) {
        results.push({ name: 'tool:grok', level: 'ok', detail: existing });
      } else {
        results.push({
          name: 'tool:grok',
          level: 'warn',
          detail: 'grok not found on PATH; install Grok Build / Grok CLI via official xAI instructions (manual install only)',
        });
      }
      continue;
    }

    const existing = options.rebuild
      ? null
      : commandExistsAndVersion(cli, ['--version'], effectiveEnv);
    if (existing) {
      results.push({ name: `tool:${cli}`, level: 'ok', detail: existing });
      continue;
    }

    if (options.checkOnly) {
      results.push({
        name: `tool:${cli}`,
        level: 'fail',
        detail: `${cli} missing from PATH and ${toolsBin}; run npm run setup -- --with-cli ${cli}`,
      });
      continue;
    }
    if (options.offline) {
      throw new Error(`OFFLINE_TOOL_UNAVAILABLE: ${cli} is not installed locally and --offline is set`);
    }
    toInstall.push({ label: `tool:${cli}`, spec: specs[cli], kind: 'cli', binName: cli });
  }

  if (options.withFeishu) {
    const feishuRepoPkg = join(repoRoot, 'node_modules/@larksuiteoapi/node-sdk/package.json');
    const feishuManagedPkg = join(toolsDir, 'node_modules/@larksuiteoapi/node-sdk/package.json');
    const feishuPresent = !options.rebuild && (existsSync(feishuRepoPkg) || existsSync(feishuManagedPkg));
    if (feishuPresent) {
      results.push({
        name: 'tool:feishu-sdk',
        level: 'ok',
        detail: existsSync(feishuManagedPkg) ? feishuManagedPkg : feishuRepoPkg,
      });
    } else if (options.checkOnly) {
      results.push({
        name: 'tool:feishu-sdk',
        level: 'fail',
        detail: `@larksuiteoapi/node-sdk missing; run npm run setup -- --with-feishu`,
      });
    } else if (options.offline) {
      throw new Error('OFFLINE_TOOL_UNAVAILABLE: @larksuiteoapi/node-sdk is not installed locally and --offline is set');
    } else {
      toInstall.push({ label: 'tool:feishu-sdk', spec: specs.feishu, kind: 'pkg' });
    }
  }

  if (toInstall.length > 0) {
    mkdirSync(toolsDir, { recursive: true, mode: 0o700 });
    const toolsPkgJson = join(toolsDir, 'package.json');
    if (!existsSync(toolsPkgJson)) {
      writeFileSync(
        toolsPkgJson,
        `${JSON.stringify({ name: 'patrick-managed-tools', private: true, version: '0.0.0' }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
    const npmArgs = [
      'install',
      '--no-audit',
      '--no-fund',
      '--prefix',
      toolsDir,
      ...toInstall.map((t) => t.spec),
    ];
    runCommand('npm', npmArgs, {
      cwd: toolsDir,
      env,
      capture: options.captureOutput,
    });

    const refreshedEnv = resolveEnvWithManagedBin(dataDir, env);
    for (const item of toInstall) {
      if (item.kind === 'cli') {
        const version = commandExistsAndVersion(item.binName, ['--version'], refreshedEnv);
        if (!version) {
          const fallbackBin = join(toolsBin, item.binName);
          if (!existsSync(fallbackBin)) {
            throw new Error(`TOOL_INSTALL_INCOMPLETE: ${item.binName} binary not found in ${toolsBin} after install`);
          }
          results.push({ name: item.label, level: 'ok', detail: `installed at ${fallbackBin}` });
        } else {
          results.push({ name: item.label, level: 'ok', detail: `${version} (${toolsBin})` });
        }
      } else {
        const sdkEntry = join(toolsDir, 'node_modules/@larksuiteoapi/node-sdk/package.json');
        if (!existsSync(sdkEntry)) {
          throw new Error('TOOL_INSTALL_INCOMPLETE: @larksuiteoapi/node-sdk missing after npm install');
        }
        results.push({ name: item.label, level: 'ok', detail: sdkEntry });
      }
    }
  }

  return {
    ok: results.every((r) => r.level !== 'fail'),
    toolsDir,
    toolsBin,
    results,
  };
}

const WORKSPACE_DEPS = [
  ['apps/service', 'hono'],
  ['packages/contracts', 'zod'],
  ['packages/executor', '@earendil-works/pi-agent-core'],
];
const LOCK_FINGERPRINT = 'node_modules/.patrick-lock.sha256';
const CLOUD_SYNC_SEGMENTS = new Set([
  '同步空间', 'mobile documents', 'com~apple~clouddocs', 'icloud', 'onedrive', 'dropbox',
  'nutstore', '坚果云', 'synologydrive', 'google drive',
]);
export const CLOUD_SYNC_ADVICE = 'Install a local copy under ~/.patrick/app with: bash scripts/install.sh --from-local .';

export function detectCloudSyncPath(targetPath) {
  const matches = (path) => path.split(/[\\/]+/).some((part) => CLOUD_SYNC_SEGMENTS.has(part.toLowerCase()));
  const normalized = resolve(targetPath);
  if (matches(normalized)) return true;
  try {
    return matches(realpathSync(nearestExistingParent(normalized)));
  } catch {
    return false;
  }
}

export function resolveWebIndex(repoRoot, env = process.env) {
  const override = env.PATRICK_WEB_DIST?.trim();
  return override ? join(resolve(override), 'index.html') : join(repoRoot, 'apps/web/dist/index.html');
}

function readableFile(path) {
  const realPath = realpathSync(path);
  if (!statSync(realPath).isFile()) throw new Error(`not a regular file: ${realPath}`);
  accessSync(realPath, constants.R_OK);
  return realPath;
}

function resolveWorkspaceModule(req, name) {
  try {
    return readableFile(req.resolve(name));
  } catch (error) {
    // pi-agent-core is ESM-only. Locate its import entry without requiring a package.json export.
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
    const manifest = req.resolve.paths(name).map((dir) => join(dir, name, 'package.json')).find(existsSync);
    if (!manifest) throw error;
    const { exports } = JSON.parse(readFileSync(manifest, 'utf8'));
    const entry = exports?.['.'] ?? exports;
    const target = typeof entry === 'string' ? entry : entry?.import;
    if (typeof target !== 'string' || !target.startsWith('./')) throw error;
    return readableFile(join(dirname(manifest), target));
  }
}

function resolveWebBuildDeps(repoRoot) {
  const req = createRequire(join(repoRoot, 'apps/web/package.json'));
  const viteEntry = resolveWorkspaceModule(req, 'vite');
  // Vite need not export its package.json or CLI. Find the owning package from its real entry.
  let dir = dirname(viteEntry);
  while (true) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === 'vite') break;
    if (dirname(dir) === dir) throw new Error('cannot locate the installed vite package');
    dir = dirname(dir);
  }
  const viteBinPath = readableFile(join(dir, 'bin/vite.js'));
  resolveWorkspaceModule(req, 'react');
  return viteBinPath;
}

function readLockDigest(repoRoot) {
  try {
    return sha256Buffer(readFileSync(join(repoRoot, 'package-lock.json')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function inspectWorkspaceModules(root, needWebBuild) {
  const problems = [];
  for (const [workspace, name] of WORKSPACE_DEPS) {
    try {
      resolveWorkspaceModule(createRequire(join(root, workspace, 'package.json')), name);
    } catch (error) {
      problems.push(`${workspace}: ${name} unavailable (${firstMeaningfulLine(error.message)})`);
    }
  }
  let viteBinPath = null;
  if (needWebBuild) {
    try {
      viteBinPath = resolveWebBuildDeps(root);
    } catch (error) {
      problems.push(`apps/web: ${firstMeaningfulLine(error.message)}`);
    }
  }
  return { problems, viteBinPath };
}

export function inspectWorkspaceDeps(repoRoot, { needWebBuild = false } = {}) {
  const root = resolve(repoRoot);
  const { problems, viteBinPath } = inspectWorkspaceModules(root, needWebBuild);
  try {
    const digest = readLockDigest(root);
    if (digest && readFileSync(join(root, LOCK_FINGERPRINT), 'utf8').trim() !== digest) {
      problems.push(`${LOCK_FINGERPRINT} does not match package-lock.json`);
    }
  } catch (error) {
    problems.push(`cannot verify package-lock.json fingerprint: ${firstMeaningfulLine(error.message)}`);
  }
  return { ok: problems.length === 0, problems, viteBinPath };
}

function firstMeaningfulLine(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).find((line) =>
    line && !/ExperimentalWarning|--trace-warnings|^npm notice\b/i.test(line));
}

function commandOutput(result) {
  return `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
}

function commandFailure(cmd, args, result) {
  const command = `${cmd} ${args.join(' ')}`;
  if (result.error) return `${command} failed to spawn: ${result.error.message}`;
  return firstMeaningfulLine(commandOutput(result)) ?? `${command} exited with code ${result.status}`;
}

function captureCommand(cmd, args, cwd, env, timeout = 300_000) {
  return spawnSync(cmd, args, {
    cwd, env, timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isNativeBuildFailure(output) {
  // A deprecated native tool or a package path is not evidence that its build failed.
  const errors = output.split(/\r?\n/).filter((line) => !/^\s*npm (?:warn|notice)\b/i.test(line)).join('\n');
  const nonBuildFailure = /\b(EAI_AGAIN|ENOTFOUND|ENETUNREACH|ECONN\w+|ETIMEDOUT|E[45]\d\d|EINTEGRITY|ENOSPC|EDQUOT|EIO|EROFS|EACCES|EPERM|ENOTDIR|EISDIR|EMFILE|ERR_SOCKET_TIMEOUT)\b|integrity|checksum|network|timed? ?out|permission denied|no space left|read-only file system/i;
  if (nonBuildFailure.test(errors)) return false;
  return /\bnode-gyp\b|\bgyp (?:ERR!|error\b)|\bprebuild-install\b|\bxcrun\b|\bxcode-select\b|better-sqlite3[^\n]*(?:compilation failed|failed to build|bindings? (?:not found|failed))/i.test(errors);
}

function installWorkspace(repoRoot, env, { offline, hasLock, allowFallback, reportWarning }) {
  const npmEnv = { ...env, NODE_ENV: 'development', npm_config_include: 'dev,optional' };
  const args = [hasLock ? 'ci' : 'install', '--include=dev', '--include=optional', '--no-audit', '--no-fund'];
  if (offline) args.push('--offline');
  const result = captureCommand('npm', args, repoRoot, npmEnv);
  if (!result.error && result.status === 0) return args;
  const failure = commandFailure('npm', args, result);
  if (!allowFallback || offline || result.error || !isNativeBuildFailure(commandOutput(result))) {
    throw new Error(failure);
  }
  reportWarning(`Native build failed (${failure}); retrying with --ignore-scripts`);
  const retryArgs = [...args, '--ignore-scripts'];
  const retry = captureCommand('npm', retryArgs, repoRoot, npmEnv);
  if (retry.error || retry.status !== 0) throw new Error(commandFailure('npm', retryArgs, retry));
  return retryArgs;
}

function probeNode(script, repoRoot, env) {
  const args = ['--input-type=commonjs', '-e', `try { ${script} } catch (error) { console.error(error.message); process.exitCode = 1; }`];
  const result = captureCommand(process.execPath, args, repoRoot, env, 15_000);
  return result.status === 0 && !result.error ? null : commandFailure(process.execPath, args, result);
}

function verifyOptionalModule(repoRoot, env, name, script) {
  const req = createRequire(join(repoRoot, 'package.json'));
  try {
    req.resolve(name);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' && !req.resolve.paths(name).some((dir) => existsSync(join(dir, name)))) return;
    throw error;
  }
  const error = probeNode(script, repoRoot, env);
  if (error) throw new Error(`${name} probe failed: ${error}`);
}

function verifyWebBuild(webIndex) {
  const html = readFileSync(readableFile(webIndex), 'utf8');
  if (!html.trim()) throw new Error(`${webIndex} is empty after build`);
  const origin = 'http://patrick.local';
  for (const [, doubleQuoted, singleQuoted, unquoted] of html.matchAll(/<(?:script|link|img|source)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const ref = doubleQuoted ?? singleQuoted ?? unquoted;
    if (!ref || /^(?:#|[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) continue;
    const url = new URL(ref, origin);
    if (url.origin === origin) {
      const dist = dirname(webIndex);
      const asset = resolve(dist, `.${decodeURIComponent(url.pathname)}`);
      if (!asset.startsWith(`${dist}${sep}`)) throw new Error(`invalid web asset path: ${ref}`);
      readableFile(asset);
    }
  }
}

function verifyWorkspaceCapabilities(repoRoot, env) {
  verifyOptionalModule(repoRoot, env, 'esbuild', `
    const { code } = require('esbuild').transformSync('export const x:number=1', { loader: 'ts' });
    if (!code?.trim()) throw new Error('esbuild produced no JS');
  `);
  verifyOptionalModule(repoRoot, env, 'protobufjs', `
    const protobuf = require('protobufjs');
    const Message = protobuf.parse('syntax = "proto3"; message Probe { string value = 1; }').root.lookupType('Probe');
    const bytes = Message.encode({ value: 'patrick' }).finish();
    if (Message.decode(bytes).value !== 'patrick') throw new Error('protobuf round trip failed');
  `);
}

function writeLockFingerprint(repoRoot, digest) {
  const fingerprint = join(repoRoot, LOCK_FINGERPRINT);
  const nodeModules = dirname(fingerprint);
  mkdirSync(nodeModules, { recursive: true });
  const stage = mkdtempSync(join(nodeModules, '.patrick-lock-'));
  try {
    const stagedFile = join(stage, 'sha256');
    writeFileSync(stagedFile, `${digest}\n`);
    renameSync(stagedFile, fingerprint);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function testNodeSqliteFts5(repoRoot, env) {
  return probeNode("const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(':memory:'); db.exec(\"CREATE VIRTUAL TABLE _fts_probe USING fts5(body, tokenize='trigram')\"); db.close();", repoRoot, env);
}

function testBetterSqlite3Subprocess(repoRoot, env) {
  return probeNode("const { createRequire } = require('node:module'); const req = createRequire(process.cwd() + '/packages/storage/package.json'); const Database = req('better-sqlite3'); const db = new Database(':memory:'); db.prepare('SELECT 1').get(); db.close();", repoRoot, env);
}

function nearestExistingParent(targetPath) {
  let cur = resolve(targetPath);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

/**
 * Runs install-stage dependency checking and downloading.
 */
export async function runDependencyInstall(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const dataDir = resolve(options.dataDir ?? env.PATRICK_DATA_DIR?.trim() ?? join(homedir(), '.patrick', 'local'));
  const results = [];
  const add = (level, name, detail) => results.push({ level, name, detail });
  const captureOutput = Boolean(options.json || options.quietOnOk || options.captureOutput);

  // 1. Runtime mode declaration (zero Docker / zero Lima).
  add('ok', 'runtime mode', 'native host only (no Docker or Lima dependencies)');
  if (detectCloudSyncPath(repoRoot)) add('warn', 'cloud sync path', CLOUD_SYNC_ADVICE);

  // 2. Node version check.
  const lock = readUpstreamLock(repoRoot);
  const targetNodeVersion =
    lock.platform?.node?.probeHostVersion ?? lock.runtime?.node ?? lock.node?.version ?? '26.13.0';
  const currentSemver = parseSemver(process.versions.node);
  const targetSemver = parseSemver(targetNodeVersion);
  if (!currentSemver || currentSemver[0] < 22) {
    add('fail', 'node', `${process.versions.node} is too old; Node.js >= 22 is required (declared ${targetNodeVersion})`);
  } else if (targetSemver && compareSemver(currentSemver, targetSemver) < 0) {
    add('warn', 'node', `${process.versions.node} works (>= 22), below declared ${targetNodeVersion}`);
  } else {
    add('ok', 'node', process.versions.node);
  }

  // 3. System prerequisite tools (npm, git, tar).
  const npmVersion = commandExistsAndVersion('npm', ['--version'], env);
  const needsNpm = !options.skipNpm || (options.withCli?.some((c) => c === 'codex' || c === 'dsh') ?? false) || Boolean(options.withFeishu);
  if (npmVersion) add('ok', 'npm', npmVersion);
  else add(needsNpm ? 'fail' : 'info', 'npm', 'npm not found on PATH');

  const tarVersion = commandExistsAndVersion('tar', ['--version'], env);
  if (tarVersion) add('ok', 'tar', tarVersion);
  else add('info', 'tar', 'tar not found on PATH (fallback to git clone if Hub needs download)');

  const gitVersion = commandExistsAndVersion('git', ['--version'], env);
  if (gitVersion) add('ok', 'git', gitVersion);
  else add('info', 'git', 'git not found on PATH (tarball download does not require git)');

  // 4. Data directory writability.
  if (options.checkOnly) {
    const probe = nearestExistingParent(dataDir);
    try {
      accessSync(probe, constants.R_OK | constants.W_OK | constants.X_OK);
      if (existsSync(dataDir) && (lstatSync(dataDir).isSymbolicLink() || !lstatSync(dataDir).isDirectory())) {
        add('fail', 'data dir', `${dataDir} exists but is not a plain directory`);
      } else {
        add('ok', 'data dir', `${dataDir} writable via ${probe}`);
      }
    } catch {
      add('fail', 'data dir', `${dataDir} is not writable (parent ${probe})`);
    }
  } else {
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      accessSync(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
      add('ok', 'data dir', `${dataDir} ready (mode 0700)`);
    } catch (err) {
      add('fail', 'data dir', `${dataDir} setup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. Inspect or repair the workspace, then exercise the installed capabilities.
  const webIndex = resolveWebIndex(repoRoot, env);
  const needWebBuild = !options.skipWebBuild && (
    options.repair || options.forceWebBuild || options.rebuild || !existsSync(webIndex)
  );
  const requireLegacySqlite = options.requireLegacySqlite || env.PATRICK_SQLITE_DRIVER === 'better-sqlite3';
  let viteBinPath;
  let lockDigest;
  if (options.skipNpm) {
    add('info', 'npm deps', 'skipped (--skip-npm)');
  } else {
    try {
      const inspection = inspectWorkspaceDeps(repoRoot, { needWebBuild });
      if (options.checkOnly) {
        if (!inspection.ok) throw new Error(`${inspection.problems.join('; ')}; run npm run setup`);
        add('ok', 'npm deps', 'workspace dependencies ready');
      } else {
        const beforeInstall = readLockDigest(repoRoot);
        const shouldInstall = options.repair || options.forceWorkspaceInstall || !inspection.ok;
        if (beforeInstall || shouldInstall) rmSync(join(repoRoot, LOCK_FINGERPRINT), { force: true });
        if (shouldInstall) {
          const args = installWorkspace(repoRoot, env, {
            offline: options.offline,
            hasLock: beforeInstall !== null,
            allowFallback: !requireLegacySqlite,
            reportWarning: (detail) => add('warn', 'npm deps', detail),
          });
          const installed = inspectWorkspaceModules(repoRoot, needWebBuild);
          if (installed.problems.length) throw new Error(installed.problems.join('; '));
          viteBinPath = installed.viteBinPath;
          add('ok', 'npm deps', `installed via npm ${args.join(' ')}`);
        } else {
          viteBinPath = inspection.viteBinPath;
          add('ok', 'npm deps', 'workspace dependencies ready');
        }
        lockDigest = readLockDigest(repoRoot);
        if (beforeInstall && lockDigest !== beforeInstall) throw new Error('package-lock.json changed during dependency installation');
        verifyWorkspaceCapabilities(repoRoot, env);
      }
    } catch (err) {
      add('fail', 'npm deps', err instanceof Error ? err.message : String(err));
    }
  }

  // 6. Build the workbench directly with Vite, without relying on npm bin links.
  if (options.skipWebBuild) {
    add('info', 'web build', 'skipped (--skip-web-build)');
  } else if (options.checkOnly || !needWebBuild) {
    if (existsSync(webIndex)) add('ok', 'web build', webIndex);
    else add('fail', 'web build', `${webIndex} missing; run npm run setup`);
  } else if (!results.some((r) => r.level === 'fail' && r.name === 'npm deps')) {
    try {
      // --skip-npm skips installation, not an explicitly requested web build.
      const bin = viteBinPath ?? resolveWebBuildDeps(repoRoot);
      const args = [bin, 'build'];
      if (env.PATRICK_WEB_DIST?.trim()) args.push('--outDir', dirname(webIndex));
      const result = captureCommand(process.execPath, args, join(repoRoot, 'apps/web'), env);
      if (result.error || result.status !== 0) throw new Error(commandFailure(process.execPath, args, result));
      verifyWebBuild(webIndex);
      add('ok', 'web build', `built ${webIndex}`);
    } catch (err) {
      add('fail', 'web build', err instanceof Error ? err.message : String(err));
    }
  }

  const nodeSqliteError = testNodeSqliteFts5(repoRoot, env);
  if (nodeSqliteError) add('fail', 'node:sqlite', `built-in SQLite unavailable (${nodeSqliteError})`);
  else add('ok', 'node:sqlite', 'built-in SQLite + FTS5(trigram) ready');

  if (!options.skipNpm) {
    try {
      const storageRequire = createRequire(join(repoRoot, 'packages/storage/package.json'));
      const legacyPresent = storageRequire.resolve.paths('better-sqlite3')
        .some((dir) => existsSync(join(dir, 'better-sqlite3')));
      if (requireLegacySqlite || legacyPresent) {
        let sqliteError = testBetterSqlite3Subprocess(repoRoot, env);
        if (!options.checkOnly && ((sqliteError && requireLegacySqlite) || (legacyPresent && options.rebuild))
            && !results.some((r) => r.level === 'fail' && r.name === 'npm deps')) {
          const args = ['rebuild', 'better-sqlite3'];
          if (options.offline) args.push('--offline');
          const rebuild = captureCommand('npm', args, repoRoot, env);
          if (rebuild.error || rebuild.status !== 0) throw new Error(commandFailure('npm', args, rebuild));
          sqliteError = testBetterSqlite3Subprocess(repoRoot, env);
        }
        if (!sqliteError) add('ok', 'better-sqlite3', 'legacy native SQLite compat module loads cleanly');
        else if (requireLegacySqlite) add('fail', 'better-sqlite3', sqliteError);
        else add('warn', 'better-sqlite3', `legacy compat module unavailable (${sqliteError}); built-in node:sqlite remains active`);
      }
    } catch (err) {
      add('fail', 'better-sqlite3', err instanceof Error ? err.message : String(err));
    }
  }

  if (lockDigest && results.every((r) => r.level !== 'fail')) {
    try {
      if (readLockDigest(repoRoot) !== lockDigest) throw new Error('package-lock.json changed during capability checks');
      writeLockFingerprint(repoRoot, lockDigest);
    } catch (err) {
      add('fail', 'npm deps', err instanceof Error ? err.message : String(err));
    }
  }

  // 7. Pinned agent-autoloop Hub.
  let hubResult = null;
  if (options.skipHub) {
    add('info', 'autoloop hub', 'skipped (--skip-hub / external hub configured)');
  } else {
    try {
      hubResult = await ensurePinnedAutoloopHub({
        repoRoot,
        dataDir,
        checkOnly: options.checkOnly,
        offline: options.offline,
        rebuild: options.rebuild,
        hubSource: options.hubSource,
        hubTarballUrl: options.hubTarballUrl,
        hubRepoUrl: options.hubRepoUrl,
        env,
      });
      if (hubResult.ok) {
        add('ok', 'autoloop hub', `${hubResult.source} (${hubResult.commit.slice(0, 12)}, ${hubResult.method})`);
      } else {
        add('fail', 'autoloop hub', hubResult.error || 'pinned hub missing or corrupted');
      }
    } catch (err) {
      add('fail', 'autoloop hub', err instanceof Error ? err.message : String(err));
    }
  }

  // 8. Optional CLI & Feishu packages.
  if ((options.withCli && options.withCli.length > 0) || options.withFeishu) {
    try {
      const toolsResult = await ensureManagedToolPackages({
        repoRoot,
        dataDir,
        checkOnly: options.checkOnly,
        offline: options.offline,
        rebuild: options.rebuild,
        withCli: options.withCli,
        withFeishu: options.withFeishu,
        packageSpecOverrides: options.packageSpecOverrides,
        captureOutput,
        env,
      });
      for (const r of toolsResult.results) add(r.level, r.name, r.detail);
    } catch (err) {
      add('fail', 'managed tools', err instanceof Error ? err.message : String(err));
    }
  }

  const ok = results.every((r) => r.level !== 'fail');
  return {
    ok,
    checkOnly: Boolean(options.checkOnly),
    dataDir,
    toolsBin: resolveManagedToolsBin(dataDir),
    hubSource: hubResult?.ok ? hubResult.source : null,
    results,
  };
}

function formatHelpText() {
  return [
    'Usage: node scripts/install-deps.mjs [options]',
    '',
    'Checks and installs PAtrick runtime dependencies on the local host (no Docker/Lima required).',
    '',
    'Options:',
    '  --check, --check-only      Read-only dependency audit (writes nothing)',
    '  --data-dir <dir>           Target PAtrick data dir (default: PATRICK_DATA_DIR or ~/.patrick/local)',
    '  --skip-npm                 Skip workspace npm dependencies and native addon checks',
    '  --repair                   Reinstall workspace dependencies and rebuild the web workbench',
    '  --skip-web-build           Skip building apps/web/dist',
    '  --with-hub                 Download and verify optional legacy agent-autoloop Hub',
    '  --skip-hub                 Skip Hub download (default for embedded engine)',
    '  --rebuild                  Rebuild native SQLite addon, web dist, and tools',
    '  --with-cli <list>          Comma-separated CLIs to ensure (codex,grok,dsh)',
    '  --with-feishu              Install optional @larksuiteoapi/node-sdk under <data-dir>/tools',
    '  --offline                  Use only local caches; fail instead of downloading',
    '  --hub-source <dir>         Verify and copy pinned agent-autoloop from a local checkout',
    '  --hub-tarball-url <url>    Override agent-autoloop tarball URL',
    '  --hub-repo <url>           Override agent-autoloop Git repository URL',
    '  --json                     Print structured JSON output',
    '  --quiet-on-ok              Suppress output unless warnings or failures occur',
    '  --help, -h                 Show this help text',
  ].join('\n');
}

export function reportDependencyProblems(summary) {
  for (const { level, name, detail } of summary.results) {
    if (level === 'warn' || level === 'fail') {
      process.stderr.write(`[${level === 'fail' ? 'FAIL' : 'warn'}] ${name}: ${detail}\n`);
    }
  }
}

function formatSummaryText(summary) {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', info: 'info' };
  const lines = [`PAtrick dependency ${summary.checkOnly ? 'check' : 'setup'} (native host, no Docker/Lima)`, ''];
  for (const r of summary.results) {
    lines.push(`[${mark[r.level] ?? r.level}] ${r.name}: ${r.detail}`);
  }
  const failed = summary.results.filter((r) => r.level === 'fail').length;
  lines.push('', summary.ok ? 'Result: OK' : `Result: ${failed} failure(s)`);
  return lines.join('\n');
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
})();

if (isEntrypoint) {
  try {
    const parsed = parseInstallDepsArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(`${formatHelpText()}\n`);
    } else {
      const summary = await runDependencyInstall(parsed);
      if (parsed.json) {
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } else if (!parsed.quietOnOk || !summary.ok) {
        process.stdout.write(`${formatSummaryText(summary)}\n`);
      } else {
        reportDependencyProblems(summary);
      }
      process.exitCode = summary.ok ? 0 : 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`setup error: ${message}\n`);
    process.exitCode = 1;
  }
}
