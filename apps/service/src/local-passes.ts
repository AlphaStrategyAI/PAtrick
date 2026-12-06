export type SlotUsage = {
  backgroundActive: number;
  humanActive: number;
};

export type SlotAdmitterOptions = {
  maxBackgroundSlots?: number;
  humanPrioritySlots?: number;
  humanPriorityThreshold?: number;
};

export type SlotAdmitter = {
  readonly maxBackgroundSlots: number;
  readonly humanPrioritySlots: number;
  readonly humanPriorityThreshold: number;
  classifyPriority(priority: number): 'background' | 'human';
  canAdmit(priority: number, usage: SlotUsage): boolean;
};

export function createSlotAdmitter(options: SlotAdmitterOptions = {}): SlotAdmitter {
  const maxBackgroundSlots = Math.max(1, Math.trunc(options.maxBackgroundSlots ?? 4));
  const humanPrioritySlots = Math.max(1, Math.trunc(options.humanPrioritySlots ?? 1));
  const humanPriorityThreshold = options.humanPriorityThreshold ?? 10;

  function classifyPriority(priority: number): 'background' | 'human' {
    return priority >= humanPriorityThreshold ? 'human' : 'background';
  }

  function canAdmit(priority: number, usage: SlotUsage): boolean {
    const bg = Math.max(0, usage.backgroundActive);
    const hu = Math.max(0, usage.humanActive);
    const totalActive = bg + hu;
    const totalCapacity = maxBackgroundSlots + humanPrioritySlots;
    if (totalActive >= totalCapacity) return false;
    if (priority >= humanPriorityThreshold) {
      return hu < humanPrioritySlots || totalActive < totalCapacity;
    }
    return bg < maxBackgroundSlots;
  }

  return {
    maxBackgroundSlots,
    humanPrioritySlots,
    humanPriorityThreshold,
    classifyPriority,
    canAdmit,
  };
}

export type PassesPumpOptions = {
  runPass: () => void | Promise<void>;
  onError?: (error: unknown) => void;
};

export type PassesPumpStats = {
  running: boolean;
  dirty: boolean;
  scheduled: boolean;
  passesRun: number;
  wakeCount: number;
  stopped: boolean;
};

export type PassesPump = {
  wake(): void;
  flush(): Promise<void>;
  stop(): void;
  stats(): PassesPumpStats;
};

/**
 * Single-flight coalescing microtask scheduler ("Passes"):
 * concurrent `wake()` calls merge while a pass runs so at most one follow-up
 * pass executes after state mutations complete.
 */
export function createPassesPump(options: PassesPumpOptions): PassesPump {
  let running = false;
  let dirty = false;
  let scheduled = false;
  let stopped = false;
  let passesRun = 0;
  let wakeCount = 0;
  const waiters: Array<() => void> = [];

  function resolveWaiters(): void {
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve?.();
    }
  }

  async function drain(): Promise<void> {
    scheduled = false;
    if (stopped || running) return;
    running = true;
    try {
      while (dirty && !stopped) {
        dirty = false;
        passesRun += 1;
        try {
          await options.runPass();
        } catch (error) {
          options.onError?.(error);
        }
      }
    } finally {
      running = false;
      if (dirty && !stopped) {
        scheduled = true;
        queueMicrotask(() => { void drain(); });
      } else {
        resolveWaiters();
      }
    }
  }

  function wake(): void {
    if (stopped) return;
    wakeCount += 1;
    dirty = true;
    if (!running && !scheduled) {
      scheduled = true;
      queueMicrotask(() => { void drain(); });
    }
  }

  function flush(): Promise<void> {
    if (stopped || (!running && !scheduled && !dirty)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }

  function stop(): void {
    stopped = true;
    dirty = false;
    scheduled = false;
    resolveWaiters();
  }

  function stats(): PassesPumpStats {
    return { running, dirty, scheduled, passesRun, wakeCount, stopped };
  }

  return { wake, flush, stop, stats };
}
