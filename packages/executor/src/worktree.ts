import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type WorktreeLeaseOptions = {
  repoDir?: string | null;
  dataDir: string;
  workId: string;
  untrustedInput?: unknown;
};

export type WorktreeLease = {
  readonly dir: string;
  readonly mode: 'git-worktree' | 'isolated-dir';
  readonly untrustedInputFile: string | null;
  diff(): string;
  cleanup(): void;
};

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'work';
}

function isGitWorkTreeWithHead(repoDir: string): boolean {
  try {
    const inside = execFileSync('git', ['-C', repoDir, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (inside !== 'true') return false;
    execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

export function createWorktreeLease(options: WorktreeLeaseOptions): WorktreeLease {
  const worktreesRoot = join(resolve(options.dataDir), 'worktrees');
  mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
  const dir = join(worktreesRoot, `${sanitizeSegment(options.workId)}-${randomUUID().slice(0, 8)}`);

  const repoDir = options.repoDir ? resolve(options.repoDir) : null;
  let mode: 'git-worktree' | 'isolated-dir' = 'isolated-dir';

  if (repoDir && existsSync(repoDir) && isGitWorkTreeWithHead(repoDir)) {
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', dir, 'HEAD'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    mode = 'git-worktree';
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (repoDir && existsSync(repoDir)) {
      const resolvedRepo = realpathSync(repoDir);
      const resolvedDest = realpathSync(dir);
      if (!resolvedDest.startsWith(resolvedRepo)) {
        cpSync(resolvedRepo, dir, {
          recursive: true,
          filter: (src) => {
            const name = src.split('/').pop() ?? '';
            return name !== 'node_modules' && name !== '.git';
          },
        });
      }
    }
  }

  let untrustedInputFile: string | null = null;
  if (options.untrustedInput !== undefined) {
    const untrustedDir = join(dir, '.patrick-untrusted');
    mkdirSync(untrustedDir, { recursive: true, mode: 0o700 });
    untrustedInputFile = join(untrustedDir, 'input.json');
    const serialized = typeof options.untrustedInput === 'string'
      ? JSON.stringify({ text: options.untrustedInput }, null, 2)
      : JSON.stringify(options.untrustedInput, null, 2);
    writeFileSync(untrustedInputFile, `${serialized}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  let cleaned = false;

  function diff(): string {
    if (cleaned || mode !== 'git-worktree' || !existsSync(dir)) return '';
    try {
      return execFileSync('git', ['-C', dir, 'diff'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      return '';
    }
  }

  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    if (mode === 'git-worktree' && repoDir) {
      try {
        execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', dir], {
          stdio: 'ignore',
        });
      } catch { /* fallback to rmSync */ }
      try {
        execFileSync('git', ['-C', repoDir, 'worktree', 'prune'], {
          stdio: 'ignore',
        });
      } catch { /* ignore */ }
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  return {
    dir,
    mode,
    untrustedInputFile,
    diff,
    cleanup,
  };
}
