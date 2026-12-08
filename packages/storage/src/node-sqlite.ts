import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { backup, DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type BetterSqlite3 from 'better-sqlite3';

export type SqliteDriverName = 'node:sqlite' | 'better-sqlite3';

export type OpenNodeSqliteOptions = {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
};

type RunResult = {
  changes: number;
  lastInsertRowid: number | bigint;
};

type BackupMetadata = {
  totalPages: number;
  remainingPages: number;
};

type ColumnDefinition = {
  name: string;
  column: string | null;
  table: string | null;
  database: string | null;
  type: string | null;
};

type PragmaOptions = {
  simple?: boolean | undefined;
};

type RegistrationOptions = {
  varargs?: boolean | undefined;
  deterministic?: boolean | undefined;
  safeIntegers?: boolean | undefined;
  directOnly?: boolean | undefined;
};

type VariableArgFunction = (...params: never[]) => unknown;

const ERRCODE_TO_CODE: Record<number, string> = {
  4: 'SQLITE_ABORT',
  5: 'SQLITE_BUSY',
  261: 'SQLITE_BUSY_RECOVERY',
  517: 'SQLITE_BUSY_SNAPSHOT',
  773: 'SQLITE_BUSY_TIMEOUT',
  6: 'SQLITE_LOCKED',
  262: 'SQLITE_LOCKED_SHAREDCACHE',
  8: 'SQLITE_READONLY',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  19: 'SQLITE_CONSTRAINT',
  275: 'SQLITE_CONSTRAINT_CHECK',
  531: 'SQLITE_CONSTRAINT_COMMITHOOK',
  787: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  1043: 'SQLITE_CONSTRAINT_FUNCTION',
  1299: 'SQLITE_CONSTRAINT_NOTNULL',
  1555: 'SQLITE_CONSTRAINT_PRIMARYKEY',
  1811: 'SQLITE_CONSTRAINT_TRIGGER',
  2067: 'SQLITE_CONSTRAINT_UNIQUE',
  2323: 'SQLITE_CONSTRAINT_VTAB',
  2579: 'SQLITE_CONSTRAINT_ROWID',
  21: 'SQLITE_MISUSE',
};

function mapSqliteErrcode(errcode: number, message: string): string {
  if (ERRCODE_TO_CODE[errcode]) return ERRCODE_TO_CODE[errcode];
  const primary = errcode & 0xff;
  if (primary === 19) {
    if (message.includes('UNIQUE constraint failed')) return 'SQLITE_CONSTRAINT_UNIQUE';
    if (message.includes('PRIMARY KEY constraint failed')) return 'SQLITE_CONSTRAINT_PRIMARYKEY';
    if (message.includes('FOREIGN KEY constraint failed')) return 'SQLITE_CONSTRAINT_FOREIGNKEY';
    if (message.includes('NOT NULL constraint failed')) return 'SQLITE_CONSTRAINT_NOTNULL';
    if (message.includes('CHECK constraint failed')) return 'SQLITE_CONSTRAINT_CHECK';
    return 'SQLITE_CONSTRAINT';
  }
  if (primary === 4) return 'SQLITE_ABORT';
  if (primary === 5) return 'SQLITE_BUSY';
  if (primary === 6) return 'SQLITE_LOCKED';
  if (primary === 8) return 'SQLITE_READONLY';
  if (primary === 11) return 'SQLITE_CORRUPT';
  if (primary === 14) return 'SQLITE_CANTOPEN';
  return 'ERR_SQLITE_ERROR';
}

export function normalizeSqliteError(error: unknown): unknown {
  if (error instanceof Error && ('errcode' in error || (error as { code?: unknown }).code === 'ERR_SQLITE_ERROR')) {
    try {
      Object.defineProperty(error, 'name', {
        value: 'SqliteError',
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      // Ignore non-configurable property edge cases.
    }
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === 'number') {
      const mapped = mapSqliteErrcode(errcode, error.message);
      try {
        Object.defineProperty(error, 'code', {
          value: mapped,
          configurable: true,
          writable: true,
          enumerable: true,
        });
      } catch {
        // Ignore non-configurable property edge cases.
      }
    }
  }
  return error;
}

function flattenBindParams(params: unknown[], out: SQLInputValue[] = []): SQLInputValue[] {
  for (const item of params) {
    if (Array.isArray(item)) {
      flattenBindParams(item, out);
    } else {
      out.push(item as SQLInputValue);
    }
  }
  return out;
}

function toPlainRow<T>(value: unknown): T {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value)) {
    return Object.assign({}, value) as T;
  }
  return value as T;
}

function normalizeRunResult(result: { changes: number | bigint; lastInsertRowid: number | bigint }): RunResult {
  const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
  const rawRowid = result.lastInsertRowid;
  const lastInsertRowid = typeof rawRowid === 'bigint' && rawRowid <= BigInt(Number.MAX_SAFE_INTEGER) && rawRowid >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(rawRowid)
    : rawRowid;
  return { changes, lastInsertRowid };
}

class NodeSqliteStatement {
  readonly database: NodeSqliteDatabase;
  readonly source: string;
  readonly busy = false;
  readonly #stmt: StatementSync;
  readonly #dbReadonly: boolean;
  #isReader?: boolean;
  #pluckMode = false;
  #rawMode = false;
  #bigIntsMode = false;
  #boundParams: SQLInputValue[] | undefined;

  constructor(database: NodeSqliteDatabase, stmt: StatementSync, source: string, dbReadonly: boolean) {
    this.database = database;
    this.#stmt = stmt;
    this.#dbReadonly = dbReadonly;
    this.source = source;
    stmt.setAllowBareNamedParameters?.(true);
    stmt.setAllowUnknownNamedParameters?.(true);
  }

  get reader(): boolean {
    if (this.#isReader === undefined) {
      try {
        this.#isReader = this.#stmt.columns().length > 0;
      } catch {
        this.#isReader = false;
      }
    }
    return this.#isReader;
  }

  get readonly(): boolean {
    return this.#dbReadonly || this.reader;
  }

  #syncOptions(): void {
    this.#stmt.setReturnArrays?.(this.#pluckMode || this.#rawMode);
    this.#stmt.setReadBigInts?.(this.#bigIntsMode);
  }

  #effectiveParams(params: unknown[]): SQLInputValue[] {
    if (params.length === 0 && this.#boundParams !== undefined) {
      return this.#boundParams;
    }
    return flattenBindParams(params);
  }

  #transformRow(row: unknown): unknown {
    if (this.#pluckMode) {
      return Array.isArray(row) ? row[0] : row;
    }
    if (this.#rawMode) {
      return Array.isArray(row) ? row : Array.from(Object.values(row as object));
    }
    return toPlainRow(row);
  }

  run(...params: unknown[]): RunResult {
    this.#syncOptions();
    try {
      return normalizeRunResult(this.#stmt.run(...this.#effectiveParams(params)));
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  get(...params: unknown[]): unknown {
    this.#syncOptions();
    try {
      const row = this.#stmt.get(...this.#effectiveParams(params));
      return row === undefined ? undefined : this.#transformRow(row);
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  all(...params: unknown[]): unknown[] {
    this.#syncOptions();
    try {
      const rows = this.#stmt.all(...this.#effectiveParams(params));
      return rows.map((row) => this.#transformRow(row));
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  *iterate(...params: unknown[]): IterableIterator<unknown> {
    this.#syncOptions();
    let iterator: IterableIterator<unknown>;
    try {
      iterator = this.#stmt.iterate(...this.#effectiveParams(params));
    } catch (error) {
      throw normalizeSqliteError(error);
    }
    try {
      for (const row of iterator) {
        yield this.#transformRow(row);
      }
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  pluck(toggleState = true) {
    this.#pluckMode = Boolean(toggleState);
    if (this.#pluckMode) this.#rawMode = false;
    return this;
  }

  expand() {
    return this;
  }

  raw(toggleState = true) {
    this.#rawMode = Boolean(toggleState);
    if (this.#rawMode) this.#pluckMode = false;
    return this;
  }

  bind(...params: unknown[]) {
    this.#boundParams = flattenBindParams(params);
    return this;
  }

  columns(): ColumnDefinition[] {
    try {
      return this.#stmt.columns().map((col) => toPlainRow<ColumnDefinition>(col));
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  safeIntegers(toggleState = true) {
    this.#bigIntsMode = Boolean(toggleState);
    return this;
  }
}

/**
 * Class wrapper around Node's `DatabaseSync` so non-plain prototype checks
 * (such as host registration deep capture) recognize it as an opaque runtime handle.
 */
export class NodeSqliteDatabase {
  readonly memory: boolean;
  readonly readonly: boolean;
  readonly name: string;
  readonly #raw: DatabaseSync;
  #savepointCounter = 0;

  constructor(path: string, options: OpenNodeSqliteOptions = {}) {
    this.memory = path === ':memory:';
    this.readonly = Boolean(options.readonly);
    this.name = path;
    try {
      this.#raw = new DatabaseSync(path, {
        readOnly: this.readonly,
        ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      });
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  get open(): boolean {
    return this.#raw.isOpen;
  }

  get inTransaction(): boolean {
    return this.#raw.isTransaction;
  }

  prepare(source: string): NodeSqliteStatement {
    try {
      const stmt = this.#raw.prepare(source);
      return new NodeSqliteStatement(this, stmt, source, this.readonly);
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  #runTransaction<F extends VariableArgFunction>(
    mode: 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE',
    fn: F,
    args: unknown[],
  ): ReturnType<F> {
    if (this.#raw.isTransaction) {
      this.#savepointCounter += 1;
      const sp = `patrick_sp_${this.#savepointCounter}`;
      this.exec(`SAVEPOINT ${sp}`);
      try {
        const result = Reflect.apply(fn, undefined, args);
        this.exec(`RELEASE SAVEPOINT ${sp}`);
        return result as ReturnType<F>;
      } catch (error) {
        try { this.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* ignore */ }
        try { this.exec(`RELEASE SAVEPOINT ${sp}`); } catch { /* ignore */ }
        throw error;
      }
    }
    this.exec(`BEGIN ${mode}`);
    try {
      const result = Reflect.apply(fn, undefined, args);
      this.exec('COMMIT');
      return result as ReturnType<F>;
    } catch (error) {
      if (this.#raw.isTransaction) {
        try { this.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  transaction<F extends VariableArgFunction>(fn: F) {
    const deferred = (...args: unknown[]) => this.#runTransaction('DEFERRED', fn, args);
    deferred.default = (...args: unknown[]) => this.#runTransaction('DEFERRED', fn, args);
    deferred.deferred = (...args: unknown[]) => this.#runTransaction('DEFERRED', fn, args);
    deferred.immediate = (...args: unknown[]) => this.#runTransaction('IMMEDIATE', fn, args);
    deferred.exclusive = (...args: unknown[]) => this.#runTransaction('EXCLUSIVE', fn, args);
    return deferred;
  }

  exec(source: string) {
    try {
      this.#raw.exec(source);
      return this;
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  pragma(source: string, pragmaOptions?: PragmaOptions): unknown {
    const stmt = this.prepare(`PRAGMA ${source}`);
    if (pragmaOptions?.simple) {
      return stmt.pluck(true).get();
    }
    return stmt.all();
  }

  function(
    name: string,
    optsOrCb: RegistrationOptions | ((...params: never[]) => unknown),
    maybeCb?: (...params: never[]) => unknown,
  ) {
    try {
      if (typeof optsOrCb === 'function') {
        this.#raw.function(name, optsOrCb as (...args: SQLOutputValue[]) => SQLInputValue);
      } else if (maybeCb) {
        this.#raw.function(name, {
          deterministic: optsOrCb.deterministic,
          directOnly: optsOrCb.directOnly,
          useBigIntArguments: optsOrCb.safeIntegers,
          varargs: optsOrCb.varargs,
        }, maybeCb as (...args: SQLOutputValue[]) => SQLInputValue);
      }
      return this;
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  aggregate() {
    throw new Error('AGGREGATE_NOT_IMPLEMENTED');
  }

  loadExtension(extPath: string) {
    try {
      this.#raw.loadExtension(extPath);
      return this;
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  close() {
    if (this.#raw.isOpen) {
      try {
        this.#raw.close();
      } catch (error) {
        throw normalizeSqliteError(error);
      }
    }
    return this;
  }

  defaultSafeIntegers() {
    return this;
  }

  async backup(destinationFile: string): Promise<BackupMetadata> {
    try {
      const totalPages = await backup(this.#raw, destinationFile);
      return { totalPages: Number(totalPages), remainingPages: 0 };
    } catch (error) {
      throw normalizeSqliteError(error);
    }
  }

  table() {
    throw new Error('VIRTUAL_TABLE_NOT_IMPLEMENTED');
  }

  unsafeMode() {
    return this;
  }

  serialize(): Buffer {
    throw new Error('SERIALIZE_NOT_IMPLEMENTED');
  }
}

/**
 * Opens a SQLite database backed by Node's built-in `node:sqlite` module
 * and wraps it with a `better-sqlite3`-compatible synchronous API.
 */
export function openNodeSqliteDatabase(
  filename: string | Buffer,
  options: OpenNodeSqliteOptions = {},
): BetterSqlite3.Database {
  const path = typeof filename === 'string' ? filename : filename.toString('utf8');
  if (options.fileMustExist && path !== ':memory:' && !existsSync(path)) {
    const err = new Error(`SQLITE_CANTOPEN: unable to open database file '${path}'`);
    (err as { code?: string }).code = 'SQLITE_CANTOPEN';
    throw err;
  }
  return new NodeSqliteDatabase(path, options) as unknown as BetterSqlite3.Database;
}

declare const PATRICK_STANDALONE: boolean;

export function activeSqliteDriver(env: NodeJS.ProcessEnv = process.env): SqliteDriverName {
  return env.PATRICK_SQLITE_DRIVER?.trim() === 'better-sqlite3' ? 'better-sqlite3' : 'node:sqlite';
}

export function openSqliteConnection(
  filename: string | Buffer,
  options: OpenNodeSqliteOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): BetterSqlite3.Database {
  if (activeSqliteDriver(env) === 'better-sqlite3') {
    let BetterDatabase: typeof BetterSqlite3;
    try {
      // A free require lets the standalone build substitute its legacy-driver stub.
      BetterDatabase = (typeof PATRICK_STANDALONE !== 'undefined' && PATRICK_STANDALONE
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ? require('better-sqlite3')
        : createRequire(import.meta.url)('better-sqlite3')) as typeof BetterSqlite3;
    } catch (cause) {
      throw Object.assign(
        new Error('LEGACY_SQLITE_UNAVAILABLE: better-sqlite3 not available; built-in node:sqlite is supported', { cause }),
        { code: 'LEGACY_SQLITE_UNAVAILABLE' },
      );
    }
    return new BetterDatabase(filename, options);
  }
  return openNodeSqliteDatabase(filename, options);
}
