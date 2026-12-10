import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Usage } from '../../../domain/src/budget.js';
import type { RunGrant } from '../../../domain/src/delegation.js';
import type { ExecutorRuntime } from '../admission.js';
import { runClosed, runCommand, type ClosedProcess } from '../command.js';
import { startHarnessRpcServer, type HarnessRpcInput } from '../harness-rpc.js';
import { bundleFingerprint, canonicalJson, evidenceSha256 } from '../hash.js';
import { processTreeStopped, stopProcessTreeAndWait } from '../process-tree.js';
import type { BackendId, ConsultationSubject, ResumeProbe, TerminalParse, WorkSubject } from '../types.js';
import {
  completedRun,
  parseTerminal,
  runAttempt,
  type AttemptInvocation,
  type AttemptLauncher,
  type FrozenRun,
  type RunReceipt,
} from '../wrapper.js';
import { versionCommand } from './capability.js';
import { codexInvocation, installCodexBundle, modelRouteFromEnv, type ModelRoute } from './codex.js';
import {
  dshBundleDir,
  dshInvocation,
  installDshPatch,
  installDshProfile,
  LOCKED_DSH_VERSION,
} from './dsh.js';
import { grokInvocation, installGrokProfile } from './grok.js';
import { DEFAULT_HTTP_LLM_PRICING, estimateHttpLlmCostMicros, type HttpLlmPricing } from './http-llm.js';

export type LocalCliAuthMode = 'auto' | 'reuse-local-auth' | 'model-route';

export type LocalCliDetection = {
  backend: BackendId;
  command: string;
  installed: boolean;
  version: string | null;
  error: string | null;
  installGuide: string;
};

export const LOCAL_CLI_INSTALL_GUIDES: Readonly<Record<BackendId, string>> = Object.freeze({
  codex:
    'Install Codex CLI (`npm install -g @openai/codex`), then sign in via `codex login` or set PATRICK_MODEL_BASE_URL, PATRICK_MODEL_ID, and PATRICK_MODEL_TOKEN.',
  grok:
    'Install Grok CLI so `grok` is available on PATH, then authenticate locally or set PATRICK_MODEL_BASE_URL, PATRICK_MODEL_ID, and PATRICK_MODEL_TOKEN.',
  dsh:
    `Install DeepSeek Shell (\`dsh\` ${LOCKED_DSH_VERSION}) so \`dsh\` is available on PATH, then authenticate locally or set PATRICK_MODEL_BASE_URL, PATRICK_MODEL_ID, and PATRICK_MODEL_TOKEN.`,
});

const LOCAL_AUTH_FILES: Readonly<Record<BackendId, readonly string[]>> = Object.freeze({
  codex: ['auth.json', '.credentials.json'],
  grok: ['auth.json', 'credentials.json', 'token.json'],
  dsh: ['auth.json', 'credentials.json', 'session-auth.json', '.credentials.yaml'],
});

const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 180_000;
const DEFAULT_DETECT_TIMEOUT_MS = 5_000;

export type LocalDirectExecutorOptions = {
  /** Base host environment inherited by CLI subprocesses (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Optional binary path overrides per CLI backend (useful for custom installs or tests). */
  commands?: Partial<Record<BackendId, string>>;
  /** Optional parent directory for ephemeral isolated *_HOME and task cwd directories. */
  tempRoot?: string;
  /** Optional explicit user home overrides per backend when reusing local login state. */
  sourceHomes?: Partial<Record<BackendId, string>>;
  /** Default execution timeout in milliseconds (defaults to 180000). */
  defaultTimeoutMs?: number;
  /** Grace period in ms between SIGTERM and SIGKILL when stopping a process tree. */
  killGraceMs?: number;
  /** Whether to expose extended read-only Harness MCP tools (defaults to true). */
  extendedTools?: boolean;
};

export type LocalDirectHarnessConfig =
  | { kind: 'start'; input: HarnessRpcInput }
  | { kind: 'endpoint'; url: string; token: string };

export type LocalDirectAttemptInput = {
  backend: BackendId;
  subject: WorkSubject | ConsultationSubject;
  grant: RunGrant;
  runtime: ExecutorRuntime & { assertCurrent?(): void; dataDomain?: string };
  ledgerDir: string;
  prompt?: string;
  /** Optional caller-managed working directory (required for delivery plan.md outputs). */
  cwd?: string;
  /** Optional pre-existing isolated home directory (e.g. for resume). */
  home?: string;
  /** Keep ephemeral home directory on disk after completion (defaults to false). */
  keepHome?: boolean;
  sessionId?: string | null;
  resume?: ResumeProbe | null;
  deliveryPlan?: FrozenRun['deliveryPlan'];
  /** Subscription mode uses `null` (default); metered routes pass `paid`. */
  paid?: FrozenRun['paid'];
  /** Whether default CLI usage settlement uses metered variable micros or fixed reserved quote (defaults to 'variable'). */
  billingMode?: 'variable' | 'fixed';
  authMode?: LocalCliAuthMode;
  route?: ModelRoute | null;
  /** Optional explicit API token value for `route.tokenEnv` when not already in env. */
  routeToken?: string;
  harness?: LocalDirectHarnessConfig | null;
  extendedTools?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onSpawn?: (pid: number) => void;
  /** Optional metered usage resolver; defaults to deterministic token-based usage when paid !== null. */
  resolveUsage?: (ctx: {
    permit: Readonly<{ reservationId: string; callId: string }>;
    terminal: ClosedProcess;
    parsed: TerminalParse;
  }) => Usage | null;
  pricing?: HttpLlmPricing;
};

export type LocalDirectExecutionResult = {
  backend: BackendId;
  mode: 'reuse-local-auth' | 'model-route';
  version: string | null;
  receipt: RunReceipt;
  parsed: TerminalParse;
  terminal: ClosedProcess | null;
  home: string;
  cwd: string;
  configHash: string;
  processTreeStopped: boolean;
  error: string | null;
  installGuide: string | null;
};

export type LocalDirectPromptInput = {
  backend: BackendId;
  prompt: string;
  cwd?: string;
  home?: string;
  keepHome?: boolean;
  resumeSession?: string | null;
  authMode?: LocalCliAuthMode;
  route?: ModelRoute | null;
  routeToken?: string;
  harness?: LocalDirectHarnessConfig | null;
  extendedTools?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onSpawn?: (pid: number) => void;
};

export type LocalDirectPromptResult = {
  backend: BackendId;
  mode: 'reuse-local-auth' | 'model-route';
  version: string | null;
  completed: boolean;
  parsed: TerminalParse;
  terminal: ClosedProcess | null;
  home: string;
  cwd: string;
  configHash: string;
  processTreeStopped: boolean;
  error: string | null;
  installGuide: string | null;
};

export function envWithManagedToolsPath(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = baseEnv.HOME?.trim() || homedir();
  const dataDir = baseEnv.PATRICK_DATA_DIR?.trim() || join(home, '.patrick', 'local');
  const candidates = [join(resolve(dataDir), 'tools', 'node_modules', '.bin')];
  if (process.platform !== 'win32') {
    // Preserve Node's implicit search path when the caller omits PATH.
    if (baseEnv.PATH === undefined) candidates.push('/usr/bin', '/bin');
    const nvmDir = baseEnv.NVM_DIR?.trim() || join(home, '.nvm');
    const brewPrefix = baseEnv.HOMEBREW_PREFIX?.trim();
    candidates.push(
      dirname(process.execPath),
      baseEnv.NVM_BIN?.trim() ?? '',
      join(home, '.local', 'bin'),
      join(home, '.grok', 'bin'),
      ...nvmBinDirs(nvmDir),
      brewPrefix ? join(brewPrefix, 'bin') : '',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      join(home, '.linuxbrew', 'bin'),
      join(home, 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.bun', 'bin'),
    );
  }

  const currentPath = baseEnv.PATH ?? '';
  const entries = currentPath ? currentPath.split(delimiter) : [];
  const inheritedCount = entries.length;
  const seen = new Set(entries);
  for (const dir of candidates) {
    if (!isAbsolute(dir) || dir.includes(delimiter) || seen.has(dir) || !existsSync(dir)) continue;
    entries.push(dir);
    seen.add(dir);
  }
  return entries.length === inheritedCount ? baseEnv : { ...baseEnv, PATH: entries.join(delimiter) };
}

function nvmBinDirs(nvmDir: string): string[] {
  if (!isAbsolute(nvmDir)) return [];
  const versionsDir = join(nvmDir, 'versions', 'node');
  let versions: string[];
  try {
    versions = readdirSync(versionsDir);
  } catch {
    versions = [];
  }
  return [
    join(nvmDir, 'current', 'bin'),
    ...versions.filter((version) => /^v\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((version) => join(versionsDir, version, 'bin')),
  ];
}

export async function detectLocalCli(
  backend: BackendId,
  options: {
    command?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<LocalCliDetection> {
  const spec = versionCommand(backend);
  const command = options.command?.trim() || spec.command;
  const result = await runCommand(command, spec.args, options.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS, {
    env: envWithManagedToolsPath(options.env ?? process.env),
    signal: options.signal,
  });
  const versionLine = firstLine(result.stdout) || firstLine(result.stderr);
  const installed = result.exitCode === 0 && result.error === null && versionLine.length > 0;
  return {
    backend,
    command: `${command} ${spec.args.join(' ')}`,
    installed,
    version: installed ? versionLine : null,
    error: installed ? null : (result.error ?? (result.exitCode !== 0 ? `exit ${String(result.exitCode)}` : 'empty version output')),
    installGuide: LOCAL_CLI_INSTALL_GUIDES[backend],
  };
}

export function detectAllLocalClis(options: {
  commands?: Partial<Record<BackendId, string>>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<LocalCliDetection[]> {
  return Promise.all((['codex', 'grok', 'dsh'] as const).map((backend) =>
    detectLocalCli(backend, {
      command: options.commands?.[backend],
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    })));
}

export class LocalDirectExecutor {
  private readonly env: NodeJS.ProcessEnv;
  private readonly commands: Partial<Record<BackendId, string>>;
  private readonly tempRoot: string;
  private readonly sourceHomes: Partial<Record<BackendId, string>>;
  private readonly defaultTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly extendedTools: boolean;

  constructor(options: LocalDirectExecutorOptions = {}) {
    this.env = options.env ?? process.env;
    this.commands = { ...(options.commands ?? {}) };
    this.tempRoot = options.tempRoot ?? tmpdir();
    this.sourceHomes = { ...(options.sourceHomes ?? {}) };
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? 400;
    this.extendedTools = options.extendedTools ?? true;
  }

  detect(backend: BackendId, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<LocalCliDetection> {
    return detectLocalCli(backend, {
      command: this.commands[backend],
      env: this.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  }

  detectAll(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<LocalCliDetection[]> {
    return detectAllLocalClis({
      commands: this.commands,
      env: this.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  }

  async executeAttempt(input: LocalDirectAttemptInput): Promise<LocalDirectExecutionResult> {
    const detection = await this.detect(input.backend, { signal: input.signal });
    const resolvedAuth = this.resolveAuth(input.authMode ?? 'auto', input.route);

    if (!detection.installed) {
      const fallbackHome = input.home ?? join(this.tempRoot, `missing-${input.backend}`);
      const fallbackCwd = input.cwd ?? this.tempRoot;
      const receipt = await runAttempt(
        {
          backend: input.backend,
          subject: input.subject,
          home: fallbackHome,
          config_hash: evidenceSha256('cli-missing'),
          cwd: fallbackCwd,
          session_id: input.sessionId ?? null,
          bundle_present: false,
          controller: 'run',
          resume: input.resume ?? null,
          ledger_dir: input.ledgerDir,
          paid: null,
          deliveryPlan: input.deliveryPlan,
          prompt: input.prompt,
        },
        input.grant,
        input.runtime,
      );
      return {
        backend: input.backend,
        mode: resolvedAuth.mode,
        version: null,
        receipt,
        parsed: parseTerminal(input.backend, ''),
        terminal: null,
        home: fallbackHome,
        cwd: fallbackCwd,
        configHash: evidenceSha256('cli-missing'),
        processTreeStopped: true,
        error: `CLI ${input.backend} not available: ${detection.error ?? 'not installed'}`,
        installGuide: detection.installGuide,
      };
    }

    const prepared = await this.prepareEnvironment({
      backend: input.backend,
      home: input.home,
      cwd: input.cwd,
      keepHome: input.keepHome,
      authMode: resolvedAuth.mode,
      route: resolvedAuth.route,
      harness: input.harness,
      extendedTools: input.extendedTools ?? this.extendedTools,
    });

    const state: { terminal: ClosedProcess | null; pid: number | null } = {
      terminal: null,
      pid: null,
    };

    try {
      const snapshot: FrozenRun = {
        backend: input.backend,
        subject: input.subject,
        home: prepared.home,
        config_hash: prepared.configHash,
        cwd: prepared.cwd,
        session_id: input.sessionId ?? null,
        bundle_present: prepared.bundlePresent,
        controller: 'run',
        resume: input.resume ?? null,
        ledger_dir: input.ledgerDir,
        paid: input.paid ?? null,
        deliveryPlan: input.deliveryPlan,
        prompt: input.prompt,
      };

      const launch: AttemptLauncher = async (invocation, control) => {
        control.assertAllowed();
        if (input.backend === 'grok' && input.prompt !== undefined) {
          writeGrokPromptFile(invocation, input.prompt);
        }
        const childEnv = this.buildChildEnv(invocation.env, resolvedAuth.route, input.routeToken);
        const command = this.commands[input.backend]?.trim() || invocation.command;
        const terminal = await runClosed(command, invocation.args, {
          cwd: invocation.cwd,
          env: childEnv,
          pipeStdin: invocation.pipeStdin,
          stdinText: invocation.stdinText,
          timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
          signal: input.signal,
          killGraceMs: this.killGraceMs,
          onSpawn: (pid) => {
            state.pid = pid;
            input.onSpawn?.(pid);
          },
          onStdout: input.onStdout,
          onStderr: input.onStderr,
        });
        state.terminal = terminal;
        if (state.pid !== null && !processTreeStopped(state.pid)) {
          await stopProcessTreeAndWait(state.pid, this.killGraceMs);
        }
        const parsed = parseTerminal(input.backend, terminal.stdout);
        let usage: Usage | null = null;
        if (control.permit && input.paid) {
          if (input.resolveUsage) {
            usage = input.resolveUsage({ permit: control.permit, terminal, parsed });
          } else {
            usage = buildCliUsageReceipt({
              backend: input.backend,
              permit: control.permit,
              reservedMicros: input.paid.call.amountMicros,
              billingMode: input.billingMode ?? 'variable',
              terminal,
              parsed,
              pricing: input.pricing,
            });
          }
        }
        return { terminal, usage };
      };

      const receipt = await runAttempt(snapshot, input.grant, {
        ...input.runtime,
        launch,
      });

      const treeStopped = state.pid === null ? true : processTreeStopped(state.pid);
      const parsed = parseTerminal(input.backend, state.terminal?.stdout ?? '');
      return {
        backend: input.backend,
        mode: resolvedAuth.mode,
        version: detection.version,
        receipt,
        parsed,
        terminal: state.terminal,
        home: prepared.home,
        cwd: prepared.cwd,
        configHash: prepared.configHash,
        processTreeStopped: treeStopped,
        error: state.terminal?.error ?? null,
        installGuide: null,
      };
    } finally {
      if (state.pid !== null && !processTreeStopped(state.pid)) {
        await stopProcessTreeAndWait(state.pid, this.killGraceMs);
      }
      await prepared.cleanup();
    }
  }

  async runPrompt(input: LocalDirectPromptInput): Promise<LocalDirectPromptResult> {
    const detection = await this.detect(input.backend, { signal: input.signal });
    const resolvedAuth = this.resolveAuth(input.authMode ?? 'auto', input.route);
    if (!detection.installed) {
      return {
        backend: input.backend,
        mode: resolvedAuth.mode,
        version: null,
        completed: false,
        parsed: parseTerminal(input.backend, ''),
        terminal: null,
        home: input.home ?? '',
        cwd: input.cwd ?? '',
        configHash: evidenceSha256('cli-missing'),
        processTreeStopped: true,
        error: `CLI ${input.backend} not available: ${detection.error ?? 'not installed'}`,
        installGuide: detection.installGuide,
      };
    }

    const prepared = await this.prepareEnvironment({
      backend: input.backend,
      home: input.home,
      cwd: input.cwd,
      keepHome: input.keepHome,
      authMode: resolvedAuth.mode,
      route: resolvedAuth.route,
      harness: input.harness,
      extendedTools: input.extendedTools ?? this.extendedTools,
    });

    let spawnedPid: number | null = null;
    try {
      const invocation = directInvocation(input.backend, prepared.home, prepared.cwd, input.prompt, input.resumeSession ?? null);
      if (input.backend === 'grok') {
        writeGrokPromptFile(invocation, input.prompt);
      }
      const childEnv = this.buildChildEnv(invocation.env, resolvedAuth.route, input.routeToken);
      const command = this.commands[input.backend]?.trim() || invocation.command;
      const terminal = await runClosed(command, invocation.args, {
        cwd: invocation.cwd,
        env: childEnv,
        pipeStdin: invocation.pipeStdin,
        stdinText: invocation.stdinText,
        timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
        signal: input.signal,
        killGraceMs: this.killGraceMs,
        onSpawn: (pid) => {
          spawnedPid = pid;
          input.onSpawn?.(pid);
        },
        onStdout: input.onStdout,
        onStderr: input.onStderr,
      });
      if (spawnedPid !== null && !processTreeStopped(spawnedPid)) {
        await stopProcessTreeAndWait(spawnedPid, this.killGraceMs);
      }
      const parsed = parseTerminal(input.backend, terminal.stdout);
      const completed = completedRun({
        closed: terminal.closed,
        drained: terminal.drained,
        exitCode: terminal.exitCode,
        finalCount: parsed.finalCount,
        completed: parsed.completed,
        outputsValid: prepared.bundlePresent && parsed.outputsValid,
      }) && parsed.usage !== null;
      return {
        backend: input.backend,
        mode: resolvedAuth.mode,
        version: detection.version,
        completed,
        parsed,
        terminal,
        home: prepared.home,
        cwd: prepared.cwd,
        configHash: prepared.configHash,
        processTreeStopped: spawnedPid === null ? true : processTreeStopped(spawnedPid),
        error: terminal.error,
        installGuide: null,
      };
    } finally {
      if (spawnedPid !== null && !processTreeStopped(spawnedPid)) {
        await stopProcessTreeAndWait(spawnedPid, this.killGraceMs);
      }
      await prepared.cleanup();
    }
  }

  private resolveAuth(
    requested: LocalCliAuthMode,
    explicitRoute: ModelRoute | null | undefined,
  ): { mode: 'reuse-local-auth' | 'model-route'; route: ModelRoute | null } {
    if (requested === 'reuse-local-auth') {
      return { mode: 'reuse-local-auth', route: null };
    }
    const route = explicitRoute !== undefined ? explicitRoute : modelRouteFromEnv(this.env);
    if (requested === 'model-route') {
      if (!route) throw new Error('LOCAL_CLI_MODEL_ROUTE_MISSING');
      return { mode: 'model-route', route };
    }
    return route ? { mode: 'model-route', route } : { mode: 'reuse-local-auth', route: null };
  }

  private buildChildEnv(
    invocationEnv: Readonly<Record<string, string>>,
    route: ModelRoute | null,
    routeToken?: string,
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...envWithManagedToolsPath(this.env), ...invocationEnv };
    if (route && routeToken) {
      env[route.tokenEnv] = routeToken;
    }
    return env;
  }

  private async prepareEnvironment(input: {
    backend: BackendId;
    home?: string;
    cwd?: string;
    keepHome?: boolean;
    authMode: 'reuse-local-auth' | 'model-route';
    route: ModelRoute | null;
    harness?: LocalDirectHarnessConfig | null;
    extendedTools: boolean;
  }): Promise<{
    home: string;
    cwd: string;
    configHash: string;
    bundlePresent: boolean;
    cleanup: () => Promise<void>;
  }> {
    mkdirSync(this.tempRoot, { recursive: true });
    const ownedHome = !input.home;
    const home = input.home
      ? (mkdirSync(input.home, { recursive: true, mode: 0o700 }), resolve(input.home))
      : mkdtempSync(join(this.tempRoot, `patrick-${input.backend}-home-`));

    const ownedCwd = !input.cwd;
    const cwd = input.cwd
      ? (mkdirSync(input.cwd, { recursive: true, mode: 0o700 }), resolve(input.cwd))
      : mkdtempSync(join(this.tempRoot, `patrick-${input.backend}-cwd-`));

    let startedRpc: { url: string; token: string; close(): Promise<void> } | null = null;
    try {
      let rpcEndpoint: { url: string; token: string } | null = null;
      if (input.harness?.kind === 'start') {
        startedRpc = await startHarnessRpcServer(input.harness.input);
        rpcEndpoint = { url: startedRpc.url, token: startedRpc.token };
      } else if (input.harness?.kind === 'endpoint') {
        rpcEndpoint = { url: input.harness.url, token: input.harness.token };
      }

      if (input.authMode === 'reuse-local-auth') {
        this.copyLocalAuthFiles(input.backend, home);
      }

      const routeForConfig = input.authMode === 'model-route' ? input.route : null;
      let bundleDir: string;
      const configFiles: string[] = [];

      if (input.backend === 'codex') {
        installCodexBundle(home, routeForConfig, rpcEndpoint, { extendedTools: input.extendedTools });
        bundleDir = join(home, 'bundle');
        configFiles.push(join(home, 'config.toml'));
      } else if (input.backend === 'grok') {
        installGrokProfile(home, routeForConfig, rpcEndpoint, { extendedTools: input.extendedTools });
        bundleDir = join(home, 'bundle');
        configFiles.push(join(home, 'config.toml'));
      } else {
        const overlay = installDshProfile(home);
        installDshPatch(home, routeForConfig, rpcEndpoint, {
          extendedTools: input.extendedTools,
          localModelHome: input.authMode === 'reuse-local-auth' ? this.resolveSourceHome('dsh') : null,
        });
        bundleDir = dshBundleDir(home);
        configFiles.push(overlay.path, join(home, 'profiles', 'headless', 'cordis.patch.yml'));
      }

      const bundle = bundleFingerprint(bundleDir);
      const bundlePresent = rpcEndpoint === null && input.backend !== 'dsh' ? true : bundle.present;
      const configBody = configFiles
        .filter((file) => existsSync(file))
        .map((file) => `${file}\0${readFileSync(file, 'utf8')}`)
        .join('\0');
      const configHash = evidenceSha256(canonicalJson({
        backend: input.backend,
        mode: input.authMode,
        bundleHash: bundle.hash,
        configSha256: evidenceSha256(configBody),
      }));

      return {
        home,
        cwd,
        configHash,
        bundlePresent,
        async cleanup() {
          if (startedRpc) await startedRpc.close();
          if (ownedHome && !input.keepHome) rmSync(home, { recursive: true, force: true });
          if (ownedCwd && !input.keepHome) rmSync(cwd, { recursive: true, force: true });
        },
      };
    } catch (error) {
      if (startedRpc) await startedRpc.close().catch(() => {});
      if (ownedHome && !input.keepHome) rmSync(home, { recursive: true, force: true });
      if (ownedCwd && !input.keepHome) rmSync(cwd, { recursive: true, force: true });
      throw error;
    }
  }

  private copyLocalAuthFiles(backend: BackendId, targetHome: string): void {
    const sourceHome = this.resolveSourceHome(backend);
    if (!sourceHome || resolve(sourceHome) === resolve(targetHome) || !existsSync(sourceHome)) return;
    for (const filename of LOCAL_AUTH_FILES[backend]) {
      const sourcePath = join(sourceHome, filename);
      if (!existsSync(sourcePath)) continue;
      const info = lstatSync(sourcePath);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_AUTH_FILE_BYTES) continue;
      copyFileSync(sourcePath, join(targetHome, filename));
    }
  }

  private resolveSourceHome(backend: BackendId): string | null {
    const override = this.sourceHomes[backend];
    if (override) return override;
    const envVar = backend === 'codex' ? this.env.CODEX_HOME : backend === 'grok' ? this.env.GROK_HOME : this.env.DSH_HOME;
    if (envVar?.trim()) return envVar.trim();
    const userHome = this.env.HOME?.trim() || homedir();
    if (!userHome) return null;
    return join(userHome, `.${backend}`);
  }
}

export function createLocalDirectExecutor(options: LocalDirectExecutorOptions = {}): LocalDirectExecutor {
  return new LocalDirectExecutor(options);
}

function directInvocation(
  backend: BackendId,
  home: string,
  cwd: string,
  prompt: string,
  resumeSession: string | null,
): AttemptInvocation {
  if (backend === 'dsh') {
    const inv = dshInvocation(home, prompt);
    return { cwd, command: inv.command, args: inv.args, env: inv.env, pipeStdin: inv.stdin, stdinText: prompt };
  }
  if (backend === 'codex') {
    const inv = codexInvocation({ home, resumeSession, prompt });
    return {
      cwd,
      command: inv.command,
      args: [...inv.args, '-'],
      env: inv.env,
      pipeStdin: inv.stdin,
      stdinText: prompt,
    };
  }
  const inv = grokInvocation({ home, resumeSession, promptFile: join(cwd, 'prompt.txt') });
  return { cwd, command: inv.command, args: inv.args, env: inv.env, pipeStdin: inv.stdin };
}

function writeGrokPromptFile(invocation: AttemptInvocation, prompt: string): void {
  const index = invocation.args.indexOf('--prompt-file');
  const promptFile = index >= 0 && invocation.args[index + 1]
    ? invocation.args[index + 1]!
    : join(invocation.cwd, 'prompt.txt');
  writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
}

function buildCliUsageReceipt(input: {
  backend: BackendId;
  permit: Readonly<{ reservationId: string; callId: string }>;
  reservedMicros: number;
  billingMode: 'variable' | 'fixed';
  terminal: ClosedProcess;
  parsed: TerminalParse;
  pricing?: HttpLlmPricing;
}): Usage | null {
  if (!input.terminal.closed || !input.terminal.drained || input.terminal.error !== null) return null;
  if (!input.parsed.usage) return null;
  const estimated = estimateHttpLlmCostMicros(input.parsed.usage, input.pricing ?? DEFAULT_HTTP_LLM_PRICING);
  const amountMicros = input.billingMode === 'fixed'
    ? input.reservedMicros
    : Math.min(input.reservedMicros, Math.max(0, estimated));
  const digest = evidenceSha256(canonicalJson({
    kind: 'local-cli-usage-v1',
    backend: input.backend,
    reservation_id: input.permit.reservationId,
    call_id: input.permit.callId,
    session_id: input.parsed.sessionId,
    usage: input.parsed.usage,
    amount_micros: amountMicros,
  }));
  return {
    usage_id: `cli_${digest.slice(0, 32)}`,
    amount_micros: amountMicros,
    proof: `local-cli:${input.backend}:${digest}`,
  };
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const idx = trimmed.indexOf('\n');
  return (idx >= 0 ? trimmed.slice(0, idx) : trimmed).trim();
}
