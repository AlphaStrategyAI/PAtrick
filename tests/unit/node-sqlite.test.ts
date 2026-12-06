import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  activeSqliteDriver,
  openDatabase,
  openNodeSqliteDatabase,
  withImmediateTransaction,
} from '../../packages/storage/src/index.js';

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'patrick-node-sqlite-'));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

it('defaults openDatabase to built-in node:sqlite and applies all migrations cleanly', () => {
  expect(activeSqliteDriver({})).toBe('node:sqlite');
  const dbPath = join(tempRoot, 'main.db');
  const db = openDatabase(dbPath);
  try {
    expect(db.open).toBe(true);
    expect(db.inTransaction).toBe(false);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const applied = db.prepare('SELECT file FROM schema_migrations ORDER BY position').pluck().all() as string[];
    expect(applied.length).toBeGreaterThanOrEqual(27);
    expect(applied[0]).toBe('0002_core.sql');
  } finally {
    db.close();
  }
});

it('normalizes constraint codes, plain object rows, array params, bare/unknown named params, and nested transactions', () => {
  const db = openNodeSqliteDatabase(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, note TEXT)');
    const inserted = db.prepare('INSERT INTO items (code, note) VALUES (@code, @note)').run({
      code: 'A-1',
      note: 'hello',
      ignoredExtraKey: 123,
    });
    expect(inserted.changes).toBe(1);

    db.prepare('INSERT INTO items (code, note) VALUES (?, ?)').run(['A-2', 'world']);

    const row = db.prepare('SELECT id, code, note FROM items WHERE code = ?').get('A-1') as Record<string, unknown>;
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(row).toEqual({ id: 1, code: 'A-1', note: 'hello' });

    const codes = db.prepare('SELECT code FROM items ORDER BY id').pluck().all();
    expect(codes).toEqual(['A-1', 'A-2']);

    let caughtCode: string | undefined;
    try {
      db.prepare('INSERT INTO items (code, note) VALUES (?, ?)').run('A-1', 'dup');
    } catch (error) {
      caughtCode = (error as { code?: string }).code;
    }
    expect(caughtCode).toBe('SQLITE_CONSTRAINT_UNIQUE');

    // Nested transaction using savepoint rollback
    withImmediateTransaction(db, () => {
      expect(db.inTransaction).toBe(true);
      db.prepare('INSERT INTO items (code, note) VALUES (?, ?)').run('A-3', 'outer');
      const innerTx = db.transaction(() => {
        db.prepare('INSERT INTO items (code, note) VALUES (?, ?)').run('A-4', 'inner-fail');
        throw new Error('rollback-inner');
      });
      expect(() => innerTx()).toThrow('rollback-inner');
    });
    expect(db.inTransaction).toBe(false);
    expect(db.prepare('SELECT code FROM items ORDER BY id').pluck().all()).toEqual(['A-1', 'A-2', 'A-3']);
  } finally {
    db.close();
  }
});

it('maps SQLITE_BUSY across concurrent writers, supports backup(), and runs FTS5 trigram Chinese search', async () => {
  const srcPath = join(tempRoot, 'wal.db');
  const dstPath = join(tempRoot, 'backup.db');
  const d1 = openNodeSqliteDatabase(srcPath, { timeout: 0 });
  const d2 = openNodeSqliteDatabase(srcPath, { timeout: 0 });
  try {
    d1.pragma('journal_mode = WAL');
    d1.exec("CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize='trigram')");
    d1.prepare('INSERT INTO docs (title, body) VALUES (?, ?)').run('产品原则', '优先按价值锚定而非成本加成');

    const hits = d1.prepare('SELECT title FROM docs WHERE docs MATCH ?').pluck().all('价值锚定');
    expect(hits).toEqual(['产品原则']);

    d1.exec('BEGIN IMMEDIATE');
    let busyCode: string | undefined;
    try {
      d2.exec('BEGIN IMMEDIATE');
    } catch (error) {
      busyCode = (error as { code?: string }).code;
    }
    expect(busyCode).toBe('SQLITE_BUSY');
    d1.exec('COMMIT');

    const meta = await d1.backup(dstPath);
    expect(meta.totalPages).toBeGreaterThan(0);

    const verify = openNodeSqliteDatabase(dstPath, { readonly: true, fileMustExist: true });
    try {
      expect(verify.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(verify.prepare('SELECT title FROM docs').pluck().all()).toEqual(['产品原则']);
    } finally {
      verify.close();
    }
  } finally {
    d2.close();
    d1.close();
  }
});
