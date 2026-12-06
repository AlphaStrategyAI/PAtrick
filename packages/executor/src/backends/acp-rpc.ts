import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { classifyQuotaError } from '../quota.js';
import type { TokenUsage } from '../types.js';

export type StrictLfJsonlDecoder = {
  push(chunk: Buffer | Uint8Array): void;
  end(): void;
};

/**
 * Byte-level JSONL framing strictly on `0x0A` (`\n`).
 * Prevents corrupting JSON payloads containing U+2028 or U+2029 line/paragraph separators.
 */
export function createStrictLfJsonlDecoder(onLine: (line: string) => void): StrictLfJsonlDecoder {
  let pending: Buffer = Buffer.alloc(0);

  function emitFrame(frame: Buffer): void {
    const clean = frame.length > 0 && frame[frame.length - 1] === 0x0d
      ? frame.subarray(0, frame.length - 1)
      : frame;
    if (clean.length === 0) return;
    onLine(clean.toString('utf8'));
  }

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      pending = pending.length === 0 ? buf : Buffer.concat([pending, buf]);
      let newlineIdx = pending.indexOf(0x0a);
      while (newlineIdx >= 0) {
        const frame = pending.subarray(0, newlineIdx);
        pending = pending.subarray(newlineIdx + 1);
        emitFrame(frame);
        newlineIdx = pending.indexOf(0x0a);
      }
    },
    end() {
      if (pending.length > 0) {
        const tail = pending;
        pending = Buffer.alloc(0);
        emitFrame(tail);
      }
    },
  };
}

export type SubprocessBackendResult = {
  backend: 'pi-rpc' | 'acp' | 'command';
  text: string;
  usage: TokenUsage | null;
  exitCode: number | null;
  stderr: string;
  sessionId: string | null;
};

export type PiRpcOptions = {
  command?: string;
  args?: readonly string[];
  prompt: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  provider?: string;
  onPartial?: (delta: string) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('');
}

function extractUsageFromRecord(raw: unknown): TokenUsage | null {
  if (!isRecord(raw)) return null;
  const input = positiveInt(raw.input ?? raw.input_tokens ?? raw.prompt_tokens);
  const output = positiveInt(raw.output ?? raw.output_tokens ?? raw.completion_tokens);
  const cached = positiveInt(raw.cacheRead ?? raw.cache_read_tokens ?? raw.cached);
  if (input === 0 && output === 0 && cached === 0) return null;
  return { input, output, cached };
}

function setupAbortAndTimeout(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; isTimedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort(callerSignal?.reason ?? new Error('ABORTED'));
  if (callerSignal) {
    if (callerSignal.aborted) onCallerAbort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/** Runs an agent subprocess compatible with `pi --mode rpc` strictly framed by 0x0A LF JSONL. */
export async function runPiRpc(options: PiRpcOptions): Promise<SubprocessBackendResult> {
  const command = options.command?.trim() || 'pi';
  const args = options.args ? [...options.args] : ['--mode', 'rpc'];
  const timeoutMs = options.timeoutMs ?? 120_000;
  const guard = setupAbortAndTimeout(timeoutMs, options.signal);

  return await new Promise<SubprocessBackendResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let streamedText = '';
    let finalText = '';
    let usage: TokenUsage | null = null;
    let sessionId: string | null = null;
    let stderr = '';
    let rpcError: Error | null = null;
    let settled = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      guard.cleanup();
      reject(err);
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finishError(new Error(guard.isTimedOut() ? `PI_RPC_TIMEOUT after ${timeoutMs}ms` : 'PI_RPC_ABORTED'));
    };
    guard.signal.addEventListener('abort', onAbort, { once: true });

    const decoder = createStrictLfJsonlDecoder((line) => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(msg)) return;
      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'session' && typeof msg.sessionId === 'string') {
        sessionId = msg.sessionId;
      } else if (type === 'message_update' && isRecord(msg.assistantMessageEvent)) {
        const ev = msg.assistantMessageEvent;
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          streamedText += ev.delta;
          options.onPartial?.(ev.delta);
        }
      } else if (type === 'message_end' && isRecord(msg.message)) {
        if (msg.message.role === 'assistant') {
          const txt = extractTextFromContent(msg.message.content);
          if (txt) finalText = txt;
          const u = extractUsageFromRecord(msg.message.usage);
          if (u) usage = u;
          if (msg.message.stopReason === 'error') {
            const errText = typeof msg.message.errorMessage === 'string' ? msg.message.errorMessage : 'pi-rpc error';
            const quota = classifyQuotaError({ message: errText, provider: options.provider ?? 'pi-rpc' });
            rpcError = quota ?? new Error(errText);
          }
        }
      } else if (type === 'agent_end' && Array.isArray(msg.messages)) {
        for (const item of msg.messages) {
          if (isRecord(item) && item.role === 'assistant') {
            const txt = extractTextFromContent(item.content);
            if (txt) finalText = txt;
            const u = extractUsageFromRecord(item.usage);
            if (u) usage = u;
          }
        }
      } else if (type === 'response' && msg.success === false) {
        const errText = typeof msg.error === 'string' ? msg.error : 'pi-rpc response failed';
        const quota = classifyQuotaError({ message: errText, provider: options.provider ?? 'pi-rpc' });
        rpcError = quota ?? new Error(errText);
      } else if (type === 'error') {
        const errText = typeof msg.message === 'string' ? msg.message : (typeof msg.error === 'string' ? msg.error : 'pi-rpc error');
        const quota = classifyQuotaError({ message: errText, provider: options.provider ?? 'pi-rpc' });
        rpcError = quota ?? new Error(errText);
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => decoder.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      guard.signal.removeEventListener('abort', onAbort);
      finishError(err);
    });
    child.once('close', (code) => {
      guard.signal.removeEventListener('abort', onAbort);
      decoder.end();
      if (settled) return;
      settled = true;
      guard.cleanup();

      if (rpcError) {
        reject(rpcError);
        return;
      }
      const combinedError = stderr.trim();
      if (code !== 0) {
        const quota = classifyQuotaError({ message: combinedError, provider: options.provider ?? 'pi-rpc' });
        if (quota) {
          reject(quota);
          return;
        }
        reject(new Error(`PI_RPC_FAILED (exit ${String(code)}): ${combinedError || 'no stderr'}`));
        return;
      }

      resolve({
        backend: 'pi-rpc',
        text: finalText || streamedText,
        usage,
        exitCode: code,
        stderr: combinedError,
        sessionId,
      });
    });

    const reqId = `req-${randomUUID().slice(0, 8)}`;
    child.stdin?.write(`${JSON.stringify({ id: reqId, type: 'prompt', message: options.prompt })}\n`);
    child.stdin?.end();
  });
}

export type AcpStdioOptions = {
  command: string;
  args?: readonly string[];
  prompt: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  provider?: string;
  onPartial?: (delta: string) => void;
};

/** Executes a single prompt turn via ACP JSON-RPC 2.0 over stdio (`initialize` -> `session/new` -> `session/prompt`). */
export async function runAcpStdio(options: AcpStdioOptions): Promise<SubprocessBackendResult> {
  const args = options.args ? [...options.args] : [];
  const timeoutMs = options.timeoutMs ?? 120_000;
  const guard = setupAbortAndTimeout(timeoutMs, options.signal);

  return await new Promise<SubprocessBackendResult>((resolve, reject) => {
    const child = spawn(options.command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let text = '';
    let stderr = '';
    let sessionId: string | null = null;
    let promptResultText = '';
    let usage: TokenUsage | null = null;
    let settled = false;

    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      guard.cleanup();
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(err);
    };

    const resolveOnce = (result: SubprocessBackendResult) => {
      if (settled) return;
      settled = true;
      guard.cleanup();
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve(result);
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      rejectOnce(new Error(guard.isTimedOut() ? `ACP_TIMEOUT after ${timeoutMs}ms` : 'ACP_ABORTED'));
    };
    guard.signal.addEventListener('abort', onAbort, { once: true });

    const sendRpc = (id: number, method: string, params: Record<string, unknown>) => {
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    };

    const decoder = createStrictLfJsonlDecoder((line) => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(msg)) return;

      if (msg.method === 'session/update' && isRecord(msg.params)) {
        const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
        if (isRecord(update.content) && update.content.type === 'text' && typeof update.content.text === 'string') {
          text += update.content.text;
          options.onPartial?.(update.content.text);
        } else if (typeof update.delta === 'string') {
          text += update.delta;
          options.onPartial?.(update.delta);
        }
        return;
      }

      if (msg.id === 1) {
        if (isRecord(msg.error)) {
          const errMsg = typeof msg.error.message === 'string' ? msg.error.message : 'ACP initialize failed';
          rejectOnce(classifyQuotaError({ message: errMsg, provider: options.provider ?? 'acp' }) ?? new Error(errMsg));
          return;
        }
        sendRpc(2, 'session/new', { cwd: options.cwd, mcpServers: [] });
        return;
      }

      if (msg.id === 2) {
        if (isRecord(msg.error)) {
          const errMsg = typeof msg.error.message === 'string' ? msg.error.message : 'ACP session/new failed';
          rejectOnce(classifyQuotaError({ message: errMsg, provider: options.provider ?? 'acp' }) ?? new Error(errMsg));
          return;
        }
        if (isRecord(msg.result) && typeof msg.result.sessionId === 'string') {
          sessionId = msg.result.sessionId;
        }
        sendRpc(3, 'session/prompt', {
          sessionId: sessionId ?? 'default',
          prompt: [{ type: 'text', text: options.prompt }],
        });
        return;
      }

      if (msg.id === 3) {
        if (isRecord(msg.error)) {
          const errMsg = typeof msg.error.message === 'string' ? msg.error.message : 'ACP session/prompt failed';
          const code = typeof msg.error.code === 'number' ? msg.error.code : null;
          rejectOnce(classifyQuotaError({ statusCode: code, message: errMsg, provider: options.provider ?? 'acp' }) ?? new Error(errMsg));
          return;
        }
        if (isRecord(msg.result)) {
          if (typeof msg.result.text === 'string') {
            promptResultText = msg.result.text;
          } else {
            promptResultText = extractTextFromContent(msg.result.content ?? msg.result.output);
          }
          usage = extractUsageFromRecord(msg.result.usage);
        }
        resolveOnce({
          backend: 'acp',
          text: text || promptResultText,
          usage,
          exitCode: 0,
          stderr: stderr.trim(),
          sessionId,
        });
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => decoder.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      guard.signal.removeEventListener('abort', onAbort);
      rejectOnce(err);
    });
    child.once('close', (code) => {
      guard.signal.removeEventListener('abort', onAbort);
      decoder.end();
      if (settled) return;
      const quota = classifyQuotaError({ message: stderr, provider: options.provider ?? 'acp' });
      if (quota) {
        rejectOnce(quota);
        return;
      }
      rejectOnce(new Error(`ACP process exited (${String(code)}) before completing prompt: ${stderr.trim() || 'no stderr'}`));
    });

    sendRpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

export type CommandTemplateOptions = {
  command: string;
  args: readonly string[];
  prompt: string;
  inputFile?: string | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  provider?: string;
  onPartial?: (chunk: string) => void;
};

/** Executes a generic subprocess command safely with array argument substitution (no shell interpolation). */
export async function runCommandTemplate(options: CommandTemplateOptions): Promise<SubprocessBackendResult> {
  let usesPromptArg = false;
  const resolvedArgs = options.args.map((arg) => {
    let next = arg;
    if (next.includes('{prompt}')) {
      usesPromptArg = true;
      next = next.replace(/\{prompt\}/g, options.prompt);
    }
    if (next.includes('{input_file}')) {
      next = next.replace(/\{input_file\}/g, options.inputFile ?? '');
    }
    return next;
  });

  const timeoutMs = options.timeoutMs ?? 120_000;
  const guard = setupAbortAndTimeout(timeoutMs, options.signal);

  return await new Promise<SubprocessBackendResult>((resolve, reject) => {
    const child = spawn(options.command, resolvedArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      guard.cleanup();
      reject(err);
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail(new Error(guard.isTimedOut() ? `COMMAND_TIMEOUT after ${timeoutMs}ms` : 'COMMAND_ABORTED'));
    };
    guard.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      stdout += s;
      options.onPartial?.(s);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      guard.signal.removeEventListener('abort', onAbort);
      fail(err);
    });
    child.once('close', (code) => {
      guard.signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      guard.cleanup();
      if (code !== 0) {
        const quota = classifyQuotaError({ message: `${stderr}\n${stdout}`, provider: options.provider ?? 'command' });
        if (quota) {
          reject(quota);
          return;
        }
        reject(new Error(`COMMAND_FAILED (exit ${String(code)}): ${stderr.trim() || 'no stderr'}`));
        return;
      }
      resolve({
        backend: 'command',
        text: stdout.trim(),
        usage: null,
        exitCode: code,
        stderr: stderr.trim(),
        sessionId: null,
      });
    });

    if (!usesPromptArg) {
      child.stdin?.write(options.prompt);
    }
    child.stdin?.end();
  });
}
