import { spawn } from 'node:child_process';
import type { CommandResult, ObservedProcess } from './types.js';

export type ClosedProcess = ObservedProcess & { error: string | null };

export type CommandOptions = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  pipeStdin?: boolean;
  stdinText?: string;
  timeoutMs?: number;
  beforeSpawn?: () => void;
  /** Reports each output chunk as it arrives, before the process closes. */
  onStdout?: (chunk: string) => void;
  /** Reports each error chunk as it arrives, before the process closes. */
  onStderr?: (chunk: string) => void;
};

export function runClosed(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<ClosedProcess> {
  const timeoutMs = options.timeoutMs ?? 20000;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (result: ClosedProcess) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    options.beforeSpawn?.();
    const ownProcessGroup = process.platform !== 'win32';
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: ownProcessGroup,
      stdio: [options.pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (!ownProcessGroup || child.pid === undefined) {
        child.kill('SIGKILL');
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    }, timeoutMs);
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    if (!stdoutStream || !stderrStream) {
      finish({ closed: false, drained: false, exitCode: null, stdout, stderr, error: 'missing stdio' });
      return;
    }
    stdoutStream.setEncoding('utf8');
    stderrStream.setEncoding('utf8');
    stdoutStream.on('data', (chunk: string) => {
      stdout += chunk;
      options.onStdout?.(chunk);
    });
    stderrStream.on('data', (chunk: string) => {
      stderr += chunk;
      options.onStderr?.(chunk);
    });
    child.on('spawn', () => {
      if (options.pipeStdin && child.stdin) {
        child.stdin.on('error', () => { /* Early child exit is classified by the terminal result. */ });
        child.stdin.end(options.stdinText);
      }
    });
    child.on('error', (error) => {
      finish({ closed: false, drained: false, exitCode: null, stdout, stderr, error: error.message });
    });
    child.on('close', (code) => {
      finish({
        closed: true,
        drained: true,
        exitCode: timedOut ? null : code,
        stdout,
        stderr,
        error: timedOut ? `timeout ${timeoutMs}ms` : null,
      });
    });
  });
}

export async function runCommand(
  command: string,
  args: readonly string[],
  timeoutMs = 20000,
  options: Omit<CommandOptions, 'timeoutMs'> = {},
): Promise<CommandResult> {
  const closed = await runClosed(command, args, { ...options, timeoutMs });
  return {
    exitCode: closed.exitCode,
    stdout: closed.stdout,
    stderr: closed.stderr,
    error: closed.error,
  };
}
