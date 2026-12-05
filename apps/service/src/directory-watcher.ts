import { watch, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  directoryReaderCapability,
  type CollectionReceipt,
  type SourceRegistry,
} from '@patrick/integrations/sources/registry';
import { recoveryWriteAllowed, type SqliteDatabase } from '@patrick/storage';
import { createTaskLifetime, type WorkerLifetime } from './lifecycle.js';

type DirectorySourceRow = {
  source_id: string;
  data_domain: string;
  physical_root: string;
  config_revision: number;
};

type WatchedSource = {
  sourceId: string;
  dataDomain: string;
  physicalRoot: string;
  configRevision: number;
  watcher: FSWatcher | null;
  fallback: boolean;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  sweepTimer: ReturnType<typeof setTimeout> | null;
  queue: Promise<void>;
};

export type DirectoryWatcherOptions = {
  db: SqliteDatabase;
  registry: SourceRegistry;
  signal?: AbortSignal;
  /** Debounce window before double-sampling a modified file (default 300ms). */
  debounceMs?: number;
  /** Delay between the 1st and 2nd stability sample in `wakeDirectory` (default 100ms). */
  settleMs?: number;
  /** Interval for discovering newly enabled, paused, or disconnected directory sources (default 2000ms). */
  resyncMs?: number;
  /** Polling fallback interval when recursive `fs.watch` is unavailable (default 5000ms). */
  fallbackScanMs?: number;
  /** Force polling fallback mode (useful on filesystems without reliable inotify or in tests). */
  forceFallbackPolling?: boolean;
  /** Optional watch implementation override (primarily for tests). */
  watchFn?: typeof watch;
  onError?: (error: unknown) => void;
  onCollected?: (event: { sourceId: string; relativePath?: string; receipt: CollectionReceipt }) => void;
};

export type DirectoryWatcher = WorkerLifetime & {
  start(): void;
  /** Synchronizes active watchers against `source_configs` immediately. */
  sync(): void;
  /** Stops watching all directories, clears timers, and drains in-flight wakes. */
  close(): Promise<void>;
  watchedSourceIds(): string[];
  isFallbackActive(sourceId: string): boolean;
};

const MAX_STABILITY_RETRIES = 2;

function normalizeRelativeFilename(raw: string | Buffer | null): string | null {
  if (raw === null) return null;
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : raw)
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/^\/+/u, '');
  if (!text || text.includes('\0')) return null;
  const parts = text.split('/').filter((part) => part.length > 0 && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Watches enabled local `directory` sources with `fs.watch(..., { recursive: true })`
 * (automatically falling back to 5s periodic sweeps where recursive watching is unsupported).
 *
 * File writes are debounced (~300ms) and double-sampled through `registry.wakeDirectory`
 * so `stabilityDecision` admits newly dropped Markdown/text files within ~1-2 seconds.
 */
export function createDirectoryWatcher(options: DirectoryWatcherOptions): DirectoryWatcher {
  const { db, registry, onError, onCollected } = options;
  const debounceMs = options.debounceMs ?? 300;
  const settleMs = options.settleMs ?? 100;
  const resyncMs = options.resyncMs ?? 2_000;
  const fallbackScanMs = options.fallbackScanMs ?? 5_000;
  const watchImpl = options.watchFn ?? watch;
  const forceFallback = options.forceFallbackPolling ?? false;

  if (!Number.isSafeInteger(debounceMs) || debounceMs < 0 || debounceMs > 60_000) {
    throw new Error('DIRECTORY_WATCHER_DEBOUNCE_INVALID');
  }
  if (!Number.isSafeInteger(settleMs) || settleMs < 0 || settleMs > 60_000) {
    throw new Error('DIRECTORY_WATCHER_SETTLE_INVALID');
  }
  if (!Number.isSafeInteger(resyncMs) || resyncMs < 50 || resyncMs > 60_000) {
    throw new Error('DIRECTORY_WATCHER_RESYNC_INVALID');
  }
  if (!Number.isSafeInteger(fallbackScanMs) || fallbackScanMs < 50 || fallbackScanMs > 60_000) {
    throw new Error('DIRECTORY_WATCHER_FALLBACK_INVALID');
  }

  const lifetime = createTaskLifetime(options.signal);
  const signal = lifetime.signal;
  const watched = new Map<string, WatchedSource>();

  let started = false;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  function reportError(error: unknown): void {
    try {
      onError?.(error);
    } catch {
      // Observers must never crash the directory watcher.
    }
  }

  function clearSourceTimers(entry: WatchedSource): void {
    for (const timer of entry.timers.values()) clearTimeout(timer);
    entry.timers.clear();
    if (entry.sweepTimer) {
      clearTimeout(entry.sweepTimer);
      entry.sweepTimer = null;
    }
  }

  function closeEntry(entry: WatchedSource): void {
    clearSourceTimers(entry);
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // Ignore close errors on already-closed handles.
      }
      entry.watcher = null;
    }
  }

  function isCurrent(entry: WatchedSource): boolean {
    return !signal.aborted && watched.get(entry.sourceId) === entry;
  }

  function enqueue(entry: WatchedSource, task: () => Promise<void>): void {
    if (!isCurrent(entry)) return;
    const next = entry.queue
      .then(() => lifetime.run(async () => {
        if (!isCurrent(entry)) return;
        await task();
      }))
      .catch((error: unknown) => {
        if (!signal.aborted) reportError(error);
      });
    entry.queue = next;
  }

  async function runSweep(entry: WatchedSource): Promise<void> {
    if (!isCurrent(entry)) return;
    if (directoryReaderCapability.state !== 'available') return;
    if (!recoveryWriteAllowed(db, entry.dataDomain)) return;
    const receipt = await registry.collectSource(entry.sourceId, entry.configRevision, {
      signal,
      isLive: () => isCurrent(entry) && recoveryWriteAllowed(db, entry.dataDomain),
      trackAsync: lifetime.track,
    });
    if (receipt.accepted && receipt.count > 0) {
      onCollected?.({ sourceId: entry.sourceId, receipt });
    }
  }

  function scheduleSweep(entry: WatchedSource): void {
    if (!isCurrent(entry)) return;
    if (entry.sweepTimer) clearTimeout(entry.sweepTimer);
    entry.sweepTimer = setTimeout(() => {
      entry.sweepTimer = null;
      enqueue(entry, () => runSweep(entry));
    }, debounceMs);
    entry.sweepTimer.unref();
  }

  async function runWake(entry: WatchedSource, relativePath: string): Promise<void> {
    if (!isCurrent(entry)) return;
    if (directoryReaderCapability.state !== 'available') return;
    if (!recoveryWriteAllowed(db, entry.dataDomain)) return;

    const fullPath = join(entry.physicalRoot, relativePath);
    let statInfo;
    try {
      statInfo = await lstat(fullPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (statInfo.isSymbolicLink()) return;
    if (statInfo.isDirectory()) {
      await runSweep(entry);
      return;
    }
    if (!statInfo.isFile()) return;

    for (let attempt = 0; attempt <= MAX_STABILITY_RETRIES; attempt += 1) {
      if (!isCurrent(entry) || !recoveryWriteAllowed(db, entry.dataDomain)) return;
      const first = await registry.wakeDirectory(entry.sourceId, relativePath);
      if (first.read && first.receipt) {
        onCollected?.({ sourceId: entry.sourceId, relativePath, receipt: first.receipt });
        return;
      }
      if (first.receipt) return;
      if (!(await abortableDelay(settleMs, signal))) return;
      if (!isCurrent(entry) || !recoveryWriteAllowed(db, entry.dataDomain)) return;
      const second = await registry.wakeDirectory(entry.sourceId, relativePath);
      if (second.read && second.receipt) {
        onCollected?.({ sourceId: entry.sourceId, relativePath, receipt: second.receipt });
        return;
      }
      if (second.receipt) return;
      if (attempt < MAX_STABILITY_RETRIES) {
        if (!(await abortableDelay(debounceMs, signal))) return;
      }
    }
  }

  function scheduleWake(entry: WatchedSource, relativePath: string): void {
    if (!isCurrent(entry)) return;
    const prior = entry.timers.get(relativePath);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      entry.timers.delete(relativePath);
      enqueue(entry, () => runWake(entry, relativePath));
    }, debounceMs);
    timer.unref();
    entry.timers.set(relativePath, timer);
  }

  function ensureFallbackLoop(): void {
    if (signal.aborted || !started || fallbackTimer) return;
    const hasFallback = [...watched.values()].some((entry) => entry.fallback);
    if (!hasFallback) return;
    const schedule = () => {
      fallbackTimer = undefined;
      if (signal.aborted) return;
      const fallbackEntries = [...watched.values()].filter((entry) => entry.fallback);
      if (fallbackEntries.length === 0) return;
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined;
        if (signal.aborted) return;
        for (const entry of [...watched.values()]) {
          if (entry.fallback) {
            enqueue(entry, () => runSweep(entry));
          }
        }
        schedule();
      }, fallbackScanMs);
      fallbackTimer.unref();
    };
    schedule();
  }

  function switchToFallback(entry: WatchedSource): void {
    if (!isCurrent(entry)) return;
    if (entry.watcher) {
      try { entry.watcher.close(); } catch { /* Ignore close failure. */ }
      entry.watcher = null;
    }
    entry.fallback = true;
    ensureFallbackLoop();
  }

  function attachSource(row: DirectorySourceRow): void {
    const entry: WatchedSource = {
      sourceId: row.source_id,
      dataDomain: row.data_domain,
      physicalRoot: row.physical_root,
      configRevision: row.config_revision,
      watcher: null,
      fallback: false,
      timers: new Map(),
      sweepTimer: null,
      queue: Promise.resolve(),
    };
    watched.set(row.source_id, entry);

    if (forceFallback) {
      entry.fallback = true;
      ensureFallbackLoop();
      return;
    }

    try {
      const handle = watchImpl(row.physical_root, { recursive: true }, (_eventType, filename) => {
        if (!isCurrent(entry)) return;
        if (filename === null) {
          scheduleSweep(entry);
          return;
        }
        const normalized = normalizeRelativeFilename(filename);
        if (!normalized) {
          scheduleSweep(entry);
          return;
        }
        scheduleWake(entry, normalized);
      });
      handle.unref?.();
      handle.on('error', () => {
        switchToFallback(entry);
      });
      entry.watcher = handle;
    } catch {
      switchToFallback(entry);
    }
  }

  function sync(): void {
    if (signal.aborted) return;
    let rows: DirectorySourceRow[];
    try {
      rows = db.prepare(`SELECT source_id, data_domain, physical_root, config_revision
        FROM source_configs
        WHERE connector_type = 'directory' AND enabled = 1 AND status = 'enabled'
        ORDER BY source_id`).all() as DirectorySourceRow[];
    } catch (error) {
      if (!signal.aborted) reportError(error);
      return;
    }

    const active = new Map(rows.map((row) => [row.source_id, row]));

    for (const [sourceId, entry] of [...watched.entries()]) {
      const current = active.get(sourceId);
      if (!current
        || current.physical_root !== entry.physicalRoot
        || current.config_revision !== entry.configRevision
        || current.data_domain !== entry.dataDomain) {
        watched.delete(sourceId);
        closeEntry(entry);
      }
    }

    for (const row of rows) {
      if (!watched.has(row.source_id)) {
        attachSource(row);
      }
    }
  }

  function cleanup(): void {
    if (resyncTimer) {
      clearTimeout(resyncTimer);
      resyncTimer = undefined;
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    for (const entry of watched.values()) {
      closeEntry(entry);
    }
    watched.clear();
  }

  signal.addEventListener('abort', cleanup, { once: true });

  function start(): void {
    if (signal.aborted || started) return;
    started = true;
    sync();
    ensureFallbackLoop();
    const scheduleResync = () => {
      if (signal.aborted) return;
      resyncTimer = setTimeout(() => {
        resyncTimer = undefined;
        if (signal.aborted) return;
        sync();
        scheduleResync();
      }, resyncMs);
      resyncTimer.unref();
    };
    scheduleResync();
  }

  async function close(): Promise<void> {
    lifetime.stop();
    cleanup();
    await lifetime.join();
  }

  return {
    start,
    sync,
    stop() {
      lifetime.stop();
      cleanup();
    },
    join: lifetime.join,
    close,
    errors: lifetime.errors,
    get active() {
      return lifetime.active;
    },
    watchedSourceIds() {
      return [...watched.keys()].sort();
    },
    isFallbackActive(sourceId: string) {
      return watched.get(sourceId)?.fallback ?? false;
    },
  };
}
