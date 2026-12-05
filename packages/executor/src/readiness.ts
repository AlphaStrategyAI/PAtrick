import {
  buildHttpLlmHeaders,
  httpLlmConfigFromEnv,
  resolveHttpLlmModelsUrl,
  type HttpLlmConfig,
} from './backends/parse.js';
import { runCommand } from './command.js';
import { evidenceSha256 } from './hash.js';
import type { BackendId, LocalBackendId } from './types.js';

export type ExecutorReadiness = {
  backend: LocalBackendId;
  status: 'verified' | 'blocked';
  command: string;
  version: string | null;
  reason: string | null;
  observation: string;
  evidenceSha256: string;
  nextStep?: string | null;
  operations?: readonly ExecutorOperationReadiness[];
};

export type ExecutorOperationReadiness = {
  operation: string;
  mode: 'start' | 'resume';
  status: ExecutorReadiness['status'];
  reason: string | null;
};

export type ExecutorReadinessProbe = (
  scope: Readonly<{ accountId: string; dataDomain: string }>, signal?: AbortSignal,
) => Promise<ExecutorReadiness[]>;

export type LocalExecutorReadinessOptions = {
  env?: NodeJS.ProcessEnv;
  httpLlm?: HttpLlmConfig | null;
  /** Performs a lightweight GET /models reachability & auth check when http-llm is configured (default true). */
  checkHttpEndpoint?: boolean;
  fetch?: typeof fetch;
  commands?: Partial<Record<BackendId, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
};

const LOCAL_INSTALL_NEXT_STEPS: Readonly<Record<LocalBackendId, string>> = Object.freeze({
  'http-llm':
    'Set PATRICK_MODEL_BASE_URL, PATRICK_MODEL_ID, and PATRICK_MODEL_TOKEN (or OPENAI_API_KEY / ANTHROPIC_API_KEY).',
  codex:
    'Install Codex CLI (`npm install -g @openai/codex`), then run `codex login` or configure PATRICK_MODEL_* env vars.',
  grok:
    'Install Grok CLI on PATH, then authenticate locally or configure PATRICK_MODEL_* env vars.',
  dsh:
    'Install DeepSeek Shell (`dsh`) on PATH, then authenticate locally or configure PATRICK_MODEL_* env vars.',
});

export async function probeExecutorReadiness(): Promise<ExecutorReadiness[]> {
  const reason = 'native executor capability not verified';
  return (['codex', 'grok', 'dsh'] as const).map(backend => {
    const observation = `${backend}: ${reason}`;
    return { backend, status: 'blocked', command: backend, version: null, reason, observation,
      evidenceSha256: evidenceSha256(observation) };
  });
}

/**
 * Probes real local executor readiness for the direct HTTP LLM backend and
 * locally installed `codex`, `grok`, and `dsh` CLIs. Reports truthful
 * `verified` or `blocked` records with actionable next-step guidance.
 */
export async function probeLocalExecutorReadiness(
  options: LocalExecutorReadinessOptions = {},
): Promise<ExecutorReadiness[]> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 5000;
  const [httpRecord, ...cliRecords] = await Promise.all([
    probeLocalHttpLlm(env, options, timeoutMs),
    ...(['codex', 'grok', 'dsh'] as const).map((backend) =>
      probeLocalCliBackend(backend, env, options, timeoutMs)),
  ]);
  return [httpRecord, ...cliRecords];
}

export function createLocalExecutorReadinessProbe(
  options: Omit<LocalExecutorReadinessOptions, 'signal'> = {},
): ExecutorReadinessProbe {
  return (_scope, signal) => probeLocalExecutorReadiness({ ...options, signal });
}

async function probeLocalHttpLlm(
  env: NodeJS.ProcessEnv,
  options: LocalExecutorReadinessOptions,
  timeoutMs: number,
): Promise<ExecutorReadiness> {
  const config = options.httpLlm !== undefined ? options.httpLlm : httpLlmConfigFromEnv(env);
  if (!config) {
    const reason = 'http-llm not configured';
    const nextStep = LOCAL_INSTALL_NEXT_STEPS['http-llm'];
    const observation = `http-llm: ${reason}. Next step: ${nextStep}`;
    return {
      backend: 'http-llm',
      status: 'blocked',
      command: 'http-llm',
      version: null,
      reason,
      nextStep,
      observation,
      evidenceSha256: evidenceSha256(observation),
    };
  }

  const modelsUrl = resolveHttpLlmModelsUrl(config);
  const command = `${config.protocol} ${modelsUrl}`;
  const version = `${config.protocol}:${config.model}`;

  if (options.checkHttpEndpoint === false) {
    const observation = `http-llm: configured (${config.protocol}, model=${config.model}, endpoint check skipped)`;
    return {
      backend: 'http-llm',
      status: 'verified',
      command,
      version,
      reason: null,
      nextStep: null,
      observation,
      evidenceSha256: evidenceSha256(observation),
      operations: localOperations('http-llm'),
    };
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const headers = buildHttpLlmHeaders(config);
  delete headers['content-type'];
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(options.signal?.reason ?? new Error('aborted'));
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`timeout ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetchImpl(modelsUrl, { method: 'GET', headers, signal: controller.signal });
    await response.body?.cancel().catch(() => {});
    if (response.ok) {
      const observation = `http-llm: verified (${config.protocol}, model=${config.model}, HTTP ${response.status})`;
      return {
        backend: 'http-llm',
        status: 'verified',
        command,
        version,
        reason: null,
        nextStep: null,
        observation,
        evidenceSha256: evidenceSha256(observation),
        operations: localOperations('http-llm'),
      };
    }
    const reason = response.status === 401 || response.status === 403
      ? `authentication rejected (HTTP ${response.status})`
      : `endpoint probe returned HTTP ${response.status}`;
    const nextStep = response.status === 401 || response.status === 403
      ? 'Verify PATRICK_MODEL_TOKEN (or OPENAI_API_KEY / ANTHROPIC_API_KEY) and retry.'
      : `Verify PATRICK_MODEL_BASE_URL (${config.baseUrl}) is reachable and serves ${config.protocol}.`;
    const observation = `http-llm: ${reason}. Next step: ${nextStep}`;
    return {
      backend: 'http-llm',
      status: 'blocked',
      command,
      version: null,
      reason,
      nextStep,
      observation,
      evidenceSha256: evidenceSha256(observation),
    };
  } catch (error) {
    const reason = timedOut
      ? `endpoint probe timed out after ${timeoutMs}ms`
      : options.signal?.aborted
        ? 'endpoint probe aborted'
        : `endpoint unreachable (${redactSecret(error instanceof Error ? error.message : String(error), config.apiKey)})`;
    const nextStep = `Ensure PATRICK_MODEL_BASE_URL (${config.baseUrl}) is running and reachable, then retry.`;
    const observation = `http-llm: ${reason}. Next step: ${nextStep}`;
    return {
      backend: 'http-llm',
      status: 'blocked',
      command,
      version: null,
      reason,
      nextStep,
      observation,
      evidenceSha256: evidenceSha256(observation),
    };
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

async function probeLocalCliBackend(
  backend: BackendId,
  env: NodeJS.ProcessEnv,
  options: LocalExecutorReadinessOptions,
  timeoutMs: number,
): Promise<ExecutorReadiness> {
  const executable = options.commands?.[backend]?.trim() || backend;
  const command = `${executable} --version`;
  const result = await runCommand(executable, ['--version'], timeoutMs, { env, signal: options.signal });
  const version = firstLine(result.stdout) || firstLine(result.stderr);
  if (result.exitCode === 0 && result.error === null && version.length > 0) {
    const observation = `${backend}: verified (${version})`;
    return {
      backend,
      status: 'verified',
      command,
      version,
      reason: null,
      nextStep: null,
      observation,
      evidenceSha256: evidenceSha256(observation),
      operations: localOperations(backend),
    };
  }
  const detail = result.error?.includes('ENOENT')
    ? `${backend} CLI not installed`
    : (result.error ?? (result.exitCode !== 0 ? `exit ${String(result.exitCode)}` : 'empty version output'));
  const nextStep = LOCAL_INSTALL_NEXT_STEPS[backend];
  const observation = `${backend}: ${detail}. Next step: ${nextStep}`;
  return {
    backend,
    status: 'blocked',
    command,
    version: null,
    reason: detail,
    nextStep,
    observation,
    evidenceSha256: evidenceSha256(observation),
  };
}

function localOperations(backend: LocalBackendId): readonly ExecutorOperationReadiness[] {
  return [
    { operation: 'judge', mode: 'start', status: 'verified', reason: null },
    { operation: 'consult', mode: 'start', status: 'verified', reason: null },
    {
      operation: 'publish_pr',
      mode: 'start',
      status: backend === 'grok' ? 'blocked' : 'verified',
      reason: backend === 'grok' ? 'grok delivery plan unsupported' : null,
    },
  ];
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const idx = trimmed.indexOf('\n');
  return (idx >= 0 ? trimmed.slice(0, idx) : trimmed).trim();
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text.slice(0, 256);
  return text.split(secret).join('[REDACTED]').slice(0, 256);
}
