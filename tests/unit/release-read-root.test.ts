import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { admitReadRoot, readRegularFile } from '../../deploy/lib/release.mjs';
import { leased } from '../../deploy/lib/emitted-release.mjs';

// A shared ancestor directory changes whenever another process creates an entry
// beside it. The admission must tolerate that and refuse only a substituted path.
const simulation = vi.hoisted(() => ({ path: '', fromCall: 2, calls: 0 }));

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync(path: string, options?: Parameters<typeof fs.lstatSync>[1]) {
      const info = fs.lstatSync(path, options);
      if (!info || path !== simulation.path) return info;
      simulation.calls += 1;
      if (simulation.calls < simulation.fromCall) return info;
      const altered = Object.create(info);
      if (options?.bigint) {
        const bigint = info as BigIntStats;
        Object.defineProperty(altered, 'ctimeNs', { value: bigint.ctimeNs + 1000n });
        Object.defineProperty(altered, 'mtimeNs', { value: bigint.mtimeNs + 1000n });
      } else {
        const number = info as Stats;
        Object.defineProperty(altered, 'ctimeMs', { value: number.ctimeMs + 1000 });
        Object.defineProperty(altered, 'mtimeMs', { value: number.mtimeMs + 1000 });
      }
      return altered;
    },
  };
});

const temporary = realpathSync(tmpdir());
let root = '';

beforeEach(() => {
  simulation.path = temporary;
  simulation.fromCall = 2;
  simulation.calls = 0;
  root = mkdtempSync(join(temporary, 'patrick-read-root-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('tolerates an unrelated entry in a shared ancestor but refuses a changed read root', () => {
  const relaxed = admitReadRoot(root, { allowAncestorEntriesChange: true });
  expect(() => relaxed.validate()).not.toThrow();

  simulation.path = root;
  simulation.calls = 0;
  const changedRoot = admitReadRoot(root, { allowAncestorEntriesChange: true });
  expect(() => changedRoot.validate()).toThrow('read root or ancestor changed');
});

it('keeps the strict default admission for callers that require it', () => {
  const strict = admitReadRoot(root);
  expect(() => strict.validate()).toThrow('read root or ancestor changed');
});

it('starts an exclusive host lease while an unrelated entry appears beside the staging root', async () => {
  const port = {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      return read(root);
    },
  };
  const answer = await leased(port, async () => 'leased');
  expect(answer).toBe('leased');
});

it('refuses an exclusive host lease when the staging root itself changes', async () => {
  simulation.path = root;
  const port = {
    async withExclusiveReadRoot<T>(read: (path: string) => Promise<T>) {
      return read(root);
    },
  };
  await expect(leased(port, async () => 'leased')).rejects.toThrow('read root or ancestor changed');
});

it('reads a file through the relaxed admission while an unrelated ancestor entry appears', async () => {
  const file = join(root, 'traces.json');
  writeFileSync(file, '[]');
  const bytes = await readRegularFile(file, undefined, admitReadRoot(root, { allowAncestorEntriesChange: true }));
  expect(Buffer.from(bytes).toString()).toBe('[]');
});

it('keeps the trace directory free of unrelated entries while checking', () => {
  mkdirSync(join(root, 'route-0'));
  expect(readdirSync(root)).toEqual(['route-0']);
});
