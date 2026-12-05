import { DatabaseSync, type StatementSync } from "node:sqlite";

export class SqliteWriteUnavailable extends Error {
  constructor() {
    super("Hub storage is read-only");
  }
}

export function sqliteWriteUnavailable(): Response {
  return Response.json({ error: "Hub storage is read-only" }, { status: 503, headers: { "Retry-After": "5" } });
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

  private tryLock(timeout = 0): DatabaseSync | undefined {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.file);
      db.exec(`PRAGMA busy_timeout = ${timeout}`);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new Error("Invalid fence lock journal mode");
      db.exec("BEGIN EXCLUSIVE");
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
      const lock = this.tryLock(timeout);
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

  /** Call only after publishing the fence. An unknown state cannot attest to a drain. */
  drained(): boolean {
    if (this.state() !== "fenced\n") return false;
    const lock = this.tryLock();
    if (!lock) return false;
    try {
      return this.state() === "fenced\n";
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
export function guardSqliteWrites(db: DatabaseSync, admission: SqliteWriteAdmission, readOnly: boolean): DatabaseSync {
  let transaction: Release | undefined;
  const run = <T>(writes: boolean, execute: () => T): T => {
    const release = transaction ?? (writes && !readOnly ? admission.acquire() : undefined);
    if (writes && !release) throw new SqliteWriteUnavailable();
    try {
      return execute();
    } finally {
      if (release && db.isTransaction) transaction = release;
      else {
        transaction = undefined;
        release?.();
      }
    }
  };
  const statement = (sql: string): StatementSync => {
    const stmt = db.prepare(sql);
    const reads = /^\s*(?:SELECT\b|PRAGMA table_info\(\w+\)\s*$)/i.test(sql) && !sql.includes(";");
    return new Proxy(stmt, {
      get(target, key) {
        if (key === "run") return (...args: Parameters<StatementSync["run"]>) => run(true, () => Reflect.apply(stmt.run, stmt, args));
        if (key === "get") return (...args: Parameters<StatementSync["get"]>) => run(!reads, () => Reflect.apply(stmt.get, stmt, args));
        if (key === "all") return (...args: Parameters<StatementSync["all"]>) => run(!reads, () => Reflect.apply(stmt.all, stmt, args));
        if (key === "iterate" && !reads) return () => { throw new SqliteWriteUnavailable(); };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return statement;
      if (key === "applyChangeset") return (...args: Parameters<DatabaseSync["applyChangeset"]>) => run(true, () => db.applyChangeset(...args));
      if (key === "exec") return (sql: string) => {
        const reads = /^(?:BEGIN|COMMIT|ROLLBACK|PRAGMA query_only\s*=\s*ON|PRAGMA busy_timeout\s*=\s*\d+)$/i.test(sql.trim());
        return run(!reads, () => db.exec(sql));
      };
      if (key === "close") return () => {
        db.close();
        transaction?.();
        transaction = undefined;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export interface SqliteStoreAccess {
  readOnly: boolean;
  admission: SqliteWriteAdmission;
}

export function openHubSqlite(file: string, access?: SqliteStoreAccess): DatabaseSync {
  if (!access) return new DatabaseSync(file);
  if (!access.readOnly && !access.admission.allowsWrites()) throw new SqliteWriteUnavailable();
  const db = new DatabaseSync(file, { readOnly: access.readOnly });
  return guardSqliteWrites(db, access.admission, access.readOnly);
}
