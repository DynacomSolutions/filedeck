import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export class SqliteWriteUnavailable extends Error {
  constructor(message = "Hub storage is read-only") {
    super(message);
  }
}

export function sqliteWriteUnavailable(): Response {
  return Response.json({ error: "Hub storage is read-only" }, { status: 503, headers: { "Retry-After": "5" } });
}

const JOURNAL_MAGIC = Buffer.from("d9d505f920a163d7", "hex");
const WAL_HEADER_BYTES = 32;

function hasHotJournal(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(`${file}-journal`, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new SqliteWriteUnavailable("SQLite rollback journal is not a regular file");
    const header = Buffer.alloc(JOURNAL_MAGIC.length);
    return readSync(fd, header) === header.length && header.equals(JOURNAL_MAGIC);
  } finally {
    closeSync(fd);
  }
}

function hasWalFrames(file: string): boolean {
  return (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > WAL_HEADER_BYTES;
}

function hasWalIndex(file: string): boolean {
  return statSync(`${file}-shm`, { throwIfNoEntry: false })?.isFile() === true;
}

type Release = () => void;

export interface SqliteOperation {
  checkpoint<T>(save: () => T): T;
  release(): void;
}

/** All writers on the SQLite volume use this same rollback-journal lock file. */
export class SqliteWriteAdmission {
  private lock?: DatabaseSync;
  private holders = 0;
  private savingCheckpoint = false;

  constructor(private readonly file: string, private readonly state: () => string | undefined) {}

  allowsWrites(): boolean {
    return this.state() === "sqlite-writable\n";
  }

  private tryLock(file: string, timeout = 0, shared = false): DatabaseSync | undefined {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file);
      db.exec(`PRAGMA busy_timeout = ${timeout}`);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new Error("Invalid fence lock journal mode");
      db.exec(shared ? "BEGIN; SELECT count(*) FROM sqlite_schema" : "BEGIN EXCLUSIVE");
      return db;
    } catch (error) {
      db?.close();
      const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
      if (code !== 5 && code !== 6) throw error;
      return undefined;
    }
  }

  acquire(timeout = 1000): Release | undefined {
    if (!this.savingCheckpoint && !this.allowsWrites()) return undefined;
    if (!this.lock) {
      const lock = this.tryLock(this.file, timeout);
      if (!lock) return undefined;
      // The controller can publish the fence while this process acquires the lock.
      if (!this.allowsWrites()) {
        lock.close();
        return undefined;
      }
      this.lock = lock;
    }
    this.holders++;
    return () => {
      if (--this.holders !== 0) return;
      this.lock!.close();
      this.lock = undefined;
    };
  }

  /** Hold admission from the agent request through the SQLite checkpoint that records its result. */
  acquireOperation(): SqliteOperation | undefined {
    const release = this.acquire(0);
    if (!release) return undefined;
    let active = true;
    return {
      checkpoint: (save) => {
        if (!active) throw new SqliteWriteUnavailable();
        const previous = this.savingCheckpoint;
        this.savingCheckpoint = true;
        try {
          return save();
        } finally {
          this.savingCheckpoint = previous;
        }
      },
      release: () => {
        if (!active) return;
        active = false;
        release();
      },
    };
  }

  registerWriter(): Release {
    const release = this.acquire();
    if (!release) throw new SqliteWriteUnavailable();
    try {
      const writer = this.tryLock(`${this.file}.writers`, 1000, true);
      if (!writer) throw new SqliteWriteUnavailable();
      return () => writer.close();
    } finally {
      release();
    }
  }

  mayCloseWriter(): boolean {
    return this.holders === 0 && !this.allowsWrites();
  }

  openReader(file: string): DatabaseSync {
    const registry = `${this.file}.writers`;
    const exclusive = this.tryLock(registry);
    if (exclusive) {
      try {
        if (hasHotJournal(file)) throw new SqliteWriteUnavailable("SQLite rollback journal requires recovery");
        // A reader can keep a committed WAL in place after the last writer closes.
        if (hasWalFrames(file)) {
          if (!hasWalIndex(file)) throw new SqliteWriteUnavailable("SQLite WAL has frames but no index");
          return new DatabaseSync(file, { readOnly: true });
        }
        // SQLite can create WAL sidecars on a read-only open of a WAL-mode file.
        const url = pathToFileURL(file);
        url.searchParams.set("immutable", "1");
        return new DatabaseSync(url, { readOnly: true });
      } finally {
        exclusive.close();
      }
    }
    // Initialise WAL reads before the controller can confirm the drain.
    const shared = this.tryLock(registry, 1000, true);
    if (!shared) throw new SqliteWriteUnavailable();
    let reader: DatabaseSync | undefined;
    try {
      if (hasHotJournal(file)) throw new SqliteWriteUnavailable("SQLite rollback journal requires recovery");
      reader = new DatabaseSync(file, { readOnly: true });
      reader.exec("PRAGMA busy_timeout = 1000; SELECT count(*) FROM sqlite_schema");
      return reader;
    } catch (error) {
      reader?.close();
      throw error;
    } finally {
      shared.close();
    }
  }

  /** Call only after publishing the fence. An unknown state cannot attest to a drain. */
  drained(files: readonly string[]): boolean {
    if (this.state() !== "fenced\n" || files.length === 0) return false;
    const lock = this.tryLock(this.file);
    if (!lock) return false;
    try {
      const writers = this.tryLock(`${this.file}.writers`);
      if (!writers) return false;
      try {
        return this.state() === "fenced\n" && files.every((file) =>
          file === ":memory:" || (!hasHotJournal(file) && (!hasWalFrames(file) || hasWalIndex(file))));
      } finally {
        writers.close();
      }
    } finally {
      lock.close();
    }
  }

  optional<T>(run: () => T): T | undefined {
    const release = this.acquire(0);
    if (!release) return undefined;
    try {
      return run();
    } catch (error) {
      if (!(error instanceof SqliteWriteUnavailable)) throw error;
      return undefined;
    } finally {
      release();
    }
  }
}

/**
 * The five stores use trusted SQL literals. Only known read statements bypass
 * admission. BEGIN without a mode is the disk history read transaction.
 * Any later write in that transaction must obtain admission through its end.
 */
function guardSqliteWrites(file: string, admission: SqliteWriteAdmission, readOnly: boolean): DatabaseSync {
  let transaction: Release | undefined;
  let writer: Release | undefined;
  let db: DatabaseSync | undefined;
  let busyTimeout: string | undefined;
  let queryOnly: string | undefined;
  let closed = false;
  const memory = file === ":memory:";
  const disconnect = () => {
    db?.close();
    db = undefined;
    writer?.();
    writer = undefined;
  };
  const retire = () => {
    if (writer && !db?.isTransaction && admission.mayCloseWriter()) disconnect();
  };
  const connect = (): DatabaseSync => {
    if (closed) throw new Error("SQLite store is closed");
    retire();
    const writable = !readOnly && admission.allowsWrites();
    if (db && writable && !writer && !memory && !db.isTransaction) disconnect();
    if (db) return db;
    if (writable && !memory) writer = admission.registerWriter();
    try {
      db = memory ? new DatabaseSync(file, { readOnly })
        : writer ? new DatabaseSync(file)
        : admission.openReader(file);
      if (busyTimeout) db.exec(busyTimeout);
      if (queryOnly) db.exec(queryOnly);
      return db;
    } catch (error) {
      disconnect();
      throw error;
    }
  };
  if (!readOnly && !admission.allowsWrites()) throw new SqliteWriteUnavailable();
  const initial = connect();
  const timer = memory || readOnly ? undefined : setInterval(retire, 100).unref();
  const run = <T>(writes: boolean, execute: (connection: DatabaseSync) => T): T => {
    const release = transaction ?? (writes && !readOnly ? admission.acquire() : undefined);
    if (writes && !release) throw new SqliteWriteUnavailable();
    try {
      return execute(connect());
    } finally {
      if (release && db?.isTransaction) transaction = release;
      else {
        transaction = undefined;
        release?.();
      }
    }
  };
  const statement = (sql: string): StatementSync => {
    let preparedOn = connect();
    let stmt = preparedOn.prepare(sql);
    const reads = /^\s*(?:SELECT\b|PRAGMA table_info\(\w+\)\s*$)/i.test(sql) && !sql.includes(";");
    const on = (connection: DatabaseSync) => {
      if (connection !== preparedOn) {
        stmt = connection.prepare(sql);
        preparedOn = connection;
      }
      return stmt;
    };
    return new Proxy(stmt, {
      get(_target, key) {
        if (key === "run") return (...args: Parameters<StatementSync["run"]>) => run(true, (conn) => on(conn).run(...args));
        if (key === "get") return (...args: Parameters<StatementSync["get"]>) => run(!reads, (conn) => on(conn).get(...args));
        if (key === "all") return (...args: Parameters<StatementSync["all"]>) => run(!reads, (conn) => on(conn).all(...args));
        if (key === "iterate" && !reads) return () => { throw new SqliteWriteUnavailable(); };
        const current = on(connect());
        const value = Reflect.get(current, key, current);
        return typeof value === "function" ? value.bind(current) : value;
      },
    });
  };
  return new Proxy(initial, {
    get(_target, key) {
      if (key === "prepare") return statement;
      if (key === "applyChangeset") return (...args: Parameters<DatabaseSync["applyChangeset"]>) =>
        run(true, (conn) => conn.applyChangeset(...args));
      if (key === "exec") return (sql: string) => {
        const reads = /^(?:BEGIN|COMMIT|ROLLBACK|PRAGMA query_only\s*=\s*ON|PRAGMA busy_timeout\s*=\s*\d+)$/i.test(sql.trim());
        run(!reads, (conn) => conn.exec(sql));
        busyTimeout = sql.match(/PRAGMA busy_timeout\s*=\s*\d+/i)?.[0] ?? busyTimeout;
        queryOnly = sql.match(/^PRAGMA query_only\s*=\s*(?:ON|OFF)$/i)?.[0] ?? queryOnly;
      };
      if (key === "close") return () => {
        disconnect();
        clearInterval(timer);
        closed = true;
        transaction?.();
        transaction = undefined;
      };
      const connection = connect();
      const value = Reflect.get(connection, key, connection);
      return typeof value === "function" ? value.bind(connection) : value;
    },
  });
}

export interface SqliteStoreAccess {
  readOnly: boolean;
  admission: SqliteWriteAdmission;
}

export function openHubSqlite(file: string, access?: SqliteStoreAccess): DatabaseSync {
  if (!access) return new DatabaseSync(file);
  return guardSqliteWrites(file, access.admission, access.readOnly);
}
