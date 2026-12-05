import { spawn, type ChildProcess } from 'node:child_process';
import { stopProcessTreeAndWait } from './process-tree.js';
import type { CommandResult, ObservedProcess } from './types.js';

export type ClosedProcess = ObservedProcess & { error: string | null };

export type CommandOptions = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  pipeStdin?: boolean;
  stdinText?: string;
  timeoutMs?: number;
  /** Optional cancellation signal; stops the entire process tree when aborted. */
  signal?: AbortSignal;
  /** Grace period before SIGKILL during timeout/cancellation tree shutdown. */
  killGraceMs?: number;
  beforeSpawn?: () => void;
  /** Reports the child process PID once spawned. */
  onSpawn?: (pid: number) => void;
  /** Reports each output chunk as it arrives, before the process closes. */
  onStdout?: (chunk: string) => void;
  /** Reports each error chunk as it arrives, before the process closes. */
  onStderr?: (chunk: string) => void;
};

function killGroup(child: ChildProcess, ownProcessGroup: boolean, sig: NodeJS.Signals): void {
  if (!ownProcessGroup || child.pid === undefined) {
    try { child.kill(sig); } catch { /* already gone */ }
    return;
  }
  try {
    process.kill(-child.pid, sig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  }
}

export function runClosed(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<ClosedProcess> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const killGraceMs = options.killGraceMs ?? 400;
  if (options.signal?.aborted) {
    return Promise.resolve({
      closed: false,
      drained: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: 'aborted',
    });
  }
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    let childClosed = false;
    let pendingTermination: Promise<void> | null = null;
    let closeExitCode: number | null = null;

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    };

    const finish = (result: ClosedProcess) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(result);
    };

    const finalizeClose = () => {
      if (!childClosed) return;
      if (pendingTermination) {
        void pendingTermination.finally(() => {
          finish({
            closed: true,
            drained: true,
            exitCode: timedOut || aborted ? null : closeExitCode,
            stdout,
            stderr,
            error: aborted ? 'aborted' : timedOut ? `timeout ${timeoutMs}ms` : null,
          });
        });
        return;
      }
      finish({
        closed: true,
        drained: true,
        exitCode: timedOut || aborted ? null : closeExitCode,
        stdout,
        stderr,
        error: aborted ? 'aborted' : timedOut ? `timeout ${timeoutMs}ms` : null,
      });
    };

    options.beforeSpawn?.();
    const ownProcessGroup = process.platform !== 'win32';
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: ownProcessGroup,
      stdio: [options.pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const stopTree = () => {
      if (stopping) return;
      stopping = true;
      const pid = child.pid;
      if (pid === undefined) {
        killGroup(child, ownProcessGroup, 'SIGKILL');
        return;
      }
      pendingTermination = (async () => {
        if (ownProcessGroup) {
          await stopProcessTreeAndWait(pid, killGraceMs);
          if (!childClosed) killGroup(child, ownProcessGroup, 'SIGKILL');
        } else {
          killGroup(child, ownProcessGroup, 'SIGKILL');
        }
      })().catch(() => {
        killGroup(child, ownProcessGroup, 'SIGKILL');
      });
    };

    const onAbort = () => {
      aborted = true;
      stopTree();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      stopTree();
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
      if (child.pid !== undefined) options.onSpawn?.(child.pid);
      if (options.pipeStdin && child.stdin) {
        child.stdin.on('error', () => { /* Early child exit is classified by the terminal result. */ });
        child.stdin.end(options.stdinText);
      }
    });
    child.on('error', (error) => {
      finish({ closed: false, drained: false, exitCode: null, stdout, stderr, error: error.message });
    });
    child.on('close', (code) => {
      childClosed = true;
      closeExitCode = code;
      finalizeClose();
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
